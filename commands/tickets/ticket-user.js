const { SlashCommandBuilder } = require('discord.js');
const { getTicket, saveTicket, getPanelsByGuild } = require('../../utils/store');
const { postAccountCard } = require('../../utils/accountLookupCard');
const { buildCompactEmbed } = require('../../utils/userLookupEmbed');
const { isTeamMember } = require('../../utils/teamAccess');
const E = require('../../utils/embeds');

function postAccountInfo(channel, userId, guildId) {
    return postAccountCard(channel, userId, guildId, { buildEmbed: buildCompactEmbed, triggeredBy: 'ticket-add' });
}

function findMatchingCategoryLogChannel(guildId, roleIds) {
    const sorted = [...roleIds].sort().join(',');
    for (const panel of getPanelsByGuild(guildId)) {
        for (const category of panel.categories || []) {
            if ([...(category.roleIds || [])].sort().join(',') === sorted) {
                return category.logChannelId || null;
            }
        }
    }
    return undefined;
}

module.exports = {
    data: new SlashCommandBuilder()
        .setName('ticket')
        .setDescription('Verwaltet das aktuelle Ticket.')
        .addSubcommand(sub => sub
            .setName('add')
            .setDescription('Fügt einen Nutzer zum Ticket hinzu.')
            .addUserOption(o => o.setName('user').setDescription('Der hinzuzufügende Nutzer').setRequired(true)))
        .addSubcommand(sub => sub
            .setName('remove')
            .setDescription('Entfernt einen Nutzer aus dem Ticket.')
            .addUserOption(o => o.setName('user').setDescription('Der zu entfernende Nutzer').setRequired(true)))
        .addSubcommand(sub => sub
            .setName('move')
            .setDescription('Verschiebt das Ticket zu einer anderen Team-Rolle (z. B. anderes Department).')
            .addRoleOption(o => o.setName('rolle').setDescription('Neue zuständige Team-Rolle').setRequired(true))
            .addBooleanOption(o => o.setName('zusaetzlich').setDescription('Rolle nur zusätzlich hinzufügen statt zu ersetzen (Standard: ersetzen)').setRequired(false))),

    async execute(interaction) {
        const ticket = getTicket(interaction.channel.id);
        if (!ticket) {
            return interaction.reply(E.error('❌ Dieser Befehl funktioniert nur in einem Ticket-Kanal!', true));
        }
        if (!isTeamMember(interaction.guild, interaction.member)) {
            return interaction.reply(E.error('❌ Dieser Befehl ist nur für das Team.', true));
        }

        const sub = interaction.options.getSubcommand();

        if (sub === 'add' || sub === 'remove') {
            const user = interaction.options.getUser('user');

            await interaction.deferReply();

            try {
                if (sub === 'add') {
                    await interaction.channel.permissionOverwrites.edit(user.id, {
                        ViewChannel: true, SendMessages: true, ReadMessageHistory: true, AttachFiles: true, EmbedLinks: true,
                    });
                    await interaction.editReply(E.success(`✅ <@${user.id}> wurde zum Ticket hinzugefügt.`));
                    await postAccountInfo(interaction.channel, user.id, interaction.guild.id);
                } else {
                    await interaction.channel.permissionOverwrites.delete(user.id);
                    await interaction.editReply(E.success(`✅ <@${user.id}> wurde aus dem Ticket entfernt.`));
                }
            } catch (error) {
                console.error('Fehler bei /ticket:', error.message);
                await interaction.editReply(E.error('❌ Die Aktion konnte nicht ausgeführt werden.'));
            }
            return;
        }

        const role = interaction.options.getRole('rolle');
        const additional = interaction.options.getBoolean('zusaetzlich') ?? false;
        const me = interaction.guild.members.me;

        if (role.id === interaction.guild.id || role.managed) {
            return interaction.reply(E.error(`❌ Die Rolle **${role.name}** kann nicht als Team-Rolle genutzt werden.`, true));
        }
        if (role.position >= me.roles.highest.position) {
            return interaction.reply(E.error(`❌ Die Rolle **${role.name}** steht über meiner höchsten Rolle. Verschiebe meine Bot-Rolle höher.`, true));
        }

        const oldRoleIds = ticket.roleIds || [];

        if (oldRoleIds.includes(role.id) && (additional || oldRoleIds.length === 1)) {
            return interaction.reply(E.error(`❌ **${role.name}** ist bereits für dieses Ticket zuständig.`, true));
        }

        const newRoleIds = additional
            ? Array.from(new Set([...oldRoleIds, role.id])).slice(0, 5)
            : [role.id];
        const rolesToRemove = additional ? [] : oldRoleIds.filter(id => id !== role.id);

        await interaction.deferReply();

        try {
            for (const oldRoleId of rolesToRemove) {
                await interaction.channel.permissionOverwrites.delete(oldRoleId).catch(() => {});
            }
            await interaction.channel.permissionOverwrites.edit(role.id, {
                ViewChannel: true, SendMessages: true, ReadMessageHistory: true, AttachFiles: true, EmbedLinks: true, ManageMessages: true,
            });
        } catch (error) {
            console.error('Fehler bei /ticket move:', error.message);
            return interaction.editReply(E.error('❌ Die Berechtigungen konnten nicht angepasst werden.'));
        }

        const matchedLogChannelId = findMatchingCategoryLogChannel(interaction.guild.id, newRoleIds);
        const logChannelChanged = matchedLogChannelId !== undefined && matchedLogChannelId !== (ticket.logChannelId || null);

        saveTicket(interaction.channel.id, {
            ...ticket,
            roleIds: newRoleIds,
            ...(matchedLogChannelId !== undefined ? { logChannelId: matchedLogChannelId } : {}),
        });

        const summary = additional
            ? `🔀 <@&${role.id}> wurde **zusätzlich** für dieses Ticket zuständig gemacht.`
            : `🔀 Dieses Ticket wurde zu <@&${role.id}> verschoben.` +
              (rolesToRemove.length ? `\nVorherige Zuständigkeit entfernt: ${rolesToRemove.map(id => `<@&${id}>`).join(' ')}` : '') +
              (logChannelChanged ? `\n📄 Transkript-Log-Kanal folgt der neuen Kategorie: ${matchedLogChannelId ? `<#${matchedLogChannelId}>` : '— globaler Standard —'}` : '');

        await interaction.editReply({
            embeds: [E.embed(`${summary}\n\nVeranlasst von <@${interaction.user.id}>.`, E.accentColor(interaction.guild.id))],
        });

        const ping = await interaction.channel.send({ content: `<@&${role.id}>`, allowedMentions: { roles: [role.id] } });
        ping.delete().catch(() => {});
    },
};
