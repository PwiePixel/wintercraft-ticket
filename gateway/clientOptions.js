'use strict';

/**
 * discord.js-Client-Optionen (Gateway-Worker + zentraler REST-Manager).
 *
 * Intents – nur, was tatsächlich gebraucht wird (siehe GATEWAY.md):
 *   Guilds            Kanäle/Rollen/Threads im Cache, Interactions-Kontext   → nötig
 *   GuildMembers      Rollen-Cache bleibt aktuell (Transkript-/Dashboard-Rechte
 *                     werden cache-basiert "live" geprüft), Member-Removal    → nötig (privilegiert)
 *   GuildVoiceStates  TempVoice-System                                       → nötig
 *   GuildMessages     Prefix-Befehle "!summon techteam" / "!jahaw"           → nötig
 *   MessageContent    Inhalte der Prefix-Befehle + Transkript-Inhalte        → nötig (privilegiert)
 *   GuildModeration   Moderation (/ban, /unban, …): Ban-Events halten den
 *                     Ban-Cache von discord.js aktuell (sonst findet /unban
 *                     nach einer Entbannung u. U. einen veralteten Eintrag) → nötig
 *
 * Partials – nur Partials.Channel bleibt (Interactions in nicht gecachten
 * Kanälen). Message/ThreadMember/GuildMember entfernt: kein Event-Handler
 * benötigt partielle Strukturen; das reduziert Cache-Einträge.
 */

const { GatewayIntentBits, Partials, Options } = require('discord.js');

const INTENTS = [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMembers,
    GatewayIntentBits.GuildVoiceStates,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent,
    GatewayIntentBits.GuildModeration,
];

const PARTIALS = [Partials.Channel];

/** Routen, bei denen lange Rate-Limit-Wartezeiten NICHT blockierend ausgesessen werden. */
const NON_BLOCKING_ROUTES = new Set([
    'PATCH /channels/:id', // Umbenennungen (Sub-Limit), Kanal-Bearbeitung
    'POST /guilds/:id/channels', // Ticket-/TempVoice-Kanalerstellung
]);

function buildRejectOnRateLimit(maxWaitMs) {
    return (info) => {
        const key = `${String(info.method).toUpperCase()} ${info.route}`;
        if (!NON_BLOCKING_ROUTES.has(key)) return false;
        const wait = Math.max(Number(info.timeToReset) || 0, Number(info.sublimitTimeout) || 0, Number(info.retryAfter) || 0);
        return wait > maxWaitMs;
    };
}

/**
 * @param {ReturnType<import('./../core/config').loadConfig>} config
 * @param {{ makeRequest?: Function }} [extras]
 */
function buildClientOptions(config, extras = {}) {
    const options = {
        intents: INTENTS,
        partials: PARTIALS,
        // Nachrichten werden nirgends aus dem Cache gelesen (Transkripte & /clear holen per REST):
        // kleines Limit + Sweeper begrenzen den Speicher bei vielen Kanälen.
        makeCache: Options.cacheWithLimits({
            ...Options.DefaultMakeCacheSettings,
            MessageManager: 50,
        }),
        sweepers: {
            ...Options.DefaultSweeperSettings,
            messages: { interval: 15 * 60, lifetime: 30 * 60 },
        },
        rest: {
            timeout: config.rest.timeoutMs,
            retries: config.rest.retries,
            invalidRequestWarningInterval: config.rest.invalidRequestWarningInterval,
            rejectOnRateLimit: buildRejectOnRateLimit(config.rest.maxRateLimitWaitMs),
            ...(extras.makeRequest ? { makeRequest: extras.makeRequest } : {}),
            ...(extras.api ? { api: extras.api } : {}),
        },
    };

    if (config.discord.shardCount === 'auto') {
        options.shards = 'auto';
    } else if (config.discord.shardCount > 1) {
        options.shardCount = config.discord.shardCount;
        options.shards = [...Array(config.discord.shardCount).keys()];
    }

    if (extras.ws) options.ws = extras.ws;

    return options;
}

module.exports = { buildClientOptions, buildRejectOnRateLimit, INTENTS, PARTIALS, NON_BLOCKING_ROUTES };
