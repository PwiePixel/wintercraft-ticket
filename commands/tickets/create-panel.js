const {
    SlashCommandBuilder,
    PermissionFlagsBits,
    ModalBuilder,
    TextInputBuilder,
    TextInputStyle,
    ActionRowBuilder,
} = require('discord.js');

module.exports = {
    data: new SlashCommandBuilder()
        .setName('create-panel')
        .setDescription('Erstellt per Formular ein eigenes Ticket-Panel (beliebig viele möglich).')
        .setDefaultMemberPermissions(PermissionFlagsBits.Administrator),

    async execute(interaction) {
        const modal = new ModalBuilder()
            .setCustomId('pb_create')
            .setTitle('Neues Ticket-Panel erstellen');

        const textInput = new TextInputBuilder()
            .setCustomId('panel_text')
            .setLabel('Panel-Text (# = Überschrift)')
            .setStyle(TextInputStyle.Paragraph)
            .setRequired(true)
            .setMaxLength(3500)
            .setPlaceholder('# 🛠️ Support\nWähle unten eine Kategorie aus, damit wir dir helfen können.');

        const nameInput = new TextInputBuilder()
            .setCustomId('panel_name')
            .setLabel('Interner Name (optional)')
            .setStyle(TextInputStyle.Short)
            .setRequired(false)
            .setMaxLength(80)
            .setPlaceholder('z. B. "Support-Panel Haupt-Discord"');

        modal.addComponents(
            new ActionRowBuilder().addComponents(textInput),
            new ActionRowBuilder().addComponents(nameInput)
        );

        await interaction.showModal(modal);
    },
};
