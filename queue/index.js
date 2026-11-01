'use strict';

/**
 * Queue-Fabrik: wählt den Treiber anhand der Konfiguration.
 *
 *   QUEUE_DRIVER=local (Standard)  → persistente In-Prozess-Queue in db.json
 *   QUEUE_DRIVER=redis + REDIS_URL → BullMQ auf Redis
 *
 * Beide Treiber bieten dieselbe Schnittstelle, die Job-Handler sind identisch.
 */

const { LocalQueue } = require('./localQueue');
const { jobStore } = require('../utils/store');

function createQueue(config) {
    if (config.queue.driver === 'redis') {
        const { RedisQueue } = require('./redisQueue');
        return new RedisQueue({
            url: config.queue.redisUrl,
            prefix: config.queue.prefix,
            concurrency: config.queue.concurrency,
        });
    }
    return new LocalQueue({ jobStore, concurrency: config.queue.concurrency });
}

module.exports = { createQueue };
