const { Events } = require('discord.js');
const { getBotStatus, pruneTicketCreations } = require('../utils/store');
const { applyBotPresence } = require('../utils/botPresence');
const { sweepAutoArchive, scheduleStaffRoleSync, SWEEP_INTERVAL_MS } = require('../utils/ticket');
const { recoverTicketCreations } = require('../tickets/creation');
const { sweepTempVoices } = require('../utils/tempvoice');
const { pruneExpiredDrafts: prunePanelDrafts } = require('../utils/panelBuilder');
const { pruneExpiredDrafts: pruneDepartmentDrafts } = require('../utils/departmentBuilder');
const { syncCommands } = require('../gateway/commandRegistry');
const services = require('../core/services');
const { getLogger, moduleLogger } = require('../core/logger');

const log = moduleLogger('ready');
const MAINTENANCE_INTERVAL_MS = 10 * 60 * 1000;

function banner(tag) {
    return `
\x1b[38;5;51m
██████╗ ██╗    ██╗██╗███████╗██████╗ ██╗██████╗ ██╗██╗  ██╗███████╗██╗
██╔══██╗██║    ██║██║██╔════╝██╔══██╗██║██╔══██╗██║╚██╗██╔╝██╔════╝██║
██████╔╝██║ █╗ ██║██║█████╗  ██████╔╝██║██████╔╝██║ ╚███╔╝ █████╗  ██║
██╔═══╝ ██║███╗██║██║██╔══╝  ██╔═══╝ ██║██╔═══╝ ██║ ██╔██╗ ██╔══╝  ██║
██║     ╚███╔███╔╝██║███████╗██║     ██║██║     ██║██╔╝ ██╗███████╗███████╗
╚═╝      ╚══╝╚══╝ ╚═╝╚══════╝╚═╝     ╚═╝╚═╝     ╚═╝╚═╝  ╚═╝╚══════╝╚══════╝
\x1b[0m
\x1b[38;5;39m              P W I E P I X E L  •  DEVELOPMENT\x1b[0m
\x1b[38;5;51m              Powered by PwiePixel / PixelCST Media Tech\x1b[0m
\x1b[38;5;245m              ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\x1b[0m
\x1b[38;5;46m              ✔ BOT STATUS: ONLINE\x1b[0m
\x1b[38;5;51m              ⚡ Logged in as: ${tag}\x1b[0m
\x1b[38;5;39m              ◆ Initializing bot services...\x1b[0m
\x1b[38;5;245m              ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\x1b[0m
`;
}

async function step(name, fn) {
    try {
        return await fn();
    } catch (error) {
        log.error(`Startschritt fehlgeschlagen: ${name}`, { err: error });
        return null;
    }
}

module.exports = {
    name: Events.ClientReady,
    once: true,

    async execute(client) {
        // Banner bleibt erhalten; im JSON-Logformat (Produktion) als strukturierter Eintrag.
        if (getLogger().format === 'pretty') process.stdout.write(banner(client.user.tag));
        log.info('Bot ist online', {
            tag: client.user.tag, guilds: client.guilds.cache.size, shards: client.ws.shards.size, by: 'PwiePixel / PixelCST Media Tech',
        });

        applyBotPresence(client, getBotStatus());

        // Jobs benötigen den Guild-Cache → Queue erst jetzt starten.
        const queue = services.get('queue', { optional: true });
        if (queue) await step('Queue starten', () => queue.start());

        // Wiederaufnahme nach Neustart (Szenario F) und Aufräumen von Downtime-Lücken.
        await step('Ticket-Erstellungen wiederaufnehmen', () => recoverTicketCreations());
        await step('TempVoice bereinigen', () => sweepTempVoices(client));
        // Standard-Team-Rollen in Bestandstickets eintragen (z. B. nach dem Update von der früheren
        // "Fallback-Team-Rolle") – nur dort, wo noch etwas fehlt.
        await step('Standard-Team-Rollen abgleichen', async () => {
            for (const guildId of client.guilds.cache.keys()) await scheduleStaffRoleSync(guildId);
        });

        await step('Auto-Archiv-Sweep', () => sweepAutoArchive(client));
        setInterval(() => {
            sweepAutoArchive(client).catch(err => log.error('Auto-archive sweep failed', { err }));
        }, SWEEP_INTERVAL_MS).unref();

        setInterval(() => {
            const removedPanels = prunePanelDrafts();
            const removedDepartments = pruneDepartmentDrafts();
            const removedCreations = pruneTicketCreations();
            if (removedPanels || removedDepartments || removedCreations) {
                log.debug('Wartung durchgeführt', { removedPanels, removedDepartments, removedCreations });
            }
        }, MAINTENANCE_INTERVAL_MS).unref();

        // Slash-Commands nur bei Änderungen registrieren (Hash-Vergleich).
        const config = services.get('config', { optional: true });
        await step('Slash-Commands synchronisieren', () => syncCommands({
            rest: client.rest,
            applicationId: client.application?.id || client.user.id,
            commands: client.commands,
            guildIds: [...client.guilds.cache.keys()],
            mode: config?.discord?.commandSync || 'auto',
        }));
    },
};
