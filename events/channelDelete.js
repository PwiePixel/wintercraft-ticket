const { Events } = require('discord.js');
const { getTicket, deleteTicket, getTempVoice, deleteTempVoice } = require('../utils/store');
const { renameGuard } = require('../rest/renameGuard');
const { moduleLogger } = require('../core/logger');

const log = moduleLogger('tickets');

/**
 * Bereinigt Datensätze, wenn ein Ticket- oder TempVoice-Kanal gelöscht wird
 * (auch manuell durch das Team). Verhindert verwaiste Tickets, die sonst
 * dauerhaft als "offen" zählen würden.
 */
module.exports = {
    name: Events.ChannelDelete,
    async execute(channel) {
        const ticket = getTicket(channel.id);
        if (ticket) {
            if (ticket.status !== 'archived') {
                log.warn('Ticket-Kanal wurde ohne Archivierung gelöscht – Datensatz entfernt', { channelId: channel.id, status: ticket.status });
            }
            deleteTicket(channel.id);
        }
        if (getTempVoice(channel.id)) deleteTempVoice(channel.id);
        renameGuard.forget(channel.id);
    },
};
