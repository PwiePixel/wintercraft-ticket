'use strict';

/**
 * Kleine, abhängigkeitsfreie Async-Hilfen: Sleep (abbrechbar), Timeouts,
 * Keyed-Mutex, Concurrency-Limiter und gleitende Zeitfenster-Zähler.
 */

function sleep(ms, { signal } = {}) {
    return new Promise((resolve, reject) => {
        if (signal?.aborted) {
            reject(signal.reason || new Error('Abgebrochen'));
            return;
        }
        const timer = setTimeout(() => {
            signal?.removeEventListener?.('abort', onAbort);
            resolve();
        }, Math.max(0, ms));
        function onAbort() {
            clearTimeout(timer);
            reject(signal.reason || new Error('Abgebrochen'));
        }
        signal?.addEventListener?.('abort', onAbort, { once: true });
    });
}

class TimeoutError extends Error {
    constructor(message, ms) {
        super(message);
        this.name = 'TimeoutError';
        this.timeoutMs = ms;
    }
}

function withTimeout(promise, ms, message = `Zeitüberschreitung nach ${ms} ms`) {
    if (!ms || ms <= 0) return promise;
    let timer;
    return Promise.race([
        promise,
        new Promise((_, reject) => {
            timer = setTimeout(() => reject(new TimeoutError(message, ms)), ms);
            timer.unref?.();
        }),
    ]).finally(() => clearTimeout(timer));
}

/**
 * Keyed-Mutex: serialisiert Operationen pro Schlüssel (z. B. pro Ticket-Kanal).
 * Innerhalb eines Prozesses atomar; für mehrere Prozesse wird ein verteilter
 * Lock benötigt (siehe ARCHITECTURE.md).
 */
class KeyedMutex {
    constructor() {
        this.tails = new Map();
    }

    isLocked(key) {
        return this.tails.has(key);
    }

    async run(key, fn) {
        const previous = this.tails.get(key) || Promise.resolve();
        let release;
        const current = new Promise(resolve => { release = resolve; });
        const tail = previous.then(() => current);
        this.tails.set(key, tail);
        try {
            await previous;
            return await fn();
        } finally {
            release();
            if (this.tails.get(key) === tail) this.tails.delete(key);
        }
    }

    /** Führt fn nur aus, wenn der Schlüssel gerade frei ist; sonst { acquired: false }. */
    async tryRun(key, fn) {
        if (this.tails.has(key)) return { acquired: false };
        const value = await this.run(key, fn);
        return { acquired: true, value };
    }
}

/** Begrenzt die Anzahl gleichzeitig laufender Promises. */
function createLimiter(concurrency) {
    let active = 0;
    const waiting = [];
    const next = () => {
        if (active >= concurrency || waiting.length === 0) return;
        active++;
        const { fn, resolve, reject } = waiting.shift();
        Promise.resolve()
            .then(fn)
            .then(resolve, reject)
            .finally(() => {
                active--;
                next();
            });
    };
    const limit = (fn) => new Promise((resolve, reject) => {
        waiting.push({ fn, resolve, reject });
        next();
    });
    limit.pending = () => waiting.length;
    limit.active = () => active;
    return limit;
}

/** Gleitendes Zeitfenster mit Sekunden-Buckets (z. B. "Events der letzten 60 s"). */
class SlidingWindowCounter {
    constructor(windowMs = 60_000, bucketMs = 1000) {
        this.windowMs = windowMs;
        this.bucketMs = bucketMs;
        this.size = Math.ceil(windowMs / bucketMs);
        this.buckets = new Array(this.size).fill(0);
        this.stamps = new Array(this.size).fill(0);
    }

    add(amount = 1, now = Date.now()) {
        const slot = Math.floor(now / this.bucketMs);
        const idx = slot % this.size;
        if (this.stamps[idx] !== slot) {
            this.stamps[idx] = slot;
            this.buckets[idx] = 0;
        }
        this.buckets[idx] += amount;
    }

    count(now = Date.now()) {
        const current = Math.floor(now / this.bucketMs);
        let sum = 0;
        for (let i = 0; i < this.size; i++) {
            if (current - this.stamps[i] < this.size) sum += this.buckets[i];
        }
        return sum;
    }
}

/** TTL-Cache mit fester Maximalgröße (älteste Einträge fliegen zuerst). */
class TtlCache {
    constructor({ ttlMs, maxSize = 10_000 }) {
        this.ttlMs = ttlMs;
        this.maxSize = maxSize;
        this.map = new Map();
    }

    get(key) {
        const entry = this.map.get(key);
        if (!entry) return undefined;
        if (entry.expiresAt <= Date.now()) {
            this.map.delete(key);
            return undefined;
        }
        return entry.value;
    }

    has(key) {
        return this.get(key) !== undefined;
    }

    set(key, value, ttlMs = this.ttlMs) {
        if (this.map.has(key)) this.map.delete(key);
        this.map.set(key, { value, expiresAt: Date.now() + ttlMs });
        while (this.map.size > this.maxSize) {
            this.map.delete(this.map.keys().next().value);
        }
    }

    delete(key) {
        this.map.delete(key);
    }

    prune() {
        const now = Date.now();
        for (const [key, entry] of this.map) {
            if (entry.expiresAt <= now) this.map.delete(key);
        }
    }

    get size() {
        return this.map.size;
    }
}

module.exports = { sleep, withTimeout, TimeoutError, KeyedMutex, createLimiter, SlidingWindowCounter, TtlCache };
