'use strict';

require('./helpers/env');

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { VoiceState, PermissionFlagsBits, PermissionsBitField } = require('discord.js');
const { createHarness } = require('./helpers/harness');
const fx = require('./helpers/fixtures');
const store = require('../utils/store');
const { handleVoiceStateUpdate, sweepTempVoices } = require('../utils/tempvoice');

const GUILD = fx.IDS.guild;
const JOIN = '800000000000000200';
const MOD_ROLE = '800000000000000050';
const NO_COLORS = { primary_color: 0, secondary_color: null, tertiary_color: null };
const { ViewChannel, Connect, ManageChannels, MoveMembers } = PermissionFlagsBits;

describe('TempVoice: Sperren, Zulassen, Besitzerwechsel, Moderation', () => {
    let h;
    const owner = fx.userPayload(fx.snowflake(), 'salty');
    const friend = fx.userPayload(fx.snowflake(), 'freund');
    const guest = fx.userPayload(fx.snowflake(), 'gast');
    const outsider = fx.userPayload(fx.snowflake(), 'draussen');
    const moderator = fx.userPayload(fx.snowflake(), 'moderator');
    const bot = { id: fx.IDS.bot, username: 'Wintercraft', discriminator: '0', bot: true, avatar: null, global_name: null };

    before(async () => {
        h = await createHarness();
        h.guild.roles._add({
            id: MOD_ROLE, name: 'Community-Moderator', position: 3, color: 0, colors: NO_COLORS, hoist: false, managed: false, mentionable: true, flags: 0,
            permissions: String(new PermissionsBitField([BigInt(fx.MEMBER_PERMS), PermissionFlagsBits.ModerateMembers]).bitfield),
        });
        for (const user of [owner, friend, guest, outsider]) h.guild.members._add(member(user));
        h.guild.members._add(member(moderator, [MOD_ROLE]));
        addVoiceChannel(JOIN, 'Join to Create', []);
        store.updateSettings(GUILD, { tempvoiceChannelId: JOIN });
    });
    after(async () => { await h.stop(); });

    function member(user, roles = []) {
        return { user, roles, joined_at: new Date().toISOString(), deaf: false, mute: false, flags: 0 };
    }
    function addVoiceChannel(id, name, overwrites) {
        const raw = { id, type: 2, guild_id: GUILD, name, position: 10, parent_id: null, permission_overwrites: overwrites, user_limit: 0, bitrate: 64000, rtc_region: null, nsfw: false, rate_limit_per_user: 0 };
        h.api.channels.set(id, raw);
        h.client.channels._add(raw, h.guild);
    }
    function voice(userId, channelId) {
        return { user_id: userId, channel_id: channelId, guild_id: GUILD, session_id: 's', deaf: false, mute: false, self_deaf: false, self_mute: false, self_video: false, suppress: false, request_to_speak_timestamp: null };
    }
    /** Wie das Gateway: Sprachstatus und Kanal-Updates in den Cache übernehmen. */
    const moveTo = (user, channelId) => h.guild.voiceStates._add(voice(user.id, channelId));
    const syncChannel = (channelId) => {
        const raw = h.api.channels.get(channelId);
        if (raw) h.client.actions.ChannelUpdate.handle(raw);
    };

    function overwrite(channelId, id) {
        const o = h.api.channels.get(channelId).permission_overwrites.find(x => x.id === id);
        return o ? { allow: BigInt(o.allow), deny: BigInt(o.deny) } : null;
    }
    /** Discord-Reihenfolge: @everyone → Rollen → Mitglied (Grundrecht "Verbinden" vorhanden). */
    function can(channelId, userId, bit, roleIds = []) {
        let allowed = true;
        const apply = (o) => {
            if (!o) return;
            if (o.deny & bit) allowed = false;
            if (o.allow & bit) allowed = true;
        };
        apply(overwrite(channelId, GUILD));
        const roles = roleIds.map(id => overwrite(channelId, id)).filter(Boolean);
        apply(roles.length ? roles.reduce((a, b) => ({ allow: a.allow | b.allow, deny: a.deny | b.deny })) : null);
        apply(overwrite(channelId, userId));
        return allowed;
    }

    async function click(customId, user, channelId, roles = []) {
        const payload = fx.buttonInteraction({ customId, user, channelId, roles });
        const res = await h.postInteraction(payload);
        await h.idle();
        syncChannel(channelId);
        return { res, payload, text: () => h.api.webhookEdits.find(e => e.token === payload.token)?.body.embeds?.[0]?.description };
    }
    async function pick(customId, target, user, channelId, roles = []) {
        const payload = fx.selectInteraction({
            customId, values: [target.id], componentType: customId === 'tv_kick_select' ? 3 : 5, user, channelId, roles,
            resolved: { users: { [target.id]: target } },
        });
        const res = await h.postInteraction(payload);
        await h.idle();
        syncChannel(channelId);
        return { res, text: () => res.json.data?.embeds?.[0]?.description || h.api.webhookEdits.find(e => e.token === payload.token)?.body.embeds?.[0]?.description };
    }
    const panelEdits = (channelId) => h.api.requests.filter(r => r.method === 'PATCH' && r.path.startsWith(`/channels/${channelId}/messages/`));
    const lastPanelText = (channelId) => JSON.stringify(panelEdits(channelId).at(-1)?.body.components);

    let channelId;

    test('Join to Create: Kanal mit festen Rechten für Besitzer, Bot und Moderation, Panel zeigt den Besitzer', async () => {
        const before = new VoiceState(h.guild, voice(owner.id, null));
        const after = moveTo(owner, JOIN);
        await handleVoiceStateUpdate(before, after, store.getSettings);

        channelId = store.getAllTempVoicesFlat().find(r => r.ownerId === owner.id).channelId;
        const record = store.getTempVoice(channelId);
        assert.equal(record.locked, false);
        assert.ok(record.panelMessageId, 'Panel-Nachricht gemerkt');

        const ownerRights = overwrite(channelId, owner.id).allow;
        for (const bit of [ViewChannel, Connect, ManageChannels, MoveMembers]) assert.ok(ownerRights & bit, 'Besitzer hat alle Rechte');
        assert.ok(overwrite(channelId, fx.IDS.bot).allow & Connect, 'Bot sperrt sich nie selbst aus');
        assert.ok(overwrite(channelId, MOD_ROLE).allow & Connect, 'Moderation kommt immer rein');
        assert.ok(overwrite(channelId, GUILD).allow & ViewChannel);

        const panel = h.api.requests.find(r => r.method === 'POST' && r.path === `/channels/${channelId}/messages`);
        assert.match(JSON.stringify(panel.body.components), new RegExp(`Besitzer:\\*\\* <@${owner.id}>`));
        assert.match(JSON.stringify(panel.body.components), /tv_permit/);

        moveTo(owner, channelId);
        moveTo(friend, channelId);
        moveTo(guest, channelId);
    });

    test('Sperren: Besitzer, Anwesende und Moderation kommen weiter rein – sonst niemand; Entsperren öffnet wieder', async () => {
        const lock = await click('tv_lock', owner, channelId);
        assert.equal(lock.res.json.data.flags, 64);
        assert.match(lock.text(), /Kanal ist gesperrt/);
        assert.equal(store.getTempVoice(channelId).locked, true);

        assert.equal(can(channelId, owner.id, Connect), true, 'Besitzer sperrt sich nicht aus');
        assert.equal(can(channelId, owner.id, ViewChannel), true);
        assert.equal(can(channelId, friend.id, Connect), true, 'war beim Sperren drin');
        assert.equal(can(channelId, guest.id, Connect), true, 'war beim Sperren drin');
        assert.equal(can(channelId, outsider.id, Connect), false, 'neue Leute kommen nicht rein');
        assert.equal(can(channelId, moderator.id, Connect, [MOD_ROLE]), true, 'Moderation kommt rein');
        assert.match(lastPanelText(channelId), /Gesperrt/);

        // Der Besitzer verlässt den Kanal und kann trotzdem wieder rein und entsperren.
        moveTo(owner, null);
        assert.equal(can(channelId, owner.id, Connect), true);
        moveTo(owner, channelId);
        const unlock = await click('tv_unlock', owner, channelId);
        assert.match(unlock.text(), /wieder für alle offen/);
        assert.equal(can(channelId, outsider.id, Connect), true);
        assert.equal(store.getTempVoice(channelId).locked, false);
        assert.match(lastPanelText(channelId), /Offen/);
    });

    test('Zulassen, Blockieren, Entblocken und Kicken – Besitzer, Bot und Moderation sind geschützt', async () => {
        await click('tv_lock', owner, channelId);

        const permit = await pick('tv_permit_select', outsider, owner, channelId);
        assert.match(permit.text(), /darf jetzt in den Kanal/);
        assert.equal(can(channelId, outsider.id, Connect), true, 'zugelassen trotz Sperre');

        const block = await pick('tv_block_select', outsider, owner, channelId);
        assert.match(block.text(), /wurde blockiert/);
        assert.equal(can(channelId, outsider.id, ViewChannel), false);
        assert.equal(can(channelId, outsider.id, Connect), false);
        await pick('tv_unblock_select', outsider, owner, channelId);
        assert.equal(overwrite(channelId, outsider.id), null, 'Blockierung aufgehoben');

        assert.match((await pick('tv_block_select', moderator, owner, channelId)).text(), /Moderatoren und Admins/);
        assert.match((await pick('tv_block_select', bot, owner, channelId)).text(), /Bots können nicht blockiert/);
        assert.ok(can(channelId, moderator.id, Connect, [MOD_ROLE]));

        moveTo(moderator, channelId);
        const kickMenu = await click('tv_kick', owner, channelId);
        const choices = kickMenu.res.json.data.components[0].components[0].options.map(o => o.value);
        assert.deepEqual(choices.sort(), [friend.id, guest.id].sort(), 'Moderation und Besitzer stehen nicht zur Auswahl');
        moveTo(moderator, null);

        // Gast war beim Sperren drin; nach dem Kicken kommt er in den gesperrten Kanal nicht wieder rein.
        assert.equal(can(channelId, guest.id, Connect), true);
        const kick = await pick('tv_kick_select', guest, owner, channelId);
        assert.match(kick.text(), /wurde aus dem Kanal gekickt/);
        assert.ok(h.api.requests.some(r => r.method === 'PATCH' && r.path === `/guilds/${GUILD}/members/${guest.id}` && r.body?.channel_id === null), 'getrennt');
        assert.equal(can(channelId, guest.id, Connect), false);
        moveTo(guest, null);
    });

    test('Nur Besitzer oder Moderation steuern den Kanal; Nicht-TempVoice-Kanäle werden abgelehnt', async () => {
        const denied = await click('tv_unlock', friend, channelId);
        assert.match(denied.res.json.data.embeds[0].description, /Nur der Besitzer dieses Kanals/);

        const byModerator = await click('tv_unlock', moderator, channelId, [MOD_ROLE]);
        assert.match(byModerator.text(), /wieder für alle offen/);

        const elsewhere = await click('tv_lock', owner, fx.IDS.panelChannel);
        assert.match(elsewhere.res.json.data.embeds[0].description, /kein TempVoice-Kanal/);
    });

    test('Übertragen: neuer Besitzer bekommt alle Rechte, der bisherige bleibt zugelassen; Beanspruchen entzieht sie', async () => {
        await click('tv_lock', owner, channelId);
        const transfer = await pick('tv_transfer_select', friend, owner, channelId);
        assert.equal(transfer.res.json.data?.flags ?? 0, 0, 'Besitzerwechsel ist im Kanal sichtbar');
        assert.match(transfer.text(), new RegExp(`<@${friend.id}> ist jetzt der Besitzer`));
        assert.equal(store.getTempVoice(channelId).ownerId, friend.id);
        for (const bit of [ViewChannel, Connect, ManageChannels, MoveMembers]) assert.ok(overwrite(channelId, friend.id).allow & bit);
        assert.equal(overwrite(channelId, owner.id).allow & ManageChannels, 0n, 'keine Besitzer-Rechte mehr');
        assert.equal(can(channelId, owner.id, Connect), true, 'bisheriger Besitzer bleibt zugelassen');
        assert.match(lastPanelText(channelId), new RegExp(`Besitzer:\\*\\* <@${friend.id}>`));

        const oldOwner = await click('tv_unlock', owner, channelId);
        assert.match(oldOwner.res.json.data.embeds[0].description, /Nur der Besitzer/);

        // Neuer Besitzer geht, der bisherige beansprucht den Kanal zurück.
        moveTo(friend, null);
        const claim = await click('tv_claim', owner, channelId);
        assert.match(claim.text(), new RegExp(`<@${owner.id}> ist nun der neue Besitzer`));
        assert.equal(store.getTempVoice(channelId).ownerId, owner.id);
        assert.equal(overwrite(channelId, friend.id), null, 'abwesender Besitzer verliert seine Rechte');
        assert.equal(can(channelId, friend.id, Connect), false, 'und kommt in den gesperrten Kanal nicht mehr rein');
        assert.equal(can(channelId, owner.id, Connect), true);
    });

    test('Kanäle älterer Versionen: beim Start werden Verbinden-Rechte ergänzt, der ausgesperrte Besitzer kommt wieder rein', async () => {
        const legacyId = fx.snowflake();
        const legacyOwner = fx.userPayload(fx.snowflake(), 'diana-fall');
        h.guild.members._add(member(legacyOwner));
        addVoiceChannel(legacyId, "🔊 legacy's Channel", [
            { id: GUILD, type: 0, allow: String(ViewChannel), deny: String(Connect) }, // gesperrt
            { id: legacyOwner.id, type: 1, allow: String(ManageChannels | MoveMembers), deny: '0' }, // alte Version: ohne Verbinden
        ]);
        store.saveTempVoice(legacyId, { guildId: GUILD, ownerId: legacyOwner.id, createdAt: Date.now() - 60_000 });
        moveTo(guest, legacyId);
        assert.equal(can(legacyId, legacyOwner.id, Connect), false, 'so sah der Fehler aus');

        await sweepTempVoices(h.client);
        syncChannel(legacyId);
        assert.equal(can(legacyId, legacyOwner.id, Connect), true, 'Besitzer kommt wieder rein');
        assert.equal(can(legacyId, legacyOwner.id, ViewChannel), true);
        assert.equal(can(legacyId, moderator.id, Connect, [MOD_ROLE]), true);
        assert.equal(can(legacyId, outsider.id, Connect), false, 'Sperre bleibt bestehen');
        assert.ok(overwrite(legacyId, legacyOwner.id).allow & ManageChannels, 'bisherige Rechte bleiben');

        // Bereits vollständige Kanäle werden nicht erneut angefasst.
        const puts = () => h.api.requests.filter(r => r.method === 'PUT' && r.path.startsWith(`/channels/${legacyId}/permissions/`)).length;
        const count = puts();
        await sweepTempVoices(h.client);
        assert.equal(puts(), count);
        moveTo(guest, null);
    });
});
