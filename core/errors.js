'use strict';

/**
 * Fehlerklassen und Klassifizierung für Jobs und REST-Aufrufe.
 *
 * Grundregel:
 *  - Netzwerkfehler, Timeouts, HTTP 5xx und Rate-Limits → wiederholbar (mit Backoff).
 *  - Discord-4xx-Fehler (fehlende Rechte, unbekannter Kanal …) → nicht wiederholbar.
 */

class PermanentJobError extends Error {
    constructor(message, { cause, userMessage } = {}) {
        super(message, cause ? { cause } : undefined);
        this.name = 'PermanentJobError';
        this.permanent = true;
        if (userMessage) this.userMessage = userMessage;
    }
}

class RetryableJobError extends Error {
    constructor(message, { cause, retryAfterMs } = {}) {
        super(message, cause ? { cause } : undefined);
        this.name = 'RetryableJobError';
        this.retryable = true;
        if (retryAfterMs !== undefined) this.retryAfterMs = retryAfterMs;
    }
}

/**
 * Job soll später erneut laufen, ohne dass dies als Fehlversuch zählt
 * (z. B. Discord-Umbenennungslimit: 2 Änderungen pro 10 Minuten).
 */
class DeferJobError extends Error {
    constructor(message, delayMs) {
        super(message);
        this.name = 'DeferJobError';
        this.defer = true;
        this.delayMs = Math.max(0, delayMs || 0);
    }
}

class StoreUnavailableError extends Error {
    constructor(message, cause) {
        super(message, cause ? { cause } : undefined);
        this.name = 'StoreUnavailableError';
        this.retryable = true;
    }
}

const NETWORK_CODES = new Set(['ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'EAI_AGAIN', 'EPIPE', 'ENOTFOUND', 'UND_ERR_SOCKET', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT']);

/** Discord-JSON-Fehlercodes, die einen erneuten Versuch nie sinnvoll machen. */
const PERMANENT_DISCORD_CODES = new Set([
    10003, // Unknown Channel
    10004, // Unknown Guild
    10008, // Unknown Message
    10011, // Unknown Role
    10013, // Unknown User
    10015, // Unknown Webhook
    10062, // Unknown Interaction
    30013, // Max number of guild channels reached
    40060, // Interaction has already been acknowledged
    50001, // Missing Access
    50013, // Missing Permissions
    50035, // Invalid Form Body
]);

function getStatus(error) {
    return error?.status ?? error?.httpStatus ?? null;
}

function isRateLimitError(error) {
    return error?.name === 'RateLimitError' || error?.constructor?.name === 'RateLimitError' || getStatus(error) === 429;
}

/**
 * @returns {{ retryable: boolean, reason: string, retryAfterMs?: number }}
 */
function classifyError(error) {
    if (!error) return { retryable: false, reason: 'unknown' };
    if (error.defer) return { retryable: true, reason: 'deferred', retryAfterMs: error.delayMs };
    if (error.permanent) return { retryable: false, reason: 'permanent' };
    if (error.retryable) return { retryable: true, reason: error.name || 'retryable', retryAfterMs: error.retryAfterMs };
    if (isRateLimitError(error)) {
        const retryAfterMs = Number(error.retryAfter ?? error.timeToReset ?? 0) || undefined;
        return { retryable: true, reason: 'rate_limited', retryAfterMs };
    }
    if (error.name === 'AbortError' || error.name === 'TimeoutError') return { retryable: true, reason: 'timeout' };
    if (NETWORK_CODES.has(error.code) || NETWORK_CODES.has(error.cause?.code)) return { retryable: true, reason: 'network' };
    const status = getStatus(error);
    if (status && status >= 500) return { retryable: true, reason: `http_${status}` };
    if (typeof error.code === 'number' && PERMANENT_DISCORD_CODES.has(error.code)) {
        return { retryable: false, reason: `discord_${error.code}` };
    }
    if (status && status >= 400 && status < 500) return { retryable: false, reason: `http_${status}` };
    // Unbekannte Programmfehler: nicht endlos wiederholen.
    return { retryable: false, reason: error.name || 'error' };
}

module.exports = {
    PermanentJobError,
    RetryableJobError,
    DeferJobError,
    StoreUnavailableError,
    classifyError,
    isRateLimitError,
    PERMANENT_DISCORD_CODES,
};
