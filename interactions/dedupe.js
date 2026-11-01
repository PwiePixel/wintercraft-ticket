'use strict';

/**
 * Deduplizierung von Interactions über ihre ID.
 *
 * Eine Interaction darf genau einmal verarbeitet werden – egal ob sie über
 * das Gateway oder per HTTP eintrifft, ob Discord sie beim Session-Resume
 * erneut zustellt oder ob jemand eine signierte Anfrage erneut abspielt.
 *
 *  - Ohne Redis: In-Memory-Cache mit TTL (Standard 15 Minuten = Gültigkeit
 *    eines Interaction-Tokens).
 *  - Mit Redis (QUEUE_DRIVER=redis): zusätzlich SET NX PX in Redis – damit
 *    funktioniert die Deduplizierung auch über mehrere Prozesse hinweg.
 */

const { TtlCache, withTimeout } = require('../core/async');
const { moduleLogger } = require('../core/logger');

const log = moduleLogger('interactions');

/**
 * Obergrenze für die Redis-Abfrage. Die 3-Sekunden-Frist der Interaction läuft
 * bereits – ein hängendes Redis darf die Erstantwort nicht blockieren.
 */
const DEFAULT_REDIS_TIMEOUT_MS = 300;

function createDeduper({ ttlMs = 15 * 60 * 1000, redis = null, prefix = 'wintercraft', redisTimeoutMs = DEFAULT_REDIS_TIMEOUT_MS } = {}) {
    let lastWarnAt = 0;
    const local = new TtlCache({ ttlMs, maxSize: 50_000 });
    const pruneTimer = setInterval(() => local.prune(), 60_000);
    pruneTimer.unref();

    /**
     * Beansprucht eine Interaction-ID.
     * @returns {Promise<boolean>} true = erstmalig (verarbeiten), false = Duplikat
     */
    async function claim(id) {
        if (!id) return true;
        if (local.has(id)) return false;
        local.set(id, Date.now());
        if (redis) {
            try {
                const result = await withTimeout(
                    redis.set(`${prefix}:interaction:${id}`, '1', 'PX', ttlMs, 'NX'),
                    redisTimeoutMs,
                    'Redis antwortet nicht rechtzeitig',
                );
                if (result !== 'OK') return false;
            } catch (error) {
                // Redis nicht erreichbar oder zu langsam: lokale Deduplizierung genügt im Einzelprozess.
                if (Date.now() - lastWarnAt > 60_000) {
                    lastWarnAt = Date.now();
                    log.warn('Interaction-Deduplizierung über Redis fehlgeschlagen – nutze lokalen Cache', { err: error, timeoutMs: redisTimeoutMs });
                }
            }
        }
        return true;
    }

    return {
        claim,
        size: () => local.size,
        setRedis(client) {
            redis = client;
        },
        stop() {
            clearInterval(pruneTimer);
        },
    };
}

module.exports = { createDeduper };
