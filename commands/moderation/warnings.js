const { SlashCommandBuilder, PermissionFlagsBits, EmbedBuilder, MessageFlags } = require('discord.js');
const { getWarnings } = require('../../utils/store');
const E = require('../../utils/embeds');

module.exports = {
    data: new SlashCommandBuilder()
        .setName('warnings')
        .setDescription('Zeigt die Verwarnungen eines Nutzers an.')
        .setDefaultMemberPermissions(PermissionFlagsBits.ModerateMembers)
        .addUserOption(o => o.setName('user').setDescription('Der Nutzer').setRequired(true)),

    async execute(interaction) {
        const user = interaction.options.getUser('user');
        const warnings = getWarnings(interaction.guild.id, user.id);

        if (warnings.length === 0) {
            return interaction.reply(E.success(`✅ **${user.tag}** hat keine Verwarnungen.`, true));
        }

        const embed = new EmbedBuilder()
            .setColor(E.COLORS.warn)
            .setTitle(`⚠️ Verwarnungen von ${user.tag}`)
            .setDescription(`Insgesamt: **${warnings.length}**`)
            .setThumbnail(user.displayAvatarURL());

        for (const w of warnings.slice(-25)) {
            const date = `<t:${Math.floor(w.timestamp / 1000)}:f>`;
            embed.addFields({
                name: `ID: ${w.id}`,
                value: `**Grund:** ${w.reason}\n**Von:** <@${w.moderatorId}> · ${date}`,
            });
        }

        await interaction.reply({ embeds: [embed], flags: [MessageFlags.Ephemeral] });
    },
};
