'use strict';

require('./helpers/env');

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { createHarness } = require('./helpers/harness');
const fx = require('./helpers/fixtures');
const store = require('../utils/store');
const { handleVoiceStateUpdate } = require('../utils/tempvoice');
const { Collection } = require('discord.js');

const admin = fx.userPayload(fx.snowflake(), 'admin');
const asAdmin = { roles: [fx.IDS.adminRole], permissions: fx.ALL_PERMS };

describe('Slash-Commands, Buttons, Select-Menüs und Modals (über HTTP)', () => {
    let h;
    before(async () => { h = await createHarness(); });
    after(async () => { await h.stop(); });

    test('/setup → Übersicht; Rollen- und Kanal-Auswahl speichern Einstellungen', async () => {
        const res = await h.postInteraction(fx.commandInteraction({ name: 'setup', user: admin, ...asAdmin }));
        assert.equal(res.json.type, 4);
        assert.equal(res.json.data.flags, 64);
        assert.match(res.json.data.embeds[0].title, /Setup/);

        const edit = await h.postInteraction(fx.buttonInteraction({ customId: 'setup_edit_ticketStaffRoleId', user: admin, ...asAdmin }));
        assert.equal(edit.json.type, 6, 'deferUpdate');
        await h.idle();

        const role = await h.postInteraction(fx.selectInteraction({
            customId: 'setup_select_ticketStaffRoleId', values: [fx.IDS.staffRole], componentType: 6, user: admin, ...asAdmin,
            resolved: { roles: {} },
        }));
        assert.equal(role.json.type, 6);
        await h.idle();
        assert.equal(store.getSettings(fx.IDS.guild).ticketStaffRoleId, fx.IDS.staffRole);

        const channel = await h.postInteraction(fx.selectInteraction({
            customId: 'setup_select_modLogChannelId', values: [fx.IDS.logChannel], componentType: 8, user: admin, ...asAdmin,
            resolved: { channels: { [fx.IDS.logChannel]: { id: fx.IDS.logChannel, type: 0, name: 'ticket-log', permissions: fx.ALL_PERMS } } },
        }));
        assert.equal(channel.json.type, 6);
        await h.idle();
        assert.equal(store.getSettings(fx.IDS.guild).modLogChannelId, fx.IDS.logChannel);
    });

    test('Setup: manipulierte Feldnamen (Prototype-Keys) werden ignoriert', async () => {
        await h.postInteraction(fx.buttonInteraction({ customId: 'setup_reset_constructor', user: admin, ...asAdmin }));
        await h.postInteraction(fx.buttonInteraction({ customId: 'setup_reset___proto__', user: admin, ...asAdmin }));
        await h.idle();
        const settings = store.getSettings(fx.IDS.guild);
        assert.ok(!Object.prototype.hasOwnProperty.call(settings, 'constructor'));
        assert.ok(!Object.prototype.hasOwnProperty.call(settings, '__proto__'));
    });

    test('Panel-Builder komplett: Modal → Kategorie (Modal) → Rollen → Zielkanal → Veröffentlichen', async () => {
        const open = await h.postInteraction(fx.commandInteraction({ name: 'create-panel', user: admin, ...asAdmin }));
        assert.equal(open.json.type, 9, 'Modal');
        assert.equal(open.json.data.custom_id, 'pb_create');

        const created = await h.postInteraction(fx.modalInteraction({ customId: 'pb_create', fields: { panel_text: '# Hilfe', panel_name: 'Haupt' }, user: admin, fromMessage: false, ...asAdmin }));
        assert.equal(created.json.type, 4);
        const addButton = created.json.data.components.flatMap(r => r.components).find(c => c.custom_id?.startsWith('pb_addcat_'));
        const draftId = addButton.custom_id.slice('pb_addcat_'.length);

        const catModal = await h.postInteraction(fx.buttonInteraction({ customId: `pb_addcat_${draftId}`, user: admin, ...asAdmin }));
        assert.equal(catModal.json.type, 9);
        const catSubmit = await h.postInteraction(fx.modalInteraction({
            customId: `pb_catmodal_${draftId}`,
            fields: { cat_name: 'Technik', cat_desc: 'Server-Probleme', cat_emoji: '', cat_questions: 'Was ist passiert?' },
            user: admin, ...asAdmin,
        }));
        assert.equal(catSubmit.json.type, 7, 'Builder-Nachricht aktualisiert');

        const roles = await h.postInteraction(fx.selectInteraction({ customId: `pb_catrole_${draftId}`, values: [fx.IDS.techRole], componentType: 6, user: admin, ...asAdmin, resolved: { roles: {} } }));
        assert.equal(roles.json.type, 7);
        const target = await h.postInteraction(fx.selectInteraction({
            customId: `pb_channel_${draftId}`, values: [fx.IDS.panelChannel], componentType: 8, user: admin, ...asAdmin,
            resolved: { channels: { [fx.IDS.panelChannel]: { id: fx.IDS.panelChannel, type: 0, name: 'support', permissions: fx.ALL_PERMS } } },
        }));
        assert.equal(target.json.type, 7);

        // Fremde Person darf den Entwurf nicht veröffentlichen.
        const intruder = await h.postInteraction(fx.buttonInteraction({ customId: `pb_publish_${draftId}`, user: fx.userPayload(fx.snowflake()), ...asAdmin }));
        assert.match(intruder.json.data.embeds[0].description, /gehört einer anderen Person/);

        const publish = await h.postInteraction(fx.buttonInteraction({ customId: `pb_publish_${draftId}`, user: admin, ...asAdmin }));
        assert.equal(publish.json.type, 6);
        await h.idle();
        const panel = store.getPanel(draftId);
        assert.equal(panel.categories[0].label, 'Technik');
        assert.deepEqual(panel.categories[0].roleIds, [fx.IDS.techRole]);
        assert.deepEqual(panel.categories[0].questions, ['Was ist passiert?']);
        assert.ok(panel.messageId, 'Panel-Nachricht gesendet');
    });

    test('/edit-panel: Panel-Text ändern → bestehende Panel-Nachricht wird aktualisiert', async () => {
        const panelId = h.createPanel();
        const published = h.api.message(fx.IDS.panelChannel, { components: [], flags: 1 << 15 });
        store.savePanel(panelId, { ...store.getPanel(panelId), messageId: published.id });

        const open = await h.postInteraction(fx.commandInteraction({ name: 'edit-panel', user: admin, ...asAdmin }));
        assert.equal(open.json.type, 4);
        const picked = await h.postInteraction(fx.selectInteraction({ customId: 'pb_editpanelpick', values: [panelId], user: admin, ...asAdmin }));
        assert.equal(picked.json.type, 7);
        assert.ok(picked.json.data.components.flatMap(r => r.components).some(c => c.custom_id === `pb_edittext_${panelId}`), 'Button „Panel-Text“');
        assert.ok(picked.json.data.components.every(r => r.components.length <= 5), 'höchstens 5 Elemente pro Zeile');

        // Formular ist mit dem bisherigen Text und Namen vorausgefüllt
        const modal = await h.postInteraction(fx.buttonInteraction({ customId: `pb_edittext_${panelId}`, user: admin, ...asAdmin }));
        assert.equal(modal.json.type, 9, 'Modal');
        assert.equal(modal.json.data.custom_id, `pb_textmodal_${panelId}`);
        const inputs = Object.fromEntries(modal.json.data.components.map(r => [r.components[0].custom_id, r.components[0]]));
        assert.equal(inputs.panel_text.value, '# Support');
        assert.equal(inputs.panel_text.max_length, 3500);
        assert.equal(inputs.panel_name.value, 'Test-Panel');

        // Fremde Person darf den Text nicht ändern
        const intruder = await h.postInteraction(fx.modalInteraction({ customId: `pb_textmodal_${panelId}`, fields: { panel_text: 'Gekapert', panel_name: '' }, user: fx.userPayload(fx.snowflake()), ...asAdmin }));
        assert.match(intruder.json.data.embeds[0].description, /gehört einer anderen Person/);

        // Leerer Text wird abgelehnt, der bisherige bleibt
        const empty = await h.postInteraction(fx.modalInteraction({ customId: `pb_textmodal_${panelId}`, fields: { panel_text: '   ', panel_name: '' }, user: admin, ...asAdmin }));
        assert.equal(empty.json.type, 4);
        assert.match(empty.json.data.embeds[0].description, /darf nicht leer sein/);

        const edited = await h.postInteraction(fx.modalInteraction({
            customId: `pb_textmodal_${panelId}`,
            fields: { panel_text: '# 🎫 Neuer Support\nSchreib uns!', panel_name: '' },
            user: admin, ...asAdmin,
        }));
        assert.equal(edited.json.type, 7, 'Builder zeigt den neuen Text');
        assert.match(edited.json.data.embeds[0].description, /Neuer Support/);
        assert.equal(store.getPanel(panelId).text, '# Support', 'erst beim Aktualisieren gespeichert');

        const panelPosts = () => h.api.requests.filter(r => r.method === 'POST' && r.path === `/channels/${fx.IDS.panelChannel}/messages`).length;
        const postsBefore = panelPosts();
        const publishPayload = fx.buttonInteraction({ customId: `pb_publish_${panelId}`, user: admin, ...asAdmin });
        const publish = await h.postInteraction(publishPayload);
        assert.equal(publish.json.type, 6);
        await h.idle();

        const panel = store.getPanel(panelId);
        assert.equal(panel.text, '# 🎫 Neuer Support\nSchreib uns!');
        assert.equal(panel.name, null, 'geleerter Name wird entfernt');
        assert.equal(panel.messageId, published.id, 'dieselbe Panel-Nachricht');
        assert.equal(panel.categories.length, 1, 'Kategorien unverändert');
        const edits = h.api.requests.filter(r => r.method === 'PATCH' && r.path === `/channels/${fx.IDS.panelChannel}/messages/${published.id}`);
        assert.equal(edits.length, 1, 'bestehende Nachricht bearbeitet');
        assert.match(JSON.stringify(edits[0].body.components), /Neuer Support/);
        assert.equal(panelPosts(), postsBefore, 'keine neue Panel-Nachricht');
        assert.match(h.api.webhookEdits.find(e => e.token === publishPayload.token).body.embeds[0].description, /wurde aktualisiert/);
    });

    test('Panel-Text: längere Texte aus dem Altbestand werden im Formular nicht abgeschnitten', async () => {
        const panelId = h.createPanel();
        const longText = `# Alt\n${'x'.repeat(3795)}`;
        store.savePanel(panelId, { ...store.getPanel(panelId), text: longText, name: null });

        await h.postInteraction(fx.selectInteraction({ customId: 'pb_editpanelpick', values: [panelId], user: admin, ...asAdmin }));
        const modal = await h.postInteraction(fx.buttonInteraction({ customId: `pb_edittext_${panelId}`, user: admin, ...asAdmin }));
        assert.equal(modal.json.type, 9);
        const [textInput, nameInput] = modal.json.data.components.map(r => r.components[0]);
        assert.equal(textInput.value, longText);
        assert.equal(textInput.max_length, longText.length);
        assert.equal(nameInput.value, undefined, 'ohne Namen kein vorausgefüllter Wert');
    });

    test('/config view und /lookup (nicht konfiguriert)', async () => {
        const view = await h.postInteraction(fx.commandInteraction({ name: 'config', options: [{ type: 1, name: 'view', options: [] }], user: admin, ...asAdmin }));
        assert.equal(view.json.type, 4);
        assert.match(view.json.data.embeds[0].title, /Konfiguration/);

        const lookup = await h.postInteraction(fx.commandInteraction({ name: 'lookup', options: [{ type: 3, name: 'suchbegriff', value: 'Steve' }], user: admin, ...asAdmin }));
        assert.equal(lookup.json.type, 4);
        assert.match(lookup.json.data.embeds[0].description, /nicht konfiguriert/);
    });

    test('/warn speichert Verwarnung und schreibt Mod-Log', async () => {
        const target = fx.userPayload(fx.snowflake(), 'stoerer');
        const warnPayload = fx.commandInteraction({
            name: 'warn',
            options: [{ type: 6, name: 'user', value: target.id }, { type: 3, name: 'grund', value: 'Spam' }],
            resolved: { users: { [target.id]: target } },
            user: admin, ...asAdmin,
        });
        const res = await h.postInteraction(warnPayload);
        assert.equal(res.json.type, 5);
        await h.idle();
        assert.equal(store.getWarnings(fx.IDS.guild, target.id).length, 1);
        assert.match(h.api.webhookEdits.find(e => e.token === warnPayload.token).body.embeds[0].description, /wurde verwarnt/);
    });

    test('/ticket add im Ticket durch das Team', async () => {
        const panelId = h.createPanel();
        const opener = fx.userPayload(fx.snowflake());
        await h.postInteraction(fx.buttonInteraction({ customId: `applicationstart_${panelId}`, user: opener }));
        await h.idle();
        const channelId = store.getAllTicketsFlat().find(t => t.panelId === panelId).channelId;
        const guest = fx.userPayload(fx.snowflake(), 'gast');
        const staff = fx.userPayload(fx.snowflake(), 'support');
        const res = await h.postInteraction(fx.commandInteraction({
            name: 'ticket',
            options: [{ type: 1, name: 'add', options: [{ type: 6, name: 'user', value: guest.id }] }],
            resolved: { users: { [guest.id]: guest } },
            user: staff, channelId, roles: [fx.IDS.staffRole],
        }));
        assert.equal(res.json.type, 5);
        await h.idle();
        assert.equal(h.api.requests.filter(r => r.method === 'PUT' && r.path === `/channels/${channelId}/permissions/${guest.id}`).length, 1);
    });
});

describe('TempVoice-Auslösung', () => {
    test('Mute/Deafen im Join-Kanal erzeugt KEINEN weiteren Kanal', async () => {
        let created = 0;
        const guild = {
            id: 'g', client: { user: { id: 'bot' } }, members: { me: null }, roles: { cache: new Collection() },
            channels: { create: async () => { created++; return { id: 'x', guild, userLimit: 0, members: new Map(), delete: async () => {}, send: async () => ({ id: 'm' }) }; } },
        };
        const settings = { tempvoiceChannelId: 'join' };
        const state = { guild, channelId: 'join', channel: { parentId: null }, member: { id: 'u', user: { username: 'u' }, voice: { channelId: 'join', setChannel: async () => {} } } };
        await handleVoiceStateUpdate(state, { ...state }, () => settings); // gleicher Kanal: nur Mute/Deafen
        assert.equal(created, 0);
        await handleVoiceStateUpdate({ ...state, channelId: null, channel: null }, state, () => settings); // echter Beitritt
        assert.equal(created, 1);
    });
});
