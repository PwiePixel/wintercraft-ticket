'use strict';

/**
 * Datenübernahme: Ein Altbestand im Format der ursprünglichen Version (Schema v1,
 * ohne "meta") muss ohne Neueinrichtung weiterlaufen – Einstellungen, Panels,
 * offene Tickets, Zähler, Verwarnungen, Transkripte, Historie.
 */

const { dataDir } = require('./helpers/env');

const fs = require('node:fs');
const path = require('node:path');
const fx = require('./helpers/fixtures');

const G = fx.IDS.guild;
const STAFF = fx.IDS.staffRole;
const TECH = fx.IDS.techRole;
const OWNER = fx.IDS.owner;
const OLD_OPEN = '800000000000000201';
const OLD_CLOSED = '800000000000000202';
const OLD_NO_STATUS = '800000000000000203';
const OPENER1 = '700000000000000101';
const OPENER2 = '700000000000000102';
const OPENER3 = '700000000000000103';
const WARNED = '700000000000000104';
const NOW = Date.now();

/** Datenbank exakt so, wie die ursprüngliche Version sie geschrieben hat. */
const LEGACY = {
    settings: {
        [G]: {
            ticketStaffRoleId: TECH, ticketLogChannelId: fx.IDS.logChannel, ticketCategoryId: fx.IDS.ticketCategory,
            modLogChannelId: fx.IDS.logChannel, embedColor: 0xff8800, tempvoiceChannelId: null,
            lookupFullAccessRoleIds: [fx.IDS.adminRole], autoArchiveHours: 24,
        },
    },
    warnings: { [G]: { [WARNED]: [{ id: 'lx1abc', reason: 'Spam (Altbestand)', moderatorId: OWNER, timestamp: NOW - 86_400_000 }] } },
    tickets: {
        [OLD_OPEN]: { guildId: G, openerId: OPENER1, roleIds: [STAFF], label: 'Support', panelId: 'legacypanel', categoryId: 'legacycat', ticketNumber: 41, userTicketCount: 2, status: 'open', logChannelId: null, createdAt: NOW - 3_600_000 },
        [OLD_CLOSED]: { guildId: G, openerId: OPENER2, roleIds: [STAFF], label: 'Support', panelId: 'legacypanel', categoryId: 'legacycat', ticketNumber: 40, userTicketCount: 1, status: 'closed', logChannelId: null, createdAt: NOW - 7_200_000, closedAt: NOW - 7_000_000, closedBy: OWNER, autoArchiveAt: NOW - 1000 },
        [OLD_NO_STATUS]: { guildId: G, openerId: OPENER3, roleIds: [STAFF], label: 'Support', panelId: 'legacypanel', categoryId: 'legacycat', ticketNumber: 12, userTicketCount: 1, logChannelId: null, createdAt: NOW - 99_999_999 },
    },
    panels: {
        legacypanel: {
            guildId: G, text: '# Support', name: 'Altes Panel', channelId: fx.IDS.panelChannel, messageId: '800000000000000555',
            categories: [{ id: 'legacycat', label: 'Support', description: 'Allgemein', emoji: '🎫', roleIds: [STAFF], logChannelId: null, questions: [] }],
        },
    },
    tempvoices: { '800000000000000777': { guildId: G, ownerId: OPENER1, createdAt: NOW - 5000 } },
    transcriptMeta: { alttranskript1: { guildId: G, openerId: OPENER2, roleIds: [STAFF], createdAt: NOW - 864_000_000 } },
    ticketHistory: [{ id: 'alttranskript1', guildId: G, openerId: OPENER2, label: 'Support', ticketNumber: 39, priority: null, closedBy: OWNER, closedAt: NOW - 864_000_000 }],
    modActions: [{ action: 'warn', guildId: G, moderatorId: OWNER, targetId: WARNED, reason: 'Spam (Altbestand)', timestamp: NOW - 86_400_000 }],
    departments: { altdept: { guildId: G, name: 'Technik-Team', emoji: '🖥️', roleIds: [TECH], createdAt: NOW - 100_000 } },
    lookupHistory: [],
    botStatus: { presence: 'online', type: 'playing', text: 'Wintercraft' },
    ticketCounters: { [G]: { legacycat: 41 } },
    ticketUserCounters: { [G]: { legacycat: { [OPENER1]: 2, [OPENER2]: 1, [OPENER3]: 1 } } },
};

// Altbestand ablegen, BEVOR der Datenspeicher geladen wird (wie beim ersten Start nach dem Update).
fs.writeFileSync(path.join(dataDir, 'db.json'), JSON.stringify(LEGACY, null, 2));
fs.mkdirSync(path.join(dataDir, 'transcripts'), { recursive: true });
fs.writeFileSync(path.join(dataDir, 'transcripts', 'alttranskript1.html'), '<html><body>Altes Transkript</body></html>');
fs.writeFileSync(path.join(dataDir, 'transcripts', 'alttranskript1.txt'), 'Altes Transkript');

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { PermissionFlagsBits, PermissionsBitField } = require('discord.js');
const store = require('../utils/store');
const { createHarness } = require('./helpers/harness');
const { sweepAutoArchive, scheduleStaffRoleSync } = require('../utils/ticket');
const { canAccessTranscript } = require('../web/auth');
const { TRANSCRIPTS_DIR } = require('../utils/transcript');

describe('Datenübernahme aus der bisherigen Version', () => {
    let h;

    before(async () => {
        h = await createHarness();
        // Die alten Ticket-Kanäle existieren bei Discord (und nach dem Start im Cache).
        for (const [channelId, ticket] of Object.entries(LEGACY.tickets)) {
            const raw = {
                id: channelId, type: 0, guild_id: G, name: `support-alt-${channelId.slice(-3)}`, parent_id: fx.IDS.ticketCategory, position: 10,
                topic: `Ticket von alt (${ticket.openerId}) — Support — Ticket #${String(ticket.ticketNumber).padStart(4, '0')}`,
                permission_overwrites: [
                    { id: G, type: 0, allow: '0', deny: String(PermissionFlagsBits.ViewChannel) },
                    { id: ticket.openerId, type: 1, allow: String(PermissionFlagsBits.ViewChannel | PermissionFlagsBits.SendMessages), deny: '0' },
                    { id: STAFF, type: 0, allow: String(PermissionFlagsBits.ViewChannel | PermissionFlagsBits.SendMessages), deny: '0' },
                ],
            };
            h.api.channels.set(channelId, raw);
            h.client.channels._add(raw, h.guild);
        }
    });
    after(async () => { await h.stop(); });

    test('Alle Daten bleiben erhalten; vor der Schema-Umstellung wird ein Backup angelegt', async () => {
        const settings = store.getSettings(G);
        for (const key of ['ticketLogChannelId', 'ticketCategoryId', 'modLogChannelId', 'embedColor', 'lookupFullAccessRoleIds', 'autoArchiveHours']) {
            assert.deepEqual(settings[key], LEGACY.settings[G][key], key);
        }
        assert.deepEqual(store.getPanel('legacypanel'), LEGACY.panels.legacypanel);
        for (const [channelId, ticket] of Object.entries(LEGACY.tickets)) {
            const current = store.getTicket(channelId);
            for (const [key, value] of Object.entries(ticket)) assert.deepEqual(current[key], value, `${channelId}.${key}`);
        }
        assert.deepEqual(store.getWarnings(G, WARNED), LEGACY.warnings[G][WARNED]);
        assert.deepEqual(store.getDepartment('altdept'), LEGACY.departments.altdept);
        assert.deepEqual(store.getTranscriptMeta('alttranskript1'), LEGACY.transcriptMeta.alttranskript1);
        assert.deepEqual(store.getTicketHistory(G), LEGACY.ticketHistory);
        assert.deepEqual(store.getModActions(G).at(-1), LEGACY.modActions[0]);
        assert.deepEqual(store.getBotStatus(), LEGACY.botStatus);
        assert.deepEqual(store.getTempVoice('800000000000000777'), LEGACY.tempvoices['800000000000000777']);

        await store.flush();
        const onDisk = JSON.parse(fs.readFileSync(path.join(dataDir, 'db.json'), 'utf8'));
        assert.equal(onDisk.meta.schemaVersion, store.SCHEMA_VERSION);
        const backups = fs.readdirSync(path.join(dataDir, 'backups')).filter(f => f.startsWith('db-pre-v2-'));
        assert.equal(backups.length, 1);
        assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dataDir, 'backups', backups[0]), 'utf8')), LEGACY, 'Backup = unveränderter Altbestand');
    });

    test('Alte Fallback-Team-Rolle wird Standard-Team-Rolle und erhält Zugriff auf die Bestandstickets', async () => {
        const settings = store.getSettings(G);
        assert.deepEqual(settings.ticketStaffRoleIds, [TECH]);
        assert.equal(settings.ticketStaffRoleId, TECH);

        // Wie beim Start (events/ready.js):
        const scheduled = await scheduleStaffRoleSync(G);
        assert.equal(scheduled, 3);
        await h.idle();
        for (const channelId of [OLD_OPEN, OLD_CLOSED, OLD_NO_STATUS]) {
            const puts = h.api.requests.filter(r => r.method === 'PUT' && r.path === `/channels/${channelId}/permissions/${TECH}`);
            assert.equal(puts.length, 1, `Zugriff in ${channelId}`);
        }
        assert.equal(await scheduleStaffRoleSync(G), 0, 'beim nächsten Start nichts mehr zu tun');
    });

    test('Ticketnummern und Nutzer-Zähler laufen weiter', async () => {
        const user = fx.userPayload(fx.snowflake());
        await h.postInteraction(fx.buttonInteraction({ customId: 'applicationstart_legacypanel', user }));
        await h.idle();
        const ticket = store.getAllTicketsFlat().find(t => t.openerId === user.id);
        assert.equal(ticket.ticketNumber, 42, 'nach #41 folgt #42');
        assert.equal(ticket.userTicketCount, 1);
    });

    test('Bestehendes offenes Alt-Ticket wird erkannt (kein Doppel-Ticket)', async () => {
        const opener = fx.userPayload(OPENER1);
        const payload = fx.buttonInteraction({ customId: 'applicationstart_legacypanel', user: opener });
        await h.postInteraction(payload);
        await h.idle();
        const text = h.api.webhookEdits.filter(e => e.token === payload.token).at(-1).body.embeds[0].description;
        assert.match(text, new RegExp(`bereits ein offenes Ticket: <#${OLD_OPEN}>`));
    });

    test('Ticket ohne Status (sehr alter Datensatz) gilt als offen und lässt sich schließen', async () => {
        assert.equal(store.findOpenTicketsByUser(G, OPENER3, 'legacycat').length, 1);
        const opener = fx.userPayload(OPENER3);
        await h.postInteraction(fx.buttonInteraction({ customId: 'ticket_confirm_close', user: opener, channelId: OLD_NO_STATUS }));
        await h.idle();
        assert.equal(store.getTicket(OLD_NO_STATUS).status, 'closed');
    });

    test('Altes offenes Ticket: schließen, wieder öffnen, archivieren', async () => {
        const opener = fx.userPayload(OPENER1);
        await h.postInteraction(fx.buttonInteraction({ customId: 'ticket_confirm_close', user: opener, channelId: OLD_OPEN }));
        await h.idle();
        assert.equal(store.getTicket(OLD_OPEN).status, 'closed');
        await h.postInteraction(fx.buttonInteraction({ customId: 'ticket_reopen', user: opener, channelId: OLD_OPEN }));
        await h.idle();
        assert.equal(store.getTicket(OLD_OPEN).status, 'open');

        const staff = fx.userPayload(fx.snowflake(), 'teammitglied');
        await h.postInteraction(fx.buttonInteraction({ customId: 'ticket_archive', user: staff, channelId: OLD_OPEN, roles: [STAFF] }));
        await h.idle();
        await h.waitFor(() => !store.getTicket(OLD_OPEN), { timeoutMs: 5000 });
        assert.ok(store.getTicketHistory(G).some(e => e.ticketNumber === 41), 'in der Ticket-Historie');
        assert.equal(h.api.requests.filter(r => r.method === 'DELETE' && r.path === `/channels/${OLD_OPEN}`).length, 1);
    });

    test('Überfälliges geschlossenes Alt-Ticket wird automatisch archiviert', async () => {
        const due = await sweepAutoArchive(h.client);
        assert.ok(due >= 1);
        await h.idle();
        await h.waitFor(() => !store.getTicket(OLD_CLOSED), { timeoutMs: 5000 });
    });

    test('Alte Verwarnungen sind für Moderatoren sichtbar', async () => {
        const moderator = fx.userPayload(fx.snowflake(), 'moderator');
        const permissions = String(new PermissionsBitField([BigInt(fx.MEMBER_PERMS), PermissionFlagsBits.ModerateMembers]).bitfield);
        const warned = fx.userPayload(WARNED);
        const res = await h.postInteraction(fx.commandInteraction({
            name: 'warnings', user: moderator, permissions,
            options: [{ type: 6, name: 'user', value: WARNED }],
            resolved: { users: { [WARNED]: warned } },
        }));
        assert.ok(JSON.stringify(res.json).includes('Spam (Altbestand)'));
    });

    test('Alte Transkripte bleiben am gewohnten Ort und abrufbar', async () => {
        assert.equal(TRANSCRIPTS_DIR, path.join(dataDir, 'transcripts'));
        assert.ok(fs.existsSync(path.join(TRANSCRIPTS_DIR, 'alttranskript1.html')));
        h.guild.members._add({ user: fx.userPayload(OPENER2), roles: [], joined_at: new Date().toISOString(), deaf: false, mute: false, flags: 0 });
        assert.equal(await canAccessTranscript(h.guild, OPENER2, store.getTranscriptMeta('alttranskript1')), true);
    });
});
