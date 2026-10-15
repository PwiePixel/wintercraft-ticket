const {
    SlashCommandBuilder,
    PermissionFlagsBits,
    ModalBuilder,
    TextInputBuilder,
    TextInputStyle,
    ActionRowBuilder,
    StringSelectMenuBuilder,
    EmbedBuilder,
    MessageFlags,
} = require('discord.js');
const { getDepartmentsByGuild } = require('../../utils/store');
const E = require('../../utils/embeds');

module.exports = {
    data: new SlashCommandBuilder()
        .setName('department')
        .setDescription('Verwaltet wiederverwendbare Team-Rollen-Gruppen für Ticket-Kategorien.')
        .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
        .addSubcommand(s => s.setName('create').setDescription('Erstellt per Formular ein neues Department (Name + Emoji + Team-Rolle(n)).'))
        .addSubcommand(s => s.setName('list').setDescription('Zeigt alle Departments dieses Servers.'))
        .addSubcommand(s => s.setName('delete').setDescription('Löscht ein Department.')),

    async execute(interaction) {
        const sub = interaction.options.getSubcommand();
        const guildId = interaction.guild.id;

        if (sub === 'create') {
            const modal = new ModalBuilder().setCustomId('dept_create').setTitle('Neues Department erstellen');
            modal.addComponents(
                new ActionRowBuilder().addComponents(
                    new TextInputBuilder()
                        .setCustomId('dept_name')
                        .setLabel('Name des Departments')
                        .setStyle(TextInputStyle.Short)
                        .setRequired(true)
                        .setMaxLength(80)
                        .setPlaceholder('z. B. Technik-Team')
                ),
                new ActionRowBuilder().addComponents(
                    new TextInputBuilder()
                        .setCustomId('dept_emoji')
                        .setLabel('Emoji (optional)')
                        .setStyle(TextInputStyle.Short)
                        .setRequired(false)
                        .setMaxLength(10)
                        .setPlaceholder('🖥️')
                )
            );
            return interaction.showModal(modal);
        }

        const departments = getDepartmentsByGuild(guildId);

        if (sub === 'list') {
            if (departments.length === 0) {
                return interaction.reply(E.info('ℹ️ Es wurden noch keine Departments erstellt. Nutze `/department create`.', guildId, true));
            }

            const embed = new EmbedBuilder()
                .setColor(E.accentColor(guildId))
                .setTitle('🏢 Departments')
                .setDescription(departments.map(d =>
                    `${d.emoji || '🏢'} **${d.name}**\n　　🎯 ${d.roleIds.map(id => `<@&${id}>`).join(' ')}`
                ).join('\n\n'));

            return interaction.reply({ embeds: [embed], flags: [MessageFlags.Ephemeral] });
        }

        if (departments.length === 0) {
            return interaction.reply(E.info('ℹ️ Es gibt keine Departments zum Löschen.', guildId, true));
        }

        const select = new StringSelectMenuBuilder()
            .setCustomId('dept_delete_select')
            .setPlaceholder('Welches Department löschen?');

        for (const d of departments) {
            select.addOptions({
                label: d.name,
                value: d.id,
                description: `${d.roleIds.length} Rolle(n)`,
                emoji: d.emoji || undefined,
            });
        }

        return interaction.reply({
            content: 'Wähle das zu löschende Department:',
            components: [new ActionRowBuilder().addComponents(select)],
            flags: [MessageFlags.Ephemeral],
        });
    },
};
