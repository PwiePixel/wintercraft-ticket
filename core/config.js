'use strict';

/**
 * Zentrale, validierte Konfiguration aus Umgebungsvariablen.
 *
 * - Secrets werden hier nur gelesen, niemals geloggt.
 * - Ungültige Werte führen zu klaren Fehlermeldungen (config.errors),
 *   fragwürdige Werte zu Warnungen (config.warnings).
 * - Neue Module bekommen die Konfiguration über getConfig(); bestehende
 *   Module, die process.env direkt lesen, funktionieren unverändert weiter.
 */

const path = require('node:path');

const ROOT_DIR = path.resolve(__dirname, '..');

function str(value, fallback = '') {
    if (value === undefined || value === null) return fallback;
    const trimmed = String(value).trim();
    return trimmed === '' ? fallback : trimmed;
}

function bool(value, fallback) {
    const raw = str(value);
    if (raw === '') return fallback;
    if (/^(1|true|yes|on|ja)$/i.test(raw)) return true;
    if (/^(0|false|no|off|nein)$/i.test(raw)) return false;
    return fallback;
}

function int(value, fallback, { min = Number.MIN_SAFE_INTEGER, max = Number.MAX_SAFE_INTEGER } = {}) {
    const raw = str(value);
    if (raw === '') return fallback;
    const parsed = Number.parseInt(raw, 10);
    if (!Number.isFinite(parsed)) return fallback;
    return Math.min(max, Math.max(min, parsed));
}

function loadConfig(env = process.env) {
    const errors = [];
    const warnings = [];

    const nodeEnv = str(env.NODE_ENV, 'development');
    const isProduction = nodeEnv === 'production';
    const isTest = nodeEnv === 'test';

    // --- Discord -----------------------------------------------------------
    const token = str(env.DISCORD_TOKEN);
    const publicKey = str(env.DISCORD_PUBLIC_KEY).toLowerCase();
    if (publicKey && !/^[0-9a-f]{64}$/.test(publicKey)) {
        errors.push('DISCORD_PUBLIC_KEY muss aus 64 Hex-Zeichen bestehen (Developer Portal → General Information → Public Key).');
    }

    const shardRaw = str(env.DISCORD_SHARD_COUNT, '1').toLowerCase();
    let shardCount = 1;
    if (shardRaw === 'auto') {
        shardCount = 'auto';
    } else {
        shardCount = int(shardRaw, 1, { min: 1, max: 1000 });
    }

    // --- Web / HTTPS -------------------------------------------------------
    const port = int(env.TRANSCRIPT_PORT, 3000, { min: 1, max: 65535 });
    const publicUrl = str(env.PUBLIC_URL, `http://localhost:${port}`).replace(/\/+$/, '');
    if (!str(env.PUBLIC_URL)) {
        warnings.push('PUBLIC_URL ist nicht gesetzt – Transkript-Links und der Interactions-Endpoint sind nur lokal erreichbar.');
    }
    const tlsCertFile = str(env.WEB_TLS_CERT_FILE);
    const tlsKeyFile = str(env.WEB_TLS_KEY_FILE);
    if (Boolean(tlsCertFile) !== Boolean(tlsKeyFile)) {
        errors.push('WEB_TLS_CERT_FILE und WEB_TLS_KEY_FILE müssen gemeinsam gesetzt werden.');
    }

    // --- HTTP-Interactions --------------------------------------------------
    const httpModeRaw = str(env.INTERACTIONS_HTTP_ENABLED, 'auto').toLowerCase();
    const interactionsHttpEnabled = httpModeRaw === 'auto' ? Boolean(publicKey) : bool(httpModeRaw, false);
    if (interactionsHttpEnabled && !publicKey) {
        errors.push('INTERACTIONS_HTTP_ENABLED ist aktiv, aber DISCORD_PUBLIC_KEY fehlt – Signaturen könnten nicht geprüft werden.');
    }
    let interactionsPath = str(env.INTERACTIONS_PATH, '/interactions');
    if (!interactionsPath.startsWith('/')) interactionsPath = `/${interactionsPath}`;

    // --- Queue -------------------------------------------------------------
    const queueDriver = str(env.QUEUE_DRIVER, str(env.REDIS_URL) ? 'redis' : 'local').toLowerCase();
    if (!['local', 'redis'].includes(queueDriver)) {
        errors.push(`QUEUE_DRIVER "${queueDriver}" ist unbekannt (erlaubt: local, redis).`);
    }
    const redisUrl = str(env.REDIS_URL);
    if (queueDriver === 'redis' && !redisUrl) {
        errors.push('QUEUE_DRIVER=redis erfordert REDIS_URL (z. B. redis://127.0.0.1:6379).');
    }

    // --- Logging -----------------------------------------------------------
    const logLevel = str(env.LOG_LEVEL, isProduction ? 'info' : 'debug').toLowerCase();
    if (!['debug', 'info', 'warn', 'error', 'silent'].includes(logLevel)) {
        warnings.push(`LOG_LEVEL "${logLevel}" ist unbekannt – verwende "info".`);
    }

    const sessionSecret = str(env.SESSION_SECRET);
    if (!sessionSecret) {
        warnings.push('SESSION_SECRET ist nicht gesetzt – es wird ein zufälliges Secret pro Prozessstart verwendet (Logins gelten nur bis zum nächsten Neustart).');
    } else if (sessionSecret.length < 32) {
        warnings.push('SESSION_SECRET ist kürzer als 32 Zeichen – bitte ein langes, zufälliges Secret verwenden.');
    }

    const config = {
        nodeEnv,
        isProduction,
        isTest,
        rootDir: ROOT_DIR,
        dataDir: path.resolve(str(env.DATA_DIR, path.join(ROOT_DIR, 'data'))),

        discord: {
            token,
            publicKey,
            shardCount,
            commandSync: str(env.COMMAND_SYNC, 'auto').toLowerCase(),
        },

        web: {
            port,
            // Bind-Adresse; leer = alle Schnittstellen (bisheriges Verhalten). Mit Reverse-Proxy: 127.0.0.1
            host: str(env.WEB_HOST) || undefined,
            publicUrl,
            tlsCertFile,
            tlsKeyFile,
            trustProxy: int(env.WEB_TRUST_PROXY_HOPS, 1, { min: 0, max: 10 }),
            metricsToken: str(env.METRICS_TOKEN),
            sessionSecret,
        },

        interactions: {
            httpEnabled: interactionsHttpEnabled,
            path: interactionsPath,
            maxAgeSeconds: int(env.INTERACTIONS_MAX_AGE_SECONDS, 300, { min: 30, max: 900 }),
            autoDeferMs: int(env.INTERACTION_AUTODEFER_MS, 2000, { min: 0, max: 2800 }),
            dedupeTtlMs: int(env.INTERACTION_DEDUPE_TTL_MS, 15 * 60 * 1000, { min: 60_000, max: 60 * 60 * 1000 }),
            bodyLimit: str(env.INTERACTIONS_BODY_LIMIT, '1mb'),
        },

        rest: {
            timeoutMs: int(env.REST_TIMEOUT_MS, 15_000, { min: 1000, max: 120_000 }),
            retries: int(env.REST_RETRIES, 3, { min: 0, max: 10 }),
            maxRateLimitWaitMs: int(env.REST_MAX_RATE_LIMIT_WAIT_MS, 30_000, { min: 1000, max: 15 * 60 * 1000 }),
            invalidRequestWarningInterval: int(env.REST_INVALID_REQUEST_WARNING_INTERVAL, 50, { min: 0, max: 10_000 }),
        },

        queue: {
            driver: queueDriver,
            redisUrl,
            prefix: str(env.QUEUE_PREFIX, 'wintercraft'),
            concurrency: int(env.JOB_CONCURRENCY, 4, { min: 1, max: 64 }),
            ticketCreateConcurrency: int(env.TICKET_CREATE_CONCURRENCY, 4, { min: 1, max: 16 }),
        },

        tickets: {
            createTimeoutMs: int(env.TICKET_CREATE_TIMEOUT_MS, 90_000, { min: 5000, max: 14 * 60 * 1000 }),
            archiveWaitMs: int(env.TICKET_ARCHIVE_WAIT_MS, 5 * 60 * 1000, { min: 5000, max: 14 * 60 * 1000 }),
        },

        startup: {
            maxRestarts: int(env.STARTUP_MAX_RESTARTS, 5, { min: 1, max: 1000 }),
            windowMs: int(env.STARTUP_RESTART_WINDOW_MS, 10 * 60 * 1000, { min: 60_000, max: 24 * 60 * 60 * 1000 }),
            backoffBaseMs: int(env.STARTUP_BACKOFF_BASE_MS, 30_000, { min: 0, max: 60 * 60 * 1000 }),
            backoffMaxMs: int(env.STARTUP_BACKOFF_MAX_MS, 15 * 60 * 1000, { min: 0, max: 24 * 60 * 60 * 1000 }),
            minIdentifyRemaining: int(env.MIN_IDENTIFY_REMAINING, 5, { min: 0, max: 1000 }),
        },

        monitoring: {
            healthLogIntervalMs: int(env.HEALTH_LOG_INTERVAL_SECONDS, 60, { min: 0, max: 3600 }) * 1000,
            sampleIntervalMs: int(env.MONITOR_SAMPLE_INTERVAL_SECONDS, 15, { min: 1, max: 3600 }) * 1000,
            memberRequestWarnPerMinute: int(env.GATEWAY_MEMBER_REQUEST_WARN_PER_MINUTE, 5, { min: 1, max: 120 }),
            outgoingWarnPerMinute: int(env.GATEWAY_OUTGOING_WARN_PER_MINUTE, 90, { min: 10, max: 120 }),
        },

        logging: {
            level: ['debug', 'info', 'warn', 'error', 'silent'].includes(logLevel) ? logLevel : 'info',
            format: str(env.LOG_FORMAT, isProduction ? 'json' : 'pretty').toLowerCase() === 'json' ? 'json' : 'pretty',
        },

        errors,
        warnings,
    };

    return config;
}

let cached = null;

function getConfig() {
    if (!cached) cached = loadConfig(process.env);
    return cached;
}

/** Nur für Tests: erzwingt ein Neuladen beim nächsten getConfig(). */
function resetConfigForTests() {
    cached = null;
}

module.exports = { loadConfig, getConfig, resetConfigForTests, ROOT_DIR, _internals: { str, bool, int } };
