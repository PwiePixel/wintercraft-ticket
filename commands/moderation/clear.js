const { SlashCommandBuilder, PermissionFlagsBits, MessageFlags } = require('discord.js');
const { sendModLog } = require('../../utils/modlog');
const E = require('../../utils/embeds');

module.exports = {
    data: new SlashCommandBuilder()
        .setName('clear')
        .setDescription('Löscht eine Anzahl von Nachrichten im aktuellen Kanal.')
        .setDefaultMemberPermissions(PermissionFlagsBits.ManageMessages)
        .addIntegerOption(o => o.setName('anzahl').setDescription('Anzahl der Nachrichten (1-100)').setMinValue(1).setMaxValue(100).setRequired(true))
        .addUserOption(o => o.setName('user').setDescription('Nur Nachrichten dieses Nutzers löschen').setRequired(false)),

    async execute(interaction) {
        const amount = interaction.options.getInteger('anzahl');
        const targetUser = interaction.options.getUser('user');

        await interaction.deferReply({ flags: [MessageFlags.Ephemeral] });

        const fetchLimit = targetUser ? 100 : amount;
        let messages = await interaction.channel.messages.fetch({ limit: fetchLimit });

        if (targetUser) {
            messages = messages.filter(m => m.author.id === targetUser.id).first(amount);
        }
        
        const twoWeeksAgo = Date.now() - 14 * 24 * 60 * 60 * 1000;
        const deletable = [...(messages.values?.() ?? messages)].filter(m => m.createdTimestamp > twoWeeksAgo);

        if (deletable.length === 0) {
            return interaction.editReply(E.error('❌ Keine löschbaren Nachrichten gefunden (älter als 14 Tage?).'));
        }

        try {
            const deleted = await interaction.channel.bulkDelete(deletable, true);
            await interaction.editReply(E.success(`🗑️ **${deleted.size}** Nachricht(en) gelöscht${targetUser ? ` von <@${targetUser.id}>` : ''}.`));

            await sendModLog(interaction.guild, {
                action: 'clear', title: 'Nachrichten gelöscht', moderator: interaction.user,
                extra: [
                    { name: 'Anzahl', value: `${deleted.size}`, inline: true },
                    { name: 'Kanal', value: `<#${interaction.channel.id}>`, inline: true },
                    ...(targetUser ? [{ name: 'Nutzer', value: `<@${targetUser.id}>`, inline: true }] : []),
                ],
            });
        } catch (error) {
            console.error('Clear-Fehler:', error.message);
            await interaction.editReply(E.error('❌ Die Nachrichten konnten nicht gelöscht werden.'));
        }
    },
};
