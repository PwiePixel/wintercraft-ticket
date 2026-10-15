const { SlashCommandBuilder } = require('discord.js');
const { PRIORITIES, ORDER, applyTicketPriority } = require('../../utils/priority');
const { getTicket } = require('../../utils/store');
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
        if (!getTicket(interaction.channel.id)) {
            return interaction.reply(E.error('❌ Dieser Befehl kann nur in einem Ticket-Kanal ausgeführt werden!', true));
        }
        if (!isTeamMember(interaction.guild, interaction.member)) {
            return interaction.reply(E.error('❌ Nur das Team darf die Priorität eines Tickets ändern.', true));
        }

        const level = interaction.options.getString('stufe');
        if (!PRIORITIES[level]) {
            return interaction.reply(E.error('❌ Ungültige Priorität.', true));
        }

        await interaction.deferReply();
        const priority = await applyTicketPriority(interaction.channel, level);

        await interaction.editReply({
            embeds: [E.embed(`${priority.emoji} Priorität wurde von <@${interaction.user.id}> auf **${priority.name}** gesetzt.`, priority.color)],
        });
    },
};
