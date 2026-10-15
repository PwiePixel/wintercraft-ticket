const { SlashCommandBuilder, MessageFlags } = require('discord.js');
const { getOrCreateStaffThread } = require('../../utils/ticket');
const { getTicket } = require('../../utils/store');
const { canArchiveTicket } = require('../../utils/teamAccess');
const { reportInteractionError } = require('../../utils/interactionError');
const E = require('../../utils/embeds');

module.exports = {
    data: new SlashCommandBuilder()
        .setName('staff-thread')
        .setDescription('Tritt dem privaten Team-Thread dieses Tickets bei (nur im Ticket-Kanal nutzbar).'),

    async execute(interaction) {
        const ticket = getTicket(interaction.channel.id);
        if (!ticket) {
            return interaction.reply(E.error('❌ Dieser Befehl funktioniert nur, wenn er direkt im Ticket-Kanal ausgeführt wird.', true));
        }
        if (!canArchiveTicket(interaction.guild, interaction.member, ticket)) {
            return interaction.reply(E.error('❌ Nur die für dieses Ticket zuständige(n) Rolle(n) oder Administratoren dürfen dem Team-Thread beitreten.', true));
        }

        try {
            await interaction.deferReply({ flags: [MessageFlags.Ephemeral] });
            const result = await getOrCreateStaffThread(interaction.channel, interaction.member);
            if (!result.ok) {
                await interaction.editReply(E.error(`❌ ${result.message}`));
            } else {
                await interaction.editReply(E.success(`🧵 Du bist jetzt im Team-Thread: ${result.thread.toString()}`));
            }
        } catch (error) {
            await reportInteractionError(interaction, error, '/staff-thread');
        }
    },
};
