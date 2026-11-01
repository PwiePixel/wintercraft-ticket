const { SlashCommandBuilder, PermissionFlagsBits } = require('discord.js');
const { sendModLog } = require('../../utils/modlog');
const E = require('../../utils/embeds');
const { resolveOptionMember } = require('../../rest/memberLookup');

module.exports = {
    data: new SlashCommandBuilder()
        .setName('untimeout')
        .setDescription('Hebt den Timeout eines Nutzers auf.')
        .setDefaultMemberPermissions(PermissionFlagsBits.ModerateMembers)
        .addUserOption(o => o.setName('user').setDescription('Der Nutzer').setRequired(true))
        .addStringOption(o => o.setName('grund').setDescription('Grund').setRequired(false)),

    async execute(interaction) {
        const user = interaction.options.getUser('user');
        const reason = interaction.options.getString('grund') || 'Kein Grund angegeben';

        await interaction.deferReply();

        const member = await resolveOptionMember(interaction, 'user');
        if (!member) {
            return interaction.editReply(E.error('❌ Dieser Nutzer ist nicht auf dem Server.'));
        }
        if (!member.isCommunicationDisabled()) {
            return interaction.editReply(E.info('ℹ️ Dieser Nutzer ist aktuell nicht im Timeout.', interaction.guild.id));
        }

        try {
            await member.timeout(null, `${reason} — von ${interaction.user.tag}`);
        } catch (error) {
            console.error('Untimeout-Fehler:', error.message);
            return interaction.editReply(E.error('❌ Der Timeout konnte nicht aufgehoben werden.'));
        }

        await interaction.editReply(E.success(`✅ Der Timeout von **${user.tag}** wurde aufgehoben.`));

        await sendModLog(interaction.guild, {
            action: 'untimeout', title: 'Timeout aufgehoben', target: user, moderator: interaction.user, reason,
        });
    },
};
