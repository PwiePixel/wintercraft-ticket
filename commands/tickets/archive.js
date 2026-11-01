const { SlashCommandBuilder } = require('discord.js');
const { archiveTicket } = require('../../utils/ticket');
const { getTicket } = require('../../utils/store');
const { busyMessage } = require('../../tickets/locks');
const { canArchiveTicket } = require('../../utils/teamAccess');
const { reportInteractionError } = require('../../utils/interactionError');
const E = require('../../utils/embeds');

module.exports = {
    data: new SlashCommandBuilder()
        .setName('archivieren')
        .setDescription('Archiviert das aktuelle Ticket endgültig: erstellt ein Transkript und löscht den Kanal.'),

    async execute(interaction) {
        const ticket = getTicket(interaction.channel.id);
        if (!ticket) {
            return interaction.reply(E.error('❌ Dieser Befehl kann nur in einem Ticket-Kanal ausgeführt werden!', true));
        }
        if (!canArchiveTicket(interaction.guild, interaction.member, ticket)) {
            return interaction.reply(E.error('❌ Nur die für dieses Ticket zuständige(n) Rolle(n) oder Administratoren dürfen archivieren.', true));
        }
        if (busyMessage(ticket)) {
            return interaction.reply(E.error(`❌ ${busyMessage(ticket)}`, true));
        }

        try {
            await interaction.reply(E.info('🗄️ Ticket wird archiviert, Transkript wird erstellt...', interaction.guild.id));
            const result = await archiveTicket(interaction.channel, interaction.user);
            if (!result.ok) {
                await interaction.followUp(E.error(`❌ ${result.message}`, true));
            }
        } catch (error) {
            await reportInteractionError(interaction, error, '/archivieren');
        }
    },
};
