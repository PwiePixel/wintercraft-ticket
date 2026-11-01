'use strict';

/**
 * Prozessweite Sperren für Ticket-Zustandsübergänge (Schließen, Wiedereröffnen,
 * Team-Thread, Verschieben, Archiv-Anforderung). Verhindert doppelte
 * Ausführung bei Mehrfachklicks oder parallelen Befehlen.
 */

const { KeyedMutex } = require('../core/async');

const ticketLocks = new KeyedMutex();

/** Statusmeldung für Tickets, die gerade archiviert werden (oder null). */
function busyMessage(ticket) {
    if (!ticket) return null;
    if (ticket.status === 'archiving' || ticket.status === 'archived') {
        return 'Dieses Ticket wird gerade archiviert.';
    }
    return null;
}

module.exports = { ticketLocks, busyMessage };
