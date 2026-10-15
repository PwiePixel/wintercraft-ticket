const { Events } = require('discord.js');
const { getBotStatus } = require('../utils/store');
const { applyBotPresence } = require('../utils/botPresence');
const { sweepAutoArchive, SWEEP_INTERVAL_MS } = require('../utils/ticket');

module.exports = {
    name: Events.ClientReady,
    once: true,

    async execute(client) {
        console.log(`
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
\x1b[38;5;51m              ⚡ Logged in as: ${client.user.tag}\x1b[0m
\x1b[38;5;39m              ◆ Initializing bot services...\x1b[0m
\x1b[38;5;245m              ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\x1b[0m
`);

        applyBotPresence(client, getBotStatus());

        sweepAutoArchive(client).catch(err =>
            console.error('Auto-archive sweep failed:', err.message)
        );

        setInterval(() => {
            sweepAutoArchive(client).catch(err =>
                console.error('Auto-archive sweep failed:', err.message)
            );
        }, SWEEP_INTERVAL_MS);

        try {
            console.log(`Registering ${client.commands.size} slash commands...`);

            const commandsArray = client.commands.map(command =>
                command.data.toJSON()
            );

            for (const [, guild] of client.guilds.cache) {
                await guild.commands.set(commandsArray);
                console.log(`Commands registered for "${guild.name}"!`);
            }

            await client.application.commands.set([]);
        } catch (error) {
            console.error('Error registering commands:', error);
        }
    },
};
