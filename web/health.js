'use strict';

/**
 * Health-, Status- und Metrik-Endpunkte.
 *
 *   GET /healthz  Liveness (Prozess antwortet) – öffentlich, ohne Details
 *   GET /readyz   Readiness (Gateway verbunden + Datenbank beschreibbar) – öffentlich, minimal
 *   GET /metrics  Prometheus-Format              – geschützt
 *   GET /status   Ausführlicher JSON-Status      – geschützt
 *
 * Schutz: Mit METRICS_TOKEN ist ein "Authorization: Bearer <token>"-Header nötig.
 * Ohne Token sind die geschützten Endpunkte nur lokal erreichbar (Loopback-
 * Socket UND keine X-Forwarded-For-Kette → kein Zugriff über den Reverse-Proxy).
 */

const crypto = require('node:crypto');
const express = require('express');
const { registry } = require('../core/metrics');

function safeEqual(a, b) {
    const left = Buffer.from(String(a));
    const right = Buffer.from(String(b));
    return left.length === right.length && crypto.timingSafeEqual(left, right);
}

function isLoopback(address) {
    return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1';
}

function buildProtect(metricsToken) {
    return (req, res, next) => {
        if (metricsToken) {
            const header = req.get('authorization') || '';
            const token = header.startsWith('Bearer ') ? header.slice(7) : '';
            if (token && safeEqual(token, metricsToken)) return next();
            return res.status(401).type('text/plain').send('unauthorized');
        }
        if (isLoopback(req.socket?.remoteAddress) && !req.get('x-forwarded-for')) return next();
        return res.status(403).type('text/plain').send('forbidden');
    };
}

/**
 * @param {{ getStatus: () => object, isReady: () => { ready: boolean, checks: object }, metricsToken?: string }} options
 */
function buildHealthRouter({ getStatus, isReady, metricsToken = '' }) {
    const router = express.Router();
    const protect = buildProtect(metricsToken);

    router.get('/healthz', (req, res) => {
        res.set('Cache-Control', 'no-store').json({ status: 'ok', uptimeSeconds: Math.round(process.uptime()) });
    });

    router.get('/readyz', (req, res) => {
        const { ready, checks } = isReady();
        res.set('Cache-Control', 'no-store').status(ready ? 200 : 503).json({ status: ready ? 'ready' : 'not_ready', checks });
    });

    router.get('/metrics', protect, (req, res) => {
        res.set('Cache-Control', 'no-store').type('text/plain; version=0.0.4; charset=utf-8').send(registry.toPrometheus());
    });

    router.get('/status', protect, (req, res) => {
        res.set('Cache-Control', 'no-store').json(getStatus());
    });

    return router;
}

module.exports = { buildHealthRouter, buildProtect };
