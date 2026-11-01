'use strict';

require('./helpers/env');

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { PermissionFlagsBits, PermissionsBitField, GatewayIntentBits } = require('discord.js');
const { createHarness } = require('./helpers/harness');
const fx = require('./helpers/fixtures');
const store = require('../utils/store');
const { createInteraction } = require('../interactions/factory');
const { INTENTS } = require('../gateway/clientOptions');

const MOD_ROLE = '800000000000000020';
// Community-Moderator: Moderationsrechte, aber KEIN Administrator.
const MOD_PERMS = String(new PermissionsBitField([
    BigInt(fx.MEMBER_PERMS),
    PermissionFlagsBits.BanMembers,
    PermissionFlagsBits.KickMembers,
    PermissionFlagsBits.ModerateMembers,
    PermissionFlagsBits.ManageMessages,
]).bitfield);
const NO_COLORS = { primary_color: 0, secondary_color: null, tertiary_color: null };

describe('Moderation durch Community-Moderatoren', () => {
    let h;
    const moderator = fx.userPayload(fx.snowflake(), 'moderator');

    before(async () => {
        h = await createHarness();
        h.guild.roles._add({ id: MOD_ROLE, name: 'Moderator', permissions: MOD_PERMS, position: 4, color: 0, colors: NO_COLORS, hoist: true, managed: false, mentionable: false, flags: 0 });
        store.updateSettings(fx.IDS.guild, { modLogChannelId: fx.IDS.logChannel });
    });
    after(async () => { await h.stop(); });

    /** Mitglied auf dem (simulierten) Server. */
    function targetMember({ roles = [], timedOutUntil = null } = {}) {
        const user = fx.userPayload(fx.snowflake());
        h.api.users.set(user.id, user);
        h.api.members.set(`${fx.IDS.guild}:${user.id}`, { ...h.api.memberRecord(user.id, { roles }), communication_disabled_until: timedOutUntil });
        return user;
    }

    /** Aufgelöste Option (wie Discord sie im Interaction-Payload mitliefert). */
    function resolvedFor(user, { roles = [], member = true, timedOutUntil = null } = {}) {
        return {
            users: { [user.id]: user },
            ...(member ? {
                members: {
                    [user.id]: {
                        roles, joined_at: new Date().toISOString(), nick: null, avatar: null, premium_since: null,
                        pending: false, flags: 0, communication_disabled_until: timedOutUntil, permissions: fx.MEMBER_PERMS,
                    },
                },
            } : {}),
        };
    }

    function modCommand(name, options = [], resolved) {
        return fx.commandInteraction({ name, options, user: moderator, roles: [MOD_ROLE], permissions: MOD_PERMS, resolved });
    }

    const userOpt = (user) => ({ type: 6, name: 'user', value: user.id });
    const lastEdit = (payload) => {
        const edits = h.api.webhookEdits.filter(e => e.token === payload.token);
        const body = edits.at(-1)?.body;
        return body?.embeds?.[0]?.description || body?.content || '';
    };
    const modLogCount = () => h.api.requests.filter(r => r.method === 'POST' && r.path === `/channels/${fx.IDS.logChannel}/messages`).length;
    const lastModAction = () => store.getModActions(fx.IDS.guild, 1)[0];

    test('/ban: Mitglied wird gebannt, Nachricht per DM, Mod-Log und Protokoll', async () => {
        const target = targetMember();
        const logsBefore = modLogCount();
        const payload = modCommand('ban', [userOpt(target), { type: 3, name: 'grund', value: 'Spam' }, { type: 4, name: 'lösche_nachrichten', value: 1 }], resolvedFor(target));
        const res = await h.postInteraction(payload);
        assert.equal(res.status, 200);
        assert.equal(res.json.type, 5);
        await h.idle();

        assert.ok(h.api.bans.has(`${fx.IDS.guild}:${target.id}`), 'Bann bei Discord gesetzt');
        assert.equal(h.api.bans.get(`${fx.IDS.guild}:${target.id}`).deleteMessageSeconds, 86_400);
        assert.match(lastEdit(payload), /wurde gebannt/);
        assert.ok(h.api.requests.some(r => r.method === 'POST' && r.path === '/users/@me/channels' && r.body?.recipient_id === target.id), 'Nutzer per DM informiert');
        assert.equal(modLogCount() - logsBefore, 1, 'Eintrag im Mod-Log-Kanal');
        assert.deepEqual({ action: lastModAction().action, moderatorId: lastModAction().moderatorId, targetId: lastModAction().targetId },
            { action: 'ban', moderatorId: moderator.id, targetId: target.id });
    });

    test('/ban: Nutzer nicht (mehr) auf dem Server → Bann per ID', async () => {
        const target = fx.userPayload(fx.snowflake());
        const payload = modCommand('ban', [userOpt(target)], resolvedFor(target, { member: false }));
        await h.postInteraction(payload);
        await h.idle();
        assert.ok(h.api.bans.has(`${fx.IDS.guild}:${target.id}`));
        assert.match(lastEdit(payload), /wurde gebannt/);
    });

    test('/ban: Mitglied mit höherer Rolle → abgelehnt, kein Bann', async () => {
        const target = targetMember({ roles: [fx.IDS.adminRole] });
        const payload = modCommand('ban', [userOpt(target)], resolvedFor(target, { roles: [fx.IDS.adminRole] }));
        await h.postInteraction(payload);
        await h.idle();
        assert.equal(h.api.bans.has(`${fx.IDS.guild}:${target.id}`), false);
        assert.match(lastEdit(payload), /gleicher oder höherer Rolle/);
    });

    test('/unban: Bann wird aufgehoben', async () => {
        const target = fx.userPayload(fx.snowflake());
        h.api.users.set(target.id, target);
        h.api.bans.set(`${fx.IDS.guild}:${target.id}`, { user: target, reason: null });
        const payload = modCommand('unban', [{ type: 3, name: 'user_id', value: target.id }]);
        await h.postInteraction(payload);
        await h.idle();
        assert.equal(h.api.bans.has(`${fx.IDS.guild}:${target.id}`), false);
        assert.equal(lastModAction().action, 'unban');
    });

    test('/kick: Mitglied wird entfernt', async () => {
        const target = targetMember();
        const payload = modCommand('kick', [userOpt(target), { type: 3, name: 'grund', value: 'Regelverstoß' }], resolvedFor(target));
        await h.postInteraction(payload);
        await h.idle();
        assert.ok(h.api.requests.some(r => r.method === 'DELETE' && r.path === `/guilds/${fx.IDS.guild}/members/${target.id}`));
        assert.equal(h.api.members.has(`${fx.IDS.guild}:${target.id}`), false);
        assert.equal(lastModAction().action, 'kick');
    });

    test('/timeout und /untimeout', async () => {
        const target = targetMember();
        const timeout = modCommand('timeout', [userOpt(target), { type: 4, name: 'dauer', value: 5 * 60_000 }], resolvedFor(target));
        await h.postInteraction(timeout);
        await h.idle();
        const until = h.api.members.get(`${fx.IDS.guild}:${target.id}`).communication_disabled_until;
        assert.ok(until && Date.parse(until) > Date.now(), 'Timeout gesetzt');
        assert.equal(lastModAction().action, 'timeout');

        const untimeout = modCommand('untimeout', [userOpt(target)], resolvedFor(target, { timedOutUntil: until }));
        await h.postInteraction(untimeout);
        await h.idle();
        assert.equal(h.api.members.get(`${fx.IDS.guild}:${target.id}`).communication_disabled_until, null, 'Timeout aufgehoben');
        assert.equal(lastModAction().action, 'untimeout');
    });

    test('/warn, /warnings, /unwarn', async () => {
        const target = targetMember();
        await h.postInteraction(modCommand('warn', [userOpt(target), { type: 3, name: 'grund', value: 'Ton' }], resolvedFor(target)));
        await h.postInteraction(modCommand('warn', [userOpt(target), { type: 3, name: 'grund', value: 'Spam' }], resolvedFor(target)));
        await h.idle();
        const warnings = store.getWarnings(fx.IDS.guild, target.id);
        assert.deepEqual(warnings.map(w => w.reason), ['Ton', 'Spam']);
        assert.ok(warnings.every(w => w.moderatorId === moderator.id));

        const list = await h.postInteraction(modCommand('warnings', [userOpt(target)], resolvedFor(target)));
        const listText = JSON.stringify(list.json);
        assert.ok(listText.includes('Ton') && listText.includes('Spam'), 'Verwarnungen werden angezeigt');

        const unwarn = await h.postInteraction(modCommand('unwarn', [userOpt(target), { type: 3, name: 'warn_id', value: warnings[0].id }], resolvedFor(target)));
        assert.match(unwarn.json.data.embeds[0].description, /1\*\* Verwarnung/);
        assert.deepEqual(store.getWarnings(fx.IDS.guild, target.id).map(w => w.reason), ['Spam']);
    });

    test('/clear: Nachrichten werden gesammelt gelöscht', async () => {
        const channelId = fx.IDS.panelChannel;
        const seeded = [1, 2, 3].map(i => h.api.message(channelId, { content: `Nachricht ${i}` }));
        const payload = modCommand('clear', [{ type: 4, name: 'anzahl', value: 3 }]);
        await h.postInteraction(payload);
        await h.idle();
        const bulk = h.api.requests.find(r => r.method === 'POST' && r.path === `/channels/${channelId}/messages/bulk-delete`);
        assert.ok(bulk, 'Bulk-Delete ausgeführt');
        assert.deepEqual([...bulk.body.messages].sort(), seeded.map(m => m.id).sort());
        assert.match(lastEdit(payload), /3\*\* Nachricht/);
    });

    test('Gateway-Weg: /ban über das Gateway verhält sich identisch', async () => {
        const target = targetMember();
        const payload = modCommand('ban', [userOpt(target)], resolvedFor(target));
        await h.runtime.handleGateway(createInteraction(h.client, payload));
        await h.idle();
        assert.equal(h.api.callbacks.find(c => c.id === payload.id)?.body.type, 5, 'Erstantwort über den Callback-Endpunkt');
        assert.ok(h.api.bans.has(`${fx.IDS.guild}:${target.id}`));
    });

    test('Moderations-Intent ist aktiv (Ban-Cache für /unban bleibt aktuell)', () => {
        assert.ok(INTENTS.includes(GatewayIntentBits.GuildModeration));
    });
});
