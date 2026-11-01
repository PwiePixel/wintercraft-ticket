'use strict';

/**
 * Strukturierter Logger ohne externe Abhängigkeiten.
 *
 * - Format "json" (Produktion): eine JSON-Zeile pro Eintrag – ideal für
 *   journald, PM2, Loki, Elastic usw.
 * - Format "pretty" (Entwicklung): gut lesbare Einzeiler.
 * - Alle Ausgaben laufen durch eine Redaction: Bot-Tokens, Interaction-/
 *   Webhook-Tokens, Authorization-Header, Signaturen, Secrets und E-Mail-
 *   Adressen erscheinen niemals im Klartext im Log.
 * - installConsoleBridge() leitet console.* des Bestandscodes in denselben
 *   Logger um, damit auch bestehende console.error(...)-Aufrufe strukturiert
 *   und redigiert ausgegeben werden.
 */

const util = require('node:util');

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40, silent: 100 };

// Teilstring-Treffer, Groß-/Kleinschreibung egal: erfasst auch camelCase-Varianten wie
// accessToken, clientSecret, botToken, apiKey, metricsToken, x-signature-ed25519.
const SENSITIVE_KEY = /(token|secret|passw(?:or)?d|authorization|cookie|signature|api[-_]?key|credential|private[-_]?key)/i;

const REDACTIONS = [
    // Discord-Bot-Token (drei Base64-Segmente; das erste kodiert die 17–20-stellige Bot-ID → 23–27 Zeichen)
    [/\b[MNO][A-Za-z\d_-]{22,27}\.[A-Za-z\d_-]{6}\.[A-Za-z\d_-]{27,45}\b/g, '[REDACTED_BOT_TOKEN]'],
    // Interaction-Tokens ("interaction:" Base64-kodiert)
    [/aW50ZXJhY3Rpb246[A-Za-z0-9_-]{10,}/g, '[REDACTED_INTERACTION_TOKEN]'],
    // Webhook-/Interaction-Token in REST-Pfaden
    [/(\/webhooks\/\d+\/)[A-Za-z0-9_.-]{8,}/g, '$1[REDACTED]'],
    [/(\/interactions\/\d+\/)[A-Za-z0-9_.-]{8,}(\/callback)/g, '$1[REDACTED]$2'],
    // Authorization-Header-Werte
    [/\b(Bot|Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/g, '$1 [REDACTED]'],
    // E-Mail-Adressen (Datenschutz)
    [/\b([A-Za-z0-9._%+-]{1,2})[A-Za-z0-9._%+-]*@([A-Za-z0-9.-]+\.[A-Za-z]{2,})\b/g, '$1***@$2'],
];

const MAX_STRING = 8000;
const MAX_ARRAY = 50;
const MAX_DEPTH = 6;

function redactString(value) {
    let out = String(value);
    for (const [pattern, replacement] of REDACTIONS) {
        out = out.replace(pattern, replacement);
    }
    if (out.length > MAX_STRING) out = `${out.slice(0, MAX_STRING)}…[gekürzt]`;
    return out;
}

function serializeError(error, depth = 0) {
    if (!(error instanceof Error)) return sanitize(error, depth + 1);
    const out = { name: error.name, message: redactString(error.message) };
    for (const key of ['code', 'status', 'httpStatus', 'method']) {
        if (error[key] !== undefined && error[key] !== null) out[key] = error[key];
    }
    if (error.url) out.url = redactString(error.url);
    if (error.retryAfter !== undefined) out.retryAfter = error.retryAfter;
    if (error.stack) out.stack = redactString(error.stack);
    if (error.cause && depth < 3) out.cause = serializeError(error.cause, depth + 1);
    return out;
}

function sanitize(value, depth = 0, seen = new WeakSet()) {
    if (value === null || value === undefined) return value;
    const type = typeof value;
    if (type === 'string') return redactString(value);
    if (type === 'number' || type === 'boolean') return value;
    if (type === 'bigint') return value.toString();
    if (type === 'function' || type === 'symbol') return undefined;
    if (value instanceof Error) return serializeError(value, depth);
    if (value instanceof Date) return value.toISOString();
    if (Buffer.isBuffer(value)) return `[Buffer ${value.length} bytes]`;
    if (depth >= MAX_DEPTH) return '[…]';
    if (seen.has(value)) return '[Zirkulär]';
    seen.add(value);

    if (Array.isArray(value)) {
        const items = value.slice(0, MAX_ARRAY).map(item => sanitize(item, depth + 1, seen));
        if (value.length > MAX_ARRAY) items.push(`…(+${value.length - MAX_ARRAY})`);
        return items;
    }
    if (value instanceof Map) {
        return sanitize(Object.fromEntries([...value.entries()].slice(0, MAX_ARRAY)), depth + 1, seen);
    }
    if (value instanceof Set) {
        return sanitize([...value].slice(0, MAX_ARRAY), depth + 1, seen);
    }

    const out = {};
    for (const [key, inner] of Object.entries(value)) {
        if (SENSITIVE_KEY.test(key)) {
            out[key] = '[REDACTED]';
            continue;
        }
        const sanitized = sanitize(inner, depth + 1, seen);
        if (sanitized !== undefined) out[key] = sanitized;
    }
    return out;
}

function safeStringify(entry) {
    try {
        return JSON.stringify(entry);
    } catch (error) {
        return JSON.stringify({ time: entry.time, level: entry.level, msg: entry.msg, logError: error.message });
    }
}

const PRETTY_LEVEL = { debug: 'DEBUG', info: 'INFO ', warn: 'WARN ', error: 'ERROR' };

function prettyLine(entry) {
    const { time, level, msg, module: moduleName, err, ...rest } = entry;
    const extras = Object.keys(rest).length
        ? ` ${Object.entries(rest).map(([k, v]) => `${k}=${typeof v === 'string' ? v : JSON.stringify(v)}`).join(' ')}`
        : '';
    const errText = err ? `\n    ${err.stack || `${err.name}: ${err.message}`}${err.code !== undefined ? ` (code ${err.code})` : ''}` : '';
    return `${time} ${PRETTY_LEVEL[level] || level} ${moduleName ? `[${moduleName}] ` : ''}${msg}${extras}${errText}`;
}

function createLogger(options = {}) {
    const {
        level = 'info',
        format = 'json',
        stdout = process.stdout,
        stderr = process.stderr,
        bindings = {},
        hooks = [],
    } = options;
    const threshold = LEVELS[level] ?? LEVELS.info;

    function write(entryLevel, message, fields) {
        if (LEVELS[entryLevel] < threshold) return;
        let text;
        if (message instanceof Error) text = message.message;
        else if (typeof message === 'string') text = message;
        else text = util.inspect(message, { depth: 3, breakLength: Infinity });
        const entry = {
            time: new Date().toISOString(),
            level: entryLevel,
            ...sanitize(bindings),
            msg: redactString(text),
        };
        if (message instanceof Error && !(fields && fields.err)) entry.err = serializeError(message);
        if (fields && typeof fields === 'object') {
            const clean = sanitize(fields);
            if (clean && typeof clean === 'object') Object.assign(entry, clean);
        }
        for (const hook of hooks) {
            try { hook(entry); } catch { /* Hooks dürfen das Logging nie stören. */ }
        }
        const line = format === 'pretty' ? prettyLine(entry) : safeStringify(entry);
        const stream = LEVELS[entryLevel] >= LEVELS.warn ? stderr : stdout;
        stream.write(`${line}\n`);
    }

    return {
        level,
        format,
        bindings,
        debug: (msg, fields) => write('debug', msg, fields),
        info: (msg, fields) => write('info', msg, fields),
        warn: (msg, fields) => write('warn', msg, fields),
        error: (msg, fields) => write('error', msg, fields),
        isLevelEnabled: (lvl) => (LEVELS[lvl] ?? 0) >= threshold,
        child: (extra) => createLogger({ ...options, bindings: { ...bindings, ...extra } }),
    };
}

// Root-Logger: wird beim ersten require aus der Umgebung konfiguriert.
function defaultOptionsFromEnv() {
    const isProduction = process.env.NODE_ENV === 'production';
    const isTest = process.env.NODE_ENV === 'test';
    const level = (process.env.LOG_LEVEL || (isTest ? 'silent' : isProduction ? 'info' : 'debug')).toLowerCase();
    const format = (process.env.LOG_FORMAT || (isProduction ? 'json' : 'pretty')).toLowerCase() === 'json' ? 'json' : 'pretty';
    return { level: LEVELS[level] !== undefined ? level : 'info', format };
}

let root = createLogger(defaultOptionsFromEnv());
const errorHooks = [];

function getLogger() {
    return root;
}

function configureLogger(options) {
    root = createLogger({ ...defaultOptionsFromEnv(), ...options, hooks: errorHooks });
    return root;
}

/** Registriert einen Hook (z. B. für Metriken über Fehler-Logs). */
function addLogHook(hook) {
    errorHooks.push(hook);
    root = createLogger({ ...defaultOptionsFromEnv(), level: root.level, format: root.format, hooks: errorHooks });
}

/** Proxy, damit Module beim require einen Logger bekommen, der spätere configureLogger()-Aufrufe respektiert. */
function moduleLogger(moduleName) {
    const cache = { base: null, logger: null };
    const resolve = () => {
        if (cache.base !== root) {
            cache.base = root;
            cache.logger = root.child({ module: moduleName });
        }
        return cache.logger;
    };
    return {
        debug: (m, f) => resolve().debug(m, f),
        info: (m, f) => resolve().info(m, f),
        warn: (m, f) => resolve().warn(m, f),
        error: (m, f) => resolve().error(m, f),
        isLevelEnabled: (l) => resolve().isLevelEnabled(l),
        child: (extra) => resolve().child(extra),
    };
}

let bridgeInstalled = false;
const originalConsole = {};

function installConsoleBridge() {
    if (bridgeInstalled) return;
    bridgeInstalled = true;
    const log = moduleLogger('legacy');
    const mapping = { log: 'info', info: 'info', warn: 'warn', error: 'error', debug: 'debug', trace: 'debug' };
    for (const [method, level] of Object.entries(mapping)) {
        originalConsole[method] = console[method];
        console[method] = (...args) => {
            const firstError = args.find(arg => arg instanceof Error);
            const text = util.formatWithOptions(
                { depth: 4, breakLength: Infinity, colors: false },
                ...args.map(arg => (arg instanceof Error ? `${arg.name}: ${arg.message}` : arg)),
            );
            log[level](text, firstError ? { err: firstError } : undefined);
        };
    }
}

function uninstallConsoleBridge() {
    if (!bridgeInstalled) return;
    for (const [method, fn] of Object.entries(originalConsole)) console[method] = fn;
    bridgeInstalled = false;
}

module.exports = {
    LEVELS,
    createLogger,
    configureLogger,
    getLogger,
    moduleLogger,
    addLogHook,
    installConsoleBridge,
    uninstallConsoleBridge,
    redactString,
    sanitize,
    serializeError,
};
