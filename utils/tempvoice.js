'use strict';

/**
 * TempVoice-Logik ("Join to Create").
 *
 * Korrekturen gegenüber der ursprünglichen Version:
 *  - Auslösung nur bei echtem Kanalwechsel: Stummschalten/Taubschalten/Stream
 *    erzeugen ebenfalls VOICE_STATE_UPDATE-Events; bisher entstand bei jedem
 *    Umschalten im Join-Kanal ein weiterer Sprachkanal (REST-Last + Kanal-Spam).
 *  - Der Datensatz wird VOR dem Verschieben gespeichert, und ein Kanal, in den
 *    der Ersteller nicht mehr verschoben werden kann, wird sofort entfernt –
 *    vorher blieben solche Kanäle dauerhaft verwaist.
 *  - Sperre pro Nutzer: schnelle Doppel-Events erzeugen nur einen Kanal.
 *  - Aufräumen beim Start: Kanäle, die während einer Downtime leer wurden,
 *    werden entfernt; Datensätze gelöschter Kanäle bereinigt.
 */

const { ChannelType, PermissionFlagsBits, MessageFlags } = require('discord.js');
const { buildTempVoicePanel } = require('./v2-embeds');
const { saveTempVoice, getTempVoice, deleteTempVoice, getAllTempVoicesFlat } = require('./store');
const { KeyedMutex } = require('../core/async');
const { moduleLogger } = require('../core/logger');
const { registry } = require('../core/metrics');

const log = moduleLogger('tempvoice');
const creating = new KeyedMutex();
const created = registry.counter('tempvoice_channels_created_total', 'Angelegte TempVoice-Kanäle');
const removed = registry.counter('tempvoice_channels_removed_total', 'Entfernte TempVoice-Kanäle nach Grund');

async function createTempVoice(newState, settings) {
    const guild = newState.guild;
    const member = newState.member;
    let voiceChannel = null;
    try {
        voiceChannel = await guild.channels.create({
            name: `🔊 ${member.user.username}'s Channel`,
            type: ChannelType.GuildVoice,
            parent: newState.channel?.parentId,
            permissionOverwrites: [
                { id: guild.id, allow: [PermissionFlagsBits.ViewChannel] },
                { id: member.id, allow: [PermissionFlagsBits.ManageChannels, PermissionFlagsBits.MoveMembers] },
            ],
        });

        saveTempVoice(voiceChannel.id, {
            guildId: guild.id,
            ownerId: member.id,
            createdAt: Date.now(),
        });
        created.inc();

        if (member.voice.channelId !== settings.tempvoiceChannelId) {
            // Ersteller hat den Join-Kanal bereits wieder verlassen.
            deleteTempVoice(voiceChannel.id);
            await voiceChannel.delete('TempVoice: Ersteller nicht mehr im Join-Kanal').catch(() => {});
            removed.inc({ reason: 'creator_left' });
            return;
        }

        await member.voice.setChannel(voiceChannel);

        const panel = buildTempVoicePanel(guild.id, member.id);
        await voiceChannel.send({ components: [panel], flags: [MessageFlags.IsComponentsV2] });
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

/** Aufräumen nach dem Start (Downtime-Lücken). */
async function sweepTempVoices(client) {
    let cleaned = 0;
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
        }
    }
    if (cleaned) log.info('TempVoice-Kanäle nach Neustart bereinigt', { cleaned });
    return cleaned;
}

module.exports = { handleVoiceStateUpdate, createTempVoice, sweepTempVoices };
