'use strict';

/**
 * Test-Fixtures: echter discord.js-Client gegen die Mock-API, Guild im Cache,
 * Interaction-Payloads im Discord-API-Format sowie Ed25519-Signaturen.
 */

const crypto = require('node:crypto');
const {
    Client, Collection, ClientUser, ClientApplication, Status, PermissionFlagsBits, PermissionsBitField,
} = require('discord.js');
const { buildClientOptions } = require('../../gateway/clientOptions');
const { loadConfig } = require('../../core/config');
const { snowflake } = require('./mockDiscordApi');

const IDS = {
    guild: '800000000000000001',
    owner: '700000000000000001',
    bot: '900000000000000001',
    botRole: '800000000000000009',
    staffRole: '800000000000000010',
    techRole: '800000000000000012',
    adminRole: '800000000000000013',
    ticketCategory: '800000000000000100',
    logChannel: '800000000000000101',
    panelChannel: '800000000000000102',
};

const ALL_PERMS = String(PermissionsBitField.All);
const MEMBER_PERMS = String(new PermissionsBitField([
    PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.ReadMessageHistory,
    PermissionFlagsBits.UseApplicationCommands, PermissionFlagsBits.EmbedLinks, PermissionFlagsBits.AttachFiles,
]).bitfield);

const botUser = { id: IDS.bot, username: 'Wintercraft', discriminator: '0', bot: true, avatar: null, global_name: null };

function userPayload(id, name = `user${String(id).slice(-4)}`) {
    return { id, username: name, discriminator: '0', global_name: name, avatar: null, bot: false };
}

function rawGuild({ extraChannels = [], extraMembers = [] } = {}) {
    const now = new Date().toISOString();
    return {
        id: IDS.guild,
        name: 'Wintercraft Test',
        icon: null,
        owner_id: IDS.owner,
        afk_timeout: 300,
        verification_level: 0,
        default_message_notifications: 0,
        explicit_content_filter: 0,
        mfa_level: 0,
        nsfw_level: 0,
        premium_tier: 0,
        preferred_locale: 'de',
        system_channel_flags: 0,
        features: [],
        emojis: [],
        stickers: [],
        roles: [
            { id: IDS.guild, name: '@everyone', permissions: MEMBER_PERMS, position: 0, color: 0, colors: { primary_color: 0, secondary_color: null, tertiary_color: null }, hoist: false, managed: false, mentionable: false, flags: 0 },
            { id: IDS.staffRole, name: 'Support', permissions: MEMBER_PERMS, position: 1, color: 0, colors: { primary_color: 0, secondary_color: null, tertiary_color: null }, hoist: false, managed: false, mentionable: true, flags: 0 },
            { id: IDS.techRole, name: 'Technik', permissions: MEMBER_PERMS, position: 2, color: 0, colors: { primary_color: 0, secondary_color: null, tertiary_color: null }, hoist: false, managed: false, mentionable: true, flags: 0 },
            { id: IDS.adminRole, name: 'Admin', permissions: ALL_PERMS, position: 5, color: 0, colors: { primary_color: 0, secondary_color: null, tertiary_color: null }, hoist: false, managed: false, mentionable: false, flags: 0 },
            { id: IDS.botRole, name: 'Wintercraft', permissions: ALL_PERMS, position: 10, color: 0, colors: { primary_color: 0, secondary_color: null, tertiary_color: null }, hoist: false, managed: true, mentionable: false, flags: 0, tags: { bot_id: IDS.bot } },
        ],
        channels: [
            { id: IDS.ticketCategory, type: 4, name: 'Tickets', position: 0, permission_overwrites: [] },
            { id: IDS.logChannel, type: 0, name: 'ticket-log', position: 1, parent_id: null, permission_overwrites: [] },
            { id: IDS.panelChannel, type: 0, name: 'support', position: 2, parent_id: null, permission_overwrites: [] },
            ...extraChannels,
        ],
        members: [
            { user: botUser, roles: [IDS.botRole], joined_at: now, deaf: false, mute: false, flags: 0 },
            ...extraMembers,
        ],
        voice_states: [],
        threads: [],
        presences: [],
        stage_instances: [],
        guild_scheduled_events: [],
        member_count: 1000,
        large: true,
        unavailable: false,
        joined_at: now,
    };
}

function createTestClient(api, options = {}) {
    const config = loadConfig({ ...process.env, DISCORD_TOKEN: 'test-token' });
    const client = new Client(buildClientOptions(config, { api: api.baseUrl, ...(options.makeRequest ? { makeRequest: options.makeRequest } : {}) }));
    client.rest.setToken('test-token');
    client.user = new ClientUser(client, botUser);
    client.application = new ClientApplication(client, { id: IDS.bot, flags: 0 });
    client.ws.status = Status.Ready;
    client.readyTimestamp = Date.now();
    client.commands = new Collection();
    const guild = client.guilds._add(rawGuild(options));
    return { client, guild, config };
}

// ---------------------------------------------------------------------------
// Interaction-Payloads (Discord-API-Format)
// ---------------------------------------------------------------------------

/** Wie echte Interaction-Tokens: Base64url von "interaction:<id>:<zufall>" (beginnt mit "aW50ZXJhY3Rpb246"). */
function interactionToken(id) {
    return Buffer.from(`interaction:${id}:${crypto.randomBytes(48).toString('base64url')}`).toString('base64url');
}

function memberPayload(user, { roles = [], permissions = MEMBER_PERMS } = {}) {
    return {
        user,
        roles,
        joined_at: new Date().toISOString(),
        deaf: false,
        mute: false,
        flags: 0,
        pending: false,
        nick: null,
        avatar: null,
        premium_since: null,
        communication_disabled_until: null,
        permissions,
    };
}

function baseInteraction({ type, user, channelId = IDS.panelChannel, data, roles, permissions, message }) {
    const id = snowflake();
    return {
        id,
        application_id: IDS.bot,
        type,
        token: interactionToken(id),
        version: 1,
        guild_id: IDS.guild,
        channel_id: channelId,
        channel: { id: channelId, type: 0, guild_id: IDS.guild, name: 'channel', permissions: permissions || MEMBER_PERMS },
        member: memberPayload(user, { roles, permissions }),
        app_permissions: ALL_PERMS,
        locale: 'de',
        guild_locale: 'de',
        entitlements: [],
        authorizing_integration_owners: { 0: IDS.guild },
        context: 0,
        attachment_size_limit: 10 * 1024 * 1024,
        data,
        ...(message ? { message } : {}),
    };
}

function messagePayload(channelId, id = snowflake()) {
    return {
        id,
        channel_id: channelId,
        author: botUser,
        content: '',
        embeds: [],
        components: [],
        attachments: [],
        flags: 0,
        timestamp: new Date().toISOString(),
        edited_timestamp: null,
        tts: false,
        mention_everyone: false,
        mentions: [],
        mention_roles: [],
        pinned: false,
        type: 0,
    };
}

function buttonInteraction({ customId, user, channelId = IDS.panelChannel, roles, permissions }) {
    return baseInteraction({
        type: 3, user, channelId, roles, permissions,
        data: { custom_id: customId, component_type: 2 },
        message: messagePayload(channelId),
    });
}

function selectInteraction({ customId, values, user, channelId = IDS.panelChannel, componentType = 3, roles, permissions, resolved }) {
    return baseInteraction({
        type: 3, user, channelId, roles, permissions,
        data: { custom_id: customId, component_type: componentType, values, ...(resolved ? { resolved } : {}) },
        message: messagePayload(channelId),
    });
}

function modalInteraction({ customId, fields, user, channelId = IDS.panelChannel, roles, permissions, fromMessage = true }) {
    return baseInteraction({
        type: 5, user, channelId, roles, permissions,
        data: {
            custom_id: customId,
            components: Object.entries(fields).map(([fieldId, value]) => ({
                type: 1,
                components: [{ type: 4, custom_id: fieldId, value }],
            })),
        },
        ...(fromMessage ? { message: messagePayload(channelId) } : {}),
    });
}

function commandInteraction({ name, options = [], user, channelId = IDS.panelChannel, roles, permissions, resolved }) {
    return baseInteraction({
        type: 2, user, channelId, roles, permissions,
        data: { id: snowflake(), name, type: 1, options, ...(resolved ? { resolved } : {}) },
    });
}

// ---------------------------------------------------------------------------
// Ed25519
// ---------------------------------------------------------------------------

function createSigner() {
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
    const publicKeyHex = Buffer.from(publicKey.export({ format: 'jwk' }).x, 'base64url').toString('hex');
    function sign(body, timestamp = String(Math.floor(Date.now() / 1000))) {
        const signature = crypto.sign(null, Buffer.concat([Buffer.from(timestamp), Buffer.from(body)]), privateKey).toString('hex');
        return { signature, timestamp };
    }
    return { publicKeyHex, sign };
}

module.exports = {
    IDS,
    ALL_PERMS,
    MEMBER_PERMS,
    botUser,
    userPayload,
    rawGuild,
    createTestClient,
    baseInteraction,
    buttonInteraction,
    selectInteraction,
    modalInteraction,
    commandInteraction,
    messagePayload,
    createSigner,
    snowflake,
};
