const { PermissionFlagsBits } = require('discord.js');
const { getSettings, getPanelsByGuild } = require('./store');

function isTeamMember(guild, member) {
    if (!member) return false;
    if (member.permissions.has(PermissionFlagsBits.Administrator) || member.permissions.has(PermissionFlagsBits.ManageGuild)) {
        return true;
    }

    const settings = getSettings(guild.id);
    if (settings.ticketStaffRoleId && member.roles.cache.has(settings.ticketStaffRoleId)) {
        return true;
    }
    if ((settings.lookupFullAccessRoleIds || []).some(roleId => member.roles.cache.has(roleId))) {
        return true;
    }

    const panels = getPanelsByGuild(guild.id);
    for (const panel of panels) {
        for (const category of panel.categories || []) {
            if ((category.roleIds || []).some(roleId => member.roles.cache.has(roleId))) {
                return true;
            }
        }
    }

    return false;
}

function canArchiveTicket(guild, member, ticket) {
    if (!member || !ticket) return false;
    if (member.permissions.has(PermissionFlagsBits.Administrator)) return true;
    if ((ticket.roleIds || []).some(roleId => member.roles.cache.has(roleId))) return true;
    if (guild) {
        const settings = getSettings(guild.id);
        if (settings.ticketStaffRoleId && member.roles.cache.has(settings.ticketStaffRoleId)) return true;
    }
    return false;
}

module.exports = { isTeamMember, canArchiveTicket };
