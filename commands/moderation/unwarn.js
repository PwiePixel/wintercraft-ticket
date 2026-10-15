const { SlashCommandBuilder, PermissionFlagsBits } = require('discord.js');
const { removeWarnings } = require('../../utils/store');
const { sendModLog } = require('../../utils/modlog');
const E = require('../../utils/embeds');

module.exports = {
    data: new SlashCommandBuilder()
        .setName('unwarn')
        .setDescription('Entfernt eine oder alle Verwarnungen eines Nutzers.')
        .setDefaultMemberPermissions(PermissionFlagsBits.ModerateMembers)
        .addUserOption(o => o.setName('user').setDescription('Der Nutzer').setRequired(true))
        .addStringOption(o => o.setName('warn_id').setDescription('ID der Verwarnung (leer = alle löschen)').setRequired(false)),

    async execute(interaction) {
        const user = interaction.options.getUser('user');
        const warnId = interaction.options.getString('warn_id');

        const { removed, remaining } = removeWarnings(interaction.guild.id, user.id, warnId || null);

        if (removed === 0) {
            return interaction.reply(E.error(
                warnId
                    ? `❌ Keine Verwarnung mit der ID \`${warnId}\` gefunden.`
                    : `ℹ️ **${user.tag}** hatte keine Verwarnungen.`,
                true
            ));
        }

        await interaction.reply(E.success(`🧹 **${removed}** Verwarnung(en) von **${user.tag}** entfernt. Verbleibend: **${remaining}**.`));

        await sendModLog(interaction.guild, {
            action: 'unwarn', title: 'Verwarnung(en) entfernt', target: user, moderator: interaction.user,
            extra: [
                { name: 'Entfernt', value: `${removed}`, inline: true },
                { name: 'Verbleibend', value: `${remaining}`, inline: true },
            ],
        });
    },
};
