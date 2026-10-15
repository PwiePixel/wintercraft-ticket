const { Events, ChannelType, PermissionFlagsBits, MessageFlags } = require('discord.js');
const { buildTempVoicePanel } = require('../utils/v2-embeds');
const { getSettings, saveTempVoice, getTempVoice, deleteTempVoice } = require('../utils/store');

module.exports = {
    name: Events.VoiceStateUpdate,
    async execute(oldState, newState, client) {
        const guild = newState.guild || oldState.guild;
        const settings = getSettings(guild.id);
        if (settings.tempvoiceChannelId && newState.channelId === settings.tempvoiceChannelId) {
            const member = newState.member;

            try {
                const voiceChannel = await guild.channels.create({
                    name: `🔊 ${member.user.username}'s Channel`,
                    type: ChannelType.GuildVoice,
                    parent: newState.channel.parentId,
                    permissionOverwrites: [
                        { id: guild.id, allow: [PermissionFlagsBits.ViewChannel] },
                        { id: member.id, allow: [PermissionFlagsBits.ManageChannels, PermissionFlagsBits.MoveMembers] },
                    ],
                });

                await member.voice.setChannel(voiceChannel);

                saveTempVoice(voiceChannel.id, {
                    guildId: guild.id,
                    ownerId: member.id,
                    createdAt: Date.now(),
                });

                const panel = buildTempVoicePanel(guild.id, member.id);
                await voiceChannel.send({ components: [panel], flags: [MessageFlags.IsComponentsV2] });
            } catch (error) {
                console.error('Fehler beim Erstellen des Tempvoices:', error.message);
            }
        }

        if (oldState.channelId && oldState.channelId !== settings.tempvoiceChannelId) {
            const channel = oldState.channel;
            if (channel && getTempVoice(channel.id) && channel.members.size === 0) {
                deleteTempVoice(channel.id);
                await channel.delete().catch(err => console.error('Fehler beim Löschen des Tempvoices:', err.message));
            }
        }
    },
};
