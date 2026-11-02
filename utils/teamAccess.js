const { PermissionFlagsBits } = require('discord.js');
const { getSettings, getPanelsByGuild } = require('./store');

function hasAnyRole(member, roleIds) {
    return (roleIds || []).some(roleId => member.roles.cache.has(roleId));
}

/** Standard-Team-Rollen des Servers (Zugriff auf alle Tickets aller Kategorien). */
function defaultTeamRoleIds(guildId) {
    return getSettings(guildId).ticketStaffRoleIds || [];
}

/** Gehört das Mitglied zu einer Standard-Team-Rolle? */
function isDefaultTeamMember(guild, member) {
    if (!guild || !member) return false;
    return hasAnyRole(member, defaultTeamRoleIds(guild.id));
}

function isTeamMember(guild, member) {
    if (!member) return false;
    if (member.permissions.has(PermissionFlagsBits.Administrator) || member.permissions.has(PermissionFlagsBits.ManageGuild)) {
        return true;
    }

    const settings = getSettings(guild.id);
    if (hasAnyRole(member, settings.ticketStaffRoleIds)) {
        return true;
    }
    if (hasAnyRole(member, settings.lookupFullAccessRoleIds)) {
        return true;
    }

    // Auch gelöschte Panels, solange noch Tickets daraus laufen – deren Team behält seine Rechte.
    const panels = getPanelsByGuild(guild.id, { includeDeleted: true });
    for (const panel of panels) {
        for (const category of panel.categories || []) {
            if (hasAnyRole(member, category.roleIds)) {
                return true;
            }
        }
    }

    return false;
}

/**
 * Darf das Mitglied dieses Ticket als Team bearbeiten (archivieren, Team-Thread, ...)?
 * Zuständige Rolle(n) des Tickets, Standard-Team-Rollen oder Administratoren.
 */
function canArchiveTicket(guild, member, ticket) {
    if (!member || !ticket) return false;
    if (member.permissions.has(PermissionFlagsBits.Administrator)) return true;
    if (hasAnyRole(member, ticket.roleIds)) return true;
    if (guild && isDefaultTeamMember(guild, member)) return true;
    return false;
}

module.exports = { isTeamMember, canArchiveTicket, isDefaultTeamMember, defaultTeamRoleIds };
