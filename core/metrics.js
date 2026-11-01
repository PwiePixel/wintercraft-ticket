'use strict';

/**
 * Minimale Metrik-Registry (Counter, Gauge, Histogram) ohne Abhängigkeiten.
 *
 * - toPrometheus(): Text-Exposition-Format für Prometheus/Grafana/VictoriaMetrics.
 * - snapshot(): kompaktes JSON für /status und die periodische Health-Zusammenfassung.
 * - Labels werden bewusst nur mit begrenzter Kardinalität verwendet
 *   (Bucket-Routen statt URLs, Event-Typen, Close-Codes …).
 */

function labelKey(labels) {
    if (!labels) return '';
    const keys = Object.keys(labels);
    if (keys.length === 0) return '';
    return keys.sort().map(k => `${k}=${String(labels[k])}`).join(',');
}

function escapeLabelValue(value) {
    return String(value).replace(/\\/g, '\\\\').replace(/\n/g, '\\n').replace(/"/g, '\\"');
}

function formatLabels(labels, extra) {
    const all = { ...(labels || {}), ...(extra || {}) };
    const keys = Object.keys(all);
    if (keys.length === 0) return '';
    return `{${keys.map(k => `${k}="${escapeLabelValue(all[k])}"`).join(',')}}`;
}

class Metric {
    constructor(type, name, help) {
        this.type = type;
        this.name = name;
        this.help = help;
        this.series = new Map(); // key -> { labels, ... }
    }

    entry(labels, init) {
        const key = labelKey(labels);
        let item = this.series.get(key);
        if (!item) {
            item = { labels: labels ? { ...labels } : {}, ...init() };
            this.series.set(key, item);
        }
        return item;
    }
}

class Counter extends Metric {
    constructor(name, help) {
        super('counter', name, help);
    }

    inc(labels, amount = 1) {
        if (typeof labels === 'number') {
            amount = labels;
            labels = undefined;
        }
        this.entry(labels, () => ({ value: 0 })).value += amount;
    }

    get(labels) {
        return this.series.get(labelKey(labels))?.value ?? 0;
    }

    total() {
        let sum = 0;
        for (const item of this.series.values()) sum += item.value;
        return sum;
    }
}

class Gauge extends Metric {
    constructor(name, help) {
        super('gauge', name, help);
    }

    set(labels, value) {
        if (typeof labels === 'number') {
            value = labels;
            labels = undefined;
        }
        this.entry(labels, () => ({ value: 0 })).value = value;
    }

    inc(labels, amount = 1) {
        if (typeof labels === 'number') {
            amount = labels;
            labels = undefined;
        }
        this.entry(labels, () => ({ value: 0 })).value += amount;
    }

    dec(labels, amount = 1) {
        if (typeof labels === 'number') {
            amount = labels;
            labels = undefined;
        }
        this.entry(labels, () => ({ value: 0 })).value -= amount;
    }

    get(labels) {
        return this.series.get(labelKey(labels))?.value ?? 0;
    }
}

const DEFAULT_BUCKETS = [5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10000, 30000, 60000];
const RESERVOIR_SIZE = 512;

class Histogram extends Metric {
    constructor(name, help, buckets = DEFAULT_BUCKETS) {
        super('histogram', name, help);
        this.buckets = [...buckets].sort((a, b) => a - b);
    }

    observe(labels, value) {
        if (typeof labels === 'number') {
            value = labels;
            labels = undefined;
        }
        if (!Number.isFinite(value)) return;
        const item = this.entry(labels, () => ({
            counts: new Array(this.buckets.length).fill(0),
            sum: 0,
            count: 0,
            max: 0,
            reservoir: [],
            cursor: 0,
        }));
        for (let i = 0; i < this.buckets.length; i++) {
            if (value <= this.buckets[i]) item.counts[i]++;
        }
        item.sum += value;
        item.count++;
        if (value > item.max) item.max = value;
        if (item.reservoir.length < RESERVOIR_SIZE) item.reservoir.push(value);
        else {
            item.reservoir[item.cursor] = value;
            item.cursor = (item.cursor + 1) % RESERVOIR_SIZE;
        }
    }

    summary(labels) {
        const item = this.series.get(labelKey(labels));
        return item ? summarize(item) : { count: 0, avg: 0, p50: 0, p95: 0, p99: 0, max: 0 };
    }

    /** Zusammenfassung über alle Label-Kombinationen. */
    summaryAll() {
        const merged = { sum: 0, count: 0, max: 0, reservoir: [] };
        for (const item of this.series.values()) {
            merged.sum += item.sum;
            merged.count += item.count;
            merged.max = Math.max(merged.max, item.max);
            merged.reservoir.push(...item.reservoir);
        }
        return summarize(merged);
    }
}

function percentile(sorted, p) {
    if (sorted.length === 0) return 0;
    const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
    return sorted[idx];
}

function round(value) {
    return Math.round(value * 100) / 100;
}

function summarize(item) {
    const sorted = [...item.reservoir].sort((a, b) => a - b);
    return {
        count: item.count,
        avg: item.count ? round(item.sum / item.count) : 0,
        p50: round(percentile(sorted, 50)),
        p95: round(percentile(sorted, 95)),
        p99: round(percentile(sorted, 99)),
        max: round(item.max),
    };
}

class Registry {
    constructor() {
        this.metrics = new Map();
        this.collectors = [];
    }

    register(MetricClass, name, help, ...args) {
        const existing = this.metrics.get(name);
        if (existing) {
            if (!(existing instanceof MetricClass)) {
                throw new Error(`Metrik ${name} ist bereits mit einem anderen Typ registriert.`);
            }
            return existing;
        }
        const metric = new MetricClass(name, help, ...args);
        this.metrics.set(name, metric);
        return metric;
    }

    counter(name, help) {
        return this.register(Counter, name, help);
    }

    gauge(name, help) {
        return this.register(Gauge, name, help);
    }

    histogram(name, help, buckets) {
        return this.register(Histogram, name, help, buckets);
    }

    get(name) {
        return this.metrics.get(name) || null;
    }

    /** Collector-Funktionen aktualisieren Gauges unmittelbar vor dem Export. */
    addCollector(fn) {
        this.collectors.push(fn);
    }

    runCollectors() {
        for (const fn of this.collectors) {
            try { fn(); } catch { /* Ein defekter Collector darf den Export nicht verhindern. */ }
        }
    }

    toPrometheus() {
        this.runCollectors();
        const lines = [];
        for (const metric of this.metrics.values()) {
            lines.push(`# HELP ${metric.name} ${metric.help.replace(/\n/g, ' ')}`);
            lines.push(`# TYPE ${metric.name} ${metric.type}`);
            for (const item of metric.series.values()) {
                if (metric.type === 'histogram') {
                    metric.buckets.forEach((bound, i) => {
                        lines.push(`${metric.name}_bucket${formatLabels(item.labels, { le: bound })} ${item.counts[i]}`);
                    });
                    lines.push(`${metric.name}_bucket${formatLabels(item.labels, { le: '+Inf' })} ${item.count}`);
                    lines.push(`${metric.name}_sum${formatLabels(item.labels)} ${item.sum}`);
                    lines.push(`${metric.name}_count${formatLabels(item.labels)} ${item.count}`);
                } else {
                    lines.push(`${metric.name}${formatLabels(item.labels)} ${item.value}`);
                }
            }
        }
        return `${lines.join('\n')}\n`;
    }

    snapshot() {
        this.runCollectors();
        const out = {};
        for (const metric of this.metrics.values()) {
            if (metric.type === 'histogram') {
                const series = {};
                for (const [key, item] of metric.series) series[key || 'all'] = summarize(item);
                out[metric.name] = series;
            } else {
                const series = {};
                for (const [key, item] of metric.series) series[key || 'value'] = item.value;
                out[metric.name] = series;
            }
        }
        return out;
    }

    reset() {
        this.metrics.clear();
        this.collectors = [];
    }
}

const registry = new Registry();

module.exports = { Registry, Counter, Gauge, Histogram, registry, labelKey, DEFAULT_BUCKETS };
