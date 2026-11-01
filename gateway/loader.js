'use strict';

/**
 * Lädt Slash-Commands und Event-Handler.
 *
 * Schutzmechanismen:
 *  - Jede Event-Datei wird genau einmal registriert (Schutz vor doppelten
 *    Listenern, z. B. bei erneutem Aufruf).
 *  - Doppelte Command-Namen werden erkannt und gemeldet.
 *  - Jeder Handler läuft in einem Wrapper: Fehler werden geloggt und gezählt
 *    ("fehlerhafte Events") statt als unbehandelte Rejection zu enden;
 *    langsame Handler werden gemessen.
 */

const fs = require('node:fs');
const path = require('node:path');
const { moduleLogger } = require('../core/logger');
const { registry } = require('../core/metrics');

const log = moduleLogger('loader');

const handlerErrors = registry.counter('discord_event_handler_errors_total', 'Fehler in Gateway-Event-Handlern nach Event');
const handlerDuration = registry.histogram('discord_event_handler_duration_ms', 'Laufzeit der Gateway-Event-Handler in ms', [1, 5, 10, 50, 100, 250, 500, 1000, 2500, 5000, 15000]);
const listenerGauge = registry.gauge('discord_client_listeners', 'Registrierte Listener am discord.js-Client nach Event');

const registeredFiles = new WeakMap(); // client -> Set(file)

function loadCommands(client, dir) {
    if (!fs.existsSync(dir)) return client.commands;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const fullPath = path.join(dir, entry.name);
        if (entry.isDirectory()) {
            loadCommands(client, fullPath);
        } else if (entry.name.endsWith('.js')) {
            const command = require(fullPath);
            if ('data' in command && 'execute' in command) {
                if (client.commands.has(command.data.name)) {
                    log.warn('Doppelter Command-Name – spätere Definition überschreibt frühere', { name: command.data.name, file: fullPath });
                }
                client.commands.set(command.data.name, command);
            } else {
                log.warn('Command-Datei ohne "data" oder "execute" wird ignoriert', { file: fullPath });
            }
        }
    }
    return client.commands;
}

function loadEvents(client, dir) {
    if (!fs.existsSync(dir)) return [];
    if (!registeredFiles.has(client)) registeredFiles.set(client, new Set());
    const seen = registeredFiles.get(client);
    const loaded = [];

    for (const file of fs.readdirSync(dir).filter(name => name.endsWith('.js')).sort()) {
        const fullPath = path.join(dir, file);
        if (seen.has(fullPath)) {
            log.warn('Event-Datei ist bereits registriert – doppelte Registrierung verhindert', { file });
            continue;
        }
        const event = require(fullPath);
        if (!event?.name || typeof event.execute !== 'function') {
            log.warn('Event-Datei ohne "name" oder "execute" wird ignoriert', { file });
            continue;
        }

        const handler = async (...args) => {
            const started = performance.now();
            try {
                await event.execute(...args, client);
            } catch (error) {
                handlerErrors.inc({ event: String(event.name) });
                log.error('Fehler im Event-Handler', { event: String(event.name), file, err: error });
            } finally {
                handlerDuration.observe({ event: String(event.name) }, performance.now() - started);
            }
        };

        if (event.once) client.once(event.name, handler);
        else client.on(event.name, handler);
        seen.add(fullPath);
        loaded.push({ name: event.name, file, once: Boolean(event.once) });
    }

    registry.addCollector(() => {
        for (const name of client.eventNames()) {
            listenerGauge.set({ event: String(name) }, client.listenerCount(name));
        }
    });

    log.info('Event-Handler registriert', { count: loaded.length, events: loaded.map(e => String(e.name)) });
    return loaded;
}

module.exports = { loadCommands, loadEvents };
