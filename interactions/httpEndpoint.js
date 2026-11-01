'use strict';

/**
 * HTTPS-Interactions-Endpoint (POST /interactions).
 *
 * Ablauf je Anfrage:
 *  1. Rohen Body lesen (Größenlimit), Header X-Signature-Ed25519 und
 *     X-Signature-Timestamp prüfen → ungültig: HTTP 401 (verlangt Discord bei
 *     der Validierung der Endpoint-URL im Developer Portal).
 *  2. Zeitstempel-Fenster prüfen (Replay-Schutz).
 *  3. PING (Typ 1) → PONG ({"type":1}).
 *  4. Alle anderen Typen → InteractionRuntime (Dedupe, Handler, Erstantwort
 *     im HTTP-Body, Auto-Defer vor Ablauf der 3-Sekunden-Frist).
 *
 * Signaturen, Tokens und Inhalte werden niemals geloggt.
 */

const express = require('express');
const { createVerifier } = require('./verify');
const { moduleLogger } = require('../core/logger');
const { registry } = require('../core/metrics');

const log = moduleLogger('interactions-http');

const requests = registry.counter('interactions_http_requests_total', 'HTTP-Anfragen am Interactions-Endpoint nach Ergebnis');

function buildInteractionsRouter({ runtime, publicKey, path = '/interactions', maxAgeSeconds = 300, bodyLimit = '1mb' }) {
    const router = express.Router();
    const verify = createVerifier(publicKey, { maxAgeSeconds });

    router.post(path, express.raw({ type: () => true, limit: bodyLimit }), async (req, res) => {
        const signature = req.get('X-Signature-Ed25519');
        const timestamp = req.get('X-Signature-Timestamp');
        const rawBody = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);

        const check = verify(signature, timestamp, rawBody);
        if (!check.ok) {
            requests.inc({ result: check.reason });
            if (check.reason === 'stale_timestamp') {
                log.warn('Interaction mit veraltetem Zeitstempel abgewiesen (Replay-Schutz) – Serverzeit per NTP prüfen');
            }
            res.status(401).type('text/plain').send('invalid request signature');
            return;
        }

        let payload;
        try {
            payload = JSON.parse(rawBody.toString('utf8'));
        } catch {
            requests.inc({ result: 'invalid_json' });
            res.status(400).type('text/plain').send('invalid json');
            return;
        }

        if (payload?.type === 1) {
            requests.inc({ result: 'ping' });
            res.status(200).json({ type: 1 });
            return;
        }
        if (typeof payload?.id !== 'string' || typeof payload?.token !== 'string') {
            requests.inc({ result: 'invalid_payload' });
            res.status(400).type('text/plain').send('invalid payload');
            return;
        }

        let responded = false;
        const respond = (status, body) => new Promise((resolve) => {
            if (responded || res.headersSent) {
                resolve();
                return;
            }
            responded = true;
            res.once('finish', resolve);
            res.once('close', resolve);
            res.status(status).type('application/json').send(JSON.stringify(body));
        });

        requests.inc({ result: 'accepted' });
        try {
            await runtime.handleHttp(payload, respond);
        } catch (error) {
            log.error('Fehler bei der Verarbeitung einer HTTP-Interaction', { err: error });
            if (!responded) {
                await respond(200, {
                    type: 4,
                    data: { embeds: [{ description: '❌ Es gab einen Fehler bei der Verarbeitung. Bitte versuche es erneut.', color: 0xed4245 }], flags: 64 },
                });
            }
        }
    });

    return router;
}

module.exports = { buildInteractionsRouter };
