'use strict';

require('./helpers/env');

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { createHarness } = require('./helpers/harness');
const fx = require('./helpers/fixtures');
const store = require('../utils/store');
const { handleVoiceStateUpdate } = require('../utils/tempvoice');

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
        const guild = { id: 'g', channels: { create: async () => { created++; return { id: 'x', members: new Map(), delete: async () => {}, send: async () => {} }; } } };
        const settings = { tempvoiceChannelId: 'join' };
        const state = { guild, channelId: 'join', channel: { parentId: null }, member: { id: 'u', user: { username: 'u' }, voice: { channelId: 'join', setChannel: async () => {} } } };
        await handleVoiceStateUpdate(state, { ...state }, () => settings); // gleicher Kanal: nur Mute/Deafen
        assert.equal(created, 0);
        await handleVoiceStateUpdate({ ...state, channelId: null, channel: null }, state, () => settings); // echter Beitritt
        assert.equal(created, 1);
    });
});
