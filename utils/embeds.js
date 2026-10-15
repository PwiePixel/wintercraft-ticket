const { EmbedBuilder, MessageFlags } = require('discord.js');
const { getEmbedColor, DEFAULT_EMBED_COLOR } = require('./store');
const COLORS = {
    success: 0x57f287, // Grün
    error: 0xed4245,   // Rot
    warn: 0xfaa61a,    // Orange
    default: DEFAULT_EMBED_COLOR,
};

function make(color) {
    return (text, ephemeral = false) => {
        const embed = new EmbedBuilder().setColor(color).setDescription(text);
        const payload = { embeds: [embed] };
        if (ephemeral) payload.flags = [MessageFlags.Ephemeral];
        return payload;
    };
}

function makeDynamic() {
    return (text, guildId, ephemeral = false) => {
        const color = guildId ? getEmbedColor(guildId) : DEFAULT_EMBED_COLOR;
        const embed = new EmbedBuilder().setColor(color).setDescription(text);
        const payload = { embeds: [embed] };
        if (ephemeral) payload.flags = [MessageFlags.Ephemeral];
        return payload;
    };
}

module.exports = {
    COLORS,
    DEFAULT_COLOR: DEFAULT_EMBED_COLOR,
    success: make(COLORS.success),
    error: make(COLORS.error),
    warn: make(COLORS.warn),
    info: makeDynamic(),
    neutral: makeDynamic(),
    embed: (text, color = DEFAULT_EMBED_COLOR) => new EmbedBuilder().setColor(color).setDescription(text),
    accentColor: getEmbedColor,
};
