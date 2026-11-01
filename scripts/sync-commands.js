'use strict';

/**
 * Registriert die Slash-Commands manuell (ohne den Bot zu starten).
 *
 *   npm run commands:sync              → nur bei Änderungen (Hash-Vergleich)
 *   npm run commands:sync -- --force   → immer neu registrieren
 *   npm run commands:sync -- --guild <id>   → nur für einen Server
 *
 * Nutzt ausschließlich REST (kein Gateway-Login, kein IDENTIFY).
 */

require('dotenv').config();
const path = require('path');
const { Collection, REST, Routes } = require('discord.js');
const { getConfig } = require('../core/config');
const { loadCommands } = require('../gateway/loader');
const { syncCommands } = require('../gateway/commandRegistry');

async function main() {
    const args = process.argv.slice(2);
    const force = args.includes('--force');
    const guildArg = args.includes('--guild') ? args[args.indexOf('--guild') + 1] : null;
    const config = getConfig();
    if (!config.discord.token) throw new Error('DISCORD_TOKEN fehlt.');

    const rest = new REST().setToken(config.discord.token);
    const application = await rest.get(Routes.currentApplication());
    const holder = { commands: new Collection() };
    loadCommands(holder, path.join(__dirname, '..', 'commands'));

    const guildIds = guildArg
        ? [guildArg]
        : (await rest.get(Routes.userGuilds())).map(g => g.id);

    const result = await syncCommands({
        rest,
        applicationId: application.id,
        commands: holder.commands,
        guildIds,
        mode: force ? 'force' : 'auto',
    });
    console.log(`Synchronisiert: ${result.synced.length}, unverändert: ${result.skipped.length}, fehlgeschlagen: ${result.failed.length}`);
    process.exit(result.failed.length ? 1 : 0);
}

main().catch((error) => {
    console.error('Command-Synchronisation fehlgeschlagen:', error.message);
    process.exit(1);
});
