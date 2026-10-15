const { isConfigured, lookupByDiscordId } = require('./userLookup');
const E = require('./embeds');

async function postAccountCard(channel, userId, guildId, { buildEmbed, triggeredBy }) {
    if (!isConfigured()) return;

    const result = await lookupByDiscordId(userId, { guildId, triggeredBy });
    if (result.ok) {
        await channel.send({ embeds: [buildEmbed(result.user, guildId)] }).catch(() => {});
    } else if (result.status === 404) {
        await channel.send({
            embeds: [E.embed(`ℹ️ <@${userId}> hat (noch) keinen verknüpften Wintercraft-Account.`, E.COLORS.warn)],
        }).catch(() => {});
    }
}

module.exports = { postAccountCard };
