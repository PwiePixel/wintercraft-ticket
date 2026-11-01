'use strict';

/**
 * Redis-/BullMQ-Treiber für die Job-Queue (optional, aktiv mit QUEUE_DRIVER=redis + REDIS_URL).
 *
 * Gleiche Schnittstelle wie LocalQueue (register/enqueue/waitFor/start/stop/stats).
 *  - Ein BullMQ-Queue/Worker-Paar pro Job-Typ → Parallelität pro Typ.
 *  - Deduplizierung über BullMQ-jobId (aus dem Job-Schlüssel abgeleitet).
 *  - Retries mit exponentiellem Backoff (BullMQ), nicht wiederholbare Fehler
 *    werden als UnrecoverableError markiert, zeitversetzte Neuplanung über
 *    moveToDelayed + DelayedError (offizielles BullMQ-Muster).
 *  - Geordnete Verarbeitung pro groupKey über einen Redis-Lock (SET NX PX).
 *  - Abgestürzte aktive Jobs werden vom Stalled-Checker wieder eingereiht.
 *  - Der gemeinsame Redis-Client steht auch der Interaction-Deduplizierung
 *    zur Verfügung (getRedis()).
 */

const crypto = require('node:crypto');
const { classifyError } = require('../core/errors');
const { TimeoutError } = require('../core/async');
const { moduleLogger } = require('../core/logger');
const { registry: defaultRegistry } = require('../core/metrics');

const log = moduleLogger('queue-redis');

function loadBullmq() {
    try {
        return { bullmq: require('bullmq'), IORedis: require('ioredis') };
    } catch (error) {
        const wrapped = new Error('QUEUE_DRIVER=redis erfordert die optionalen Pakete "bullmq" und "ioredis" (npm install).', { cause: error });
        wrapped.code = 'QUEUE_DEPENDENCY_MISSING';
        throw wrapped;
    }
}

/** BullMQ-Job-IDs dürfen keine ":" enthalten und keine reinen Zahlen sein. */
function toJobId(key) {
    if (!key) return undefined;
    const safe = String(key).replace(/[^A-Za-z0-9_.-]/g, '_');
    if (safe.length > 120) return `k_${crypto.createHash('sha256').update(String(key)).digest('hex').slice(0, 40)}`;
    return `k_${safe}`;
}

const LOCK_RELEASE_SCRIPT = `if redis.call("get", KEYS[1]) == ARGV[1] then return redis.call("del", KEYS[1]) else return 0 end`;

class RedisQueue {
    constructor({ url, prefix = 'wintercraft', concurrency = 4, registry = defaultRegistry, lockTtlMs = 5 * 60 * 1000 }) {
        this.driver = 'redis';
        this.url = url;
        this.prefix = prefix;
        this.concurrency = concurrency;
        this.lockTtlMs = lockTtlMs;
        this.defs = new Map();
        this.queues = new Map();
        this.workers = new Map();
        this.waiters = new Map();
        this.redis = null;
        this.started = false;
        this.lastCounts = {};

        this.m = {
            enqueued: registry.counter('queue_jobs_enqueued_total', 'Eingereihte Jobs nach Typ'),
            deduped: registry.counter('queue_jobs_deduplicated_total', 'Wegen gleichem Schlüssel nicht erneut eingereihte Jobs nach Typ'),
            completed: registry.counter('queue_jobs_completed_total', 'Erfolgreich abgeschlossene Jobs nach Typ'),
            failed: registry.counter('queue_jobs_failed_total', 'Endgültig fehlgeschlagene Jobs (Dead-Letter) nach Typ'),
            retried: registry.counter('queue_jobs_retried_total', 'Erneut eingeplante Jobs nach Typ und Grund'),
            deferred: registry.counter('queue_jobs_deferred_total', 'Zeitversetzt neu eingeplante Jobs (z. B. Umbenennungslimit) nach Typ'),
            timeouts: registry.counter('queue_job_timeouts_total', 'Jobs, die ihr Zeitlimit überschritten haben (Abbruch angefordert) nach Typ'),
            waitMs: registry.histogram('queue_job_wait_ms', 'Wartezeit vom Fälligwerden bis zum Start in ms (Queue-Latenz)', [1, 5, 10, 50, 100, 250, 500, 1000, 5000, 15000, 60000]),
            runMs: registry.histogram('queue_job_duration_ms', 'Laufzeit der Jobs in ms', [5, 25, 50, 100, 250, 500, 1000, 2500, 5000, 15000, 60000]),
            length: registry.gauge('queue_length', 'Wartende Jobs (fällig) nach Typ'),
            delayed: registry.gauge('queue_delayed', 'Wartende Jobs mit späterem Ausführungszeitpunkt nach Typ'),
            activeGauge: registry.gauge('queue_active', 'Aktuell laufende Jobs nach Typ'),
            failedGauge: registry.gauge('queue_failed_current', 'Aktuell im Dead-Letter befindliche Jobs nach Typ'),
            redisUp: registry.gauge('queue_redis_connected', '1 = Verbindung zu Redis besteht'),
        };
    }

    register(type, handler, options = {}) {
        this.defs.set(type, {
            concurrency: 1,
            maxAttempts: 5,
            backoff: { baseMs: 1000, maxMs: 60_000 },
            timeoutMs: 120_000,
            ...options,
            handler,
        });
    }

    connectionOptions() {
        return { maxRetriesPerRequest: null, enableReadyCheck: true, lazyConnect: false };
    }

    async connect() {
        if (this.redis) return this.redis;
        const { IORedis } = loadBullmq();
        this.redis = new IORedis(this.url, this.connectionOptions());
        this.redis.on('ready', () => {
            this.m.redisUp.set(1);
            log.info('Redis verbunden');
        });
        this.redis.on('end', () => this.m.redisUp.set(0));
        this.redis.on('error', (error) => {
            this.m.redisUp.set(0);
            log.warn('Redis-Verbindungsfehler', { err: error });
        });
        await this.redis.ping();
        return this.redis;
    }

    queueName(type) {
        return `${this.prefix}-${type.replace(/[^A-Za-z0-9_-]/g, '-')}`;
    }

    getQueue(type) {
        if (!this.queues.has(type)) {
            const { bullmq } = loadBullmq();
            this.queues.set(type, new bullmq.Queue(this.queueName(type), { connection: this.redis, prefix: this.prefix }));
        }
        return this.queues.get(type);
    }

    waiterFor(id) {
        let waiter = this.waiters.get(id);
        if (!waiter) {
            waiter = {};
            waiter.promise = new Promise((resolve, reject) => {
                waiter.resolve = resolve;
                waiter.reject = reject;
            });
            waiter.promise.catch(() => {});
            this.waiters.set(id, waiter);
        }
        return waiter;
    }

    waitFor(id) {
        return this.waiterFor(id).promise;
    }

    async enqueue(type, payload = {}, options = {}) {
        await this.connect();
        const { key = null, groupKey = null, delayMs = 0, maxAttempts, replacePayload = false, rerunIfRunning = false } = options;
        const def = this.defs.get(type) || {};
        const queue = this.getQueue(type);
        const jobId = toJobId(key);

        if (jobId) {
            const existing = await queue.getJob(jobId);
            if (existing) {
                const state = await existing.getState();
                if (['waiting', 'delayed', 'active', 'prioritized', 'waiting-children'].includes(state)) {
                    const data = { ...existing.data };
                    if (replacePayload) data.payload = { ...existing.data.payload, ...payload };
                    if (rerunIfRunning && state === 'active') data.rerun = true;
                    if (replacePayload || data.rerun) await existing.updateData(data);
                    this.m.deduped.inc({ type });
                    return { id: existing.id, deduped: true, done: this.waiterFor(existing.id).promise };
                }
                // Abgeschlossener/fehlgeschlagener Job mit gleichem Schlüssel → Platz für neuen Job schaffen.
                await existing.remove().catch(() => {});
            }
        }

        const job = await queue.add(type, { payload, groupKey, enqueuedAt: Date.now(), runAt: Date.now() + Math.max(0, delayMs) }, {
            jobId,
            delay: Math.max(0, delayMs),
            attempts: maxAttempts || def.maxAttempts || 5,
            backoff: { type: 'exponential', delay: def.backoff?.baseMs || 1000 },
            removeOnComplete: { age: 3600, count: 1000 },
            removeOnFail: { age: 7 * 24 * 3600 },
        });
        this.m.enqueued.inc({ type });
        return { id: job.id, deduped: false, done: this.waiterFor(job.id).promise };
    }

    async acquireGroupLock(groupKey, token) {
        const lockKey = `${this.prefix}:grouplock:${groupKey}`;
        const ok = await this.redis.set(lockKey, token, 'PX', this.lockTtlMs, 'NX');
        return ok === 'OK' ? lockKey : null;
    }

    async releaseGroupLock(lockKey, token) {
        await this.redis.eval(LOCK_RELEASE_SCRIPT, 1, lockKey, token).catch(() => {});
    }

    async start() {
        if (this.started) return;
        await this.connect();
        const { bullmq } = loadBullmq();
        for (const [type, def] of this.defs) {
            this.getQueue(type);
            const worker = new bullmq.Worker(this.queueName(type), (job, token) => this.process(type, def, job, token, bullmq), {
                connection: this.redis,
                prefix: this.prefix,
                concurrency: Number.isFinite(def.concurrency) ? def.concurrency : this.concurrency,
                maxStalledCount: 3,
                lockDuration: 60_000,
            });
            worker.on('error', (error) => log.warn('BullMQ-Worker-Fehler', { type, err: error }));
            worker.on('failed', (job, error) => {
                if (!job) return;
                const exhausted = job.attemptsMade >= (job.opts.attempts || 1) || error?.name === 'UnrecoverableError';
                if (error?.name === 'DelayedError') return;
                if (exhausted) {
                    this.m.failed.inc({ type });
                    log.error('Job endgültig fehlgeschlagen (Dead-Letter)', { jobId: job.id, type, attempts: job.attemptsMade, err: error });
                    const waiter = this.waiters.get(job.id);
                    if (waiter) {
                        waiter.reject(error);
                        this.waiters.delete(job.id);
                    }
                    if (typeof def.onFailed === 'function') {
                        Promise.resolve().then(() => def.onFailed(job.data.payload, error, { jobId: job.id, attempts: job.attemptsMade }))
                            .catch(hookError => log.error('onFailed-Handler fehlgeschlagen', { jobId: job.id, err: hookError }));
                    }
                } else {
                    this.m.retried.inc({ type, reason: classifyError(error).reason });
                    log.warn('Job fehlgeschlagen – BullMQ plant erneuten Versuch', { jobId: job.id, type, attempt: job.attemptsMade, err: error });
                }
            });
            worker.on('completed', (job, result) => {
                this.m.completed.inc({ type });
                const waiter = this.waiters.get(job.id);
                if (waiter) {
                    waiter.resolve(result);
                    this.waiters.delete(job.id);
                }
            });
            this.workers.set(type, worker);
        }
        this.started = true;
        this.gaugeTimer = setInterval(() => void this.refreshCounts(), 15_000);
        this.gaugeTimer.unref();
        log.info('Redis-Job-Queue (BullMQ) gestartet', { types: [...this.defs.keys()] });
    }

    async process(type, def, job, token, bullmq) {
        const started = Date.now();
        this.m.waitMs.observe({ type }, Math.max(0, started - (job.data.runAt || job.timestamp)));
        const { groupKey, payload } = job.data;
        let lockKey = null;
        if (groupKey) {
            lockKey = await this.acquireGroupLock(groupKey, token);
            if (!lockKey) {
                await job.moveToDelayed(Date.now() + 250, token);
                throw new bullmq.DelayedError();
            }
        }
        // Weiches Zeitlimit (wie im lokalen Treiber): Abbruch anfordern, Ergebnis des Handlers abwarten.
        const controller = new AbortController();
        const timer = setTimeout(() => {
            controller.abort(new TimeoutError(`Job ${type} überschritt ${def.timeoutMs} ms`, def.timeoutMs));
            this.m.timeouts.inc({ type });
            log.warn('Job überschreitet sein Zeitlimit – Abbruch angefordert, Ergebnis wird abgewartet', { jobId: job.id, type, timeoutMs: def.timeoutMs });
        }, def.timeoutMs);
        // Bewusst nicht unref(): Ein laufender Job hält den Prozess aktiv, bis er endet oder das Zeitlimit greift.
        const ctx = {
            jobId: job.id,
            attempt: job.attemptsMade + 1,
            maxAttempts: job.opts.attempts,
            signal: controller.signal,
            log: log.child({ jobId: job.id, jobType: type }),
            update: async (patch) => {
                job.data.payload = { ...job.data.payload, ...patch };
                await job.updateData(job.data);
            },
        };
        try {
            const result = await def.handler(payload, ctx);
            // Coalescing: kam während des Laufs eine weitere Anforderung, genau einmal nachlaufen.
            const latest = await this.getQueue(type).getJob(job.id);
            if (latest?.data?.rerun) {
                await latest.updateData({ ...latest.data, rerun: false });
                await job.moveToDelayed(Date.now() + 50, token);
                throw new bullmq.DelayedError();
            }
            return result;
        } catch (error) {
            if (error instanceof bullmq.DelayedError) throw error;
            const classification = classifyError(error);
            if (error?.defer) {
                this.m.deferred.inc({ type });
                await job.moveToDelayed(Date.now() + Math.max(50, error.delayMs || 0), token);
                throw new bullmq.DelayedError();
            }
            if (!classification.retryable) {
                throw new bullmq.UnrecoverableError(error?.message || 'Nicht wiederholbarer Fehler');
            }
            const defers = Number(job.data.defers || 0);
            if (classification.reason === 'rate_limited' && classification.retryAfterMs && defers < 20) {
                // Rate-Limit mit bekannter Wartezeit: exakt so lange warten (kein Fehlversuch).
                this.m.deferred.inc({ type });
                await job.updateData({ ...job.data, defers: defers + 1, runAt: Date.now() + classification.retryAfterMs });
                await job.moveToDelayed(Date.now() + classification.retryAfterMs, token);
                throw new bullmq.DelayedError();
            }
            throw error;
        } finally {
            clearTimeout(timer);
            this.m.runMs.observe({ type }, Date.now() - started);
            if (lockKey) await this.releaseGroupLock(lockKey, token);
        }
    }

    async refreshCounts() {
        try {
            for (const [type, queue] of this.queues) {
                const counts = await queue.getJobCounts('waiting', 'active', 'delayed', 'failed', 'completed', 'prioritized');
                this.lastCounts[type] = counts;
                this.m.length.set({ type }, (counts.waiting || 0) + (counts.prioritized || 0));
                this.m.delayed.set({ type }, counts.delayed || 0);
                this.m.activeGauge.set({ type }, counts.active || 0);
                this.m.failedGauge.set({ type }, counts.failed || 0);
            }
        } catch (error) {
            log.debug('Queue-Zähler konnten nicht gelesen werden', { err: error });
        }
    }

    stats() {
        const byType = {};
        let queued = 0;
        let delayed = 0;
        let failed = 0;
        let active = 0;
        for (const [type, c] of Object.entries(this.lastCounts)) {
            byType[type] = { queued: (c.waiting || 0) + (c.prioritized || 0), delayed: c.delayed || 0, running: c.active || 0, completed: c.completed || 0, failed: c.failed || 0 };
            queued += byType[type].queued;
            delayed += byType[type].delayed;
            failed += byType[type].failed;
            active += byType[type].running;
        }
        return { driver: this.driver, active, queued, delayed, failed, byType };
    }

    async getJob(id, type) {
        const queues = type ? [this.getQueue(type)] : [...this.queues.values()];
        for (const queue of queues) {
            const job = await queue.getJob(id);
            if (job) return job;
        }
        return null;
    }

    getRedis() {
        return this.redis;
    }

    async stop({ timeoutMs = 10_000 } = {}) {
        clearInterval(this.gaugeTimer);
        const closing = [...this.workers.values()].map(w => w.close());
        await Promise.race([Promise.allSettled(closing), new Promise(resolve => setTimeout(resolve, timeoutMs).unref())]);
        await Promise.allSettled([...this.queues.values()].map(q => q.close()));
        if (this.redis) await this.redis.quit().catch(() => {});
        this.started = false;
        log.info('Redis-Job-Queue angehalten');
    }
}

module.exports = { RedisQueue, toJobId };
