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

const { TtlCache } = require('../core/async');
const { moduleLogger } = require('../core/logger');

const log = moduleLogger('interactions');

function createDeduper({ ttlMs = 15 * 60 * 1000, redis = null, prefix = 'wintercraft' } = {}) {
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
                const result = await redis.set(`${prefix}:interaction:${id}`, '1', 'PX', ttlMs, 'NX');
                if (result !== 'OK') return false;
            } catch (error) {
                // Redis nicht erreichbar: lokale Deduplizierung genügt im Einzelprozess.
                log.warn('Interaction-Deduplizierung über Redis fehlgeschlagen – nutze lokalen Cache', { err: error });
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
