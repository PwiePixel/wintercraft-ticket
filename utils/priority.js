const { COLORS } = require('./embeds');
const PRIORITIES = {
    low: { name: 'Niedrig', emoji: '🟢', color: COLORS.success },
    medium: { name: 'Mittel', emoji: '🟡', color: COLORS.warn },
    high: { name: 'Hoch', emoji: '🟠', color: 0xe67e22 },
    urgent: { name: 'Dringend', emoji: '🔴', color: COLORS.error },
};

const ORDER = ['low', 'medium', 'high', 'urgent'];
const PRIORITY_EMOJIS = ORDER.map(l => PRIORITIES[l].emoji);

function stripPriorityPrefix(name) {
    for (const emoji of PRIORITY_EMOJIS) {
        if (name.startsWith(emoji)) {
            return name.slice(emoji.length).replace(/^[\s\-|｜]+/, '');
        }
    }
    return name;
}

function getPriorityFromName(name) {
    for (const level of ORDER) {
        if (name.startsWith(PRIORITIES[level].emoji)) {
            return { level, ...PRIORITIES[level] };
        }
    }
    return null;
}

/**
 * Setzt die Priorität eines Tickets.
 *
 * Die Priorität wird sofort in der Datenbank gespeichert (maßgeblich für Log-Embed
 * und Transkript). Das Emoji-Präfix im Kanalnamen wird über einen Job gesetzt:
 * Discord erlaubt nur ca. 2 Umbenennungen pro 10 Minuten und Kanal – statt wie
 * bisher bis zu 10 Minuten blockierend zu warten, wird die Umbenennung
 * zeitversetzt nachgeholt (mehrere schnelle Änderungen → nur die letzte zählt).
 *
 * @returns {Promise<null | { level, name, emoji, color, renameDelayedMs: number }>}
 */
async function applyTicketPriority(channel, level) {
    const priority = PRIORITIES[level];
    if (!priority) return null;

    // Späte Requires: vermeiden zirkuläre Abhängigkeiten beim Laden.
    const { getTicket, updateTicket } = require('./store');
    const services = require('../core/services');
    const { renameGuard } = require('../rest/renameGuard');

    const ticket = getTicket(channel.id);
    const queue = services.get('queue', { optional: true });
    if (ticket && queue) {
        updateTicket(channel.id, { priority: level, priorityUpdatedAt: Date.now() });
        const renameDelayedMs = renameGuard.waitMs(channel.id);
        await queue.enqueue('ticket.rename', { channelId: channel.id, guildId: channel.guild.id }, {
            key: `ticket-rename:${channel.id}`,
            delayMs: renameDelayedMs,
            // Läuft gerade eine Umbenennung mit älterem Stand, wird genau einmal nachgezogen.
            rerunIfRunning: true,
        });
        return { level, ...priority, renameDelayedMs };
    }

    // Fallback (kein Ticket-Datensatz/keine Queue): bisheriges Verhalten, aber ohne blockierendes Warten.
    const base = stripPriorityPrefix(channel.name);
    const newName = `${priority.emoji} ${base}`.slice(0, 100);
    if (renameGuard.waitMs(channel.id) === 0) {
        await channel.setName(newName).then(() => renameGuard.record(channel.id)).catch(err =>
            console.error('Ticket konnte nicht umbenannt werden:', err.message)
        );
    }
    return { level, ...priority, renameDelayedMs: 0 };
}

/** Hinweis für Antworten, wenn die Umbenennung wegen Discords Limit verzögert erfolgt. */
function renameDelayNote(priority) {
    if (!priority?.renameDelayedMs) return '';
    const at = Math.floor((Date.now() + priority.renameDelayedMs) / 1000);
    return `\n-# Der Kanalname wird <t:${at}:R> angepasst (Discord erlaubt nur 2 Umbenennungen pro 10 Minuten).`;
}

module.exports = {
    PRIORITIES,
    ORDER,
    stripPriorityPrefix,
    getPriorityFromName,
    applyTicketPriority,
    renameDelayNote,
};
