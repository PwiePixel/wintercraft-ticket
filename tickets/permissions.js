'use strict';

const { PermissionFlagsBits } = require('discord.js');

/** Rechte des Ticket-Erstellers im Ticket-Kanal. */
const OPENER_PERMS = [
    PermissionFlagsBits.ViewChannel,
    PermissionFlagsBits.SendMessages,
    PermissionFlagsBits.ReadMessageHistory,
    PermissionFlagsBits.AttachFiles,
    PermissionFlagsBits.EmbedLinks,
];

/** Rechte der zuständigen Team-Rolle(n) im Ticket-Kanal. */
const STAFF_PERMS = [...OPENER_PERMS, PermissionFlagsBits.ManageMessages];

module.exports = { OPENER_PERMS, STAFF_PERMS };
