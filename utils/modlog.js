const { EmbedBuilder } = require('discord.js');
const { getSettings, addModAction } = require('./store');
const COLORS = {
    ban: 0xed4245,
    unban: 0x57f287,
    kick: 0xed4245,
    timeout: 0xfaa61a,
    untimeout: 0x57f287,
    warn: 0xfaa61a,
    unwarn: 0x57f287,
    clear: 0x5865f2,
};

const EMOJIS = {
    ban: '🔨',
    unban: '♻️',
    kick: '👢',
    timeout: '⏳',
    untimeout: '✅',
    warn: '⚠️',
    unwarn: '🧹',
    clear: '🗑️',
};

async function sendModLog(guild, data) {
    addModAction({
        action: data.action,
        guildId: guild.id,
        moderatorId: data.moderator?.id || null,
        targetId: data.target?.id || (typeof data.target === 'string' ? data.target : null),
        reason: data.reason || null,
        timestamp: Date.now(),
    });

    const settings = getSettings(guild.id);
    if (!settings.modLogChannelId) return;

    const channel = guild.channels.cache.get(settings.modLogChannelId)
        || await guild.channels.fetch(settings.modLogChannelId).catch(() => null);
    if (!channel) return;

    const emoji = EMOJIS[data.action] || 'ℹ️';
    const color = COLORS[data.action] || 0x2b2d31;
    const title = `${emoji} ${data.title || data.action.toUpperCase()}`;

    const embed = new EmbedBuilder()
        .setColor(color)
        .setTitle(title)
        .setTimestamp();

    if (data.target) {
        embed.addFields({
            name: 'Betroffen',
            value: `${data.target.tag ? data.target.tag : data.target} (\`${data.target.id || data.target}\`)`,
            inline: true,
        });
    }
    if (data.moderator) {
        embed.addFields({
            name: 'Moderator',
            value: `<@${data.moderator.id}>`,
            inline: true,
        });
    }
    if (data.reason) {
        embed.addFields({ name: 'Grund', value: data.reason.slice(0, 1024) });
    }
    if (Array.isArray(data.extra)) {
        for (const field of data.extra) embed.addFields(field);
    }

    await channel.send({ embeds: [embed] }).catch(err =>
        console.error('Konnte Mod-Log nicht senden:', err.message)
    );
}

module.exports = { sendModLog };
