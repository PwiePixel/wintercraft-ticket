'use strict';

require('./helpers/env');

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { createHarness } = require('./helpers/harness');
const fx = require('./helpers/fixtures');
const store = require('../utils/store');

// Rolle, die nur in einem einzigen Panel als Kategorie-Rolle eingetragen ist
const CATEGORY_ROLE = '800000000000000040';
const NO_COLORS = { primary_color: 0, secondary_color: null, tertiary_color: null };

describe('Ticket-Panels löschen (/delete-panel)', () => {
    let h;
    const admin = fx.userPayload(fx.snowflake(), 'admin');
    const asAdmin = { user: admin, roles: [fx.IDS.adminRole], permissions: fx.ALL_PERMS };

    before(async () => {
        h = await createHarness();
        h.guild.roles._add({
            id: CATEGORY_ROLE, name: 'Bewerbungs-Team', permissions: fx.MEMBER_PERMS, position: 2,
            color: 0, colors: NO_COLORS, hoist: false, managed: false, mentionable: true, flags: 0,
        });
    });
    after(async () => { await h.stop(); });

    /** Panel mit veröffentlichter Nachricht im Panel-Kanal. */
    function publishedPanel(options) {
        const panelId = h.createPanel(options);
        const message = h.api.message(fx.IDS.panelChannel, { components: [], flags: 1 << 15 });
        store.savePanel(panelId, { ...store.getPanel(panelId), messageId: message.id });
        return { panelId, messageId: message.id };
    }

    const options = (res) => res.json.data.components?.[0]?.components?.[0]?.options || [];
    const messageDeletes = (messageId) => h.api.requests.filter(r => r.method === 'DELETE' && r.path === `/channels/${fx.IDS.panelChannel}/messages/${messageId}`).length;

    async function confirmDelete(panelId) {
        const payload = fx.buttonInteraction({ customId: `pdel_confirm_${panelId}`, ...asAdmin });
        const res = await h.postInteraction(payload);
        assert.equal(res.json.type, 6);
        await h.idle();
        return h.api.webhookEdits.find(e => e.token === payload.token).body.embeds[0].description;
    }

    test('Auswahl → Rückfrage → Abbrechen: nichts wird gelöscht', async () => {
        const { panelId, messageId } = publishedPanel();

        const open = await h.postInteraction(fx.commandInteraction({ name: 'delete-panel', ...asAdmin }));
        assert.equal(open.json.type, 4);
        assert.equal(open.json.data.flags, 64, 'nur für den Admin sichtbar');
        const option = options(open).find(o => o.value === panelId);
        assert.equal(option.label, 'Test-Panel');
        assert.equal(option.description, '1 Kategorie(n) · in #support', 'Kanalname statt <#id>');

        const confirm = await h.postInteraction(fx.selectInteraction({ customId: 'pdel_pick', values: [panelId], ...asAdmin }));
        assert.equal(confirm.json.type, 7);
        assert.match(confirm.json.data.embeds[0].description, /Panel \*\*Test-Panel\*\* wirklich löschen\?/);
        assert.match(confirm.json.data.embeds[0].description, /Panel-Nachricht in <#\d+> wird gelöscht/);
        assert.deepEqual(confirm.json.data.components[0].components.map(c => c.custom_id), [`pdel_confirm_${panelId}`, 'pdel_cancel']);

        const cancel = await h.postInteraction(fx.buttonInteraction({ customId: 'pdel_cancel', ...asAdmin }));
        assert.equal(cancel.json.type, 7);
        assert.match(cancel.json.data.embeds[0].description, /Abgebrochen/);
        assert.deepEqual(cancel.json.data.components, []);
        assert.ok(store.getPanel(panelId), 'Panel bleibt');
        assert.equal(messageDeletes(messageId), 0, 'Nachricht bleibt');
    });

    test('Löschen: Nachricht und Eintrag weg, nicht mehr in /edit-panel, offener Entwurf verfällt', async () => {
        const { panelId, messageId } = publishedPanel();
        // Jemand hat das Panel gerade in /edit-panel offen.
        const draft = await h.postInteraction(fx.selectInteraction({ customId: 'pb_editpanelpick', values: [panelId], ...asAdmin }));
        assert.equal(draft.json.type, 7);

        await h.postInteraction(fx.selectInteraction({ customId: 'pdel_pick', values: [panelId], ...asAdmin }));
        const text = await confirmDelete(panelId);
        assert.match(text, /Panel \*\*Test-Panel\*\* wurde gelöscht und erscheint nicht mehr in `\/edit-panel`/);
        assert.match(text, /Panel-Nachricht in <#\d+> wurde entfernt/);
        assert.equal(messageDeletes(messageId), 1);
        assert.equal(store.getPanel(panelId, { includeDeleted: true }), null, 'ohne laufende Tickets vollständig entfernt');

        const edit = await h.postInteraction(fx.commandInteraction({ name: 'edit-panel', ...asAdmin }));
        assert.ok(!options(edit).some(o => o.value === panelId), 'nicht mehr in /edit-panel');
        const del = await h.postInteraction(fx.commandInteraction({ name: 'delete-panel', ...asAdmin }));
        assert.ok(!options(del).some(o => o.value === panelId), 'nicht mehr in /delete-panel');

        // Der offene Builder kann das gelöschte Panel nicht wieder anlegen.
        const publish = await h.postInteraction(fx.buttonInteraction({ customId: `pb_publish_${panelId}`, ...asAdmin }));
        assert.match(publish.json.data.embeds[0].description, /abgelaufen/);
        assert.equal(store.getPanel(panelId, { includeDeleted: true }), null);

        // Ein zweiter Klick auf „Endgültig löschen“ ändert nichts mehr.
        assert.match(await confirmDelete(panelId), /existiert nicht mehr/);
        assert.equal(messageDeletes(messageId), 1);
    });

    test('Laufende Tickets: funktionieren weiter, Panel öffnet keine neuen, Eintrag verschwindet mit dem letzten Ticket', async () => {
        const { panelId } = publishedPanel({
            categories: [{ id: 'catbewerbung', label: 'Bewerbung', description: 'Bewerben', emoji: null, roleIds: [CATEGORY_ROLE], logChannelId: null, questions: [] }],
        });
        const otherPanelId = h.createPanel();
        const openTicket = async (id) => {
            await h.postInteraction(fx.buttonInteraction({ customId: `applicationstart_${id}`, user: fx.userPayload(fx.snowflake()) }));
            await h.idle();
            return store.getAllTicketsFlat().find(t => t.panelId === id).channelId;
        };
        const channelId = await openTicket(panelId);
        const otherChannelId = await openTicket(otherPanelId);

        const confirm = await h.postInteraction(fx.selectInteraction({ customId: 'pdel_pick', values: [panelId], ...asAdmin }));
        assert.match(confirm.json.data.embeds[0].description, /1 laufende\(s\) Ticket\(s\) aus diesem Panel bleiben bestehen/);
        assert.match(await confirmDelete(panelId), /1 laufende\(s\) Ticket\(s\) aus diesem Panel bleiben bestehen/);
        assert.equal(store.getPanel(panelId), null, 'für alle Abläufe gelöscht');
        assert.ok(store.getPanel(panelId, { includeDeleted: true }).deletedAt, 'für das laufende Ticket aufbewahrt');

        // Über die alte Panel-Nachricht entstehen keine neuen Tickets mehr.
        const late = await h.postInteraction(fx.buttonInteraction({ customId: `applicationstart_${panelId}`, user: fx.userPayload(fx.snowflake()) }));
        assert.match(late.json.data.embeds[0].description, /veraltet oder wurde nicht gefunden/);
        assert.equal(store.getAllTicketsFlat().filter(t => t.panelId === panelId).length, 1);

        // Das Team mit nur der Kategorie-Rolle arbeitet im laufenden Ticket weiter.
        const team = { user: fx.userPayload(fx.snowflake(), 'bewerbungsteam'), roles: [CATEGORY_ROLE] };
        const priority = await h.postInteraction(fx.selectInteraction({ customId: 'ticket_priority', values: ['high'], channelId, ...team }));
        assert.equal(priority.json.type, 5);
        await h.idle();
        assert.equal(store.getTicket(channelId).priority, 'high');

        // Ist das letzte Ticket archiviert, verschwinden Eintrag und Team-Rechte dieses Panels.
        store.deleteTicket(channelId);
        assert.equal(store.getPanel(panelId, { includeDeleted: true }), null);
        const denied = await h.postInteraction(fx.selectInteraction({ customId: 'ticket_priority', values: ['high'], channelId: otherChannelId, ...team }));
        assert.match(denied.json.data.embeds[0].description, /Nur das Team/);
    });

    test('Nachricht schon weg oder nicht löschbar: Panel wird trotzdem gelöscht, Hinweis an den Admin', async () => {
        const gone = publishedPanel();
        h.api.messages.set(fx.IDS.panelChannel, h.api.messages.get(fx.IDS.panelChannel).filter(m => m.id !== gone.messageId));
        h.api.failNext({ method: 'DELETE', route: '/channels/:id/messages/:id', status: 404, code: 10008, message: 'Unknown Message' });
        assert.match(await confirmDelete(gone.panelId), /Panel-Nachricht war bereits gelöscht/);
        assert.equal(store.getPanel(gone.panelId), null);

        const locked = publishedPanel();
        h.api.failNext({ method: 'DELETE', route: '/channels/:id/messages/:id', status: 403, code: 50013, message: 'Missing Permissions' });
        const text = await confirmDelete(locked.panelId);
        assert.match(text, /konnte nicht gelöscht werden – bitte von Hand löschen/);
        assert.equal(store.getPanel(locked.panelId), null, 'Panel trotzdem gelöscht');
    });
});
