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
        .setName('edit-panel')
        .setDescription('Bearbeitet ein bereits veröffentlichtes Ticket-Panel.')
        .setDefaultMemberPermissions(PermissionFlagsBits.Administrator),

    async execute(interaction) {
        const panels = getPanelsByGuild(interaction.guild.id);
        if (panels.length === 0) {
            return interaction.reply(E.error('❌ Es gibt noch kein veröffentlichtes Ticket-Panel auf diesem Server. Nutze zuerst `/create-panel`.', true));
        }

        const select = buildPanelSelect(panels, interaction.guild, { customId: 'pb_editpanelpick', placeholder: 'Panel zum Bearbeiten auswählen...' });

        await interaction.reply({
            embeds: [E.embed('🛠️ Welches Ticket-Panel möchtest du bearbeiten?', E.accentColor(interaction.guild.id))],
            components: [new ActionRowBuilder().addComponents(select)],
            flags: [MessageFlags.Ephemeral],
        });
    },
};
