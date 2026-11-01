'use strict';

process.env.REST_MAX_RATE_LIMIT_WAIT_MS = '1500';
require('./helpers/env');

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { createHarness } = require('./helpers/harness');
const { buttonInteraction, modalInteraction, selectInteraction, userPayload, snowflake, IDS } = require('./helpers/fixtures');
const store = require('../utils/store');
const { registry } = require('../core/metrics');
const { LocalQueue } = require('../queue/localQueue');
const { registerCreationJobs, topicMarker, buildTopic } = require('../tickets/creation');
const { registerLifecycleJobs } = require('../utils/ticket');
const services = require('../core/services');

const CHANNEL_CREATE = ['POST', '/guilds/:id/channels'];

function newUser() {
    return userPayload(snowflake());
}

function editsFor(api, payload) {
    return api.webhookEdits.filter(e => e.token === payload.token);
}

function lastEditText(api, payload) {
    const edits = editsFor(api, payload);
    const last = edits[edits.length - 1];
    return last?.body?.embeds?.[0]?.description || last?.body?.content || '';
}

describe('Ticket-System (Ende-zu-Ende über HTTP-Interactions)', () => {
    let h;
    before(async () => { h = await createHarness(); });
    after(async () => { await h.stop(); });

    test('Einzelnes Ticket: Defer im HTTP-Body, Kanal + Setup + Link', async () => {
        const panelId = h.createPanel();
        const user = newUser();
        const payload = buttonInteraction({ customId: `applicationstart_${panelId}`, user });
        const res = await h.postInteraction(payload);
        assert.equal(res.status, 200);
        assert.deepEqual(res.json, { type: 5, data: { flags: 64 } });

        await h.idle();
        const creates = h.api.requestsFor(...CHANNEL_CREATE).filter(r => r.body?.topic?.includes(`(${user.id})`));
        assert.equal(creates.length, 1);
        const channelId = h.store.getAllTicketsFlat().find(t => t.openerId === user.id).channelId;
        const ticket = h.store.getTicket(channelId);
        assert.equal(ticket.status, 'open');
        assert.ok(ticket.setup.welcomeMessageId, 'Willkommensnachricht gesendet');
        assert.equal(ticket.setup.pinged, true);
        assert.match(lastEditText(h.api, payload), new RegExp(`<#${channelId}>`));
        const creation = h.store.getTicketCreation(ticket.creationId);
        assert.equal(creation.status, 'created');
        assert.equal(creation.webhook, null, 'Interaction-Token wird nach Abschluss gelöscht');
    });

    test('Szenario A: 50 Nutzer gleichzeitig → 50 Tickets, eindeutige Nummern', async () => {
        const panelId = h.createPanel();
        const users = Array.from({ length: 50 }, newUser);
        const payloads = users.map(user => buttonInteraction({ customId: `applicationstart_${panelId}`, user }));
        const responses = await Promise.all(payloads.map(p => h.postInteraction(p)));
        assert.ok(responses.every(r => r.status === 200 && r.json.type === 5));

        await h.idle({ timeoutMs: 30_000 });
        const tickets = h.store.getAllTicketsFlat().filter(t => t.panelId === panelId);
        assert.equal(tickets.length, 50);
        const numbers = tickets.map(t => t.ticketNumber).sort((a, b) => a - b);
        assert.deepEqual(numbers, Array.from({ length: 50 }, (_, i) => i + 1));
        for (const p of payloads) assert.match(lastEditText(h.api, p), /Dein Ticket wurde erstellt/);
    });

    test('Szenario B: Mehrfachklick derselben Person → genau ein Ticket', async () => {
        const panelId = h.createPanel();
        const user = newUser();
        const clicks = Array.from({ length: 6 }, () => buttonInteraction({ customId: `applicationstart_${panelId}`, user }));
        await Promise.all(clicks.map(p => h.postInteraction(p)));
        await h.idle();

        const tickets = h.store.getAllTicketsFlat().filter(t => t.panelId === panelId && t.openerId === user.id);
        assert.equal(tickets.length, 1);
        const texts = clicks.map(p => lastEditText(h.api, p));
        assert.equal(texts.filter(t => /Dein Ticket wurde erstellt/.test(t)).length, 1);
        assert.equal(texts.filter(t => /wird gerade erstellt|bereits ein offenes Ticket/.test(t)).length, 5);

        // Späterer Klick: Hinweis auf das bestehende offene Ticket statt eines zweiten.
        const later = buttonInteraction({ customId: `applicationstart_${panelId}`, user });
        await h.postInteraction(later);
        await h.idle();
        assert.match(lastEditText(h.api, later), new RegExp(`bereits ein offenes Ticket: <#${tickets[0].channelId}>`));
        assert.equal(h.store.getAllTicketsFlat().filter(t => t.panelId === panelId).length, 1);
    });

    test('Szenario C: erneute Zustellung derselben Interaction (Replay) → 409, kein zweites Ticket', async () => {
        const panelId = h.createPanel();
        const user = newUser();
        const payload = buttonInteraction({ customId: `applicationstart_${panelId}`, user });
        const first = await h.postInteraction(payload);
        const replay = await h.postInteraction(payload);
        assert.equal(first.status, 200);
        assert.equal(replay.status, 409);
        await h.idle();
        assert.equal(h.store.getAllTicketsFlat().filter(t => t.panelId === panelId).length, 1);
    });

    test('Szenario C: zu alte Signatur (Zeitstempel) wird abgewiesen', async () => {
        const panelId = h.createPanel();
        const payload = buttonInteraction({ customId: `applicationstart_${panelId}`, user: newUser() });
        const old = String(Math.floor(Date.now() / 1000) - 3600);
        const res = await h.postInteraction(payload, { timestampOverride: old });
        assert.equal(res.status, 401);
        assert.equal(h.store.getAllTicketsFlat().filter(t => t.panelId === panelId).length, 0);
    });

    test('Szenario C: verspätete Gateway-Interaction (10062) → kein Ticket', async () => {
        const panelId = h.createPanel();
        const payload = buttonInteraction({ customId: `applicationstart_${panelId}`, user: newUser() });
        h.api.failNext({ method: 'POST', route: '/interactions/:id/:token/callback', status: 404, code: 10062, message: 'Unknown interaction' });
        const { createInteraction } = require('../interactions/factory');
        await h.runtime.handleGateway(createInteraction(h.client, payload));
        await h.idle();
        assert.equal(h.store.getAllTicketsFlat().filter(t => t.panelId === panelId).length, 0);
        assert.ok(registry.get('interactions_expired_total').total() >= 1);
    });

    test('Szenario D: Datenbank nicht beschreibbar → sauberer Abbruch + Zähler-Rollback', async () => {
        const panelId = h.createPanel();
        const user = newUser();
        store._setWriteFaultInjector(async () => { const e = new Error('EIO: simulierter Plattenfehler'); e.code = 'EIO'; throw e; });
        const payload = buttonInteraction({ customId: `applicationstart_${panelId}`, user });
        await h.postInteraction(payload);
        await h.waitFor(() => /Datenbank vorübergehend nicht erreichbar/.test(lastEditText(h.api, payload)), { timeoutMs: 8000 });
        store._setWriteFaultInjector(null);
        await store.flush({ timeoutMs: 8000 });
        assert.equal(h.store.getAllTicketsFlat().filter(t => t.panelId === panelId).length, 0);
        assert.equal(h.api.requestsFor(...CHANNEL_CREATE).filter(r => r.body?.topic?.includes(`(${user.id})`)).length, 0);

        // Danach funktioniert es wieder – und die Nummer wurde zurückgegeben (#0001).
        const retry = buttonInteraction({ customId: `applicationstart_${panelId}`, user });
        await h.postInteraction(retry);
        await h.idle();
        const tickets = h.store.getAllTicketsFlat().filter(t => t.panelId === panelId);
        assert.equal(tickets.length, 1);
        assert.equal(tickets[0].ticketNumber, 1);
    });

    test('Szenario D: kurzer Ausfall (< 3 s) wird überbrückt', async () => {
        const panelId = h.createPanel();
        let failures = 2;
        store._setWriteFaultInjector(async () => {
            if (failures-- > 0) throw Object.assign(new Error('EAGAIN'), { code: 'EAGAIN' });
        });
        const payload = buttonInteraction({ customId: `applicationstart_${panelId}`, user: newUser() });
        await h.postInteraction(payload);
        await h.idle();
        store._setWriteFaultInjector(null);
        assert.equal(h.store.getAllTicketsFlat().filter(t => t.panelId === panelId).length, 1);
        assert.match(lastEditText(h.api, payload), /Dein Ticket wurde erstellt/);
    });

    test('Szenario E: HTTP 429 auf Kanalerstellung → automatischer Retry, Ticket entsteht', async () => {
        const panelId = h.createPanel();
        const before429 = registry.get('discord_rest_429_total')?.total() ?? 0;
        h.api.failNext({ method: 'POST', route: '/guilds/:id/channels', status: 429, retryAfter: 1 });
        const payload = buttonInteraction({ customId: `applicationstart_${panelId}`, user: newUser() });
        await h.postInteraction(payload);
        await h.idle({ timeoutMs: 15_000 });
        assert.equal(h.store.getAllTicketsFlat().filter(t => t.panelId === panelId).length, 1);
        assert.match(lastEditText(h.api, payload), /Dein Ticket wurde erstellt/);
        void before429;
    });

    test('Szenario E: langes Rate-Limit → nicht blockierend, Job wird zeitversetzt wiederholt', async () => {
        const panelId = h.createPanel();
        // retry_after 3 s > REST_MAX_RATE_LIMIT_WAIT_MS (1,5 s) → RateLimitError → Job-Retry statt Blockieren
        h.api.failNext({ method: 'POST', route: '/guilds/:id/channels', status: 429, retryAfter: 3 });
        const payload = buttonInteraction({ customId: `applicationstart_${panelId}`, user: newUser() });
        await h.postInteraction(payload);
        await h.waitFor(() => /Gerade werden sehr viele Tickets erstellt/.test(editsFor(h.api, payload).map(e => e.body?.embeds?.[0]?.description).join('\n')), { timeoutMs: 8000 });
        await h.idle({ timeoutMs: 20_000 });
        assert.equal(h.store.getAllTicketsFlat().filter(t => t.panelId === panelId).length, 1);
        assert.match(lastEditText(h.api, payload), /Dein Ticket wurde erstellt/);
    });

    test('Formular-Kategorie: Modal → Antworten-Embed im Ticket', async () => {
        const panelId = h.createPanel({
            categories: [
                { id: 'catform', label: 'Technik', description: 'Technik', emoji: null, roleIds: [IDS.techRole], logChannelId: null, questions: ['Was ist dein Anliegen?'] },
                { id: 'catother', label: 'Support', description: 'Support', emoji: null, roleIds: [IDS.staffRole], logChannelId: null, questions: [] },
            ],
        });
        const user = newUser();
        const select = selectInteraction({ customId: `application_category_select_${panelId}`, values: [`${panelId}_0`], user });
        const modalResponse = await h.postInteraction(select);
        assert.equal(modalResponse.json.type, 9, 'Modal wird direkt als HTTP-Antwort gezeigt');
        assert.equal(modalResponse.json.data.custom_id, `ticket_openform_${panelId}_0`);

        const submit = modalInteraction({ customId: `ticket_openform_${panelId}_0`, fields: { q0: 'Server laggt' }, user });
        const res = await h.postInteraction(submit);
        assert.equal(res.json.type, 5);
        await h.idle();
        const ticket = h.store.getAllTicketsFlat().find(t => t.panelId === panelId);
        assert.ok(ticket.setup.answersMessageId);
        const answers = h.api.messages.get(ticket.channelId).find(m => m.embeds?.[0]?.title === '📝 Angaben beim Öffnen');
        assert.match(answers.embeds[0].description, /Server laggt/);
    });

    test('Reset-Option im Auswahlmenü erstellt kein Ticket', async () => {
        const panelId = h.createPanel();
        const payload = selectInteraction({ customId: `application_category_select_${panelId}`, values: [`${panelId}_reset`], user: newUser() });
        const res = await h.postInteraction(payload);
        assert.deepEqual(res.json, { type: 6 });
        await h.idle();
        assert.equal(h.store.getAllTicketsFlat().filter(t => t.panelId === panelId).length, 0);
    });
});

describe('Szenario F: Neustart während der Ticket-Erstellung', () => {
    let h;
    before(async () => { h = await createHarness({ startQueue: false }); });
    after(async () => { await h.stop(); });

    function pendingCreation({ panelId, user, status = 'pending', ticketNumber }) {
        const creation = store.createTicketCreation({
            id: `tc_restart_${snowflake()}`,
            interactionId: snowflake(),
            guildId: IDS.guild,
            userId: user.id,
            userTag: user.username,
            username: user.username,
            panelId,
            categoryId: 'restartcat',
            categoryLabel: 'Support',
            roleIds: [IDS.staffRole],
            logChannelId: null,
            answers: [],
            ticketNumber,
            userTicketCount: 1,
            status,
            attempts: 0,
            webhook: null,
        });
        return creation;
    }

    test('F1: Erstellung angefordert, Prozess stirbt vor dem Job → wird nach Start fortgesetzt', async () => {
        const user = newUser();
        const creation = pendingCreation({ panelId: 'restartpanel1', user, ticketNumber: 901 });
        await store.flush();
        await h.queue.start(); // "Neustart": Queue startet erst jetzt (wie nach ClientReady)
        const { recoverTicketCreations } = require('../tickets/creation');
        const result = await recoverTicketCreations();
        assert.equal(result.resumed, 1);
        await h.idle();
        assert.equal(store.getTicketCreation(creation.id).status, 'created');
        assert.equal(h.api.requestsFor(...CHANNEL_CREATE).filter(r => r.body?.topic?.includes(`(${user.id})`)).length, 1);
    });

    test('F2: Kanal wurde angelegt, Prozess starb vor dem Speichern → Kanal wird wiedergefunden, kein Duplikat', async () => {
        await h.queue.start();
        const user = newUser();
        const creation = pendingCreation({ panelId: 'restartpanel2', user, status: 'creating', ticketNumber: 902 });
        // Simuliert: Discord hat den Kanal angelegt; nach dem Neustart liefert GUILD_CREATE ihn im Cache.
        const raw = {
            id: snowflake(), type: 0, guild_id: IDS.guild, name: 'support-orphan', parent_id: IDS.ticketCategory, position: 50,
            topic: buildTopic({ userTag: user.username, userId: user.id, label: 'Support', ticketNumber: 902, userTicketCount: 1 }),
            permission_overwrites: [],
        };
        h.api.channels.set(raw.id, raw);
        h.client.channels._add(raw, h.guild);
        assert.ok(raw.topic.includes(topicMarker(creation)));
        const createsBefore = h.api.requestsFor(...CHANNEL_CREATE).length;

        const { recoverTicketCreations } = require('../tickets/creation');
        await recoverTicketCreations();
        await h.idle();
        assert.equal(h.api.requestsFor(...CHANNEL_CREATE).length, createsBefore, 'kein zweiter Kanal');
        const ticket = store.getTicket(raw.id);
        assert.ok(ticket, 'Ticket-Datensatz für wiedergefundenen Kanal angelegt');
        assert.ok(ticket.setup.welcomeMessageId);
        assert.equal(store.getTicketCreation(creation.id).status, 'created');
    });

    test('F3: Absturz mitten im Setup → bereits gesendete Schritte werden nicht wiederholt', async () => {
        await h.queue.start();
        const user = newUser();
        const creation = pendingCreation({ panelId: 'restartpanel3', user, status: 'creating', ticketNumber: 903 });
        const raw = { id: snowflake(), type: 0, guild_id: IDS.guild, name: 'support-half', parent_id: IDS.ticketCategory, position: 51, topic: 'x', permission_overwrites: [] };
        h.api.channels.set(raw.id, raw);
        h.client.channels._add(raw, h.guild);
        store.updateTicketCreation(creation.id, { channelId: raw.id });
        store.saveTicket(raw.id, { guildId: IDS.guild, openerId: user.id, roleIds: [IDS.staffRole], label: 'Support', status: 'open', categoryId: 'restartcat', creationId: creation.id, setup: { welcomeMessageId: 'already-sent' } });

        const { recoverTicketCreations } = require('../tickets/creation');
        await recoverTicketCreations();
        await h.idle();
        const posted = (h.api.messages.get(raw.id) || []);
        assert.equal(posted.filter(m => m.flags & (1 << 15)).length, 0, 'Willkommensnachricht nicht erneut gesendet');
        assert.equal(store.getTicket(raw.id).setup.pinged, true);
        assert.equal(store.getTicketCreation(creation.id).status, 'created');
    });

    test('F5: Kanal wurde während der Einrichtung gelöscht → kein Ersatzkanal, Erstellung abgeschlossen', async () => {
        await h.queue.start();
        const user = newUser();
        const creation = pendingCreation({ panelId: 'restartpanel5', user, status: 'creating', ticketNumber: 905 });
        // Kanal-ID ist gespeichert, der Kanal existiert aber weder im Cache noch bei Discord (10003).
        store.updateTicketCreation(creation.id, { channelId: snowflake(), webhook: { applicationId: IDS.bot, token: 'abc', expiresAt: Date.now() + 60_000 } });
        const createsBefore = h.api.requestsFor(...CHANNEL_CREATE).length;

        const { recoverTicketCreations } = require('../tickets/creation');
        await recoverTicketCreations();
        await h.idle();
        assert.equal(h.api.requestsFor(...CHANNEL_CREATE).length, createsBefore, 'kein Ersatzkanal');
        const done = store.getTicketCreation(creation.id);
        assert.equal(done.status, 'created');
        assert.equal(done.channelGone, true);
        assert.equal(done.webhook, null, 'Interaction-Token gelöscht');
    });

    test('F4: Job steht nach Absturz auf "running" → neue Queue nimmt ihn wieder auf', async () => {
        const user = newUser();
        const creation = pendingCreation({ panelId: 'restartpanel4', user, ticketNumber: 904 });
        const job = store.jobStore.put({
            id: `job-crashed-${snowflake()}`, seq: 1e9, type: 'ticket.create', key: `ticket-create:${creation.id}`, groupKey: null,
            payload: { creationId: creation.id }, status: 'running', attempts: 1, defers: 0, maxAttempts: 5,
            runAt: Date.now(), createdAt: Date.now(), updatedAt: Date.now(), lastError: null,
        });
        await h.queue.stop();
        const fresh = new LocalQueue({ jobStore: store.jobStore });
        registerCreationJobs(fresh);
        registerLifecycleJobs(fresh);
        services.set('queue', fresh);
        fresh.start();
        await fresh.waitFor(job.id);
        assert.equal(store.getTicketCreation(creation.id).status, 'created');
        await fresh.stop();
        services.set('queue', h.queue);
        await h.queue.start();
    });
});

describe('Kategorie-Limit (50 Kanäle) bei paralleler Erstellung', () => {
    let h;
    before(async () => { h = await createHarness({ ticketConcurrency: 4, latencyMs: 15 }); });
    after(async () => { await h.stop(); });

    function addCategory(name) {
        const raw = { id: snowflake(), type: 4, guild_id: IDS.guild, name, position: 0, permission_overwrites: [] };
        h.api.channels.set(raw.id, raw);
        h.client.channels._add(raw, h.guild);
        return raw.id;
    }

    function addChildren(parentId, count, { inCache = true } = {}) {
        for (let i = 0; i < count; i++) {
            const raw = { id: snowflake(), type: 0, guild_id: IDS.guild, name: `bestand-${i}`, parent_id: parentId, position: 100 + i, permission_overwrites: [] };
            h.api.channels.set(raw.id, raw);
            if (inCache) h.client.channels._add(raw, h.guild);
        }
    }

    const rejectedCreates = () => h.api.requests.filter(r => r.method === 'POST' && r.route === '/guilds/:id/channels' && r.status === 400);

    test('48 belegte Plätze + 4 gleichzeitige Tickets → keine Ablehnung, Überlauf-Kategorie übernimmt', async () => {
        const categoryId = addCategory('Tickets-Race');
        store.updateSettings(IDS.guild, { ticketCategoryId: categoryId, ticketOverflowCategoryIds: [] });
        addChildren(categoryId, 48);
        const rejectedBefore = rejectedCreates().length;
        const panelId = h.createPanel();
        const payloads = Array.from({ length: 4 }, () => buttonInteraction({ customId: `applicationstart_${panelId}`, user: newUser() }));
        await Promise.all(payloads.map(p => h.postInteraction(p)));
        await h.idle({ timeoutMs: 15_000 });

        const tickets = store.getAllTicketsFlat().filter(t => t.panelId === panelId);
        assert.equal(tickets.length, 4);
        const parents = tickets.map(t => h.guild.channels.cache.get(t.channelId).parentId);
        const overflowIds = store.getSettings(IDS.guild).ticketOverflowCategoryIds;
        assert.equal(overflowIds.length, 1, 'genau eine Überlauf-Kategorie');
        assert.equal(parents.filter(p => p === categoryId).length, 2, 'Hauptkategorie bis 50 aufgefüllt');
        assert.equal(parents.filter(p => p === overflowIds[0]).length, 2);
        assert.equal(rejectedCreates().length - rejectedBefore, 0, 'keine Ablehnung durch das Kategorie-Limit');
        for (const p of payloads) assert.match(lastEditText(h.api, p), /Dein Ticket wurde erstellt/);
    });

    test('Cache kennt nicht alle Kanäle → Discord meldet "voll" → nächste Kategorie, Ticket entsteht trotzdem', async () => {
        const categoryId = addCategory('Tickets-Cache');
        store.updateSettings(IDS.guild, { ticketCategoryId: categoryId, ticketOverflowCategoryIds: [] });
        addChildren(categoryId, 47);
        addChildren(categoryId, 3, { inCache: false }); // bei Discord 50 = voll, im Cache nur 47
        const rejectedBefore = rejectedCreates().length;
        const panelId = h.createPanel();
        const payload = buttonInteraction({ customId: `applicationstart_${panelId}`, user: newUser() });
        await h.postInteraction(payload);
        await h.idle({ timeoutMs: 15_000 });

        const ticket = store.getAllTicketsFlat().find(t => t.panelId === panelId);
        assert.ok(ticket, 'Ticket wurde erstellt');
        assert.notEqual(h.guild.channels.cache.get(ticket.channelId).parentId, categoryId);
        assert.ok(rejectedCreates().length - rejectedBefore >= 1, 'Discord hat die volle Kategorie gemeldet');
        assert.equal(store.getTicketCreation(ticket.creationId).status, 'created');
        assert.match(lastEditText(h.api, payload), /Dein Ticket wurde erstellt/);
    });
});

describe('Antwortziel nach unsichtbarem Auto-Defer', () => {
    let h;
    before(async () => {
        const { route } = require('../events/interactionCreate');
        h = await createHarness({
            autoDeferMs: 20,
            // Langsamer Start: Die Runtime bestätigt den Button vorher unsichtbar (Typ 6).
            router: async (interaction, client) => {
                await new Promise(r => setTimeout(r, 120));
                return route(interaction, client);
            },
        });
    });
    after(async () => { await h.stop(); });

    test('Ticket-Button: Link landet in der eigenen Antwort, die Panel-Nachricht bleibt unverändert', async () => {
        const panelId = h.createPanel();
        const payload = buttonInteraction({ customId: `applicationstart_${panelId}`, user: newUser() });
        const res = await h.postInteraction(payload);
        assert.deepEqual(res.json, { type: 6 });
        await h.idle();

        const followUp = h.api.followUps.find(f => f.token === payload.token);
        assert.ok(followUp, 'eigene Antwortnachricht angelegt');
        const edits = editsFor(h.api, payload);
        assert.ok(edits.length >= 1);
        assert.ok(edits.every(e => e.messageId === followUp.messageId), 'keine Bearbeitung von @original (Panel-Nachricht)');
        assert.match(lastEditText(h.api, payload), /Dein Ticket wurde erstellt/);
    });
});
