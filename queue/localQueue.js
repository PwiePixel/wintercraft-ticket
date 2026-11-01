'use strict';

/**
 * Persistente In-Prozess-Job-Queue (Standard-Treiber, ohne zusätzliche Infrastruktur).
 *
 * Garantien:
 *  - Persistenz: Jobs liegen in db.json (Collection "jobs"). Nach einem Neustart
 *    werden unterbrochene Jobs ("running") automatisch wieder aufgenommen.
 *  - Deduplizierung: Jobs mit gleichem Schlüssel (key) existieren nur einmal,
 *    solange sie wartend oder aktiv sind.
 *  - Retry mit exponentiellem Backoff + Jitter für wiederholbare Fehler
 *    (Netzwerk, 5xx, Rate-Limits, DB kurzzeitig nicht erreichbar).
 *  - Dead-Letter: dauerhaft fehlgeschlagene Jobs bleiben 7 Tage als "failed"
 *    sichtbar (Monitoring, /status).
 *  - Kontrollierte Parallelität: global und pro Job-Typ.
 *  - Geordnete Verarbeitung: Jobs mit gleicher groupKey laufen strikt
 *    nacheinander in Einreihungsreihenfolge (FIFO).
 *  - Zeitüberschreitung blockiert die Gruppe weiter, bis der Handler wirklich
 *    beendet ist – ein Retry läuft nie parallel zu einem hängenden Versuch.
 */

const crypto = require('node:crypto');
const { classifyError } = require('../core/errors');
const { TimeoutError } = require('../core/async');
const { moduleLogger } = require('../core/logger');
const { registry: defaultRegistry } = require('../core/metrics');

const log = moduleLogger('queue');

const DEFAULT_DEF = {
    concurrency: Infinity,
    maxAttempts: 5,
    backoff: { baseMs: 1000, maxMs: 60_000 },
    timeoutMs: 120_000,
    maxDefers: 100,
};

function newJobId() {
    return `${Date.now().toString(36)}-${crypto.randomBytes(5).toString('hex')}`;
}

function computeBackoff(attempt, { baseMs, maxMs }, retryAfterMs) {
    const exponential = Math.min(maxMs, baseMs * 2 ** Math.max(0, attempt - 1));
    const jittered = exponential * (0.8 + Math.random() * 0.4);
    return Math.max(Math.round(jittered), Math.round(retryAfterMs || 0));
}

function summarizeResult(result) {
    if (result === undefined || result === null) return null;
    try {
        const json = JSON.stringify(result);
        return json.length > 2000 ? { truncated: true } : JSON.parse(json);
    } catch {
        return null;
    }
}

class LocalQueue {
    /**
     * @param {{ jobStore: object, concurrency?: number, registry?: object, completedRetentionMs?: number, failedRetentionMs?: number }} options
     */
    constructor({ jobStore, concurrency = 4, registry = defaultRegistry, completedRetentionMs = 60 * 60 * 1000, failedRetentionMs = 7 * 24 * 60 * 60 * 1000 }) {
        this.driver = 'local';
        this.jobStore = jobStore;
        this.concurrency = concurrency;
        this.completedRetentionMs = completedRetentionMs;
        this.failedRetentionMs = failedRetentionMs;
        this.defs = new Map();
        this.waiters = new Map();
        this.keyIndex = new Map();
        this.activeGroups = new Set();
        this.active = 0;
        this.running = false;
        this.wakeTimer = null;
        this.pollTimer = null;
        this.cleanupTimer = null;
        this.inflight = new Set();
        this.unknownTypesLogged = new Set();
        // Monotone Sequenz für eine stabile FIFO-Reihenfolge (auch bei gleicher Millisekunde).
        this.seq = this.jobStore.all().reduce((max, job) => Math.max(max, job.seq || 0), 0);

        this.m = {
            enqueued: registry.counter('queue_jobs_enqueued_total', 'Eingereihte Jobs nach Typ'),
            deduped: registry.counter('queue_jobs_deduplicated_total', 'Wegen gleichem Schlüssel nicht erneut eingereihte Jobs nach Typ'),
            completed: registry.counter('queue_jobs_completed_total', 'Erfolgreich abgeschlossene Jobs nach Typ'),
            failed: registry.counter('queue_jobs_failed_total', 'Endgültig fehlgeschlagene Jobs (Dead-Letter) nach Typ'),
            retried: registry.counter('queue_jobs_retried_total', 'Erneut eingeplante Jobs nach Typ und Grund'),
            deferred: registry.counter('queue_jobs_deferred_total', 'Zeitversetzt neu eingeplante Jobs (z. B. Umbenennungslimit) nach Typ'),
            recovered: registry.counter('queue_jobs_recovered_total', 'Nach Neustart wieder aufgenommene Jobs'),
            timeouts: registry.counter('queue_job_timeouts_total', 'Jobs, die ihr Zeitlimit überschritten haben (Abbruch angefordert) nach Typ'),
            waitMs: registry.histogram('queue_job_wait_ms', 'Wartezeit vom Fälligwerden bis zum Start in ms (Queue-Latenz)', [1, 5, 10, 50, 100, 250, 500, 1000, 5000, 15000, 60000]),
            runMs: registry.histogram('queue_job_duration_ms', 'Laufzeit der Jobs in ms', [5, 25, 50, 100, 250, 500, 1000, 2500, 5000, 15000, 60000]),
            length: registry.gauge('queue_length', 'Wartende Jobs (fällig) nach Typ'),
            delayed: registry.gauge('queue_delayed', 'Wartende Jobs mit späterem Ausführungszeitpunkt nach Typ'),
            activeGauge: registry.gauge('queue_active', 'Aktuell laufende Jobs nach Typ'),
            failedGauge: registry.gauge('queue_failed_current', 'Aktuell im Dead-Letter befindliche Jobs nach Typ'),
        };
        registry.addCollector(() => this.updateGauges());
    }

    register(type, handler, options = {}) {
        this.defs.set(type, {
            ...DEFAULT_DEF,
            ...options,
            backoff: { ...DEFAULT_DEF.backoff, ...(options.backoff || {}) },
            handler,
            active: 0,
        });
    }

    rebuildIndex() {
        this.keyIndex.clear();
        for (const job of this.jobStore.all()) {
            if (job.key && (job.status === 'queued' || job.status === 'running')) this.keyIndex.set(job.key, job.id);
        }
    }

    waiterFor(id) {
        let waiter = this.waiters.get(id);
        if (!waiter) {
            waiter = {};
            waiter.promise = new Promise((resolve, reject) => {
                waiter.resolve = resolve;
                waiter.reject = reject;
            });
            // Unbeobachtete Ablehnungen sollen keine "unhandled rejection" erzeugen.
            waiter.promise.catch(() => {});
            this.waiters.set(id, waiter);
        }
        return waiter;
    }

    /** Wartet auf das Ergebnis eines Jobs (auch nach Neustart wiederaufgenommener Jobs). */
    waitFor(id) {
        const job = this.jobStore.get(id);
        if (job?.status === 'completed') return Promise.resolve(job.result);
        if (job?.status === 'failed') {
            const error = new Error(job.lastError?.message || 'Job fehlgeschlagen');
            error.permanent = true;
            return Promise.reject(error);
        }
        return this.waiterFor(id).promise;
    }

    /**
     * @returns {Promise<{ id: string, deduped: boolean, done: Promise<any> }>}
     */
    /**
     * @param {object} [options]
     * @param {string} [options.key] Dedupe-Schlüssel
     * @param {boolean} [options.rerunIfRunning] Coalescing: läuft der Job bereits, wird er nach Abschluss genau
     *   einmal erneut ausgeführt (für "letzter Stand gewinnt"-Jobs, damit keine Änderung verloren geht).
     */
    async enqueue(type, payload = {}, options = {}) {
        const { key = null, groupKey = null, delayMs = 0, maxAttempts, replacePayload = false, rerunIfRunning = false } = options;
        if (key) {
            const existingId = this.keyIndex.get(key);
            const existing = existingId ? this.jobStore.get(existingId) : null;
            if (existing && (existing.status === 'queued' || existing.status === 'running')) {
                if (replacePayload) {
                    existing.payload = { ...existing.payload, ...payload };
                }
                if (rerunIfRunning && existing.status === 'running') {
                    existing.rerun = true;
                }
                existing.updatedAt = Date.now();
                this.jobStore.put(existing);
                this.m.deduped.inc({ type });
                return { id: existing.id, deduped: true, done: this.waiterFor(existing.id).promise };
            }
        }

        const def = this.defs.get(type);
        const now = Date.now();
        const job = {
            id: newJobId(),
            seq: ++this.seq,
            type,
            key,
            groupKey,
            payload,
            status: 'queued',
            attempts: 0,
            defers: 0,
            maxAttempts: maxAttempts || def?.maxAttempts || DEFAULT_DEF.maxAttempts,
            runAt: now + Math.max(0, delayMs),
            createdAt: now,
            updatedAt: now,
            lastError: null,
        };
        this.jobStore.put(job);
        if (key) this.keyIndex.set(key, job.id);
        this.m.enqueued.inc({ type });
        const waiter = this.waiterFor(job.id);
        this.scheduleTick();
        return { id: job.id, deduped: false, done: waiter.promise };
    }

    start() {
        if (this.running) return;
        this.running = true;
        let recovered = 0;
        for (const job of this.jobStore.all()) {
            if (job.status === 'running') {
                job.status = 'queued';
                job.runAt = Date.now();
                job.updatedAt = Date.now();
                job.recoveredAt = Date.now();
                this.jobStore.put(job);
                recovered++;
            }
        }
        if (recovered) {
            this.m.recovered.inc(recovered);
            log.warn('Unterbrochene Jobs nach Neustart wieder aufgenommen', { count: recovered });
        }
        this.rebuildIndex();
        this.pollTimer = setInterval(() => this.tick(), 1000);
        this.pollTimer.unref();
        this.cleanupTimer = setInterval(() => this.cleanup(), 10 * 60 * 1000);
        this.cleanupTimer.unref();
        this.cleanup();
        log.info('Lokale Job-Queue gestartet', { concurrency: this.concurrency, pendingJobs: this.pendingCount() });
        this.tick();
    }

    pendingCount() {
        return this.jobStore.all().filter(j => j.status === 'queued').length;
    }

    scheduleTick() {
        if (!this.running) return;
        setImmediate(() => this.tick());
    }

    tick() {
        if (!this.running) return;
        if (this.wakeTimer) {
            clearTimeout(this.wakeTimer);
            this.wakeTimer = null;
        }
        const now = Date.now();
        const jobs = this.jobStore.all().sort((a, b) => (a.seq || 0) - (b.seq || 0) || a.createdAt - b.createdAt);
        const blockedGroups = new Set(this.activeGroups);
        for (const job of jobs) {
            if (job.status === 'running' && job.groupKey) blockedGroups.add(job.groupKey);
        }
        let nextWake = Infinity;

        for (const job of jobs) {
            if (job.status !== 'queued') continue;
            if (this.active >= this.concurrency) break;
            const groupBlocked = job.groupKey && blockedGroups.has(job.groupKey);
            if (job.groupKey) blockedGroups.add(job.groupKey); // FIFO: spätere Jobs derselben Gruppe warten
            if (groupBlocked) continue;
            if (job.runAt > now) {
                nextWake = Math.min(nextWake, job.runAt);
                continue;
            }
            const def = this.defs.get(job.type);
            if (!def) {
                if (!this.unknownTypesLogged.has(job.type)) {
                    this.unknownTypesLogged.add(job.type);
                    log.error('Kein Handler für Job-Typ registriert – Job bleibt wartend', { type: job.type, jobId: job.id });
                }
                continue;
            }
            if (def.active >= def.concurrency) continue;
            this.execute(job, def);
        }

        if (nextWake !== Infinity) {
            // Bewusst NICHT unref(): ausstehende Arbeit hält den Prozess am Leben;
            // stop() räumt den Timer beim Herunterfahren auf.
            this.wakeTimer = setTimeout(() => this.tick(), Math.max(5, nextWake - Date.now()));
        }
    }

    execute(job, def) {
        const now = Date.now();
        job.status = 'running';
        job.attempts += 1;
        job.startedAt = now;
        if (!job.firstStartedAt) job.firstStartedAt = now;
        job.updatedAt = now;
        this.jobStore.put(job);
        this.active++;
        def.active++;
        if (job.groupKey) this.activeGroups.add(job.groupKey);
        this.m.waitMs.observe({ type: job.type }, Math.max(0, now - job.runAt));

        const controller = new AbortController();
        const ctx = {
            jobId: job.id,
            attempt: job.attempts,
            maxAttempts: job.maxAttempts,
            signal: controller.signal,
            log: log.child({ jobId: job.id, jobType: job.type }),
            update: async (patch) => {
                job.payload = { ...job.payload, ...patch };
                job.updatedAt = Date.now();
                this.jobStore.put(job);
            },
        };

        // Weiches Zeitlimit: Nach timeoutMs wird der Abbruch über ctx.signal angefordert und
        // protokolliert. Über Erfolg/Retry/Dead-Letter wird aber erst entschieden, wenn der
        // Handler WIRKLICH beendet ist – sonst liefen Wiederholung bzw. onFailed parallel zu
        // einem noch arbeitenden Handler (z. B. Fehlermeldung, während der Kanal doch entsteht).
        let timedOut = null;
        const timer = setTimeout(() => {
            timedOut = new TimeoutError(`Job ${job.type} überschritt ${def.timeoutMs} ms`, def.timeoutMs);
            controller.abort(timedOut);
            this.m.timeouts.inc({ type: job.type });
            log.warn('Job überschreitet sein Zeitlimit – Abbruch angefordert, Ergebnis wird abgewartet', {
                jobId: job.id, type: job.type, timeoutMs: def.timeoutMs,
            });
        }, def.timeoutMs);
        // Bewusst nicht unref(): Ein laufender Job hält den Prozess aktiv, bis er endet oder das Zeitlimit greift.

        const handlerPromise = Promise.resolve().then(() => def.handler(job.payload, ctx));
        const run = handlerPromise.then(
            (result) => {
                clearTimeout(timer);
                if (timedOut) log.warn('Job nach Zeitüberschreitung doch erfolgreich beendet', { jobId: job.id, type: job.type });
                return this.onSuccess(job, result, now);
            },
            (error) => {
                clearTimeout(timer);
                // Bricht der Handler wegen des Abbruchsignals ab, zählt das als Zeitüberschreitung.
                const effective = timedOut && (error === timedOut || error?.name === 'AbortError') ? timedOut : error;
                return this.onError(job, def, effective, now);
            },
        ).catch(error => log.error('Job-Abschluss fehlgeschlagen', { jobId: job.id, err: error }));
        this.inflight.add(run);

        run.finally(() => {
            this.inflight.delete(run);
            this.active--;
            def.active--;
            if (job.groupKey) this.activeGroups.delete(job.groupKey);
            this.scheduleTick();
        });
    }

    onSuccess(job, result, startedAt) {
        if (job.rerun) {
            // Während des Laufs kam eine weitere Anforderung (Coalescing) → genau einmal nachlaufen.
            job.rerun = false;
            job.status = 'queued';
            job.runAt = Date.now();
            job.updatedAt = job.runAt;
            this.jobStore.put(job);
            this.m.runMs.observe({ type: job.type }, Date.now() - startedAt);
            return;
        }
        job.status = 'completed';
        job.finishedAt = Date.now();
        job.updatedAt = job.finishedAt;
        job.result = summarizeResult(result);
        job.lastError = null;
        this.jobStore.put(job);
        if (job.key && this.keyIndex.get(job.key) === job.id) this.keyIndex.delete(job.key);
        this.m.completed.inc({ type: job.type });
        this.m.runMs.observe({ type: job.type }, job.finishedAt - startedAt);
        const waiter = this.waiters.get(job.id);
        if (waiter) {
            waiter.resolve(result);
            this.waiters.delete(job.id);
        }
    }

    onError(job, def, error, startedAt) {
        const now = Date.now();
        const classification = classifyError(error);
        job.updatedAt = now;
        job.lastError = { message: String(error?.message || error).slice(0, 500), reason: classification.reason, at: now };
        this.m.runMs.observe({ type: job.type }, now - startedAt);

        if (error?.defer) {
            job.attempts -= 1; // Verschieben ist kein Fehlversuch
            job.defers = (job.defers || 0) + 1;
            if (job.defers <= def.maxDefers) {
                job.status = 'queued';
                job.runAt = now + Math.max(50, error.delayMs || 0);
                this.jobStore.put(job);
                this.m.deferred.inc({ type: job.type });
                log.info('Job zeitversetzt neu eingeplant', { jobId: job.id, type: job.type, inMs: job.runAt - now, reason: error.message });
                return;
            }
        } else if (classification.retryable && job.attempts < job.maxAttempts) {
            const delay = computeBackoff(job.attempts, def.backoff, classification.retryAfterMs);
            job.status = 'queued';
            job.runAt = now + delay;
            this.jobStore.put(job);
            this.m.retried.inc({ type: job.type, reason: classification.reason });
            log.warn('Job fehlgeschlagen – erneuter Versuch geplant', {
                jobId: job.id, type: job.type, attempt: job.attempts, maxAttempts: job.maxAttempts, retryInMs: delay, err: error,
            });
            return;
        }

        job.status = 'failed';
        job.finishedAt = now;
        this.jobStore.put(job);
        if (job.key && this.keyIndex.get(job.key) === job.id) this.keyIndex.delete(job.key);
        this.m.failed.inc({ type: job.type });
        log.error('Job endgültig fehlgeschlagen (Dead-Letter)', {
            jobId: job.id, type: job.type, attempts: job.attempts, reason: classification.reason, err: error,
        });
        if (typeof def.onFailed === 'function') {
            Promise.resolve()
                .then(() => def.onFailed(job.payload, error, { jobId: job.id, attempts: job.attempts }))
                .catch(hookError => log.error('onFailed-Handler fehlgeschlagen', { jobId: job.id, err: hookError }));
        }
        const waiter = this.waiters.get(job.id);
        if (waiter) {
            waiter.reject(error);
            this.waiters.delete(job.id);
        }
    }

    cleanup(now = Date.now()) {
        let removed = 0;
        for (const job of this.jobStore.all()) {
            const age = now - (job.finishedAt || job.updatedAt || job.createdAt);
            if ((job.status === 'completed' && age > this.completedRetentionMs)
                || (job.status === 'failed' && age > this.failedRetentionMs)) {
                this.jobStore.remove(job.id);
                removed++;
            }
        }
        if (removed) log.debug('Alte Jobs bereinigt', { removed });
        return removed;
    }

    getJob(id) {
        return this.jobStore.get(id);
    }

    list({ status, type } = {}) {
        return this.jobStore.all().filter(j => (!status || j.status === status) && (!type || j.type === type));
    }

    stats() {
        const now = Date.now();
        const out = { driver: this.driver, active: this.active, byType: {} };
        let queued = 0;
        let delayed = 0;
        let failed = 0;
        for (const job of this.jobStore.all()) {
            const t = (out.byType[job.type] ||= { queued: 0, delayed: 0, running: 0, completed: 0, failed: 0 });
            if (job.status === 'queued' && job.runAt > now) { t.delayed++; delayed++; } else if (job.status === 'queued') { t.queued++; queued++; } else if (job.status === 'running') t.running++;
            else if (job.status === 'completed') t.completed++;
            else if (job.status === 'failed') { t.failed++; failed++; }
        }
        out.queued = queued;
        out.delayed = delayed;
        out.failed = failed;
        return out;
    }

    updateGauges() {
        const stats = this.stats();
        for (const type of new Set([...this.defs.keys(), ...Object.keys(stats.byType)])) {
            const t = stats.byType[type] || { queued: 0, delayed: 0, running: 0, failed: 0 };
            this.m.length.set({ type }, t.queued);
            this.m.delayed.set({ type }, t.delayed);
            this.m.activeGauge.set({ type }, t.running);
            this.m.failedGauge.set({ type }, t.failed);
        }
    }

    async stop({ timeoutMs = 10_000 } = {}) {
        this.running = false;
        clearInterval(this.pollTimer);
        clearInterval(this.cleanupTimer);
        if (this.wakeTimer) clearTimeout(this.wakeTimer);
        if (this.inflight.size) {
            log.info('Warte auf laufende Jobs', { running: this.inflight.size });
            await Promise.race([
                Promise.allSettled([...this.inflight]),
                new Promise(resolve => setTimeout(resolve, timeoutMs).unref()),
            ]);
        }
        log.info('Lokale Job-Queue angehalten', { stillRunning: this.inflight.size });
    }

    /** Lokale Queue hat keinen gemeinsamen Redis-Client. */
    getRedis() {
        return null;
    }
}

module.exports = { LocalQueue, computeBackoff };
