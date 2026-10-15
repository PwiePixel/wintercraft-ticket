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

async function applyTicketPriority(thread, level) {
    const priority = PRIORITIES[level];
    if (!priority) return null;

    const base = stripPriorityPrefix(thread.name);
    const newName = `${priority.emoji} ${base}`.slice(0, 100);
    await thread.setName(newName).catch(err =>
        console.error('Ticket konnte nicht umbenannt werden:', err.message)
    );

    return priority;
}

module.exports = {
    PRIORITIES,
    ORDER,
    stripPriorityPrefix,
    getPriorityFromName,
    applyTicketPriority,
};
