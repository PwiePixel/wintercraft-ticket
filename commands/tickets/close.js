const { SlashCommandBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle, MessageFlags } = require('discord.js');
const { getTicket } = require('../../utils/store');
const { busyMessage } = require('../../tickets/locks');
const { reportInteractionError } = require('../../utils/interactionError');
const E = require('../../utils/embeds');

module.exports = {
    data: new SlashCommandBuilder()
        .setName('close')
        .setDescription('Schließt das aktuelle Ticket (reversibel, mit Bestätigung).'),

    async execute(interaction) {
        const ticket = getTicket(interaction.channel.id);
        if (!ticket) {
            return interaction.reply(E.error('❌ Dieser Befehl kann nur in einem Ticket-Kanal ausgeführt werden!', true));
        }
        if (busyMessage(ticket)) {
            return interaction.reply(E.error(`❌ ${busyMessage(ticket)}`, true));
        }
        if (ticket.status === 'closed') {
            return interaction.reply(E.error('❌ Dieses Ticket ist bereits geschlossen.', true));
        }

        try {
            await interaction.reply({
                embeds: [E.embed(
                    '🔒 Möchtest du dieses Ticket wirklich schließen?\nEs kann danach jederzeit über **🔓 Erneut öffnen** wieder geöffnet werden, solange die Frist bis zur automatischen Archivierung nicht abgelaufen ist.',
                    E.COLORS.warn
                )],
                components: [new ActionRowBuilder().addComponents(
                    new ButtonBuilder().setCustomId('ticket_confirm_close').setLabel('Ja, schließen').setEmoji('✅').setStyle(ButtonStyle.Danger),
                    new ButtonBuilder().setCustomId('ticket_cancel_close').setLabel('Abbrechen').setEmoji('❌').setStyle(ButtonStyle.Secondary)
                )],
                flags: [MessageFlags.Ephemeral],
            });
        } catch (error) {
            await reportInteractionError(interaction, error, '/close');
        }
    },
};
