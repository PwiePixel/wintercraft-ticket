'use strict';

/**
 * Prüfung der Discord-Request-Signaturen (Ed25519) für HTTP-Interactions.
 *
 * Discord signiert jede Anfrage: Signatur = Ed25519(timestamp + rawBody) mit dem
 * privaten Schlüssel der Anwendung; geprüft wird mit dem öffentlichen Schlüssel
 * aus dem Developer Portal (DISCORD_PUBLIC_KEY). Implementierung ausschließlich
 * mit node:crypto – keine zusätzliche Abhängigkeit.
 *
 * Zusätzlich (Replay-Schutz): Der signierte Zeitstempel darf nicht zu alt oder
 * zu weit in der Zukunft liegen. Zusammen mit der Interaction-ID-Deduplizierung
 * kann eine mitgeschnittene Anfrage nicht erneut ausgeführt werden.
 */

const crypto = require('node:crypto');

const SIGNATURE_PATTERN = /^[0-9a-fA-F]{128}$/;
const TIMESTAMP_PATTERN = /^\d{1,13}$/;

function createPublicKey(publicKeyHex) {
    if (!/^[0-9a-fA-F]{64}$/.test(publicKeyHex || '')) {
        throw new Error('Ungültiger Ed25519-Public-Key (64 Hex-Zeichen erwartet).');
    }
    return crypto.createPublicKey({
        key: { kty: 'OKP', crv: 'Ed25519', x: Buffer.from(publicKeyHex, 'hex').toString('base64url') },
        format: 'jwk',
    });
}

/**
 * @param {string} publicKeyHex
 * @param {{ maxAgeSeconds?: number, now?: () => number }} [options]
 */
function createVerifier(publicKeyHex, { maxAgeSeconds = 300, now = () => Date.now() } = {}) {
    const key = createPublicKey(publicKeyHex);

    /**
     * @returns {{ ok: true } | { ok: false, reason: 'missing_headers'|'malformed'|'bad_signature'|'stale_timestamp' }}
     */
    return function verify(signatureHex, timestamp, rawBody) {
        if (!signatureHex || !timestamp || !rawBody) return { ok: false, reason: 'missing_headers' };
        if (!SIGNATURE_PATTERN.test(signatureHex) || !TIMESTAMP_PATTERN.test(timestamp)) {
            return { ok: false, reason: 'malformed' };
        }
        const body = Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(String(rawBody), 'utf8');
        let valid = false;
        try {
            valid = crypto.verify(null, Buffer.concat([Buffer.from(timestamp, 'utf8'), body]), key, Buffer.from(signatureHex, 'hex'));
        } catch {
            valid = false;
        }
        if (!valid) return { ok: false, reason: 'bad_signature' };

        // Zeitstempelprüfung erst NACH der Signaturprüfung (der Zeitstempel ist mitsigniert).
        const ageSeconds = Math.abs(now() / 1000 - Number(timestamp));
        if (ageSeconds > maxAgeSeconds) return { ok: false, reason: 'stale_timestamp' };
        return { ok: true };
    };
}

module.exports = { createVerifier, createPublicKey };
