'use strict';

require('./helpers/env');

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const express = require('express');
const { MessageFlags } = require('discord.js');
const { createVerifier } = require('../interactions/verify');
const { createInteraction } = require('../interactions/factory');
const { createDeduper } = require('../interactions/dedupe');
const { buildInteractionsRouter } = require('../interactions/httpEndpoint');
const { createHarness } = require('./helpers/harness');
const fx = require('./helpers/fixtures');

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

describe('Ed25519-Signaturprüfung', () => {
    const signer = fx.createSigner();
    const verify = createVerifier(signer.publicKeyHex, { maxAgeSeconds: 300 });
    const body = JSON.stringify({ type: 1 });

    test('gültige Signatur', () => {
        const { signature, timestamp } = signer.sign(body);
        assert.deepEqual(verify(signature, timestamp, Buffer.from(body)), { ok: true });
    });

    test('manipulierter Body', () => {
        const { signature, timestamp } = signer.sign(body);
        assert.equal(verify(signature, timestamp, Buffer.from('{"type":2}')).reason, 'bad_signature');
    });

    test('fremder Schlüssel', () => {
        const other = fx.createSigner();
        const { signature, timestamp } = other.sign(body);
        assert.equal(verify(signature, timestamp, Buffer.from(body)).reason, 'bad_signature');
    });

    test('fehlende/kaputte Header', () => {
        assert.equal(verify(undefined, '1', Buffer.from(body)).reason, 'missing_headers');
        assert.equal(verify('zz', '1', Buffer.from(body)).reason, 'malformed');
    });

    test('Replay mit altem Zeitstempel', () => {
        const old = String(Math.floor(Date.now() / 1000) - 600);
        const { signature, timestamp } = signer.sign(body, old);
        assert.equal(verify(signature, timestamp, Buffer.from(body)).reason, 'stale_timestamp');
    });
});

describe('HTTP-Interactions-Endpoint', () => {
    let h;
    before(async () => {
        h = await createHarness({
            autoDeferMs: 300,
            router: async (interaction) => {
                const id = interaction.customId || interaction.commandName;
                if (id === 'fast') return interaction.reply({ content: 'schnell', flags: MessageFlags.Ephemeral });
                if (id === 'slow-reply') {
                    await new Promise(r => setTimeout(r, 600));
                    return interaction.reply({ content: 'langsam', flags: MessageFlags.Ephemeral });
                }
                if (id === 'slow-update') {
                    await new Promise(r => setTimeout(r, 600));
                    return interaction.update({ content: 'aktualisiert', components: [] });
                }
                if (id === 'slow-modal') {
                    await new Promise(r => setTimeout(r, 600));
                    try {
                        await interaction.showModal({ custom_id: 'm', title: 'T', components: [] });
                    } catch (error) {
                        interaction.client.__modalError = error.code;
                    }
                    return undefined;
                }
                if (id === 'silent') return undefined; // Handler antwortet nicht
                if (id === 'slow-silent') {
                    await sleep(600);
                    return undefined; // überzieht die Frist und antwortet nie
                }
                if (id === 'slow-defer-reply') {
                    await sleep(600);
                    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
                    return interaction.editReply({ content: 'fertig' });
                }
                if (id === 'slow-reply-edit') {
                    await sleep(600);
                    await interaction.reply({ content: 'erste', flags: MessageFlags.Ephemeral });
                    return interaction.editReply({ content: 'zweite' });
                }
                if (id === 'closed-reply') {
                    try {
                        await interaction.reply('zu spät');
                    } catch (error) {
                        interaction.client.__closedError = error.code;
                    }
                    return undefined;
                }
                if (id === 'with-file') {
                    return interaction.reply({ content: 'Datei', files: [{ attachment: Buffer.from('hallo'), name: 'a.txt' }] });
                }
                if (id === 'ping') return interaction.reply('pong');
                return undefined;
            },
        });
    });
    after(async () => { await h.stop(); });

    test('PING → PONG', async () => {
        const res = await h.postInteraction({ type: 1, id: fx.snowflake(), token: 'x', application_id: fx.IDS.bot, version: 1 });
        assert.equal(res.status, 200);
        assert.deepEqual(res.json, { type: 1 });
    });

    test('ungültige Signatur → 401 (verlangt Discord bei der Endpoint-Validierung)', async () => {
        const res = await h.postInteraction({ type: 1 }, { signatureOverride: '0'.repeat(128) });
        assert.equal(res.status, 401);
    });

    test('Erstantwort steht im HTTP-Body (kein Callback-POST an Discord)', async () => {
        const payload = fx.buttonInteraction({ customId: 'fast', user: fx.userPayload(fx.snowflake()) });
        const res = await h.postInteraction(payload);
        assert.equal(res.json.type, 4);
        assert.equal(res.json.data.content, 'schnell');
        assert.equal(res.json.data.flags, MessageFlags.Ephemeral);
        assert.equal(h.api.callbacks.filter(c => c.id === payload.id).length, 0);
    });

    test('langsamer Handler: Auto-Defer vor Fristende, reply() wird zu editReply', async () => {
        const payload = fx.commandInteraction({ name: 'slow-reply', user: fx.userPayload(fx.snowflake()) });
        const started = Date.now();
        const res = await h.postInteraction(payload);
        assert.ok(Date.now() - started < 2900, 'Antwort vor der 3-Sekunden-Frist');
        assert.deepEqual(res.json, { type: 5, data: { flags: 64 } });
        await h.idle();
        const edits = h.api.webhookEdits.filter(e => e.token === payload.token);
        assert.equal(edits.at(-1).body.content, 'langsam');
    });

    test('langsamer Komponenten-Handler: deferUpdate, update() wird zu PATCH @original', async () => {
        const payload = fx.buttonInteraction({ customId: 'slow-update', user: fx.userPayload(fx.snowflake()) });
        const res = await h.postInteraction(payload);
        assert.deepEqual(res.json, { type: 6 });
        await h.idle();
        const edits = h.api.webhookEdits.filter(e => e.token === payload.token);
        assert.equal(edits.at(-1).body.content, 'aktualisiert');
    });

    test('Modal nach Auto-Defer → kontrollierter Fehler statt "Interaktion fehlgeschlagen"', async () => {
        const payload = fx.buttonInteraction({ customId: 'slow-modal', user: fx.userPayload(fx.snowflake()) });
        const res = await h.postInteraction(payload);
        assert.equal(res.json.type, 6);
        await h.idle();
        assert.equal(h.client.__modalError, 'INTERACTION_AUTO_DEFERRED');
    });

    test('Handler ohne Antwort → Runtime schließt die Interaction sauber ab', async () => {
        const component = await h.postInteraction(fx.buttonInteraction({ customId: 'silent', user: fx.userPayload(fx.snowflake()) }));
        assert.deepEqual(component.json, { type: 6 });
        const command = await h.postInteraction(fx.commandInteraction({ name: 'silent', user: fx.userPayload(fx.snowflake()) }));
        assert.equal(command.json.type, 4);
        assert.equal(command.json.data.flags, 64);
    });

    test('Antwort mit Datei: Defer im HTTP-Body, Inhalt + Datei per Webhook', async () => {
        const payload = fx.buttonInteraction({ customId: 'with-file', user: fx.userPayload(fx.snowflake()) });
        const res = await h.postInteraction(payload);
        assert.equal(res.json.type, 5);
        await h.idle();
        const edit = h.api.requests.find(r => r.method === 'PATCH' && r.path.includes(payload.token));
        assert.ok(edit, 'PATCH @original erfolgt');
        assert.equal(edit.files, 1);
    });

    test('Deduplizierung über Gateway und HTTP hinweg', async () => {
        const payload = fx.commandInteraction({ name: 'ping', user: fx.userPayload(fx.snowflake()) });
        const res = await h.postInteraction(payload);
        assert.equal(res.json.data.content, 'pong');
        // Dieselbe Interaction kommt (fehlkonfiguriert) zusätzlich über das Gateway an → wird verworfen.
        await h.runtime.handleGateway(createInteraction(h.client, payload));
        assert.equal(h.api.callbacks.filter(c => c.id === payload.id).length, 0);
    });

    test('Komponente nach unsichtbarem Auto-Defer: deferReply/editReply bearbeiten eine eigene Antwort, nie die Komponenten-Nachricht', async () => {
        const payload = fx.buttonInteraction({ customId: 'slow-defer-reply', user: fx.userPayload(fx.snowflake()) });
        const res = await h.postInteraction(payload);
        assert.deepEqual(res.json, { type: 6 });
        await h.idle();
        const followUps = h.api.followUps.filter(f => f.token === payload.token);
        assert.equal(followUps.length, 1, 'eigene Antwortnachricht angelegt');
        assert.equal(followUps[0].body.flags, MessageFlags.Ephemeral, 'Sichtbarkeit wie vom Handler gewünscht');
        assert.equal(followUps[0].wait, 'true');
        const edits = h.api.webhookEdits.filter(e => e.token === payload.token);
        assert.equal(edits.length, 1);
        assert.equal(edits[0].messageId, followUps[0].messageId, 'editReply wurde auf die eigene Antwort umgeleitet');
        assert.equal(edits[0].body.content, 'fertig');
        assert.equal(edits.filter(e => e.messageId === '@original').length, 0, 'Komponenten-Nachricht unverändert');
    });

    test('reply() nach unsichtbarem Auto-Defer → Follow-up; späteres editReply() bearbeitet dieses Follow-up', async () => {
        const payload = fx.buttonInteraction({ customId: 'slow-reply-edit', user: fx.userPayload(fx.snowflake()) });
        const res = await h.postInteraction(payload);
        assert.deepEqual(res.json, { type: 6 });
        await h.idle();
        const followUps = h.api.followUps.filter(f => f.token === payload.token);
        assert.equal(followUps.length, 1);
        assert.equal(followUps[0].body.content, 'erste');
        const edits = h.api.webhookEdits.filter(e => e.token === payload.token);
        assert.deepEqual(edits.map(e => [e.messageId, e.body.content]), [[followUps[0].messageId, 'zweite']]);
    });

    test('Handler überzieht die Frist und antwortet nie → "denkt nach …"-Platzhalter wird aufgelöst', async () => {
        const command = fx.commandInteraction({ name: 'slow-silent', user: fx.userPayload(fx.snowflake()) });
        const res = await h.postInteraction(command);
        assert.deepEqual(res.json, { type: 5, data: { flags: 64 } });
        await h.idle();
        const edits = h.api.webhookEdits.filter(e => e.token === command.token);
        assert.equal(edits.length, 1);
        assert.equal(edits[0].messageId, '@original');
        assert.match(edits[0].body.embeds[0].description, /nicht \(mehr\) verfügbar/);
        assert.equal(edits[0].body.flags, undefined, 'kein Ephemeral-Flag beim Bearbeiten');

        // Komponente (Typ 6) hat keinen sichtbaren Platzhalter → nichts zu bearbeiten.
        const component = fx.buttonInteraction({ customId: 'slow-silent', user: fx.userPayload(fx.snowflake()) });
        assert.deepEqual((await h.postInteraction(component)).json, { type: 6 });
        await h.idle();
        assert.equal(h.api.webhookEdits.filter(e => e.token === component.token).length, 0);
    });

    test('HTTP-Verbindung vor der Erstantwort geschlossen → reply() schlägt kontrolliert fehl', async () => {
        const payload = fx.commandInteraction({ name: 'closed-reply', user: fx.userPayload(fx.snowflake()) });
        const expiredBefore = h.runtime.m.expired.total();
        await h.runtime.handleHttp(payload, async () => false);
        assert.equal(h.client.__closedError, 'INTERACTION_HTTP_CLOSED');
        assert.equal(h.runtime.m.expired.total(), expiredBefore + 1);
        assert.equal(h.api.callbacks.filter(c => c.id === payload.id).length, 0);
    });

    test('Gateway-Interaction: Erstantwort unverändert über den Callback-Endpunkt', async () => {
        const payload = fx.commandInteraction({ name: 'ping', user: fx.userPayload(fx.snowflake()) });
        await h.runtime.handleGateway(createInteraction(h.client, payload));
        const callback = h.api.callbacks.find(c => c.id === payload.id);
        assert.equal(callback.body.type, 4);
        assert.equal(callback.body.data.content, 'pong');
    });
});

describe('Interaction-Factory', () => {
    let h;
    before(async () => { h = await createHarness(); });
    after(async () => { await h.stop(); });

    test('erzeugt die richtigen discord.js-Klassen für alle Interaction-Arten', () => {
        const user = fx.userPayload(fx.snowflake());
        const cases = [
            [fx.commandInteraction({ name: 'x', user }), 'ChatInputCommandInteraction'],
            [fx.buttonInteraction({ customId: 'b', user }), 'ButtonInteraction'],
            [fx.selectInteraction({ customId: 's', values: ['a'], user }), 'StringSelectMenuInteraction'],
            [fx.selectInteraction({ customId: 'u', values: [user.id], user, componentType: 5, resolved: { users: { [user.id]: user } } }), 'UserSelectMenuInteraction'],
            [fx.selectInteraction({ customId: 'r', values: [fx.IDS.staffRole], user, componentType: 6, resolved: { roles: {} } }), 'RoleSelectMenuInteraction'],
            [fx.selectInteraction({ customId: 'c', values: [fx.IDS.logChannel], user, componentType: 8, resolved: { channels: {} } }), 'ChannelSelectMenuInteraction'],
            [fx.modalInteraction({ customId: 'm', fields: { a: 'b' }, user }), 'ModalSubmitInteraction'],
        ];
        for (const [payload, className] of cases) {
            assert.equal(createInteraction(h.client, payload).constructor.name, className);
        }
    });
});

describe('HTTP-Antwort bei Verbindungsabbruch', () => {
    test('respond() kehrt auch nach Abbruch durch den Client zurück (kein hängender Handler)', async () => {
        const signer = fx.createSigner();
        let handlerStarted;
        const started = new Promise(r => { handlerStarted = r; });
        let clientGone;
        const gone = new Promise(r => { clientGone = r; });
        let settle;
        const settled = new Promise(r => { settle = r; });
        const runtime = {
            async handleHttp(payload, respond) {
                handlerStarted();
                await gone;
                await sleep(50);
                const t0 = Date.now();
                const delivered = await respond(200, { type: 4, data: { content: 'zu spät' } });
                const second = await respond(200, { type: 4, data: { content: 'doppelt' } });
                settle({ delivered, second, ms: Date.now() - t0 });
            },
        };
        const app = express();
        app.use(buildInteractionsRouter({ runtime, publicKey: signer.publicKeyHex }));
        const server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
        try {
            const body = JSON.stringify(fx.commandInteraction({ name: 'x', user: fx.userPayload(fx.snowflake()) }));
            const signed = signer.sign(body);
            const req = http.request({
                host: '127.0.0.1',
                port: server.address().port,
                path: '/interactions',
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'Content-Length': Buffer.byteLength(body),
                    'X-Signature-Ed25519': signed.signature,
                    'X-Signature-Timestamp': signed.timestamp,
                },
            });
            req.on('error', () => {});
            req.end(body);
            await started;
            req.destroy();
            clientGone();
            const result = await Promise.race([settled, sleep(3000).then(() => 'hängt')]);
            assert.notEqual(result, 'hängt', 'respond() muss zurückkehren');
            assert.equal(result.delivered, false, 'Antwort konnte nicht zugestellt werden');
            assert.equal(result.second, false, 'zweite Antwort wird ignoriert');
            assert.ok(result.ms < 1000, `kehrt sofort zurück (${result.ms} ms)`);
        } finally {
            server.closeAllConnections?.();
            await new Promise(resolve => server.close(resolve));
        }
    });
});

describe('Deduplizierung', () => {
    test('hängendes Redis blockiert die Erstantwort nicht (Timeout → lokaler Cache)', async () => {
        const deduper = createDeduper({ ttlMs: 60_000, redis: { set: () => new Promise(() => {}) }, redisTimeoutMs: 100 });
        try {
            const t0 = Date.now();
            assert.equal(await deduper.claim('1111111111111111111'), true);
            assert.ok(Date.now() - t0 < 1000, 'Timeout greift');
            assert.equal(await deduper.claim('1111111111111111111'), false, 'lokal weiterhin dedupliziert');
        } finally {
            deduper.stop();
        }
    });

    test('Redis kennt die ID bereits (anderer Prozess) → Duplikat', async () => {
        const deduper = createDeduper({ redis: { set: async () => null } });
        try {
            assert.equal(await deduper.claim('2222222222222222222'), false);
        } finally {
            deduper.stop();
        }
    });
});
