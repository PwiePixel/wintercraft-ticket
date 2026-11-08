'use strict';

/**
 * TempVoice ("Join to Create").
 *
 * Ablauf: Wer den Join-Kanal betritt, bekommt einen eigenen Sprachkanal samt Steuer-Panel
 * im Kanal-Chat. Ist der Kanal leer, wird er gelöscht.
 *
 * Rechte-Modell (Kanal-Überschreibungen):
 *  - @everyone:   darf den Kanal sehen; gesperrt zusätzlich "Verbinden" verweigert.
 *  - Besitzer:    Sehen, Verbinden, Kanal verwalten, Mitglieder verschieben – explizit, damit
 *                 ihn das Sperren nie aussperrt. Ohne "Verbinden" verliert man in einem
 *                 Sprachkanal laut Discord auch "Kanal verwalten" und den Zugriff auf den
 *                 Kanal-Chat mit dem Panel; genau so konnten Besitzer früher nicht mehr entsperren.
 *  - Bot:         dieselbe Absicherung für die eigene Verwaltung (Panel, Rechte, Löschen).
 *  - Moderation:  Rollen mit "Kanäle verwalten", "Mitglieder verschieben" oder "Mitglieder
 *                 moderieren" dürfen auch gesperrte Kanäle sehen und betreten.
 *  - Zugelassen:  Sehen + Verbinden (Knopf "Zulassen" und alle, die beim Sperren drin waren).
 *  - Blockiert:   Sehen + Verbinden verweigert.
 *
 * Kanäle aus älteren Versionen werden beim Start und beim Sperren automatisch ergänzt.
 *
 * Weitere Korrekturen:
 *  - Auslösung nur bei echtem Kanalwechsel (Stummschalten erzeugt keinen weiteren Kanal).
 *  - Datensatz wird vor dem Verschieben gespeichert; verwaiste Kanäle werden entfernt.
 *  - Sperre pro Nutzer: schnelle Doppel-Events erzeugen nur einen Kanal.
 *  - Aufräumen beim Start: während einer Downtime leer gewordene Kanäle werden entfernt.
 */

const { ChannelType, PermissionFlagsBits, OverwriteType, MessageFlags } = require('discord.js');
const { buildTempVoicePanel } = require('./v2-embeds');
const { saveTempVoice, getTempVoice, deleteTempVoice, getAllTempVoicesFlat } = require('./store');
const { KeyedMutex } = require('../core/async');
const { moduleLogger } = require('../core/logger');
const { registry } = require('../core/metrics');

const log = moduleLogger('tempvoice');
const creating = new KeyedMutex();
const created = registry.counter('tempvoice_channels_created_total', 'Angelegte TempVoice-Kanäle');
const removed = registry.counter('tempvoice_channels_removed_total', 'Entfernte TempVoice-Kanäle nach Grund');
const repairedCounter = registry.counter('tempvoice_permissions_repaired_total', 'Ergänzte Rechte in bestehenden TempVoice-Kanälen');

const OWNER_PERMS = ['ViewChannel', 'Connect', 'ManageChannels', 'MoveMembers'];
const BOT_PERMS = ['ViewChannel', 'Connect', 'SendMessages', 'EmbedLinks', 'ReadMessageHistory', 'ManageChannels', 'MoveMembers'];
const ACCESS_PERMS = ['ViewChannel', 'Connect'];
const MODERATION_PERMS = [
    PermissionFlagsBits.Administrator,
    PermissionFlagsBits.ManageChannels,
    PermissionFlagsBits.MoveMembers,
    PermissionFlagsBits.ModerateMembers,
];
const MEMBER = { type: OverwriteType.Member };

const setTo = (names, value) => Object.fromEntries(names.map(name => [name, value]));

function botId(guild) {
    return guild.members?.me?.id ?? guild.client?.user?.id ?? null;
}

/** Nur Rechte vergeben, die der Bot selbst hat (sonst lehnt Discord die Überschreibung ab). */
function grantable(guild, names) {
    const me = guild.members?.me;
    return me ? names.filter(name => me.permissions.has(PermissionFlagsBits[name])) : names;
}

/** Moderation: Admins sowie Mitglieder mit Kanal-, Verschiebe- oder Moderationsrechten (serverweit). */
function isModerator(member) {
    return Boolean(member?.permissions?.any?.(MODERATION_PERMS));
}

function moderatorRoleIds(guild) {
    if (!guild.roles?.cache) return [];
    return guild.roles.cache
        .filter(role => role.id !== guild.id && !role.managed
            && !role.permissions.has(PermissionFlagsBits.Administrator)
            && role.permissions.any(MODERATION_PERMS.slice(1)))
        .map(role => role.id);
}

/** Feste Überschreibungen eines TempVoice-Kanals (ohne Sperr-Status). */
function baseOverwrites(guild, ownerId) {
    const list = [
        { id: guild.id, type: OverwriteType.Role, perms: ['ViewChannel'] },
        { id: ownerId, type: OverwriteType.Member, perms: grantable(guild, OWNER_PERMS) },
    ];
    const bot = botId(guild);
    if (bot && bot !== ownerId) list.push({ id: bot, type: OverwriteType.Member, perms: grantable(guild, BOT_PERMS) });
    for (const roleId of moderatorRoleIds(guild)) {
        list.push({ id: roleId, type: OverwriteType.Role, perms: grantable(guild, ACCESS_PERMS) });
    }
    return list;
}

/**
 * Ergänzt fehlende Rechte von Besitzer, Bot und Moderation (Kanäle älterer Versionen).
 * Der Sperr-Status (@everyone) bleibt unberührt.
 */
async function ensureBaseOverwrites(channel, record) {
    let repaired = 0;
    for (const overwrite of baseOverwrites(channel.guild, record.ownerId)) {
        if (overwrite.id === channel.guild.id) continue;
        const current = channel.permissionOverwrites.cache.get(overwrite.id);
        const missing = overwrite.perms.filter(name => !current?.allow.has(PermissionFlagsBits[name]));
        if (missing.length === 0) continue;
        await channel.permissionOverwrites.edit(overwrite.id, setTo(missing, true), { type: overwrite.type, reason: 'TempVoice: fehlende Rechte ergänzt' });
        repaired++;
    }
    if (repaired) repairedCounter.inc(repaired);
    return repaired;
}

function panelPayload(channel, record) {
    return {
        components: [buildTempVoicePanel(channel.guild.id, {
            ownerId: record.ownerId,
            locked: Boolean(record.locked),
            userLimit: channel.userLimit || 0,
        })],
        flags: [MessageFlags.IsComponentsV2],
    };
}

/** Aktualisiert das Panel im Kanal-Chat (Besitzer, Status, Limit). Fehler sind nicht kritisch. */
async function refreshPanel(channel, record) {
    if (!record?.panelMessageId) return;
    await channel.messages.edit(record.panelMessageId, { ...panelPayload(channel, record), allowedMentions: { parse: [] } })
        .catch(error => log.warn('TempVoice-Panel konnte nicht aktualisiert werden', { channelId: channel.id, error: error?.message }));
}

function update(channel, record, patch) {
    const next = { ...record, ...patch };
    saveTempVoice(channel.id, next);
    return next;
}

/** Sperren: Wer gerade drin ist, darf drin bleiben und wieder rein; alle anderen nicht mehr. */
async function lockChannel(channel, record) {
    await ensureBaseOverwrites(channel, record);
    for (const member of channel.members.values()) {
        if (member.id === record.ownerId || member.user?.bot || isModerator(member)) continue;
        await channel.permissionOverwrites.edit(member.id, setTo(ACCESS_PERMS, true), { ...MEMBER, reason: 'TempVoice gesperrt: war beim Sperren im Kanal' });
    }
    await channel.permissionOverwrites.edit(channel.guild.id, { Connect: false }, { type: OverwriteType.Role, reason: 'TempVoice gesperrt' });
    const next = update(channel, record, { locked: true });
    await refreshPanel(channel, next);
    return next;
}

async function unlockChannel(channel, record) {
    await channel.permissionOverwrites.edit(channel.guild.id, { Connect: null }, { type: OverwriteType.Role, reason: 'TempVoice entsperrt' });
    const next = update(channel, record, { locked: false });
    await refreshPanel(channel, next);
    return next;
}

/** Zulassen: Sehen + Verbinden, auch wenn der Kanal gesperrt ist (hebt eine Blockierung auf). */
async function permitMember(channel, userId) {
    await channel.permissionOverwrites.edit(userId, setTo(ACCESS_PERMS, true), { ...MEMBER, reason: 'TempVoice: zugelassen' });
}

async function blockMember(channel, userId) {
    await channel.permissionOverwrites.edit(userId, setTo(ACCESS_PERMS, false), { ...MEMBER, reason: 'TempVoice: blockiert' });
    const member = channel.members.get(userId);
    if (member) await member.voice.disconnect('Vom TempVoice-Kanal blockiert').catch(() => {});
}

async function unblockMember(channel, userId) {
    await channel.permissionOverwrites.delete(userId, 'TempVoice: entblockt').catch(() => {});
}

/** Kicken: trennt die Person; eine Freigabe wird entfernt, damit ein gesperrter Kanal gesperrt bleibt. */
async function kickMember(channel, member) {
    await member.voice.disconnect('Vom Besitzer aus dem TempVoice gekickt');
    const overwrite = channel.permissionOverwrites.cache.get(member.id);
    if (!overwrite?.deny.has(PermissionFlagsBits.ViewChannel)) {
        await channel.permissionOverwrites.delete(member.id, 'TempVoice: gekickt').catch(() => {});
    }
}

/**
 * Besitzerwechsel. Der neue Besitzer bekommt alle Besitzer-Rechte. Bei einer Übergabe bleibt
 * der bisherige Besitzer zugelassen; beim Beanspruchen (Besitzer nicht mehr da) verliert er sie.
 */
async function changeOwner(channel, record, newOwnerId, { keepPreviousOwner }) {
    await channel.permissionOverwrites.edit(newOwnerId, setTo(grantable(channel.guild, OWNER_PERMS), true), { ...MEMBER, reason: 'TempVoice: neuer Besitzer' });
    if (keepPreviousOwner) {
        await channel.permissionOverwrites.edit(record.ownerId, { ...setTo(ACCESS_PERMS, true), ManageChannels: null, MoveMembers: null }, { ...MEMBER, reason: 'TempVoice: Besitz übertragen' });
    } else {
        await channel.permissionOverwrites.delete(record.ownerId, 'TempVoice: Besitz beansprucht').catch(() => {});
    }
    const next = update(channel, record, { ownerId: newOwnerId });
    await refreshPanel(channel, next);
    return next;
}

async function setUserLimit(channel, record, limit) {
    await channel.setUserLimit(limit);
    await refreshPanel(channel, record);
}

async function createTempVoice(newState, settings) {
    const guild = newState.guild;
    const member = newState.member;
    let voiceChannel = null;
    try {
        voiceChannel = await guild.channels.create({
            name: `🔊 ${member.user.username}'s Channel`,
            type: ChannelType.GuildVoice,
            parent: newState.channel?.parentId,
            permissionOverwrites: baseOverwrites(guild, member.id).map(o => ({
                id: o.id,
                type: o.type,
                allow: o.perms.map(name => PermissionFlagsBits[name]),
            })),
        });

        let record = { guildId: guild.id, ownerId: member.id, createdAt: Date.now(), locked: false };
        saveTempVoice(voiceChannel.id, record);
        created.inc();

        if (member.voice.channelId !== settings.tempvoiceChannelId) {
            // Ersteller hat den Join-Kanal bereits wieder verlassen.
            deleteTempVoice(voiceChannel.id);
            await voiceChannel.delete('TempVoice: Ersteller nicht mehr im Join-Kanal').catch(() => {});
            removed.inc({ reason: 'creator_left' });
            return;
        }

        await member.voice.setChannel(voiceChannel);

        const panel = await voiceChannel.send({ ...panelPayload(voiceChannel, record), allowedMentions: { users: [member.id] } });
        record = getTempVoice(voiceChannel.id);
        if (record) saveTempVoice(voiceChannel.id, { ...record, panelMessageId: panel.id });
    } catch (error) {
        log.error('Fehler beim Erstellen des Tempvoices', { guildId: guild.id, err: error });
        if (voiceChannel && voiceChannel.members.size === 0) {
            deleteTempVoice(voiceChannel.id);
            await voiceChannel.delete('TempVoice: Einrichtung fehlgeschlagen').catch(() => {});
            removed.inc({ reason: 'setup_failed' });
        }
    }
}

async function handleVoiceStateUpdate(oldState, newState, getSettings) {
    // Nur echte Kanalwechsel (Join/Leave/Move) sind relevant.
    if (oldState.channelId === newState.channelId) return;

    const guild = newState.guild || oldState.guild;
    const settings = getSettings(guild.id);

    if (settings.tempvoiceChannelId && newState.channelId === settings.tempvoiceChannelId && newState.member) {
        await creating.tryRun(`${guild.id}:${newState.member.id}`, () => createTempVoice(newState, settings));
    }

    if (oldState.channelId && oldState.channelId !== settings.tempvoiceChannelId) {
        const channel = oldState.channel;
        if (channel && getTempVoice(channel.id) && channel.members.size === 0) {
            deleteTempVoice(channel.id);
            await channel.delete().catch(err => log.error('Fehler beim Löschen des Tempvoices', { channelId: channel.id, err }));
            removed.inc({ reason: 'empty' });
        }
    }
}

/** Aufräumen nach dem Start: leere Kanäle entfernen, bei belegten fehlende Rechte ergänzen. */
async function sweepTempVoices(client) {
    let cleaned = 0;
    let repaired = 0;
    for (const record of getAllTempVoicesFlat()) {
        const guild = client.guilds.cache.get(record.guildId);
        if (!guild) continue;
        const channel = guild.channels.cache.get(record.channelId);
        if (!channel) {
            deleteTempVoice(record.channelId);
            cleaned++;
            continue;
        }
        if (channel.members.size === 0) {
            deleteTempVoice(record.channelId);
            await channel.delete('TempVoice: leer nach Neustart').catch(() => {});
            removed.inc({ reason: 'empty_after_restart' });
            cleaned++;
            continue;
        }
        const { channelId, ...data } = record;
        repaired += await ensureBaseOverwrites(channel, data).catch(error => {
            log.warn('TempVoice-Rechte konnten nicht ergänzt werden', { channelId, error: error?.message });
            return 0;
        });
    }
    if (cleaned) log.info('TempVoice-Kanäle nach Neustart bereinigt', { cleaned });
    if (repaired) log.info('TempVoice-Rechte in bestehenden Kanälen ergänzt', { repaired });
    return cleaned;
}

module.exports = {
    handleVoiceStateUpdate,
    createTempVoice,
    sweepTempVoices,
    isModerator,
    baseOverwrites,
    ensureBaseOverwrites,
    lockChannel,
    unlockChannel,
    permitMember,
    blockMember,
    unblockMember,
    kickMember,
    changeOwner,
    setUserLimit,
    refreshPanel,
};
