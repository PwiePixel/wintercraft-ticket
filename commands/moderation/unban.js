const { SlashCommandBuilder, PermissionFlagsBits } = require('discord.js');
const { sendModLog } = require('../../utils/modlog');
const E = require('../../utils/embeds');

module.exports = {
    data: new SlashCommandBuilder()
        .setName('unban')
        .setDescription('Entbannt einen Nutzer (per User-ID).')
        .setDefaultMemberPermissions(PermissionFlagsBits.BanMembers)
        .addStringOption(o => o.setName('user_id').setDescription('Die ID des zu entbannenden Nutzers').setRequired(true))
        .addStringOption(o => o.setName('grund').setDescription('Grund für das Entbannen').setRequired(false)),

    async execute(interaction) {
        const userId = interaction.options.getString('user_id').trim();
        const reason = interaction.options.getString('grund') || 'Kein Grund angegeben';

        if (!/^\d{17,20}$/.test(userId)) {
            return interaction.reply(E.error('❌ Das ist keine gültige User-ID.', true));
        }

        await interaction.deferReply();

        const ban = await interaction.guild.bans.fetch(userId).catch(() => null);
        if (!ban) {
            return interaction.editReply(E.error('❌ Dieser Nutzer ist nicht gebannt.'));
        }

        try {
            await interaction.guild.members.unban(userId, `${reason} — von ${interaction.user.tag}`);
        } catch (error) {
            console.error('Unban-Fehler:', error.message);
            return interaction.editReply(E.error('❌ Der Nutzer konnte nicht entbannt werden.'));
        }

        await interaction.editReply(E.success(`♻️ **${ban.user.tag}** wurde entbannt.\n**Grund:** ${reason}`));

        await sendModLog(interaction.guild, {
            action: 'unban', title: 'Nutzer entbannt', target: ban.user, moderator: interaction.user, reason,
        });
    },
};
