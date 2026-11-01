const { SlashCommandBuilder, PermissionFlagsBits } = require('discord.js');
const { sendModLog } = require('../../utils/modlog');
const E = require('../../utils/embeds');
const { resolveOptionMember } = require('../../rest/memberLookup');

module.exports = {
    data: new SlashCommandBuilder()
        .setName('ban')
        .setDescription('Bannt einen Nutzer vom Server.')
        .setDefaultMemberPermissions(PermissionFlagsBits.BanMembers)
        .addUserOption(o => o.setName('user').setDescription('Der zu bannende Nutzer').setRequired(true))
        .addStringOption(o => o.setName('grund').setDescription('Grund für den Bann').setRequired(false))
        .addIntegerOption(o => o.setName('lösche_nachrichten')
            .setDescription('Nachrichten der letzten X Tage löschen (0-7)')
            .setMinValue(0).setMaxValue(7).setRequired(false)),

    async execute(interaction) {
        const user = interaction.options.getUser('user');
        const reason = interaction.options.getString('grund') || 'Kein Grund angegeben';
        const deleteDays = interaction.options.getInteger('lösche_nachrichten') ?? 0;

        await interaction.deferReply();

        const member = await resolveOptionMember(interaction, 'user');

        if (member) {
            if (!member.bannable) {
                return interaction.editReply(E.error('❌ Ich kann diesen Nutzer nicht bannen (fehlende Rechte oder höhere Rolle).'));
            }
            if (member.id === interaction.user.id) {
                return interaction.editReply(E.error('❌ Du kannst dich nicht selbst bannen.'));
            }
            if (interaction.member.roles.highest.position <= member.roles.highest.position && interaction.guild.ownerId !== interaction.user.id) {
                return interaction.editReply(E.error('❌ Du kannst niemanden mit gleicher oder höherer Rolle bannen.'));
            }
        }

        await user.send(E.error(`🔨 Du wurdest von **${interaction.guild.name}** gebannt.\n**Grund:** ${reason}`)).catch(() => {});

        try {
            await interaction.guild.members.ban(user.id, {
                reason: `${reason} — von ${interaction.user.tag}`,
                deleteMessageSeconds: deleteDays * 24 * 60 * 60,
            });
        } catch (error) {
            console.error('Ban-Fehler:', error.message);
            return interaction.editReply(E.error('❌ Der Nutzer konnte nicht gebannt werden.'));
        }

        await interaction.editReply(E.error(`🔨 **${user.tag}** wurde gebannt.\n**Grund:** ${reason}`));

        await sendModLog(interaction.guild, {
            action: 'ban', title: 'Nutzer gebannt', target: user, moderator: interaction.user, reason,
        });
    },
};
