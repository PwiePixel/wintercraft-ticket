const { ActivityType } = require('discord.js');

const TYPE_MAP = {
    playing: ActivityType.Playing,
    watching: ActivityType.Watching,
    listening: ActivityType.Listening,
    competing: ActivityType.Competing,
};

const DEFAULT_STATUS = { type: 'watching', text: 'über den Server 🛡️', presence: 'online' };

function applyBotPresence(client, status) {
    const s = status || DEFAULT_STATUS;
    const activities = s.text ? [{ name: s.text, type: TYPE_MAP[s.type] ?? ActivityType.Playing }] : [];
    client.user.setPresence({ activities, status: s.presence || 'online' });
}

module.exports = { applyBotPresence, DEFAULT_STATUS, TYPE_MAP };
