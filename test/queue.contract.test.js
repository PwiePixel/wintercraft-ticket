'use strict';

require('./helpers/env');

const { test, describe, after } = require('node:test');
const assert = require('node:assert/strict');
const { LocalQueue } = require('../queue/localQueue');
const { Registry } = require('../core/metrics');
const { PermanentJobError, RetryableJobError, DeferJobError } = require('../core/errors');
const { jobStore, flush } = require('../utils/store');

const REDIS_URL = process.env.TEST_REDIS_URL || 'redis://127.0.0.1:6390';

async function redisAvailable() {
    try {
        const IORedis = require('ioredis');
        const client = new IORedis(REDIS_URL, { lazyConnect: true, maxRetriesPerRequest: 1, retryStrategy: () => null });
        await client.connect();
        await client.ping();
        await client.quit();
        return true;
    } catch {
        return false;
    }
}

function memoryJobStore() {
    const jobs = new Map();
    return {
        get: id => jobs.get(id) || null,
        put: job => { jobs.set(job.id, job); return job; },
        remove: id => jobs.delete(id),
        all: () => [...jobs.values()],
        touch: () => {},
        _jobs: jobs,
    };
}

const drivers = [
    {
        name: 'local',
        create: (opts = {}) => new LocalQueue({ jobStore: opts.store || memoryJobStore(), concurrency: 4, registry: new Registry() }),
        fastBackoff: { baseMs: 20, maxMs: 50 },
    },
];

let redisQueues = [];

describe('Queue-Vertrag', async () => {
    if (await redisAvailable()) {
        const { RedisQueue } = require('../queue/redisQueue');
        drivers.push({
            name: 'redis',
            create: () => {
                const q = new RedisQueue({ url: REDIS_URL, prefix: `wctest${Date.now()}${Math.floor(Math.random() * 1e6)}`, concurrency: 4, registry: new Registry() });
                redisQueues.push(q);
                return q;
            },
            fastBackoff: { baseMs: 20, maxMs: 50 },
        });
    } else {
        test('Redis nicht erreichbar – Redis-Treiber wird übersprungen', { skip: true }, () => {});
    }

    after(async () => {
        for (const q of redisQueues) await q.stop({ timeoutMs: 2000 }).catch(() => {});
    });

    for (const driver of drivers) {
        describe(`Treiber: ${driver.name}`, () => {
            test('führt Jobs aus und liefert das Ergebnis', async () => {
                const q = driver.create();
                q.register('echo', async payload => ({ doubled: payload.value * 2 }));
                await q.start();
                const { done } = await q.enqueue('echo', { value: 21 });
                assert.deepEqual(await done, { doubled: 42 });
                await q.stop();
            });

            test('Deduplizierung: gleicher Schlüssel → nur ein Job', async () => {
                const q = driver.create();
                let runs = 0;
                q.register('dedupe', async () => {
                    runs++;
                    await new Promise(r => setTimeout(r, 150));
                    return 'ok';
                });
                await q.start();
                const a = await q.enqueue('dedupe', { n: 1 }, { key: 'same-key' });
                const b = await q.enqueue('dedupe', { n: 2 }, { key: 'same-key' });
                assert.equal(b.deduped, true);
                assert.equal(a.id, b.id);
                await a.done;
                assert.equal(runs, 1);
                await q.stop();
            });

            test('Retry mit Backoff bei wiederholbaren Fehlern', async () => {
                const q = driver.create();
                let attempts = 0;
                q.register('flaky', async () => {
                    attempts++;
                    if (attempts < 3) throw new RetryableJobError('vorübergehend');
                    return 'geschafft';
                }, { maxAttempts: 5, backoff: driver.fastBackoff });
                await q.start();
                const { done } = await q.enqueue('flaky', {});
                assert.equal(await done, 'geschafft');
                assert.equal(attempts, 3);
                await q.stop();
            });

            test('Permanenter Fehler → kein Retry, Dead-Letter', async () => {
                const q = driver.create();
                let attempts = 0;
                q.register('broken', async () => {
                    attempts++;
                    throw new PermanentJobError('geht nie');
                }, { maxAttempts: 5, backoff: driver.fastBackoff });
                await q.start();
                const { done } = await q.enqueue('broken', {});
                await assert.rejects(done);
                assert.equal(attempts, 1);
                await q.stop();
            });

            test('Defer zählt nicht als Fehlversuch', async () => {
                const q = driver.create();
                let calls = 0;
                q.register('defer', async () => {
                    calls++;
                    if (calls < 3) throw new DeferJobError('später', 30);
                    return 'fertig';
                }, { maxAttempts: 1 });
                await q.start();
                const { done } = await q.enqueue('defer', {});
                assert.equal(await done, 'fertig');
                assert.equal(calls, 3);
                await q.stop();
            });

            test('Coalescing: Anforderungen während des Laufs → genau ein Nachlauf (kein Lost Update)', async () => {
                const q = driver.create();
                let runs = 0;
                let release;
                const gate = new Promise(r => { release = r; });
                q.register('coalesce', async () => {
                    runs++;
                    if (runs === 1) await gate;
                    return runs;
                });
                await q.start();
                const first = await q.enqueue('coalesce', {}, { key: 'co-key', rerunIfRunning: true });
                const started = Date.now();
                while (runs < 1 && Date.now() - started < 5000) await new Promise(r => setTimeout(r, 10));
                await q.enqueue('coalesce', {}, { key: 'co-key', rerunIfRunning: true });
                await q.enqueue('coalesce', {}, { key: 'co-key', rerunIfRunning: true });
                release();
                await first.done;
                assert.equal(runs, 2);
                await q.stop();
            });

            test('Gleiche groupKey läuft strikt nacheinander', async () => {
                const q = driver.create();
                let running = 0;
                let maxParallel = 0;
                const order = [];
                q.register('grouped', async (payload) => {
                    running++;
                    maxParallel = Math.max(maxParallel, running);
                    await new Promise(r => setTimeout(r, 40));
                    order.push(payload.n);
                    running--;
                }, { concurrency: 4 });
                await q.start();
                const jobs = [];
                for (let n = 0; n < 4; n++) jobs.push(await q.enqueue('grouped', { n }, { groupKey: 'user-1' }));
                await Promise.all(jobs.map(j => j.done));
                assert.equal(maxParallel, 1);
                if (driver.name === 'local') assert.deepEqual(order, [0, 1, 2, 3]);
                await q.stop();
            });

            test('verschiedene Gruppen laufen parallel (kontrollierte Parallelität)', async () => {
                const q = driver.create();
                let running = 0;
                let maxParallel = 0;
                q.register('parallel', async () => {
                    running++;
                    maxParallel = Math.max(maxParallel, running);
                    await new Promise(r => setTimeout(r, 80));
                    running--;
                }, { concurrency: 3 });
                await q.start();
                const jobs = [];
                for (let n = 0; n < 6; n++) jobs.push(await q.enqueue('parallel', { n }, { groupKey: `user-${n}` }));
                await Promise.all(jobs.map(j => j.done));
                assert.ok(maxParallel >= 2, `erwartet Parallelität, war ${maxParallel}`);
                assert.ok(maxParallel <= 3, `Limit überschritten: ${maxParallel}`);
                await q.stop();
            });
        });
    }
});

describe('LocalQueue: Wiederaufnahme nach Neustart', () => {
    test('laufender Job wird nach "Absturz" fortgesetzt (persistenter Store)', async () => {
        const store = memoryJobStore();
        const first = new LocalQueue({ jobStore: store, registry: new Registry() });
        let firstStarted;
        const started = new Promise(r => { firstStarted = r; });
        first.register('long', async () => {
            firstStarted();
            await new Promise(() => {}); // hängt – simuliert Absturz mitten im Job
        });
        first.start();
        await first.enqueue('long', { step: 1 }, { key: 'long-1' });
        await started;
        // "Absturz": Queue wird verworfen, Job steht im Store noch auf "running".
        first.running = false;
        const persisted = store.all()[0];
        assert.equal(persisted.status, 'running');

        const second = new LocalQueue({ jobStore: store, registry: new Registry() });
        let resumedPayload;
        second.register('long', async (payload) => {
            resumedPayload = payload;
            return 'wieder aufgenommen';
        });
        second.start();
        const result = await second.waitFor(persisted.id);
        assert.equal(result, 'wieder aufgenommen');
        assert.deepEqual(resumedPayload, { step: 1 });
        assert.equal(store.get(persisted.id).status, 'completed');
        await second.stop();
    });

    test('verzögerter Job überlebt Neustart (db.json-Store)', async () => {
        const q1 = new LocalQueue({ jobStore, registry: new Registry() });
        q1.register('later', async () => 'ok');
        q1.start();
        const { id } = await q1.enqueue('later', {}, { delayMs: 200 });
        await q1.stop();
        await flush();
        const q2 = new LocalQueue({ jobStore, registry: new Registry() });
        q2.register('later', async () => 'ok-nach-neustart');
        q2.start();
        assert.equal(await q2.waitFor(id), 'ok-nach-neustart');
        await q2.stop();
    });

    test('Weiches Zeitlimit: später Erfolg zählt, kein onFailed parallel zum noch laufenden Handler', async () => {
        const registry = new Registry();
        const q = new LocalQueue({ jobStore: memoryJobStore(), registry });
        const failures = [];
        let abortedSeen = null;
        q.register('late', async (payload, ctx) => {
            await new Promise(r => setTimeout(r, 150));
            abortedSeen = ctx.signal.aborted;
            return 'spät, aber erfolgreich';
        }, { timeoutMs: 40, maxAttempts: 1, onFailed: (p, error) => failures.push(error) });
        q.start();
        const { id, done } = await q.enqueue('late', {});
        await new Promise(r => setTimeout(r, 90));
        assert.equal(q.getJob(id).status, 'running', 'nach der Zeitüberschreitung ist noch nichts entschieden');
        assert.equal(await done, 'spät, aber erfolgreich');
        assert.equal(abortedSeen, true, 'Abbruch wurde über ctx.signal angefordert');
        assert.equal(q.getJob(id).status, 'completed');
        assert.equal(failures.length, 0, 'kein onFailed');
        assert.equal(registry.get('queue_job_timeouts_total').total(), 1);
        await q.stop();
    });

    test('Weiches Zeitlimit: Fehler nach Zeitüberschreitung → onFailed erst nach dem Ende des Handlers', async () => {
        const q = new LocalQueue({ jobStore: memoryJobStore(), registry: new Registry() });
        let handlerEndedAt = 0;
        let failedAt = 0;
        q.register('late-fail', async () => {
            await new Promise(r => setTimeout(r, 120));
            handlerEndedAt = Date.now();
            throw new PermanentJobError('kaputt');
        }, { timeoutMs: 30, maxAttempts: 1, onFailed: () => { failedAt = Date.now(); } });
        q.start();
        const { done } = await q.enqueue('late-fail', {});
        await assert.rejects(done, /kaputt/);
        for (let i = 0; i < 100 && !failedAt; i++) await new Promise(r => setTimeout(r, 5));
        assert.ok(failedAt > 0, 'onFailed wurde aufgerufen');
        assert.ok(failedAt >= handlerEndedAt, 'onFailed lief nicht parallel zum Handler');
        await q.stop();
    });

    test('Weiches Zeitlimit: Handler bricht auf das Signal hin ab → als Zeitüberschreitung wiederholt', async () => {
        const q = new LocalQueue({ jobStore: memoryJobStore(), registry: new Registry() });
        let calls = 0;
        q.register('cooperative', async (payload, ctx) => {
            calls++;
            if (calls === 1) {
                await new Promise((resolve, reject) => ctx.signal.addEventListener('abort', () => reject(ctx.signal.reason), { once: true }));
            }
            return calls;
        }, { timeoutMs: 30, maxAttempts: 2, backoff: { baseMs: 1, maxMs: 2 } });
        q.start();
        const { id, done } = await q.enqueue('cooperative', {});
        assert.equal(await done, 2);
        assert.equal(q.getJob(id).attempts, 2);
        await q.stop();
    });

    test('Timeout blockiert die Gruppe, bis der hängende Versuch beendet ist', async () => {
        const q = new LocalQueue({ jobStore: memoryJobStore(), registry: new Registry() });
        let active = 0;
        let maxActive = 0;
        let calls = 0;
        q.register('slow', async () => {
            calls++;
            active++;
            maxActive = Math.max(maxActive, active);
            await new Promise(r => setTimeout(r, calls === 1 ? 150 : 5));
            active--;
            return calls;
        }, { timeoutMs: 50, maxAttempts: 3, backoff: { baseMs: 1, maxMs: 2 } });
        q.start();
        const { done } = await q.enqueue('slow', {}, { groupKey: 'g' });
        await done;
        assert.equal(maxActive, 1, 'Retry darf nicht parallel zum hängenden Versuch laufen');
        await q.stop();
    });
});
