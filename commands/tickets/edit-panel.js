const {
    SlashCommandBuilder,
    PermissionFlagsBits,
    ActionRowBuilder,
    StringSelectMenuBuilder,
    StringSelectMenuOptionBuilder,
    MessageFlags,
} = require('discord.js');
const { getPanelsByGuild } = require('../../utils/store');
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

        const select = new StringSelectMenuBuilder()
            .setCustomId('pb_editpanelpick')
            .setPlaceholder('Panel zum Bearbeiten auswählen...');

        panels.slice(0, 25).forEach((panel) => {
            const label = panel.name || panel.text?.replace(/[#*_`]/g, '').slice(0, 90) || 'Unbenanntes Panel';
            select.addOptions(
                new StringSelectMenuOptionBuilder()
                    .setLabel(label.slice(0, 100))
                    .setValue(panel.id)
                    .setDescription(`${panel.categories?.length || 0} Kategorie(n)${panel.channelId ? ` · in <#${panel.channelId}>` : ''}`.slice(0, 100))
            );
        });

        await interaction.reply({
            embeds: [E.embed('🛠️ Welches Ticket-Panel möchtest du bearbeiten?', E.accentColor(interaction.guild.id))],
            components: [new ActionRowBuilder().addComponents(select)],
            flags: [MessageFlags.Ephemeral],
        });
    },
};
