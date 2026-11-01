'use strict';

/**
 * Prozess-Lebenszyklus: geordnetes Herunterfahren und globale Fehler-Handler.
 *
 * Shutdown-Reihenfolge (umgekehrt zur Registrierung):
 *   Web-Server schließen → Queue anhalten → DB flushen → Gateway trennen.
 * Jeder Schritt hat ein eigenes Zeitlimit, damit ein hängender Schritt
 * den Neustart durch systemd/PM2 nicht blockiert.
 */

const { moduleLogger } = require('./logger');
const { registry } = require('./metrics');
const { withTimeout } = require('./async');

const log = moduleLogger('lifecycle');

/** Exit-Code für Konfigurationsfehler: systemd startet bei diesem Code NICHT neu (RestartPreventExitStatus=78). */
const EXIT_CONFIG = 78;

const hooks = [];
let shuttingDown = false;
let shutdownPromise = null;

function onShutdown(name, fn, { timeoutMs = 5000 } = {}) {
    hooks.push({ name, fn, timeoutMs });
}

function isShuttingDown() {
    return shuttingDown;
}

async function shutdown(reason, exitCode = 0, { exit = true } = {}) {
    if (shutdownPromise) return shutdownPromise;
    shuttingDown = true;
    shutdownPromise = (async () => {
        log.info('Herunterfahren gestartet', { reason, exitCode });
        for (const hook of [...hooks].reverse()) {
            const started = Date.now();
            try {
                await withTimeout(Promise.resolve().then(hook.fn), hook.timeoutMs, `${hook.name}: Zeitlimit überschritten`);
                log.info('Shutdown-Schritt abgeschlossen', { step: hook.name, ms: Date.now() - started });
            } catch (error) {
                log.error('Shutdown-Schritt fehlgeschlagen', { step: hook.name, err: error });
            }
        }
        log.info('Herunterfahren abgeschlossen', { exitCode });
        if (exit) {
            // Logs noch ausschreiben lassen.
            setImmediate(() => process.exit(exitCode));
        }
    })();
    return shutdownPromise;
}

let handlersInstalled = false;

function installProcessHandlers() {
    if (handlersInstalled) return;
    handlersInstalled = true;
    const unhandled = registry.counter('process_unhandled_rejections_total', 'Anzahl unbehandelter Promise-Rejections');
    const uncaught = registry.counter('process_uncaught_exceptions_total', 'Anzahl ungefangener Exceptions');

    process.on('unhandledRejection', (reason) => {
        unhandled.inc();
        log.error('Unbehandelte Promise-Rejection', { err: reason instanceof Error ? reason : new Error(String(reason)) });
    });

    process.on('uncaughtException', (error, origin) => {
        uncaught.inc();
        log.error('Ungefangene Exception – Prozess wird kontrolliert beendet', { err: error, origin });
        // Nach einer ungefangenen Exception ist der Prozesszustand undefiniert:
        // sauber herunterfahren und vom Prozessmanager (mit Backoff) neu starten lassen.
        void shutdown('uncaughtException', 1);
    });

    process.on('SIGTERM', () => void shutdown('SIGTERM', 0));
    process.on('SIGINT', () => void shutdown('SIGINT', 0));

    process.on('warning', (warning) => {
        log.warn('Node.js-Warnung', { name: warning.name, warning: warning.message });
    });
}

module.exports = { onShutdown, shutdown, isShuttingDown, installProcessHandlers, EXIT_CONFIG };
