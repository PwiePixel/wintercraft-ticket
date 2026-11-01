'use strict';

/**
 * Kontrollierter Lasttest des Ticket-Systems – OHNE Discord und ohne echte Tickets.
 *
 * Aufbau (alles lokal):
 *   Mock-Discord-API (eigener Prozess, Latenz + Rate-Limits simuliert)
 *     ← echter discord.js-REST-Client ← Bot-Code (Queue, Ticket-Service, Runtime)
 *     ← HTTPS-Interactions-Endpoint (Ed25519-signierte Anfragen)
 *
 * Gemessen je Szenario (10 / 25 / 50 gleichzeitige Ticket-Anfragen):
 *   - Bestätigungszeit (HTTP-Antwort mit Defer, Frist 3 s)
 *   - Ende-zu-Ende-Dauer bis zur Link-Nachricht an den Nutzer
 *   - Fehlerquote, Queue-Latenz, Datenbank-Last, REST-/429-Verhalten
 *   - CPU, RAM, Event-Loop-Verzögerung des Bot-Prozesses
 *
 * Aufruf:
 *   npm run loadtest
 *   node scripts/loadtest.js --sizes 10,25,50 --latency 80 --jitter 40 --write LOADTEST-RESULTS.md
 *   node scripts/loadtest.js --no-limits      (ohne simulierte Rate-Limits)
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { monitorEventLoopDelay } = require('node:perf_hooks');

const ROOT = path.join(__dirname, '..');
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wc-loadtest-'));
process.env.NODE_ENV = 'test';
process.env.DATA_DIR = dataDir;
process.env.LOG_LEVEL = process.env.LOG_LEVEL || 'error';
process.env.LOG_FORMAT = 'pretty';
process.env.PUBLIC_URL = 'http://127.0.0.1:3999';
process.env.REST_MAX_RATE_LIMIT_WAIT_MS = process.env.REST_MAX_RATE_LIMIT_WAIT_MS || '30000';

function parseArgs(argv) {
    const args = { sizes: [10, 25, 50], latency: 80, jitter: 40, limits: true, write: null, duplicates: 10, queue: 'local' };
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (a === '--sizes') args.sizes = argv[++i].split(',').map(Number);
        else if (a === '--latency') args.latency = Number(argv[++i]);
        else if (a === '--jitter') args.jitter = Number(argv[++i]);
        else if (a === '--no-limits') args.limits = false;
        else if (a === '--write') args.write = argv[++i];
        else if (a === '--duplicates') args.duplicates = Number(argv[++i]);
        else if (a === '--queue') args.queue = argv[++i];
        else if (a === '--append') args.append = true;
        else if (a === '--title') args.title = argv[++i];
    }
    return args;
}

// Annahmen für die Simulation – Discord veröffentlicht keine festen Werte pro Route.
const SIMULATED_LIMITS = [
    'POST /guilds/:id/channels=10/10000',
    'POST /channels/:id/messages=5/5000',
    'PATCH /webhooks/:id/:token/messages/@original=5/2000',
];

function startMock(args) {
    return new Promise((resolve, reject) => {
        const limitArgs = args.limits ? SIMULATED_LIMITS.flatMap(l => ['--limit', l]) : [];
        const child = spawn(process.execPath, [path.join(ROOT, 'test/helpers/mockDiscordServer.js'), '--latency', String(args.latency), '--jitter', String(args.jitter), ...limitArgs], {
            stdio: ['ignore', 'pipe', 'inherit'],
        });
        child.stdout.on('data', (chunk) => {
            const match = /READY (\S+)/.exec(chunk.toString());
            if (match) resolve({ child, baseUrl: match[1] });
        });
        child.on('error', reject);
        setTimeout(() => reject(new Error('Mock-API startet nicht')), 10_000).unref();
    });
}

function stats(values) {
    if (!values.length) return { n: 0, avg: 0, p50: 0, p95: 0, max: 0 };
    const sorted = [...values].sort((a, b) => a - b);
    const pick = p => sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)];
    const round = v => Math.round(v);
    return { n: values.length, avg: round(values.reduce((s, v) => s + v, 0) / values.length), p50: round(pick(50)), p95: round(pick(95)), max: round(sorted.at(-1)) };
}

async function main() {
    const args = parseArgs(process.argv.slice(2));
    const mock = await startMock(args);

    const express = require('express');
    const fx = require(path.join(ROOT, 'test/helpers/fixtures'));
    const services = require(path.join(ROOT, 'core/services'));
    const store = require(path.join(ROOT, 'utils/store'));
    const { registry } = require(path.join(ROOT, 'core/metrics'));
    const { createRestMonitor } = require(path.join(ROOT, 'rest/monitor'));
    const { LocalQueue } = require(path.join(ROOT, 'queue/localQueue'));
    const { createDeduper } = require(path.join(ROOT, 'interactions/dedupe'));
    const { InteractionRuntime } = require(path.join(ROOT, 'interactions/runtime'));
    const { buildInteractionsRouter } = require(path.join(ROOT, 'interactions/httpEndpoint'));
    const { registerCreationJobs } = require(path.join(ROOT, 'tickets/creation'));
    const { registerLifecycleJobs } = require(path.join(ROOT, 'utils/ticket'));
    const { route } = require(path.join(ROOT, 'events/interactionCreate'));

    const restMonitor = createRestMonitor();
    const { client, config } = fx.createTestClient({ baseUrl: mock.baseUrl }, { makeRequest: restMonitor.makeRequest });
    restMonitor.attach(client.rest);
    services.set('config', config);
    services.set('client', client);
    let queue;
    if (args.queue === 'redis') {
        const { RedisQueue } = require(path.join(ROOT, 'queue/redisQueue'));
        queue = new RedisQueue({ url: process.env.REDIS_URL || 'redis://127.0.0.1:6379', prefix: `loadtest${Date.now()}`, concurrency: config.queue.concurrency });
    } else {
        queue = new LocalQueue({ jobStore: store.jobStore, concurrency: config.queue.concurrency });
    }
    registerCreationJobs(queue, { concurrency: config.queue.ticketCreateConcurrency });
    registerLifecycleJobs(queue);
    services.set('queue', queue);
    await queue.start();
    const runtime = new InteractionRuntime({ client, router: route, deduper: createDeduper({ ttlMs: 900_000 }), autoDeferMs: config.interactions.autoDeferMs });
    runtime.install();
    services.set('interactions', runtime);

    const signer = fx.createSigner();
    const app = express();
    app.use(buildInteractionsRouter({ runtime, publicKey: signer.publicKeyHex }));
    const server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
    const endpoint = `http://127.0.0.1:${server.address().port}/interactions`;

    store.updateSettings(fx.IDS.guild, { ticketCategoryId: fx.IDS.ticketCategory, ticketLogChannelId: fx.IDS.logChannel });

    async function post(payload) {
        const body = JSON.stringify(payload);
        const { signature, timestamp } = signer.sign(body);
        const started = performance.now();
        const res = await fetch(endpoint, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-Signature-Ed25519': signature, 'X-Signature-Timestamp': timestamp },
            body,
        });
        const json = await res.json().catch(() => null);
        return { status: res.status, type: json?.type, ackMs: performance.now() - started };
    }

    async function mockStats(since) {
        return (await fetch(`${mock.baseUrl.replace(/\/api$/, '')}/api/v10/__mock/stats?since=${since}`)).json();
    }

    function createPanel(label) {
        const panelId = `load${label}${Date.now().toString(36)}`;
        store.savePanel(panelId, {
            guildId: fx.IDS.guild, text: '# Last', name: label, channelId: fx.IDS.panelChannel, messageId: null,
            categories: [{ id: `cat-${panelId}`, label: 'Support', description: 'Lasttest', emoji: null, roleIds: [fx.IDS.staffRole], logChannelId: null, questions: [] }],
        });
        return panelId;
    }

    async function scenario(name, users, clicksPerUser = 1) {
        const panelId = createPanel(name.replace(/\W/g, ''));
        const payloads = users.flatMap(user => Array.from({ length: clicksPerUser }, () => fx.buttonInteraction({ customId: `applicationstart_${panelId}`, user })));
        const lag = monitorEventLoopDelay({ resolution: 10 });
        lag.enable();
        let peakRss = process.memoryUsage().rss;
        const rssTimer = setInterval(() => { peakRss = Math.max(peakRss, process.memoryUsage().rss); }, 50);
        const cpu0 = process.cpuUsage();
        const writes0 = registry.get('store_writes_total')?.total() ?? 0;
        const bytes0 = registry.get('store_written_bytes_total')?.total() ?? 0;
        const mutations0 = registry.get('store_mutations_total')?.total() ?? 0;
        const restBefore = await mockStats(0);
        const waits0 = registry.get('discord_rest_ratelimit_waits_total')?.total() ?? 0;
        const since = Date.now();
        const started = performance.now();
        const sentAt = new Map();

        const responses = await Promise.all(payloads.map((p) => {
            sentAt.set(p.token, Date.now());
            return post(p);
        }));

        // Warten, bis jede Anfrage eine abschließende Antwort erhalten hat.
        const tokens = new Set(payloads.map(p => p.token));
        const finalFor = new Map();
        const deadline = Date.now() + 240_000;
        while (finalFor.size < tokens.size && Date.now() < deadline) {
            const s = await mockStats(since);
            for (const edit of s.webhookEdits) {
                if (!tokens.has(edit.token)) continue;
                if (/Dein Ticket wurde erstellt|bereits ein offenes Ticket|wird gerade erstellt|Fehler|nicht/.test(edit.text) && !/Gerade werden sehr viele Tickets/.test(edit.text)) {
                    finalFor.set(edit.token, edit);
                }
            }
            if (finalFor.size < tokens.size) await new Promise(r => setTimeout(r, 200));
        }
        const wallMs = performance.now() - started;
        clearInterval(rssTimer);
        lag.disable();
        const cpu = process.cpuUsage(cpu0);
        const restAfter = await mockStats(0);

        const created = payloads.filter(p => /Dein Ticket wurde erstellt/.test(finalFor.get(p.token)?.text || ''));
        const prevented = payloads.filter(p => /bereits ein offenes Ticket|wird gerade erstellt/.test(finalFor.get(p.token)?.text || ''));
        const failed = payloads.length - created.length - prevented.length;
        const tickets = store.getAllTicketsFlat().filter(t => t.panelId === panelId);
        const e2e = created.map(p => finalFor.get(p.token).at - sentAt.get(p.token));
        let queueWait;
        if (args.queue === 'redis') {
            const done = await queue.getQueue('ticket.create').getJobs(['completed'], 0, 1000);
            queueWait = done.filter(j => j.timestamp >= since && j.processedOn).map(j => j.processedOn - j.timestamp);
        } else {
            const jobs = store.jobStore.all().filter(j => j.type === 'ticket.create' && j.createdAt >= since);
            queueWait = jobs.filter(j => j.firstStartedAt).map(j => j.firstStartedAt - j.createdAt);
        }
        const delta = (k) => (restAfter.byRoute[k] || 0) - (restBefore.byRoute[k] || 0);
        const restTotal = Object.keys(restAfter.byRoute).reduce((sum, k) => sum + delta(k), 0);
        const rest429 = Object.keys(restAfter.byRoute).filter(k => k.endsWith(' 429')).reduce((sum, k) => sum + delta(k), 0);

        return {
            name,
            requests: payloads.length,
            users: users.length,
            ticketsCreated: tickets.length,
            duplicatesPrevented: prevented.length,
            failed,
            errorRate: payloads.length ? Math.round((failed / payloads.length) * 10000) / 100 : 0,
            ackMs: stats(responses.map(r => r.ackMs)),
            ackOverDeadline: responses.filter(r => r.ackMs >= 3000).length,
            httpErrors: responses.filter(r => r.status !== 200).length,
            endToEndMs: stats(e2e),
            queueWaitMs: stats(queueWait),
            wallMs: Math.round(wallMs),
            db: {
                writes: (registry.get('store_writes_total')?.total() ?? 0) - writes0,
                writtenKb: Math.round(((registry.get('store_written_bytes_total')?.total() ?? 0) - bytes0) / 1024),
                mutations: (registry.get('store_mutations_total')?.total() ?? 0) - mutations0,
                fileKb: Math.round(fs.statSync(store.DB_FILE).size / 1024),
            },
            rest: { requests: restTotal, responses429: rest429, rateLimitWaits: (registry.get('discord_rest_ratelimit_waits_total')?.total() ?? 0) - waits0, maxParallelAtApi: restAfter.maxInflight },
            resources: {
                cpuMs: Math.round((cpu.user + cpu.system) / 1000),
                cpuPercentOfOneCore: Math.round(((cpu.user + cpu.system) / 1000 / wallMs) * 1000) / 10,
                peakRssMb: Math.round(peakRss / 1024 / 1024),
                eventLoopLagP99Ms: Math.round(lag.percentile(99) / 1e6 * 10) / 10,
                eventLoopLagMaxMs: Math.round(lag.max / 1e6 * 10) / 10,
            },
        };
    }

    let userSeq = 0;
    const newUsers = n => Array.from({ length: n }, () => fx.userPayload(fx.snowflake(), `last${++userSeq}`));

    const results = [];
    const cooldown = () => new Promise(r => setTimeout(r, args.limits ? 11_000 : 500)); // simulierte Buckets zurücksetzen lassen
    for (const size of args.sizes) {
        process.stderr.write(`→ Szenario: ${size} gleichzeitige Ticket-Anfragen …\n`);
        results.push(await scenario(`${size} parallel`, newUsers(size)));
        await cooldown();
    }
    if (args.duplicates > 0) {
        process.stderr.write(`→ Szenario: ${args.duplicates} Nutzer klicken je 3× gleichzeitig …\n`);
        results.push(await scenario(`${args.duplicates} Nutzer × 3 Klicks`, newUsers(args.duplicates), 3));
    }

    const meta = {
        date: new Date().toISOString(),
        node: process.version,
        cpu: os.cpus()[0]?.model,
        cores: os.cpus().length,
        latencyMs: args.latency,
        jitterMs: args.jitter,
        simulatedLimits: args.limits ? SIMULATED_LIMITS : [],
        queueDriver: args.queue,
        ticketCreateConcurrency: config.queue.ticketCreateConcurrency,
    };

    console.log(JSON.stringify({ meta, results }, null, 2));
    if (args.write) {
        const markdown = renderMarkdown(meta, results, args.title);
        if (args.append) fs.appendFileSync(path.resolve(ROOT, args.write), `\n${markdown.replace(/^# Lasttest-Ergebnisse\n/, '')}`);
        else fs.writeFileSync(path.resolve(ROOT, args.write), markdown);
        process.stderr.write(`Bericht geschrieben: ${args.write}\n`);
    }

    await queue.stop({ timeoutMs: 2000 });
    server.close();
    mock.child.kill('SIGTERM');
    fs.rmSync(dataDir, { recursive: true, force: true });
    process.exit(results.some(r => r.failed > 0 || r.ackOverDeadline > 0) ? 1 : 0);
}

function renderMarkdown(meta, results, title = 'Standardlauf') {
    const row = (r) => `| ${r.name} | ${r.requests} | ${r.ticketsCreated} | ${r.duplicatesPrevented} | ${r.failed} (${r.errorRate} %) | ${r.ackMs.p50} / ${r.ackMs.p95} / ${r.ackMs.max} | ${r.endToEndMs.p50} / ${r.endToEndMs.p95} / ${r.endToEndMs.max} | ${r.queueWaitMs.p50} / ${r.queueWaitMs.p95} / ${r.queueWaitMs.max} |`;
    const res = (r) => `| ${r.name} | ${r.db.writes} | ${r.db.mutations} | ${r.db.writtenKb} | ${r.rest.requests} | ${r.rest.responses429} | ${r.rest.rateLimitWaits} | ${r.resources.cpuPercentOfOneCore} % | ${r.resources.peakRssMb} | ${r.resources.eventLoopLagP99Ms} / ${r.resources.eventLoopLagMaxMs} |`;
    return `# Lasttest-Ergebnisse

## ${title}

> Automatisch erzeugt mit \`node scripts/loadtest.js --write LOADTEST-RESULTS.md\` am ${meta.date}.
> Ohne Discord: Mock-API in eigenem Prozess, echte discord.js-REST-Schicht, signierte HTTP-Interactions.

**Umgebung:** Node ${meta.node}, ${meta.cores} Kerne (${meta.cpu}), Queue-Treiber \`${meta.queueDriver}\`,
\`TICKET_CREATE_CONCURRENCY=${meta.ticketCreateConcurrency}\`, simulierte API-Latenz ${meta.latencyMs} ms ± ${meta.jitterMs} ms.

**Simulierte Rate-Limits (Annahmen, Discord veröffentlicht keine festen Werte):**
${meta.simulatedLimits.length ? meta.simulatedLimits.map((l) => {
        const [routeKey, rule] = l.split('=');
        const [count, ms] = rule.split('/');
        return `- \`${routeKey}\`: ${count} Anfragen pro ${Number(ms) / 1000} s`;
    }).join('\n') : '- keine'}

### Durchsatz, Latenz, Fehler

| Szenario | Anfragen | Tickets | Duplikate verhindert | Fehler | Bestätigung ms (p50/p95/max) | Ende-zu-Ende ms (p50/p95/max) | Queue-Wartezeit ms (p50/p95/max) |
|---|---|---|---|---|---|---|---|
${results.map(row).join('\n')}

### Datenbank-, REST- und Ressourcenlast (Bot-Prozess)

| Szenario | DB-Schreibvorgänge | DB-Mutationen | geschrieben KB | REST-Anfragen | HTTP 429 | RL-Wartevorgänge | CPU (1 Kern) | Peak-RSS MB | Event-Loop-Lag ms (p99/max) |
|---|---|---|---|---|---|---|---|---|---|
${results.map(res).join('\n')}

Rohdaten (JSON):

\`\`\`json
${JSON.stringify(results, null, 2)}
\`\`\`
`;
}

main().catch((error) => {
    console.error(error);
    fs.rmSync(dataDir, { recursive: true, force: true });
    process.exit(1);
});
