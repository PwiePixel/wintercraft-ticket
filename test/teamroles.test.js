'use strict';

require('./helpers/env');

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { PermissionFlagsBits, PermissionsBitField } = require('discord.js');
const { createHarness } = require('./helpers/harness');
const fx = require('./helpers/fixtures');
const store = require('../utils/store');
const { canAccessTranscript } = require('../web/auth');

const TEAM_A = '800000000000000030';
const TEAM_B = '800000000000000031';
const TECH_LOG = '800000000000000103';
const NO_COLORS = { primary_color: 0, secondary_color: null, tertiary_color: null };
const VIEW = PermissionFlagsBits.ViewChannel;

function roleObject(id, name, position) {
    return { id, name, permissions: fx.MEMBER_PERMS, position, color: 0, colors: NO_COLORS, hoist: false, managed: false, mentionable: true, flags: 0 };
}

describe('Standard-Team-Rollen (mehrere, Zugriff auf alle Tickets)', () => {
    let h;
    let panelId;
    const admin = fx.userPayload(fx.snowflake(), 'admin');
    const teamMember = fx.userPayload(fx.snowflake(), 'standardteam');
    const asAdmin = { user: admin, roles: [fx.IDS.adminRole], permissions: fx.ALL_PERMS };
    const asTeam = { user: teamMember, roles: [TEAM_A] };
    const tickets = {};

    before(async () => {
        h = await createHarness();
        h.guild.roles._add(roleObject(TEAM_A, 'Team A', 2));
        h.guild.roles._add(roleObject(TEAM_B, 'Team B', 3));
        panelId = h.createPanel({
            categories: [
                { id: 'tr-support', label: 'Support', description: '', emoji: '🎫', roleIds: [fx.IDS.staffRole], logChannelId: null, questions: [] },
                { id: 'tr-technik', label: 'Technik', description: '', emoji: '🖥️', roleIds: [fx.IDS.techRole], logChannelId: TECH_LOG, questions: [] },
                { id: 'tr-allgemein', label: 'Allgemein', description: '', emoji: null, roleIds: [], logChannelId: null, questions: [] },
            ],
        });
    });
    after(async () => { await h.stop(); });

    async function openTicket(categoryIndex) {
        const user = fx.userPayload(fx.snowflake());
        await h.postInteraction(fx.selectInteraction({ customId: `application_category_select_${panelId}`, values: [`${panelId}_${categoryIndex}`], user }));
        await h.idle();
        const ticket = store.getAllTicketsFlat().find(t => t.openerId === user.id);
        assert.ok(ticket, 'Ticket wurde erstellt');
        return ticket.channelId;
    }

    const permissionPuts = (channelId, roleId) => h.api.requests.filter(r => r.method === 'PUT' && r.path === `/channels/${channelId}/permissions/${roleId}`);
    const permissionDeletes = (channelId, roleId) => h.api.requests.filter(r => r.method === 'DELETE' && r.path === `/channels/${channelId}/permissions/${roleId}`);
    const channelMessages = (channelId) => h.api.requests.filter(r => r.method === 'POST' && r.path === `/channels/${channelId}/messages`).map(r => r.body?.content || '');
    const allows = (allow) => new PermissionsBitField(BigInt(allow)).has(VIEW);

    function selectTeamRoles(values) {
        return h.postInteraction(fx.selectInteraction({ customId: 'setup_select_ticketStaffRoleIds', values, componentType: 6, ...asAdmin }));
    }

    test('Auswahl mehrerer Rollen → gespeichert, bestehende Tickets erhalten Zugriff', async () => {
        tickets.before = await openTicket(0);
        assert.deepEqual(store.getTicket(tickets.before).staffRoleIdsApplied, []);

        const payload = fx.selectInteraction({ customId: 'setup_select_ticketStaffRoleIds', values: [TEAM_A, TEAM_B, fx.IDS.guild], componentType: 6, ...asAdmin });
        const res = await h.postInteraction(payload);
        assert.equal(res.json.type, 6);
        await h.idle();

        const settings = store.getSettings(fx.IDS.guild);
        assert.deepEqual(settings.ticketStaffRoleIds, [TEAM_A, TEAM_B], '@everyone wird nicht übernommen');
        assert.equal(settings.ticketStaffRoleId, TEAM_A, 'altes Einzelfeld gespiegelt (Rückweg)');

        for (const roleId of [TEAM_A, TEAM_B]) {
            const puts = permissionPuts(tickets.before, roleId);
            assert.equal(puts.length, 1, `Zugriff für ${roleId} nachgetragen`);
            assert.ok(allows(puts[0].body.allow));
        }
        assert.deepEqual([...store.getTicket(tickets.before).staffRoleIdsApplied].sort(), [TEAM_A, TEAM_B]);

        // Editor zeigt die aktuelle Auswahl vorbelegt.
        const edit = h.api.webhookEdits.filter(e => e.token === payload.token).at(-1);
        const select = edit.body.components[0].components[0];
        assert.deepEqual(select.default_values.map(v => v.id), [TEAM_A, TEAM_B]);
        assert.equal(select.max_values, store.MAX_STAFF_ROLES);
    });

    test('Neues Ticket: Standard-Team-Rollen haben Zugriff, benachrichtigt wird die Kategorie-Rolle', async () => {
        tickets.support = await openTicket(0);
        const create = h.api.requests.find(r => r.method === 'POST' && r.route === '/guilds/:id/channels' && r.status === 201
            && store.getTicket(tickets.support) && r.body?.topic === h.guild.channels.cache.get(tickets.support).topic);
        const overwrites = Object.fromEntries(create.body.permission_overwrites.map(o => [o.id, o]));
        for (const roleId of [fx.IDS.staffRole, TEAM_A, TEAM_B]) assert.ok(allows(overwrites[roleId].allow), `Zugriff für ${roleId}`);
        assert.deepEqual(channelMessages(tickets.support).filter(c => c.includes('<@&')), [`<@&${fx.IDS.staffRole}>`]);
        assert.deepEqual([...store.getTicket(tickets.support).staffRoleIdsApplied].sort(), [TEAM_A, TEAM_B]);
    });

    test('Kategorie ohne eigene Rolle: Standard-Team-Rollen werden benachrichtigt', async () => {
        tickets.allgemein = await openTicket(2);
        const pings = channelMessages(tickets.allgemein).filter(c => c.includes('<@&'));
        assert.deepEqual(pings, [`<@&${TEAM_A}> <@&${TEAM_B}>`]);
    });

    test('Nur mit Standard-Team-Rolle: Priorität, Nutzer hinzufügen und Team-Thread', async () => {
        const channelId = tickets.support;
        const priority = await h.postInteraction(fx.selectInteraction({ customId: 'ticket_priority', values: ['high'], channelId, ...asTeam }));
        assert.equal(priority.json.type, 5);
        await h.idle();
        assert.equal(store.getTicket(channelId).priority, 'high');

        const guest = fx.userPayload(fx.snowflake());
        const add = await h.postInteraction(fx.commandInteraction({
            name: 'ticket', channelId, ...asTeam,
            options: [{ type: 1, name: 'add', options: [{ type: 6, name: 'user', value: guest.id }] }],
            resolved: { users: { [guest.id]: guest } },
        }));
        assert.equal(add.json.type, 5);
        await h.idle();
        assert.equal(permissionPuts(channelId, guest.id).length, 1);

        const thread = await h.postInteraction(fx.buttonInteraction({ customId: 'ticket_staffthread', channelId, ...asTeam }));
        assert.equal(thread.json.type, 5);
        await h.idle();
        assert.equal(h.api.requests.filter(r => r.method === 'POST' && r.path === `/channels/${channelId}/threads`).length, 1);
    });

    test('Autocomplete für /ticket move listet die Kategorien der Panels', async () => {
        const payload = fx.baseInteraction({
            type: 4, channelId: tickets.support, ...asTeam,
            data: { id: fx.snowflake(), name: 'ticket', type: 1, options: [{ type: 1, name: 'move', options: [{ type: 3, name: 'kategorie', value: 'tech', focused: true }] }] },
        });
        const res = await h.postInteraction(payload);
        assert.equal(res.json.type, 8);
        assert.deepEqual(res.json.data.choices, [{ name: '🖥️ Technik · Test-Panel', value: `${panelId}:tr-technik` }]);
    });

    test('/ticket move kategorie: Zuständigkeit wechselt, Standard-Team-Rollen behalten Zugriff', async () => {
        const channelId = tickets.support;
        const payload = fx.commandInteraction({
            name: 'ticket', channelId, ...asTeam,
            options: [{ type: 1, name: 'move', options: [{ type: 3, name: 'kategorie', value: `${panelId}:tr-technik` }] }],
        });
        const res = await h.postInteraction(payload);
        assert.equal(res.json.type, 5);
        await h.idle();

        assert.equal(permissionDeletes(channelId, fx.IDS.staffRole).length, 1, 'alte Kategorie-Rolle entfernt');
        assert.equal(permissionPuts(channelId, fx.IDS.techRole).length, 1, 'neue Kategorie-Rolle eingetragen');
        assert.equal(permissionDeletes(channelId, TEAM_A).length + permissionDeletes(channelId, TEAM_B).length, 0, 'Standard-Team-Rollen bleiben');
        const ticket = store.getTicket(channelId);
        assert.deepEqual(
            { roleIds: ticket.roleIds, categoryId: ticket.categoryId, label: ticket.label, panelId: ticket.panelId, logChannelId: ticket.logChannelId },
            { roleIds: [fx.IDS.techRole], categoryId: 'tr-technik', label: 'Technik', panelId, logChannelId: TECH_LOG },
        );
        const text = h.api.webhookEdits.filter(e => e.token === payload.token).at(-1).body.embeds[0].description;
        assert.match(text, /Kategorie \*\*Technik\*\*/);
        assert.ok(channelMessages(channelId).includes(`<@&${fx.IDS.techRole}>`), 'neue Zuständige benachrichtigt');
    });

    test('Verschieben ohne erreichbares Team wird verhindert', async () => {
        const channelId = await openTicket(0);
        store.updateSettings(fx.IDS.guild, { ticketStaffRoleIds: [] });
        try {
            const payload = fx.commandInteraction({
                name: 'ticket', channelId, ...asAdmin,
                options: [{ type: 1, name: 'move', options: [{ type: 3, name: 'kategorie', value: `${panelId}:tr-allgemein` }] }],
            });
            await h.postInteraction(payload);
            await h.idle();
            const text = h.api.webhookEdits.filter(e => e.token === payload.token).at(-1).body.embeds[0].description;
            assert.match(text, /niemand aus dem Team/);
            assert.deepEqual(store.getTicket(channelId).roleIds, [fx.IDS.staffRole], 'Ticket unverändert');
        } finally {
            store.updateSettings(fx.IDS.guild, { ticketStaffRoleIds: [TEAM_A, TEAM_B] });
        }
    });

    test('Rolle abwählen → Zugriff entzogen; zuständige Kategorie-Rollen bleiben unangetastet', async () => {
        // Schritt 1: Team B raus, Support-Rolle zusätzlich als Standard-Team-Rolle.
        await selectTeamRoles([TEAM_A, fx.IDS.staffRole]);
        await h.idle();
        assert.equal(permissionDeletes(tickets.before, TEAM_B).length, 1, 'Team B aus Bestandsticket entfernt');
        assert.equal(permissionPuts(tickets.support, fx.IDS.staffRole).length, 1, 'verschobenes Ticket erhält Support-Rolle als Standard-Team-Rolle');

        // Schritt 2: Support-Rolle wieder abwählen.
        const deletesBefore = permissionDeletes(tickets.before, fx.IDS.staffRole).length;
        await selectTeamRoles([TEAM_A]);
        await h.idle();
        assert.equal(permissionDeletes(tickets.before, fx.IDS.staffRole).length, deletesBefore, 'Support-Ticket behält seine Kategorie-Rolle');
        assert.equal(permissionDeletes(tickets.support, fx.IDS.staffRole).length, 2, 'im Technik-Ticket war Support nur Standard-Team-Rolle → entfernt');
        assert.deepEqual(store.getTicket(tickets.before).staffRoleIdsApplied, [TEAM_A]);
    });

    test('/config ticket-staff-role fügt hinzu, /config team-roles zeigt das Auswahlmenü', async () => {
        const add = await h.postInteraction(fx.commandInteraction({
            name: 'config', ...asAdmin,
            options: [{ type: 1, name: 'ticket-staff-role', options: [{ type: 8, name: 'rolle', value: TEAM_B }] }],
            resolved: { roles: { [TEAM_B]: roleObject(TEAM_B, 'Team B', 3) } },
        }));
        assert.equal(add.json.type, 4);
        assert.match(add.json.data.embeds[0].description, /Standard-Team-Rolle/);
        assert.deepEqual(store.getSettings(fx.IDS.guild).ticketStaffRoleIds, [TEAM_A, TEAM_B]);
        await h.idle();

        const menu = await h.postInteraction(fx.commandInteraction({ name: 'config', ...asAdmin, options: [{ type: 1, name: 'team-roles' }] }));
        assert.equal(menu.json.type, 4);
        assert.equal(menu.json.data.flags & 64, 64, 'nur für den Admin sichtbar');
        const select = menu.json.data.components[0].components[0];
        assert.equal(select.custom_id, 'setup_select_ticketStaffRoleIds');
        assert.deepEqual(select.default_values.map(v => v.id), [TEAM_A, TEAM_B]);
    });

    test('Transkripte: Standard-Team-Rollen sehen alle Kategorien, andere nicht', async () => {
        const meta = { guildId: fx.IDS.guild, openerId: fx.snowflake(), roleIds: [fx.IDS.techRole] };
        const member = fx.userPayload(fx.snowflake());
        h.guild.members._add({ user: member, roles: [TEAM_A], joined_at: new Date().toISOString(), deaf: false, mute: false, flags: 0 });
        const outsider = fx.userPayload(fx.snowflake());
        h.guild.members._add({ user: outsider, roles: [], joined_at: new Date().toISOString(), deaf: false, mute: false, flags: 0 });
        assert.equal(await canAccessTranscript(h.guild, member.id, meta), true);
        assert.equal(await canAccessTranscript(h.guild, outsider.id, meta), false);
    });

    test('Nur mit Standard-Team-Rolle: Ticket archivieren', async () => {
        const channelId = tickets.allgemein;
        const res = await h.postInteraction(fx.buttonInteraction({ customId: 'ticket_archive', channelId, ...asTeam }));
        assert.equal(res.json.type, 4);
        assert.match(res.json.data.embeds[0].description, /wird archiviert/);
        await h.idle();
        await h.waitFor(() => !store.getTicket(channelId), { timeoutMs: 5000 });
    });
});
