const { Events } = require('discord.js');
const { getSettings } = require('../utils/store');
const { handleVoiceStateUpdate } = require('../utils/tempvoice');

module.exports = {
    name: Events.VoiceStateUpdate,
    async execute(oldState, newState) {
        await handleVoiceStateUpdate(oldState, newState, getSettings);
    },
};
