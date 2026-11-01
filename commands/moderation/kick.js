const { SlashCommandBuilder, PermissionFlagsBits } = require('discord.js');
const { sendModLog } = require('../../utils/modlog');
const E = require('../../utils/embeds');
const { resolveOptionMember } = require('../../rest/memberLookup');

module.exports = {
    data: new SlashCommandBuilder()
        .setName('kick')
        .setDescription('Kickt einen Nutzer vom Server.')
        .setDefaultMemberPermissions(PermissionFlagsBits.KickMembers)
        .addUserOption(o => o.setName('user').setDescription('Der zu kickende Nutzer').setRequired(true))
        .addStringOption(o => o.setName('grund').setDescription('Grund für den Kick').setRequired(false)),

    async execute(interaction) {
        const user = interaction.options.getUser('user');
        const reason = interaction.options.getString('grund') || 'Kein Grund angegeben';

        await interaction.deferReply();

        const member = await resolveOptionMember(interaction, 'user');
        if (!member) {
            return interaction.editReply(E.error('❌ Dieser Nutzer ist nicht auf dem Server.'));
        }
        if (!member.kickable) {
            return interaction.editReply(E.error('❌ Ich kann diesen Nutzer nicht kicken (fehlende Rechte oder höhere Rolle).'));
        }
        if (member.id === interaction.user.id) {
            return interaction.editReply(E.error('❌ Du kannst dich nicht selbst kicken.'));
        }

        await user.send(E.warn(`👢 Du wurdest von **${interaction.guild.name}** gekickt.\n**Grund:** ${reason}`)).catch(() => {});

        try {
            await member.kick(`${reason} — von ${interaction.user.tag}`);
        } catch (error) {
            console.error('Kick-Fehler:', error.message);
            return interaction.editReply(E.error('❌ Der Nutzer konnte nicht gekickt werden.'));
        }

        await interaction.editReply(E.warn(`👢 **${user.tag}** wurde gekickt.\n**Grund:** ${reason}`));

        await sendModLog(interaction.guild, {
            action: 'kick', title: 'Nutzer gekickt', target: user, moderator: interaction.user, reason,
        });
    },
};
