'use strict';

/**
 * System-Monitoring: RAM, CPU, Event-Loop-Lag, Event-Loop-Auslastung, Laufzeit.
 * Nutzt ausschließlich Node-Bordmittel (perf_hooks).
 */

const { monitorEventLoopDelay, performance } = require('node:perf_hooks');
const { registry: defaultRegistry } = require('./metrics');

const MB = 1024 * 1024;

function startSystemMonitor({ registry = defaultRegistry, intervalMs = 15_000 } = {}) {
    const memRss = registry.gauge('process_resident_memory_bytes', 'Resident Set Size des Prozesses in Bytes');
    const heapUsed = registry.gauge('nodejs_heap_used_bytes', 'Belegter V8-Heap in Bytes');
    const heapTotal = registry.gauge('nodejs_heap_total_bytes', 'Reservierter V8-Heap in Bytes');
    const cpuPercent = registry.gauge('process_cpu_percent', 'CPU-Auslastung des Prozesses in Prozent (eines Kerns) im letzten Intervall');
    const lagP50 = registry.gauge('nodejs_eventloop_lag_p50_ms', 'Event-Loop-Verzögerung p50 in ms (letztes Intervall)');
    const lagP99 = registry.gauge('nodejs_eventloop_lag_p99_ms', 'Event-Loop-Verzögerung p99 in ms (letztes Intervall)');
    const lagMax = registry.gauge('nodejs_eventloop_lag_max_ms', 'Maximale Event-Loop-Verzögerung in ms (letztes Intervall)');
    const elu = registry.gauge('nodejs_eventloop_utilization', 'Event-Loop-Auslastung 0..1 (letztes Intervall)');
    const uptime = registry.gauge('process_uptime_seconds', 'Prozesslaufzeit in Sekunden');

    const histogram = monitorEventLoopDelay({ resolution: 20 });
    histogram.enable();

    let lastCpu = process.cpuUsage();
    let lastTime = process.hrtime.bigint();
    let lastElu = performance.eventLoopUtilization();
    let latest = null;

    function sample() {
        const mem = process.memoryUsage();
        const now = process.hrtime.bigint();
        const elapsedUs = Number(now - lastTime) / 1000;
        const cpu = process.cpuUsage(lastCpu);
        lastCpu = process.cpuUsage();
        lastTime = now;
        const cpuPct = elapsedUs > 0 ? ((cpu.user + cpu.system) / elapsedUs) * 100 : 0;
        const currentElu = performance.eventLoopUtilization(lastElu);
        lastElu = performance.eventLoopUtilization();

        const toMs = (ns) => Math.round((ns / 1e6) * 100) / 100;
        const lag = {
            p50: toMs(histogram.percentile(50)),
            p99: toMs(histogram.percentile(99)),
            max: toMs(histogram.max),
        };
        histogram.reset();

        memRss.set(mem.rss);
        heapUsed.set(mem.heapUsed);
        heapTotal.set(mem.heapTotal);
        cpuPercent.set(Math.round(cpuPct * 100) / 100);
        lagP50.set(lag.p50);
        lagP99.set(lag.p99);
        lagMax.set(lag.max);
        elu.set(Math.round(currentElu.utilization * 1000) / 1000);
        uptime.set(Math.round(process.uptime()));

        latest = {
            rssMb: Math.round(mem.rss / MB),
            heapUsedMb: Math.round(mem.heapUsed / MB),
            cpuPercent: Math.round(cpuPct * 10) / 10,
            eventLoopLagMs: lag,
            eventLoopUtilization: Math.round(currentElu.utilization * 1000) / 1000,
            uptimeSeconds: Math.round(process.uptime()),
        };
        return latest;
    }

    // Erste Messung sofort, damit /status nie leer ist.
    sample();
    const timer = setInterval(sample, intervalMs);
    timer.unref();

    return {
        sample,
        snapshot: () => latest || sample(),
        stop() {
            clearInterval(timer);
            histogram.disable();
        },
    };
}

module.exports = { startSystemMonitor };
