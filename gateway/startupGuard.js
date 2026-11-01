'use strict';

/**
 * Startschutz gegen Neustart-Schleifen und IDENTIFY-Verschwendung.
 *
 * Hintergrund: Jeder Prozessstart verbraucht ein IDENTIFY. Discord erlaubt
 * 1000 IDENTIFY pro 24 Stunden – beim Erreichen werden ALLE Sessions beendet
 * und das Bot-Token zurückgesetzt. Eine Crash-Schleife im Prozessmanager kann
 * dieses Kontingent in kurzer Zeit verbrauchen.
 *
 * Maßnahmen:
 *  1. Persistente Startchronik (data/runtime-state.json, unabhängig von db.json):
 *     zu viele Starts im Zeitfenster → exponentielles Warten vor dem Login.
 *  2. Vor dem Login: GET /gateway/bot (offizieller Endpunkt) → verbleibendes
 *     Session-Start-Kontingent prüfen; bei Unterschreiten des Mindestwerts bis
 *     zum Reset warten statt das Token zu riskieren.
 */

const fs = require('node:fs');
const path = require('node:path');
const { Routes } = require('discord.js');
const { moduleLogger } = require('../core/logger');
const { registry } = require('../core/metrics');
const { sleep } = require('../core/async');

const log = moduleLogger('startup');

const restartGauge = registry.gauge('process_recent_starts', 'Prozessstarts im Überwachungsfenster des Startschutzes');
const backoffGauge = registry.gauge('process_startup_backoff_ms', 'Wartezeit vor dem Login durch den Startschutz');

function readState(file) {
    try {
        const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
        return Array.isArray(parsed.starts) ? parsed : { starts: [] };
    } catch {
        return { starts: [] };
    }
}

function writeState(file, state) {
    try {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        const tmp = `${file}.tmp`;
        fs.writeFileSync(tmp, JSON.stringify(state), 'utf8');
        fs.renameSync(tmp, file);
    } catch (error) {
        log.warn('Startchronik konnte nicht gespeichert werden', { err: error });
    }
}

/** Berechnet die Wartezeit vor dem Login anhand der jüngsten Starts. */
function computeBackoff(starts, now, { maxRestarts, windowMs, backoffBaseMs, backoffMaxMs }) {
    const recent = starts.filter(ts => now - ts < windowMs);
    const excess = recent.length - maxRestarts;
    if (excess <= 0) return { recent: recent.length, delayMs: 0 };
    const delayMs = Math.min(backoffMaxMs, backoffBaseMs * 2 ** (excess - 1));
    return { recent: recent.length, delayMs };
}

async function applyRestartBackoff({ dataDir, startup, signal, now = Date.now() }) {
    const file = path.join(dataDir, 'runtime-state.json');
    const state = readState(file);
    state.starts = [...state.starts.filter(ts => now - ts < 24 * 60 * 60 * 1000), now].slice(-200);
    writeState(file, state);

    const { recent, delayMs } = computeBackoff(state.starts, now, startup);
    restartGauge.set(recent);
    backoffGauge.set(delayMs);
    if (delayMs > 0) {
        log.warn('Viele Neustarts in kurzer Zeit erkannt – verzögere den Gateway-Login zum Schutz des IDENTIFY-Kontingents', {
            recentStarts: recent, windowMinutes: Math.round(startup.windowMs / 60000), delaySeconds: Math.round(delayMs / 1000),
        });
        await sleep(delayMs, { signal });
    }
    return { recentStarts: recent, delayMs };
}

/**
 * Prüft das Session-Start-Kontingent über GET /gateway/bot.
 * @returns {Promise<object|null>} session_start_limit oder null bei Fehlern
 */
async function checkSessionStartLimit({ rest, minRemaining, signal }) {
    let info;
    try {
        info = await rest.get(Routes.gatewayBot());
    } catch (error) {
        if (error?.status === 401) throw error; // Ungültiges Token – Aufrufer beendet mit Konfigurationsfehler.
        log.warn('Gateway-Informationen konnten nicht abgerufen werden – fahre ohne Kontingentprüfung fort', { err: error });
        return null;
    }
    const limit = info.session_start_limit || {};
    registry.gauge('discord_gateway_session_starts_remaining', 'Verbleibende IDENTIFY-Kontingente laut Discord (1000/24 h)').set(limit.remaining ?? -1);
    log.info('Gateway-Kontingent geprüft', {
        recommendedShards: info.shards,
        sessionStartsRemaining: limit.remaining,
        sessionStartsTotal: limit.total,
        resetInMinutes: limit.reset_after ? Math.round(limit.reset_after / 60000) : null,
        maxConcurrency: limit.max_concurrency,
    });
    if (typeof limit.remaining === 'number' && limit.remaining <= minRemaining) {
        const waitMs = Math.max(1000, Number(limit.reset_after) || 60_000);
        log.error('Kaum noch IDENTIFY-Kontingent übrig – warte bis zum Reset, um einen Token-Reset durch Discord zu verhindern', {
            remaining: limit.remaining, waitMinutes: Math.round(waitMs / 60000),
        });
        await sleep(waitMs, { signal });
    }
    return limit;
}

module.exports = { applyRestartBackoff, checkSessionStartLimit, computeBackoff };
