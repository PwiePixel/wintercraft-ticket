const { SlashCommandBuilder, PermissionFlagsBits } = require('discord.js');
const { addWarning } = require('../../utils/store');
const { sendModLog } = require('../../utils/modlog');
const E = require('../../utils/embeds');

module.exports = {
    data: new SlashCommandBuilder()
        .setName('warn')
        .setDescription('Verwarnt einen Nutzer.')
        .setDefaultMemberPermissions(PermissionFlagsBits.ModerateMembers)
        .addUserOption(o => o.setName('user').setDescription('Der zu verwarnende Nutzer').setRequired(true))
        .addStringOption(o => o.setName('grund').setDescription('Grund für die Verwarnung').setRequired(true)),

    async execute(interaction) {
        const user = interaction.options.getUser('user');
        const reason = interaction.options.getString('grund');

        if (user.bot) {
            return interaction.reply(E.error('❌ Bots können nicht verwarnt werden.', true));
        }
        if (user.id === interaction.user.id) {
            return interaction.reply(E.error('❌ Du kannst dich nicht selbst verwarnen.', true));
        }

        const { total } = addWarning(interaction.guild.id, user.id, {
            reason, moderatorId: interaction.user.id,
        });

        await interaction.deferReply();

        await user.send(E.warn(`⚠️ Du wurdest auf **${interaction.guild.name}** verwarnt.\n**Grund:** ${reason}\nDu hast jetzt **${total}** Verwarnung(en).`)).catch(() => {});

        await interaction.editReply(E.warn(`⚠️ **${user.tag}** wurde verwarnt. (Verwarnung **#${total}**)\n**Grund:** ${reason}`));

        await sendModLog(interaction.guild, {
            action: 'warn', title: 'Nutzer verwarnt', target: user, moderator: interaction.user, reason,
            extra: [{ name: 'Verwarnungen gesamt', value: `${total}`, inline: true }],
        });
    },
};
