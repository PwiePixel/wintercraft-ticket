'use strict';

/**
 * Slash-Command-Synchronisation ohne unnötige REST-Aufrufe.
 *
 * Bisher: Bei JEDEM Start wurden für jede Guild alle Commands per Bulk-PUT neu
 * gesetzt und zusätzlich die globalen Commands geleert (2 + n REST-Aufrufe pro
 * Neustart, bei Crash-Schleifen entsprechend vervielfacht).
 *
 * Jetzt: Ein SHA-256-Hash der Command-Definitionen wird pro Guild gespeichert.
 * Nur bei Änderungen (oder COMMAND_SYNC=force) wird synchronisiert. Neue Guilds
 * (guildCreate) werden sofort registriert – Voraussetzung für Multi-Server.
 */

const crypto = require('node:crypto');
const { Routes } = require('discord.js');
const { getCommandSync, setCommandSync } = require('../utils/store');
const { moduleLogger } = require('../core/logger');
const { registry } = require('../core/metrics');

const log = moduleLogger('commands');
const syncs = registry.counter('discord_command_syncs_total', 'Command-Synchronisationen nach Ergebnis (synced, skipped, failed)');

function stableStringify(value) {
    if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
    if (value && typeof value === 'object') {
        return `{${Object.keys(value).sort().map(k => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(',')}}`;
    }
    return JSON.stringify(value);
}

function commandsPayload(commands) {
    return [...commands.values()].map(command => command.data.toJSON()).sort((a, b) => a.name.localeCompare(b.name));
}

function hashCommands(payload) {
    return crypto.createHash('sha256').update(stableStringify(payload)).digest('hex');
}

/**
 * @param {{ rest: import('discord.js').REST, applicationId: string, commands: Map, guildIds: string[], mode?: 'auto'|'force'|'off' }} params
 */
async function syncCommands({ rest, applicationId, commands, guildIds, mode = 'auto' }) {
    if (mode === 'off') {
        log.info('Command-Synchronisation deaktiviert (COMMAND_SYNC=off)');
        return { synced: [], skipped: guildIds, failed: [] };
    }
    const payload = commandsPayload(commands);
    const hash = hashCommands(payload);
    const result = { synced: [], skipped: [], failed: [] };

    for (const guildId of guildIds) {
        const scope = `guild:${guildId}`;
        const previous = getCommandSync(scope);
        if (mode !== 'force' && previous?.hash === hash) {
            result.skipped.push(guildId);
            syncs.inc({ result: 'skipped' });
            continue;
        }
        try {
            await rest.put(Routes.applicationGuildCommands(applicationId, guildId), { body: payload });
            setCommandSync(scope, { hash, count: payload.length });
            result.synced.push(guildId);
            syncs.inc({ result: 'synced' });
            log.info('Slash-Commands registriert', { guildId, count: payload.length });
        } catch (error) {
            result.failed.push(guildId);
            syncs.inc({ result: 'failed' });
            log.error('Slash-Commands konnten nicht registriert werden', { guildId, err: error });
        }
    }

    // Globale Commands werden (wie bisher) bewusst leer gehalten, damit keine
    // Duplikate neben den Guild-Commands erscheinen – aber nur noch einmalig.
    const globalState = getCommandSync('global');
    if (mode === 'force' || globalState?.cleared !== true) {
        try {
            await rest.put(Routes.applicationCommands(applicationId), { body: [] });
            setCommandSync('global', { cleared: true });
            log.info('Globale Slash-Commands geleert');
        } catch (error) {
            log.error('Globale Slash-Commands konnten nicht geleert werden', { err: error });
        }
    }

    log.info('Command-Synchronisation abgeschlossen', {
        synced: result.synced.length, unchanged: result.skipped.length, failed: result.failed.length,
    });
    return result;
}

module.exports = { syncCommands, hashCommands, commandsPayload, stableStringify };
