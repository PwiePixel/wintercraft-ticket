'use strict';

/**
 * End-to-End-Testumgebung ohne Discord:
 *   Mock-Discord-API ← echter discord.js-REST-Client ← Bot-Code
 *   HTTP-Interactions-Endpoint (Express, Ed25519) ← signierte Test-Requests
 */

const express = require('express');
const { MockDiscordApi } = require('./mockDiscordApi');
const fixtures = require('./fixtures');
const services = require('../../core/services');
const store = require('../../utils/store');
const { LocalQueue } = require('../../queue/localQueue');
const { createDeduper } = require('../../interactions/dedupe');
const { InteractionRuntime } = require('../../interactions/runtime');
const { buildInteractionsRouter } = require('../../interactions/httpEndpoint');
const { registerCreationJobs } = require('../../tickets/creation');
const { registerLifecycleJobs } = require('../../utils/ticket');
const { route } = require('../../events/interactionCreate');
const { loadCommands } = require('../../gateway/loader');
const path = require('node:path');

let panelSeq = 0;

async function createHarness(options = {}) {
    const api = await new MockDiscordApi({ latencyMs: options.latencyMs ?? 0, jitterMs: options.jitterMs ?? 0 }).start();
    for (const [key, limit] of Object.entries(options.limits || {})) api.setLimit(key, limit.limit, limit.windowMs);

    const { client, guild, config } = fixtures.createTestClient(api);
    loadCommands(client, path.join(__dirname, '..', '..', 'commands'));

    services.clear();
    services.set('config', config);
    services.set('client', client);

    const queue = options.queue || new LocalQueue({ jobStore: store.jobStore, concurrency: options.concurrency ?? 4 });
    registerCreationJobs(queue, { concurrency: options.ticketConcurrency ?? 2 });
    registerLifecycleJobs(queue);
    services.set('queue', queue);
    if (options.startQueue !== false) await queue.start();

    const deduper = createDeduper({ ttlMs: 60_000 });
    const runtime = new InteractionRuntime({ client, router: options.router || route, deduper, autoDeferMs: options.autoDeferMs ?? 2000 });
    runtime.install();
    services.set('interactions', runtime);

    const signer = fixtures.createSigner();
    const app = express();
    app.use(buildInteractionsRouter({ runtime, publicKey: signer.publicKeyHex, maxAgeSeconds: 300 }));
    const server = await new Promise(resolve => {
        const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const httpUrl = `http://127.0.0.1:${server.address().port}/interactions`;

    store.updateSettings(fixtures.IDS.guild, {
        ticketCategoryId: fixtures.IDS.ticketCategory,
        ticketLogChannelId: fixtures.IDS.logChannel,
    });

    /** Legt ein Panel mit Kategorien an und liefert dessen ID. */
    function createPanel({ categories } = {}) {
        const panelId = `testpanel${++panelSeq}${Date.now().toString(36)}`;
        store.savePanel(panelId, {
            guildId: fixtures.IDS.guild,
            text: '# Support',
            name: 'Test-Panel',
            channelId: fixtures.IDS.panelChannel,
            messageId: null,
            categories: categories || [
                { id: `cat${panelSeq}a`, label: 'Support', description: 'Allgemein', emoji: null, roleIds: [fixtures.IDS.staffRole], logChannelId: null, questions: [] },
            ],
        });
        return panelId;
    }

    /** Sendet eine signierte HTTP-Interaction; liefert Status + JSON-Antwort. */
    async function postInteraction(payload, { signatureOverride, timestampOverride, rawBody } = {}) {
        const body = rawBody ?? JSON.stringify(payload);
        const signed = signer.sign(body, timestampOverride);
        const response = await fetch(httpUrl, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'X-Signature-Ed25519': signatureOverride ?? signed.signature,
                'X-Signature-Timestamp': timestampOverride ?? signed.timestamp,
            },
            body,
        });
        const text = await response.text();
        let json = null;
        try { json = JSON.parse(text); } catch { /* kein JSON */ }
        return { status: response.status, json, text };
    }

    /** Wartet, bis eine Bedingung erfüllt ist (Polling). */
    async function waitFor(predicate, { timeoutMs = 10_000, intervalMs = 10 } = {}) {
        const started = Date.now();
        while (Date.now() - started < timeoutMs) {
            const value = await predicate();
            if (value) return value;
            await new Promise(r => setTimeout(r, intervalMs));
        }
        throw new Error('waitFor: Zeitüberschreitung');
    }

    /** Wartet, bis keine Interaction-Handler mehr laufen und die Queue (stabil) leer ist. */
    async function idle({ timeoutMs = 15_000 } = {}) {
        const currentQueue = () => services.get('queue');
        const quiet = () => {
            const stats = currentQueue().stats();
            return runtime.inflight === 0 && stats.queued === 0 && stats.active === 0 && (stats.delayed === 0 || options.ignoreDelayed);
        };
        const started = Date.now();
        while (Date.now() - started < timeoutMs) {
            if (quiet()) {
                await new Promise(r => setTimeout(r, 40));
                if (quiet()) return;
            }
            await new Promise(r => setTimeout(r, 10));
        }
        throw new Error(`idle: Zeitüberschreitung (${JSON.stringify(currentQueue().stats())}, inflight=${runtime.inflight})`);
    }

    async function stop() {
        await queue.stop({ timeoutMs: 2000 }).catch(() => {});
        deduper.stop();
        await new Promise(resolve => server.close(resolve));
        await api.stop();
        client.rest.clearHashSweeper?.();
        client.rest.clearHandlerSweeper?.();
        client.sweepers?.destroy?.();
    }

    return { api, client, guild, config, queue, runtime, deduper, signer, httpUrl, createPanel, postInteraction, waitFor, idle, stop, store, services };
}

module.exports = { createHarness };
