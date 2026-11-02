const {
    SlashCommandBuilder,
    PermissionFlagsBits,
    ActionRowBuilder,
    MessageFlags,
} = require('discord.js');
const { getPanelsByGuild } = require('../../utils/store');
const { buildPanelSelect } = require('../../utils/panelBuilder');
const E = require('../../utils/embeds');

module.exports = {
    data: new SlashCommandBuilder()
        .setName('delete-panel')
        .setDescription('Löscht ein Ticket-Panel samt Panel-Nachricht. Laufende Tickets bleiben bestehen.')
        .setDefaultMemberPermissions(PermissionFlagsBits.Administrator),

    async execute(interaction) {
        const panels = getPanelsByGuild(interaction.guild.id);
        if (panels.length === 0) {
            return interaction.reply(E.error('❌ Auf diesem Server gibt es kein Ticket-Panel, das gelöscht werden könnte.', true));
        }

        // Erst auswählen, dann bestätigen (utils/panelDelete.js) – nichts wird ohne Rückfrage gelöscht.
        const select = buildPanelSelect(panels, interaction.guild, { customId: 'pdel_pick', placeholder: 'Panel zum Löschen auswählen...' });

        await interaction.reply({
            embeds: [E.embed('🗑️ Welches Ticket-Panel möchtest du löschen?', E.accentColor(interaction.guild.id))],
            components: [new ActionRowBuilder().addComponents(select)],
            flags: [MessageFlags.Ephemeral],
        });
    },
};
