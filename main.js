require('dotenv').config();

/**
 * Bootstrap des Wintercraft-Bots.
 *
 * Schichten (siehe ARCHITECTURE.md):
 *   Discord API
 *     ├─ Gateway-Worker      gateway/   – Events, Mitglieder, Nachrichten (minimale Intents, Monitoring)
 *     └─ Interaction-API     interactions/ – Slash-Commands, Buttons, Menüs, Modals (HTTP + Gateway)
 *   Queue                    queue/     – Aufgaben, Warteschlangen, Deduplizierung (lokal oder Redis/BullMQ)
 *   Zentraler REST-Manager   rest/      – Rate-Limits, Retry, Backoff, Monitoring (eine REST-Instanz)
 *   Ticket-System / DB       tickets/, utils/ – Tickets, Berechtigungen, Protokolle, db.json
 */

const path = require('path');
const { getConfig } = require('./core/config');
const { configureLogger, installConsoleBridge, moduleLogger } = require('./core/logger');

const config = getConfig();
configureLogger({ level: config.logging.level, format: config.logging.format });
installConsoleBridge();

const log = moduleLogger('main');
const lifecycle = require('./core/lifecycle');
lifecycle.installProcessHandlers();

for (const warning of config.warnings) log.warn(warning);
if (!config.discord.token) {
    log.error('No DISCORD_TOKEN found! Create a .env file (see .env.example).');
    process.exit(lifecycle.EXIT_CONFIG);
}
if (config.errors.length) {
    for (const error of config.errors) log.error(`Konfigurationsfehler: ${error}`);
    process.exit(lifecycle.EXIT_CONFIG);
}

const { Client, Collection } = require('discord.js');
const services = require('./core/services');
const { registry } = require('./core/metrics');
const { startSystemMonitor } = require('./core/systemMonitor');
const { createRestMonitor } = require('./rest/monitor');
const { buildClientOptions } = require('./gateway/clientOptions');
const { createGatewayMonitor } = require('./gateway/monitor');
const { applyRestartBackoff, checkSessionStartLimit } = require('./gateway/startupGuard');
const { loadCommands, loadEvents } = require('./gateway/loader');
const { createQueue } = require('./queue');
const { createDeduper } = require('./interactions/dedupe');
const { InteractionRuntime } = require('./interactions/runtime');
const { buildInteractionsRouter } = require('./interactions/httpEndpoint');
const { buildHealthRouter } = require('./web/health');
const { startTranscriptServer } = require('./web/server');
const store = require('./utils/store');
const { registerCreationJobs } = require('./tickets/creation');
const { registerLifecycleJobs } = require('./utils/ticket');
const { route } = require('./events/interactionCreate');
const { version } = require('./package.json');

services.set('config', config);

// --- Zentraler REST-Manager + Gateway-Worker ---------------------------------
const restMonitor = createRestMonitor();
const client = new Client(buildClientOptions(config, { makeRequest: restMonitor.makeRequest }));
restMonitor.attach(client.rest);
services.set('client', client);

client.commands = new Collection();
loadCommands(client, path.join(__dirname, 'commands'));
loadEvents(client, path.join(__dirname, 'events'));

const gatewayMonitor = createGatewayMonitor(client, {
    memberRequestWarnPerMinute: config.monitoring.memberRequestWarnPerMinute,
    outgoingWarnPerMinute: config.monitoring.outgoingWarnPerMinute,
    onFatalClose: (code) => {
        // Nicht behebbar (z. B. ungültiges Token, nicht freigeschaltete Intents):
        // beenden mit Konfigurations-Exit-Code – systemd startet dann NICHT in Schleife neu.
        log.error('Nicht behebbarer Gateway-Fehler – Bot wird beendet', { code });
        void lifecycle.shutdown(`gateway-close-${code}`, lifecycle.EXIT_CONFIG);
    },
});
const systemMonitor = startSystemMonitor({ intervalMs: config.monitoring.sampleIntervalMs });

// --- Queue ---------------------------------------------------------------------
const queue = createQueue(config);
registerCreationJobs(queue, { concurrency: config.queue.ticketCreateConcurrency, timeoutMs: config.tickets.createTimeoutMs });
registerLifecycleJobs(queue);
services.set('queue', queue);

// --- Interaction-API -----------------------------------------------------------
const deduper = createDeduper({ ttlMs: config.interactions.dedupeTtlMs, prefix: config.queue.prefix });
const runtime = new InteractionRuntime({
    client,
    router: route,
    deduper,
    autoDeferMs: config.interactions.autoDeferMs,
    httpExpected: config.interactions.httpEnabled,
});
runtime.install();
services.set('interactions', runtime);

// --- Status / Health -----------------------------------------------------------
const metric = (name) => registry.get(name);

function ticketSnapshot() {
    return {
        createdToday: store.getTodayStat('ticketsCreated'),
        failedToday: store.getTodayStat('ticketsFailed'),
        archivedToday: store.getTodayStat('ticketsArchived'),
        creatingNow: metric('tickets_creating')?.get() ?? 0,
        duplicatesPrevented: metric('tickets_duplicate_attempts_total')?.total() ?? 0,
        creationDurationMs: metric('tickets_creation_duration_ms')?.summaryAll(),
        openTickets: store.getAllTicketsFlat().filter(t => t.status === 'open' || t.status === undefined).length,
        lastDays: store.getDailyStats(7),
    };
}

function getStatus() {
    return {
        version,
        node: process.version,
        uptimeSeconds: Math.round(process.uptime()),
        gateway: gatewayMonitor.snapshot(),
        rest: restMonitor.snapshot(),
        interactions: { httpEnabled: config.interactions.httpEnabled, ...runtime.snapshot() },
        queue: queue.stats(),
        store: store.getStoreHealth(),
        tickets: ticketSnapshot(),
        system: systemMonitor.snapshot(),
    };
}

function isReady() {
    const gateway = gatewayMonitor.isConnected();
    const storeHealthy = store.getStoreHealth().healthy;
    return { ready: gateway && storeHealthy, checks: { gateway, store: storeHealthy } };
}

const routers = [buildHealthRouter({ getStatus, isReady, metricsToken: config.web.metricsToken })];
if (config.interactions.httpEnabled) {
    routers.push(buildInteractionsRouter({
        runtime,
        publicKey: config.discord.publicKey,
        path: config.interactions.path,
        maxAgeSeconds: config.interactions.maxAgeSeconds,
        bodyLimit: config.interactions.bodyLimit,
    }));
    log.info('HTTP-Interactions-Endpoint aktiv', { path: config.interactions.path, url: `${config.web.publicUrl}${config.interactions.path}` });
}

const server = startTranscriptServer(client, {
    routers,
    host: config.web.host,
    trustProxy: config.web.trustProxy,
    tls: config.web.tlsCertFile ? { certFile: config.web.tlsCertFile, keyFile: config.web.tlsKeyFile } : null,
});

if (config.monitoring.healthLogIntervalMs > 0) {
    setInterval(() => {
        const s = getStatus();
        log.info('Health-Zusammenfassung', {
            gateway: {
                connected: s.gateway.connected, pingMs: s.gateway.pingMs,
                dispatchPerMin: s.gateway.dispatchLastMinute, outgoingPerMin: s.gateway.outgoingLastMinute,
                reconnects: s.gateway.totals.reconnects, resumes: s.gateway.totals.resumes, rateLimited: s.gateway.totals.rateLimited,
            },
            rest: { requestsPerMin: s.rest.requestsLastMinute, responses429Last10Min: s.rest.responses429Last10Min, rateLimitWaits: s.rest.rateLimitWaits },
            interactions: { inflight: s.interactions.inflight, autoDeferred: s.interactions.autoDeferred, ackP95Ms: s.interactions.ackMs?.p95 },
            queue: { driver: s.queue.driver, queued: s.queue.queued, delayed: s.queue.delayed, active: s.queue.active, failed: s.queue.failed },
            tickets: { createdToday: s.tickets.createdToday, creatingNow: s.tickets.creatingNow, open: s.tickets.openTickets },
            system: { rssMb: s.system.rssMb, cpuPercent: s.system.cpuPercent, eventLoopLagP99Ms: s.system.eventLoopLagMs?.p99 },
            store: { healthy: s.store.healthy, pending: s.store.pendingMutations },
        });
    }, config.monitoring.healthLogIntervalMs).unref();
}

// --- Geordnetes Herunterfahren (Ausführung in umgekehrter Reihenfolge) ----------
const startupAbort = new AbortController();
lifecycle.onShutdown('gateway', () => client.destroy(), { timeoutMs: 5000 });
lifecycle.onShutdown('store', () => store.waitForPendingSave(5000), { timeoutMs: 6000 });
lifecycle.onShutdown('queue', () => queue.stop({ timeoutMs: 8000 }), { timeoutMs: 9000 });
lifecycle.onShutdown('web', () => new Promise((resolve) => {
    server.close(() => resolve());
    server.closeIdleConnections?.();
}), { timeoutMs: 5000 });
lifecycle.onShutdown('startup', () => startupAbort.abort(), { timeoutMs: 1000 });

const INVALID_TOKEN_HELP =
    '  DISCORD_TOKEN was rejected by Discord (invalid token). Please check your .env file:\n' +
    '   1. Was the token copied correctly? (no quotation marks or leading/trailing spaces)\n' +
    '   2. Was the token reset in the Discord Developer Portal (Bot -> Reset Token),\n' +
    '      without updating the .env file afterward?\n' +
    '   3. Does it actually contain the BOT token (not the Client ID or Client Secret)?\n' +
    '   Portal: https://discord.com/developers/applications -> your app -> Bot -> Reset Token';

async function main() {
    if (queue.driver === 'redis') {
        await queue.connect();
        deduper.setRedis(queue.getRedis());
    }

    // Startschutz: Neustart-Schleifen bremsen und IDENTIFY-Kontingent prüfen.
    await applyRestartBackoff({ dataDir: config.dataDir, startup: config.startup, signal: startupAbort.signal });
    client.rest.setToken(config.discord.token);
    await checkSessionStartLimit({ rest: client.rest, minRemaining: config.startup.minIdentifyRemaining, signal: startupAbort.signal });

    await client.login(config.discord.token);
}

main().catch((error) => {
    if (startupAbort.signal.aborted) return;
    if (error?.code === 'TokenInvalid' || error?.status === 401) {
        log.error(INVALID_TOKEN_HELP);
        process.exit(lifecycle.EXIT_CONFIG);
    }
    if (error?.code === 'QUEUE_DEPENDENCY_MISSING') {
        log.error(error.message);
        process.exit(lifecycle.EXIT_CONFIG);
    }
    log.error('Discord login failed', { err: error });
    process.exit(1);
});
