const { MessageFlags } = require('discord.js');
const { COLORS, embed, error, info } = require('./embeds');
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

/** Aktuelle Stufe: Datenbank, bei Tickets aus dem Altbestand das Emoji im Kanalnamen. */
function currentPriorityLevel(ticket, channel) {
    if (ticket?.priority && PRIORITIES[ticket.priority]) return ticket.priority;
    return getPriorityFromName(channel.name)?.level || null;
}

/**
 * Speichert die Priorität sofort in der Datenbank (maßgeblich für Log-Embed und Transkript).
 *
 * Läuft bewusst synchron (ohne await): Wählen zwei Teammitglieder gleichzeitig dieselbe Stufe,
 * erkennt die zweite Auswahl zuverlässig, dass sich nichts geändert hat.
 *
 * @returns {null | { level, name, emoji, color, changed: boolean }}
 */
function setTicketPriority(channel, level) {
    const priority = PRIORITIES[level];
    if (!priority) return null;

    // Spätes Require: vermeidet zirkuläre Abhängigkeiten beim Laden.
    const { getTicket, updateTicket } = require('./store');
    const ticket = getTicket(channel.id);
    const changed = currentPriorityLevel(ticket, channel) !== level;
    if (ticket && ticket.priority !== level) {
        updateTicket(channel.id, { priority: level, priorityUpdatedAt: Date.now() });
    }
    return { level, ...priority, changed };
}

/**
 * Passt das Emoji im Kanalnamen an die gespeicherte Priorität an. Discord erlaubt nur ca.
 * 2 Umbenennungen pro 10 Minuten und Kanal – statt blockierend zu warten, wird die Umbenennung
 * über einen Job zeitversetzt nachgeholt (mehrere schnelle Änderungen → nur die letzte zählt).
 *
 * @returns {Promise<number>} Millisekunden, bis der Kanalname angepasst werden kann
 *   (0 = sofort oder keine Umbenennung nötig)
 */
async function scheduleTicketRename(channel, level) {
    const { getTicket } = require('./store');
    const services = require('../core/services');
    const { renameGuard } = require('../rest/renameGuard');

    // Steht das Emoji schon im Namen, muss nichts umbenannt werden (der Job prüft das ebenfalls).
    const renameNeeded = getPriorityFromName(channel.name)?.level !== level;
    const waitMs = renameGuard.waitMs(channel.id);
    const queue = services.get('queue', { optional: true });
    if (getTicket(channel.id) && queue) {
        await queue.enqueue('ticket.rename', { channelId: channel.id, guildId: channel.guild.id }, {
            key: `ticket-rename:${channel.id}`,
            delayMs: waitMs,
            // Läuft gerade eine Umbenennung mit älterem Stand, wird genau einmal nachgezogen.
            rerunIfRunning: true,
        });
        return renameNeeded ? waitMs : 0;
    }

    // Fallback (kein Ticket-Datensatz/keine Queue): bisheriges Verhalten, aber ohne blockierendes Warten.
    if (renameNeeded && waitMs === 0) {
        const newName = `${PRIORITIES[level].emoji} ${stripPriorityPrefix(channel.name)}`.slice(0, 100);
        await channel.setName(newName).then(() => renameGuard.record(channel.id)).catch(err =>
            console.error('Ticket konnte nicht umbenannt werden:', err.message)
        );
    }
    return 0;
}

/** Hinweis, wenn die Umbenennung wegen Discords Limit verzögert erfolgt ('' = kein Hinweis). */
function renameDelayNote(priority) {
    if (!priority?.renameDelayedMs) return '';
    const at = Math.floor((Date.now() + priority.renameDelayedMs) / 1000);
    return `⏳ Der Kanalname wird <t:${at}:R> angepasst – Discord erlaubt nur 2 Umbenennungen pro 10 Minuten. Die Priorität selbst ist bereits gespeichert.`;
}

/**
 * Prioritätsänderung über /priority oder das Auswahlmenü im Ticket (Rechte sind bereits geprüft).
 *
 * Im Ticket erscheint nur die Änderung selbst. Nur wer die Priorität setzt, sieht
 *  - den Hinweis, dass Discords Umbenennungslimit den Kanalnamen verzögert,
 *  - dass die gewählte Stufe schon gesetzt war (z. B. zwei gleichzeitige Klicks) – ohne neue Nachricht im Ticket.
 */
async function respondToPriorityChange(interaction, level) {
    const priority = setTicketPriority(interaction.channel, level);
    if (!priority) return interaction.reply(error('❌ Ungültige Priorität.', true));

    await interaction.deferReply(priority.changed ? {} : { flags: [MessageFlags.Ephemeral] });
    priority.renameDelayedMs = await scheduleTicketRename(interaction.channel, level);
    const note = renameDelayNote(priority);

    if (!priority.changed) {
        return interaction.editReply({ embeds: [embed(`${priority.emoji} Die Priorität ist bereits **${priority.name}**.${note ? `\n${note}` : ''}`, priority.color)] });
    }

    await interaction.editReply({ embeds: [embed(`${priority.emoji} Priorität wurde von <@${interaction.user.id}> auf **${priority.name}** gesetzt.`, priority.color)] });
    if (note) {
        // Erst nach dem Bearbeiten der Antwort senden – sonst würde Discord die Lade-Nachricht ersetzen statt eine private Nachricht zu schicken.
        await interaction.followUp(info(note, interaction.guildId, true)).catch(err =>
            console.warn('Hinweis zur Umbenennung konnte nicht gesendet werden:', err.message)
        );
    }
}

module.exports = {
    PRIORITIES,
    ORDER,
    stripPriorityPrefix,
    getPriorityFromName,
    currentPriorityLevel,
    setTicketPriority,
    scheduleTicketRename,
    renameDelayNote,
    respondToPriorityChange,
};
