const { EmbedBuilder } = require('discord.js');
const { accentColor, COLORS } = require('./embeds');

const STATUS_LABELS = {
    PENDING_VERIFICATION: '🟡 Ausstehende Verifizierung',
    REGISTERED: '🔵 Registriert',
    APPROVED: '🟢 Freigegeben',
    REJECTED: '🔴 Abgelehnt',
    BANNED: '⛔ Gesperrt',
};

const STATUS_COLORS = {
    APPROVED: COLORS.success,
    BANNED: COLORS.error,
    REJECTED: COLORS.error,
    PENDING_VERIFICATION: COLORS.warn,
    REGISTERED: COLORS.warn,
};

const KIND_LABELS = { PLAYER: '🎮 Spieler', STREAMER: '📺 Streamer' };

function statusLabel(status) {
    return STATUS_LABELS[status] || status || '—';
}

function statusColor(user, guildId) {
    return STATUS_COLORS[user?.accountStatus] ?? accentColor(guildId);
}

function discordField(user) {
    if (!user.discordId) return '— nicht verknüpft —';
    const parts = [`<@${user.discordId}>`];
    if (user.discordUsername) parts.push(`\`@${user.discordUsername}\``);
    if (user.discordDisplayName && user.discordDisplayName !== user.discordUsername) {
        parts.push(`(${user.discordDisplayName})`);
    }
    return parts.join(' ');
}

function buildLookupEmbed(user, guildId) {
    const embed = new EmbedBuilder()
        .setColor(statusColor(user, guildId))
        .setTitle('🔎 Account-Suche')
        .addFields(
            { name: '🧊 Minecraft-Name', value: user.minecraftName || '—', inline: true },
            { name: '📇 Art', value: KIND_LABELS[user.accountKind] || user.accountKind || '—', inline: true },
            { name: '📶 Status', value: statusLabel(user.accountStatus), inline: true },
            { name: '💬 Discord', value: discordField(user) },
            { name: '📧 E-Mail', value: user.email || '—' },
            { name: '🏷️ Zuordnung', value: user.assignmentLabel || '—' }
        );

    if (user.assignedStreamer) {
        const s = user.assignedStreamer;
        const bits = [`**${s.displayName}**`];
        if (s.minecraftName) bits.push(`(${s.minecraftName})`);
        if (s.discordId) bits.push(`· <@${s.discordId}>`);
        if (s.twitchName) bits.push(`· [Twitch](https://twitch.tv/${s.twitchName})`);
        embed.addFields({ name: '📺 Zugewiesener Streamer', value: bits.join(' ') });
    }

    if (user.assignedPlayers?.length) {
        const list = user.assignedPlayers.slice(0, 15).map(p =>
            `${p.minecraftName}${p.discordId ? ` (<@${p.discordId}>)` : ''} — ${statusLabel(p.accountStatus)}`
        ).join('\n');
        embed.addFields({ name: `👥 Zugehörige Spieler (${user.assignedPlayers.length})`, value: list.slice(0, 1024) });
    }

    return embed;
}

function buildCompactEmbed(user, guildId) {
    return new EmbedBuilder()
        .setColor(statusColor(user, guildId))
        .setTitle('🔎 Wintercraft-Account')
        .addFields(
            { name: '🧊 Minecraft-Name', value: user.minecraftName || '—', inline: true },
            { name: '💬 Discord', value: discordField(user), inline: true },
            { name: '📶 Status', value: statusLabel(user.accountStatus), inline: true }
        );
}

function buildBasicLookupEmbed(user, guildId) {
    return new EmbedBuilder()
        .setColor(statusColor(user, guildId))
        .setTitle('🔎 Account-Suche')
        .addFields(
            { name: '💬 Discord', value: discordField(user), inline: true },
            { name: '🧊 Minecraft-Name', value: user.minecraftName || '—', inline: true },
            { name: '📇 Art', value: KIND_LABELS[user.accountKind] || user.accountKind || '—', inline: true },
            { name: '📶 Status', value: statusLabel(user.accountStatus) }
        );
}

function buildTicketOpenEmbed(user, guildId) {
    const embed = new EmbedBuilder()
        .setColor(statusColor(user, guildId))
        .setTitle('🔎 Wintercraft-Account des Ticket-Erstellers')
        .addFields(
            { name: '💬 Discord', value: discordField(user), inline: true },
            { name: '🧊 Ingame-Name', value: user.minecraftName || '—', inline: true },
            { name: '📶 Status', value: statusLabel(user.accountStatus), inline: true }
        );

    if (user.assignedStreamer) {
        const s = user.assignedStreamer;
        const bits = [`**${s.displayName}**`];
        if (s.minecraftName) bits.push(`(${s.minecraftName})`);
        if (s.discordId) bits.push(`· <@${s.discordId}>`);
        embed.addFields({ name: '📺 Streamer', value: bits.join(' ') });
    } else {
        embed.addFields({ name: '📺 Streamer', value: '— keiner zugewiesen —' });
    }

    return embed;
}

module.exports = { buildLookupEmbed, buildCompactEmbed, buildBasicLookupEmbed, buildTicketOpenEmbed };
