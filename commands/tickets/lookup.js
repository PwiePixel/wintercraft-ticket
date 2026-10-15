const { SlashCommandBuilder, PermissionFlagsBits, MessageFlags } = require('discord.js');
const { lookupAuto, isConfigured } = require('../../utils/userLookup');
const { buildLookupEmbed, buildBasicLookupEmbed } = require('../../utils/userLookupEmbed');
const { getSettings } = require('../../utils/store');
const { isTeamMember } = require('../../utils/teamAccess');
const E = require('../../utils/embeds');

function hasFullLookupAccess(interaction, settings) {
    if (interaction.member.permissions.has(PermissionFlagsBits.Administrator)) return true;
    return (settings.lookupFullAccessRoleIds || []).some(roleId => interaction.member.roles.cache.has(roleId));
}

module.exports = {
    data: new SlashCommandBuilder()
        .setName('lookup')
        .setDescription('Sucht einen Wintercraft-Account (Minecraft-Name, Discord-ID oder E-Mail). Nur für dich sichtbar.')
        .addStringOption(o => o.setName('suchbegriff')
            .setDescription('Minecraft-Name, Discord-ID oder E-Mail-Adresse')
            .setRequired(true)),

    async execute(interaction) {
        if (!isTeamMember(interaction.guild, interaction.member)) {
            return interaction.reply(E.error('❌ Dieser Befehl ist nur für das Team.', true));
        }

        if (!isConfigured()) {
            return interaction.reply(E.error(
                '❌ Der User-Lookup ist nicht konfiguriert. Setze `USER_LOOKUP_API_BASE_URL` und `USER_LOOKUP_API_KEY` in der `.env`.',
                true
            ));
        }

        const query = interaction.options.getString('suchbegriff').trim();
        await interaction.deferReply({ flags: [MessageFlags.Ephemeral] });

        const result = await lookupAuto(query, { guildId: interaction.guild.id, triggeredBy: 'lookup-command' });

        if (!result.ok) {
            const isNotFound = result.status === 404;
            return interaction.editReply({
                embeds: [E.embed(`${isNotFound ? 'ℹ️' : '❌'} ${result.message}`, isNotFound ? E.COLORS.warn : E.COLORS.error)],
            });
        }

        const settings = getSettings(interaction.guild.id);
        const embed = hasFullLookupAccess(interaction, settings)
            ? buildLookupEmbed(result.user, interaction.guild.id)
            : buildBasicLookupEmbed(result.user, interaction.guild.id);

        await interaction.editReply({ embeds: [embed] });
    },
};
