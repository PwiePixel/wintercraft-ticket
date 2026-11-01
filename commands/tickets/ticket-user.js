const { SlashCommandBuilder, OverwriteType } = require('discord.js');
const { getTicket, saveTicket, getPanelsByGuild } = require('../../utils/store');
const { postAccountCard } = require('../../utils/accountLookupCard');
const { buildCompactEmbed } = require('../../utils/userLookupEmbed');
const { isTeamMember, defaultTeamRoleIds } = require('../../utils/teamAccess');
const { STAFF_OVERWRITE } = require('../../utils/ticket');
const { ticketLocks, busyMessage } = require('../../tickets/locks');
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

/** Alle Ticket-Kategorien der Panels dieses Servers (für Vorschläge und Auswahl). */
function listTicketCategories(guildId) {
    const result = [];
    for (const panel of getPanelsByGuild(guildId)) {
        for (const category of panel.categories || []) {
            result.push({ panel, category, value: `${panel.id}:${category.id}`.slice(0, 100) });
        }
    }
    return result;
}

function categoryChoiceName({ panel, category }) {
    const emoji = typeof category.emoji === 'string' && category.emoji && !category.emoji.startsWith('<') ? `${category.emoji} ` : '';
    const panelName = panel.name ? ` · ${panel.name}` : '';
    return `${emoji}${category.label}${panelName}`.slice(0, 100);
}

function roleList(ids) {
    return ids.length ? ids.map(id => `<@&${id}>`).join(' ') : '— keine eigene Rolle —';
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
            .setDescription('Verschiebt das Ticket in eine andere Kategorie oder zu einer anderen Team-Rolle.')
            .addStringOption(o => o.setName('kategorie').setDescription('Neue Ticket-Kategorie (aus deinen Panels)').setAutocomplete(true).setRequired(false))
            .addRoleOption(o => o.setName('rolle').setDescription('Neue zuständige Team-Rolle (z. B. anderes Department)').setRequired(false))
            .addBooleanOption(o => o.setName('zusaetzlich').setDescription('Nur zusätzlich hinzufügen statt zu ersetzen (Standard: ersetzen)').setRequired(false))),

    /** Vorschläge für /ticket move kategorie: alle Kategorien der Panels dieses Servers. */
    async autocomplete(interaction) {
        const query = String(interaction.options.getFocused() || '').toLowerCase();
        const choices = listTicketCategories(interaction.guild.id)
            .map(entry => ({ name: categoryChoiceName(entry), value: entry.value }))
            .filter(choice => !query || choice.name.toLowerCase().includes(query))
            .slice(0, 25);
        await interaction.respond(choices);
    },

    async execute(interaction) {
        const ticket = getTicket(interaction.channel.id);
        if (!ticket) {
            return interaction.reply(E.error('❌ Dieser Befehl funktioniert nur in einem Ticket-Kanal!', true));
        }
        if (!isTeamMember(interaction.guild, interaction.member)) {
            return interaction.reply(E.error('❌ Dieser Befehl ist nur für das Team.', true));
        }
        if (busyMessage(ticket)) {
            return interaction.reply(E.error(`❌ ${busyMessage(ticket)}`, true));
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

        const categoryValue = interaction.options.getString('kategorie');
        const role = interaction.options.getRole('rolle');
        const additional = interaction.options.getBoolean('zusaetzlich') ?? false;
        const me = interaction.guild.members.me;
        const guildId = interaction.guild.id;

        if (!categoryValue && !role) {
            return interaction.reply(E.error('❌ Bitte gib eine **Kategorie** oder eine **Rolle** an, wohin das Ticket verschoben werden soll.', true));
        }
        if (categoryValue && role) {
            return interaction.reply(E.error('❌ Bitte gib entweder eine Kategorie **oder** eine Rolle an, nicht beides.', true));
        }

        let target = null;
        if (categoryValue) {
            target = listTicketCategories(guildId).find(entry => entry.value === categoryValue) || null;
            if (!target) {
                return interaction.reply(E.error('❌ Diese Kategorie gibt es nicht (mehr). Bitte wähle einen Eintrag aus der Vorschlagsliste.', true));
            }
            if (!additional && ticket.categoryId === target.category.id && ticket.panelId === target.panel.id) {
                return interaction.reply(E.error(`❌ Das Ticket ist bereits in der Kategorie **${target.category.label}**.`, true));
            }
        } else {
            if (role.id === guildId || role.managed) {
                return interaction.reply(E.error(`❌ Die Rolle **${role.name}** kann nicht als Team-Rolle genutzt werden.`, true));
            }
            if (role.position >= me.roles.highest.position) {
                return interaction.reply(E.error(`❌ Die Rolle **${role.name}** steht über meiner höchsten Rolle. Verschiebe meine Bot-Rolle höher.`, true));
            }
            if ((ticket.roleIds || []).includes(role.id) && (additional || (ticket.roleIds || []).length === 1)) {
                return interaction.reply(E.error(`❌ **${role.name}** ist bereits für dieses Ticket zuständig.`, true));
            }
        }

        await interaction.deferReply();

        // Unter der Ticket-Sperre: kein Verschränken mit Schließen/Archivieren/parallelem "move".
        const outcome = await ticketLocks.run(interaction.channel.id, async () => {
            const current = getTicket(interaction.channel.id);
            if (!current || busyMessage(current)) return { error: busyMessage(current) || 'Dieser Kanal ist kein aktives Ticket (mehr).' };
            const oldRoleIds = current.roleIds || [];
            // Gelöschte Rollen überspringen (sonst lehnt Discord die Rechte-Änderung ab).
            const incoming = target
                ? (target.category.roleIds || []).filter(id => interaction.guild.roles.cache.has(id))
                : [role.id];
            const newRoleIds = additional
                ? Array.from(new Set([...oldRoleIds, ...incoming])).slice(0, 5)
                : Array.from(new Set(incoming));
            const defaultRoles = defaultTeamRoleIds(guildId).filter(id => interaction.guild.roles.cache.has(id));
            if (newRoleIds.length === 0 && defaultRoles.length === 0) {
                return { error: 'Diese Kategorie hat keine eigene Team-Rolle und es sind keine Standard-Team-Rollen gesetzt – niemand aus dem Team könnte das Ticket danach sehen. Lege Standard-Team-Rollen mit `/config team-roles` fest.' };
            }
            // Standard-Team-Rollen behalten immer ihren Zugriff (Zugriff auf alle Tickets).
            const protectedRoles = new Set([...defaultRoles, ...newRoleIds]);
            const rolesToRemove = additional ? [] : oldRoleIds.filter(id => !protectedRoles.has(id));
            const rolesToAdd = newRoleIds.filter(id => !oldRoleIds.includes(id));

            try {
                for (const oldRoleId of rolesToRemove) {
                    await interaction.channel.permissionOverwrites.delete(oldRoleId).catch(() => {});
                }
                for (const roleId of rolesToAdd) {
                    await interaction.channel.permissionOverwrites.edit(roleId, STAFF_OVERWRITE, { type: OverwriteType.Role });
                }
            } catch (error) {
                console.error('Fehler bei /ticket move:', error.message);
                return { error: 'Die Berechtigungen konnten nicht angepasst werden.' };
            }

            let patch;
            if (target) {
                patch = additional
                    ? { roleIds: newRoleIds }
                    : {
                        roleIds: newRoleIds,
                        label: target.category.label,
                        panelId: target.panel.id,
                        categoryId: target.category.id,
                        logChannelId: target.category.logChannelId || null,
                    };
            } else {
                const matchedLogChannelId = findMatchingCategoryLogChannel(guildId, newRoleIds);
                patch = { roleIds: newRoleIds, ...(matchedLogChannelId !== undefined ? { logChannelId: matchedLogChannelId } : {}) };
            }
            saveTicket(interaction.channel.id, { ...current, ...patch });
            return { current, newRoleIds, rolesToRemove, patch };
        });

        if (outcome.error) {
            return interaction.editReply(E.error(`❌ ${outcome.error}`));
        }
        const { rolesToRemove, newRoleIds, patch } = outcome;
        const logChannelChanged = Object.prototype.hasOwnProperty.call(patch, 'logChannelId')
            && patch.logChannelId !== (outcome.current.logChannelId || null);
        const logNote = logChannelChanged
            ? `\n📄 Transkript-Log-Kanal folgt der neuen Kategorie: ${patch.logChannelId ? `<#${patch.logChannelId}>` : '— globaler Standard —'}`
            : '';
        const removedNote = rolesToRemove.length ? `\nVorherige Zuständigkeit entfernt: ${roleList(rolesToRemove)}` : '';

        let summary;
        if (target && !additional) {
            summary = `🔀 Dieses Ticket wurde in die Kategorie **${target.category.label}** verschoben.\nZuständig: ${roleList(newRoleIds)}${removedNote}${logNote}`;
        } else if (target) {
            summary = `🔀 Die Team-Rolle(n) der Kategorie **${target.category.label}** sind **zusätzlich** für dieses Ticket zuständig: ${roleList(newRoleIds)}`;
        } else if (additional) {
            summary = `🔀 <@&${role.id}> wurde **zusätzlich** für dieses Ticket zuständig gemacht.`;
        } else {
            summary = `🔀 Dieses Ticket wurde zu <@&${role.id}> verschoben.${removedNote}${logNote}`;
        }

        await interaction.editReply({
            embeds: [E.embed(`${summary}\n\nVeranlasst von <@${interaction.user.id}>.`, E.accentColor(guildId))],
        });

        // Benachrichtigen: neue Zuständige – oder die Standard-Team-Rollen, falls die Kategorie keine eigene Rolle hat.
        const notify = target ? newRoleIds : [role.id];
        const pingRoles = notify.length ? notify : defaultTeamRoleIds(guildId).filter(id => interaction.guild.roles.cache.has(id));
        if (pingRoles.length) {
            const ping = await interaction.channel.send({ content: pingRoles.map(id => `<@&${id}>`).join(' '), allowedMentions: { roles: pingRoles } });
            ping.delete().catch(() => {});
        }
    },
};
