const { Events } = require('discord.js');
const { syncCommands } = require('../gateway/commandRegistry');
const services = require('../core/services');
const { moduleLogger } = require('../core/logger');

const log = moduleLogger('gateway');

/**
 * Neuer Server: Slash-Commands sofort registrieren (bisher erst nach dem
 * nächsten Neustart) – Grundlage für den Betrieb auf mehreren Servern.
 */
module.exports = {
    name: Events.GuildCreate,
    async execute(guild, client) {
        log.info('Bot wurde einem neuen Server hinzugefügt', { guildId: guild.id, memberCount: guild.memberCount });
        const config = services.get('config', { optional: true });
        await syncCommands({
            rest: client.rest,
            applicationId: client.application?.id || client.user.id,
            commands: client.commands,
            guildIds: [guild.id],
            mode: config?.discord?.commandSync === 'off' ? 'off' : 'auto',
        });
    },
};
