'use strict';

/**
 * Zentraler REST-Manager – Überwachung.
 *
 * Der Bot nutzt genau EINE REST-Instanz (client.rest aus discord.js /
 * @discordjs/rest). Diese verwaltet Buckets, globales Limit, 429-Wartezeiten
 * und Wiederholungen bei 5xx/Netzwerkfehlern selbstständig. Dieses Modul
 * ergänzt reine Beobachtung, ohne das Verhalten zu verändern:
 *
 *  - makeRequest-Wrapper: Statuscodes, Latenz, 429 (inkl. Scope/Global),
 *    Netzwerkfehler – OHNE den Response-Body zu klonen.
 *  - Event "rateLimited": vorausschauende Wartezeiten (Bucket erschöpft).
 *  - Event "invalidRequestWarning": Warnung vor Discords Sperre bei zu vielen
 *    ungültigen Anfragen (401/403/429 → 10.000 pro 10 Minuten).
 */

const { DefaultRestOptions } = require('discord.js');
const { registry: defaultRegistry } = require('../core/metrics');
const { moduleLogger } = require('../core/logger');
const { SlidingWindowCounter } = require('../core/async');

const log = moduleLogger('rest');

/** Wandelt eine konkrete URL in eine Routen-Vorlage mit begrenzter Kardinalität um. */
function routeFromUrl(url) {
    let pathname;
    try {
        pathname = new URL(url).pathname;
    } catch {
        pathname = String(url).split('?')[0];
    }
    pathname = pathname.replace(/^\/api(\/v\d+)?/, '');
    if (pathname.startsWith('/interactions/') && pathname.endsWith('/callback')) {
        return '/interactions/:id/:token/callback';
    }
    return pathname
        .replace(/\/webhooks\/(\d{17,20})\/[^/?]+/, '/webhooks/:id/:token')
        .replace(/\d{17,20}/g, ':id')
        .replace(/\/reactions\/.*/, '/reactions/:reaction')
        .replace(/\/messages\/%40original|\/messages\/@original/, '/messages/@original');
}

function createRestMonitor({ registry = defaultRegistry } = {}) {
    const requests = registry.counter('discord_rest_requests_total', 'REST-Anfragen an Discord nach Methode, Route und HTTP-Status');
    const status429 = registry.counter('discord_rest_429_total', 'HTTP-429-Antworten von Discord nach Route, Scope und global');
    const errors = registry.counter('discord_rest_errors_total', 'REST-Fehlerantworten (4xx/5xx ohne 429) nach Route und Status');
    const networkErrors = registry.counter('discord_rest_network_errors_total', 'REST-Anfragen ohne Antwort (Netzwerkfehler/Timeout)');
    const duration = registry.histogram('discord_rest_request_duration_ms', 'Dauer einzelner REST-Anfragen in ms (ohne Wartezeiten in der Queue)');
    const waits = registry.counter('discord_rest_ratelimit_waits_total', 'Vorausschauende Wartevorgänge wegen erschöpfter Rate-Limit-Buckets');
    const waitMs = registry.histogram('discord_rest_ratelimit_wait_ms', 'Wartezeit wegen Rate-Limits in ms', [10, 50, 100, 250, 500, 1000, 2500, 5000, 10000, 30000, 60000, 300000, 600000]);
    const invalid = registry.gauge('discord_rest_invalid_requests_window', 'Ungültige Anfragen (401/403/429) laut letzter Warnung im 10-Minuten-Fenster');
    const lastMinute = new SlidingWindowCounter(60_000);
    const last429 = new SlidingWindowCounter(10 * 60_000, 10_000);
    const perMinute = registry.gauge('discord_rest_requests_last_minute', 'REST-Anfragen in den letzten 60 Sekunden');
    const ratelimitedLast10 = registry.gauge('discord_rest_429_last_10min', 'HTTP-429-Antworten in den letzten 10 Minuten');

    registry.addCollector(() => {
        perMinute.set(lastMinute.count());
        ratelimitedLast10.set(last429.count());
    });

    async function makeRequest(url, init) {
        const method = String(init?.method || 'GET').toUpperCase();
        const route = routeFromUrl(url);
        const started = performance.now();
        lastMinute.add();
        try {
            const res = await DefaultRestOptions.makeRequest(url, init);
            const status = res.status;
            duration.observe({ method }, performance.now() - started);
            requests.inc({ method, route, status: String(status) });
            if (status === 429) {
                last429.add();
                const scope = res.headers.get('x-ratelimit-scope') || 'user';
                const global = res.headers.has('x-ratelimit-global');
                status429.inc({ route, scope, global: String(global) });
                // "shared"-429 zählen laut Discord nicht gegen das Invalid-Request-Limit.
                log.warn('Discord antwortete mit HTTP 429 (Rate-Limit)', {
                    method, route, scope, global, retryAfterSeconds: res.headers.get('retry-after'),
                });
            } else if (status >= 400) {
                errors.inc({ route, status: String(status) });
                if (status >= 500) log.warn('Discord-Serverfehler', { method, route, status });
            }
            return res;
        } catch (error) {
            networkErrors.inc({ method, reason: error?.name === 'AbortError' ? 'timeout' : (error?.code || error?.cause?.code || 'error') });
            log.warn('REST-Anfrage ohne Antwort (Netzwerkfehler/Timeout)', { method, route, err: error });
            throw error;
        }
    }

    function attach(rest) {
        if (rest.__wcMonitored) return;
        rest.__wcMonitored = true;
        rest.on('rateLimited', (info) => {
            waits.inc({ route: info.route, global: String(Boolean(info.global)) });
            waitMs.observe(info.timeToReset);
            const fields = {
                method: String(info.method).toUpperCase(),
                route: info.route,
                global: info.global,
                waitMs: Math.round(info.timeToReset),
                limit: info.limit,
            };
            if (info.timeToReset >= 1000 || info.global) log.warn('Warte auf Discord-Rate-Limit', fields);
            else log.debug('Warte auf Discord-Rate-Limit', fields);
        });
        rest.on('invalidRequestWarning', ({ count, remainingTime }) => {
            invalid.set(count);
            log.warn('Viele ungültige REST-Anfragen (401/403/429) – Discord sperrt ab 10.000 pro 10 Minuten', {
                count, windowRemainingMs: remainingTime,
            });
        });
    }

    function snapshot() {
        return {
            requestsLastMinute: lastMinute.count(),
            responses429Last10Min: last429.count(),
            totalRequests: requests.total(),
            total429: status429.total(),
            rateLimitWaits: waits.total(),
            latencyMs: duration.summaryAll(),
            waitMs: waitMs.summaryAll(),
        };
    }

    return { makeRequest, attach, snapshot };
}

module.exports = { createRestMonitor, routeFromUrl };
