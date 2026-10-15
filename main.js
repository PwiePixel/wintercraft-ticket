require('dotenv').config();
const { Client, GatewayIntentBits, Partials, Collection } = require('discord.js');
const fs = require('fs');
const path = require('path');
const { startTranscriptServer } = require('./web/server');
const { waitForPendingSave } = require('./utils/store');
const client = new Client({
    intents: [
        GatewayIntentBits.Guilds,
        GatewayIntentBits.GuildMessages,
        GatewayIntentBits.MessageContent,
        GatewayIntentBits.GuildMembers,
        GatewayIntentBits.GuildVoiceStates,
        GatewayIntentBits.GuildModeration,
    ],
    partials: [Partials.Message, Partials.Channel, Partials.ThreadMember, Partials.GuildMember],
});

client.commands = new Collection();
function loadCommands(dir) {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const fullPath = path.join(dir, entry.name);
        if (entry.isDirectory()) {
            loadCommands(fullPath);
        } else if (entry.name.endsWith('.js')) {
            const command = require(fullPath);
            if ('data' in command && 'execute' in command) {
                client.commands.set(command.data.name, command);
            } else {
                console.log(`[WARNING] ${fullPath} is missing "data" or "execute".`);
            }
        }
    }
}
loadCommands(path.join(__dirname, 'commands'));

const eventsPath = path.join(__dirname, 'events');
if (fs.existsSync(eventsPath)) {
    const eventFiles = fs.readdirSync(eventsPath).filter(file => file.endsWith('.js'));
    for (const file of eventFiles) {
        const event = require(path.join(eventsPath, file));
        if (event.once) {
            client.once(event.name, (...args) => event.execute(...args, client));
        } else {
            client.on(event.name, (...args) => event.execute(...args, client));
        }
    }
}

startTranscriptServer(client);
process.on('unhandledRejection', (reason) => {
    console.error('Unhandled promise rejection:', reason);
});

const SHUTDOWN_FLUSH_TIMEOUT_MS = 5000;
let shuttingDown = false;

async function gracefulShutdown(signal) {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`${signal} received, waiting for pending db.json write operations...`);

    await Promise.race([
        waitForPendingSave(),
        new Promise((resolve) => setTimeout(resolve, SHUTDOWN_FLUSH_TIMEOUT_MS)),
    ]);

    console.log('Shutdown completed successfully.');
    process.exit(0);
}

process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
process.on('SIGINT', () => gracefulShutdown('SIGINT'));

if (!process.env.DISCORD_TOKEN) {
    console.error('No DISCORD_TOKEN found! Create a .env file (see .env.example).');
    process.exit(1);
}

client.login(process.env.DISCORD_TOKEN).catch((error) => {
    if (error?.code === 'TokenInvalid') {
        console.error(
            '  DISCORD_TOKEN was rejected by Discord (invalid token). Please check your .env file:\n' +
            '   1. Was the token copied correctly? (no quotation marks or leading/trailing spaces)\n' +
            '   2. Was the token reset in the Discord Developer Portal (Bot -> Reset Token),\n' +
            '      without updating the .env file afterward?\n' +
            '   3. Does it actually contain the BOT token (not the Client ID or Client Secret)?\n' +
            '   Portal: https://discord.com/developers/applications -> your app -> Bot -> Reset Token'
        );
    } else {
        console.error('Discord login failed:', error);
    }
    process.exit(1);
});
