const { SlashCommandBuilder } = require('discord.js');
const { PRIORITIES, ORDER, respondToPriorityChange } = require('../../utils/priority');
const { getTicket } = require('../../utils/store');
const { busyMessage } = require('../../tickets/locks');
const { isTeamMember } = require('../../utils/teamAccess');
const E = require('../../utils/embeds');

module.exports = {
    data: new SlashCommandBuilder()
        .setName('priority')
        .setDescription('Setzt die Priorität des aktuellen Tickets.')
        .addStringOption(o => {
            o.setName('stufe').setDescription('Prioritätsstufe').setRequired(true);
            ORDER.forEach(level => o.addChoices({ name: `${PRIORITIES[level].emoji} ${PRIORITIES[level].name}`, value: level }));
            return o;
        }),

    async execute(interaction) {
        const ticket = getTicket(interaction.channel.id);
        if (!ticket) {
            return interaction.reply(E.error('❌ Dieser Befehl kann nur in einem Ticket-Kanal ausgeführt werden!', true));
        }
        if (busyMessage(ticket)) {
            return interaction.reply(E.error(`❌ ${busyMessage(ticket)}`, true));
        }
        if (!isTeamMember(interaction.guild, interaction.member)) {
            return interaction.reply(E.error('❌ Nur das Team darf die Priorität eines Tickets ändern.', true));
        }

        const level = interaction.options.getString('stufe');
        if (!Object.prototype.hasOwnProperty.call(PRIORITIES, level)) {
            return interaction.reply(E.error('❌ Ungültige Priorität.', true));
        }

        await respondToPriorityChange(interaction, level);
    },
};
