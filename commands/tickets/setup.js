const { SlashCommandBuilder, PermissionFlagsBits, MessageFlags } = require('discord.js');
const { renderOverview } = require('../../utils/setupWizard');

module.exports = {
    data: new SlashCommandBuilder()
        .setName('setup')
        .setDescription('Richtet den Bot komplett per Embed ein (Rollen, Kanäle, Farbe, Bot-Status, ...).')
        .setDefaultMemberPermissions(PermissionFlagsBits.Administrator),

    async execute(interaction) {
        await interaction.reply({ ...renderOverview(interaction.guild.id), flags: [MessageFlags.Ephemeral] });
    },
};
