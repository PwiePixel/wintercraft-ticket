'use strict';

/**
 * Sparsame Mitglieder-/Nutzer-Auflösung.
 *
 * Problem im Bestand: Das Dashboard hat pro Seitenaufruf bis zu 40 parallele
 * guild.members.fetch()-Aufrufe ausgelöst – für ehemalige Mitglieder bei JEDEM
 * Aufruf erneut (404 wird nicht gecacht). Das erzeugt REST-Bursts und 429.
 *
 * Lösung:
 *  - Cache zuerst: Der Member-Cache bleibt dank GuildMembers-Intent aktuell
 *    (Rollenänderungen kommen per GUILD_MEMBER_UPDATE).
 *  - Negativ-Cache (TTL) für "kein Mitglied" (Discord-Code 10007).
 *  - In-Flight-Deduplizierung: gleichzeitige Anfragen für dieselbe Person
 *    teilen sich EINEN REST-Aufruf.
 *  - Begrenzte Parallelität für Namensauflösungen.
 *  - Ausschließlich REST (GET /guilds/{id}/members/{id}, GET /users/{id}) –
 *    niemals Gateway-Opcode 8 (Request Guild Members).
 */

const { TtlCache, createLimiter } = require('../core/async');
const { registry } = require('../core/metrics');

const UNKNOWN_MEMBER = 10007;
const UNKNOWN_USER = 10013;

const lookups = registry.counter('member_lookups_total', 'Mitglieder-Lookups nach Ergebnis (cache, negative_cache, rest, not_found, error)');

const negativeMembers = new TtlCache({ ttlMs: 60_000, maxSize: 5000 });
const inflight = new Map();
const userNameCache = new TtlCache({ ttlMs: 10 * 60_000, maxSize: 5000 });
const unknownUsers = new TtlCache({ ttlMs: 10 * 60_000, maxSize: 5000 });
const nameLimiter = createLimiter(3);

/**
 * Liefert ein GuildMember oder null (kein Mitglied / Fehler).
 * @param {import('discord.js').Guild} guild
 * @param {string} userId
 * @param {{ force?: boolean }} [options] force = Cache umgehen (z. B. für sicherheitskritische Prüfungen ohne Member-Intent)
 */
async function getMember(guild, userId, { force = false } = {}) {
    if (!guild || !userId) return null;
    if (!force) {
        const cached = guild.members.cache.get(userId);
        if (cached && !cached.partial) {
            lookups.inc({ result: 'cache' });
            return cached;
        }
        if (negativeMembers.has(`${guild.id}:${userId}`)) {
            lookups.inc({ result: 'negative_cache' });
            return null;
        }
    }

    const key = `${guild.id}:${userId}:${force ? 'f' : 'c'}`;
    if (inflight.has(key)) return inflight.get(key);

    const promise = guild.members.fetch({ user: userId, force: true })
        .then((member) => {
            lookups.inc({ result: 'rest' });
            negativeMembers.delete(`${guild.id}:${userId}`);
            return member;
        })
        .catch((error) => {
            if (error?.code === UNKNOWN_MEMBER || error?.code === UNKNOWN_USER) {
                negativeMembers.set(`${guild.id}:${userId}`, true);
                lookups.inc({ result: 'not_found' });
            } else {
                lookups.inc({ result: 'error' });
            }
            return null;
        })
        .finally(() => inflight.delete(key));

    inflight.set(key, promise);
    return promise;
}

/** Löst Anzeigenamen für Nutzer-IDs auf (Mitglieder-Cache → Nutzer-Cache → REST, begrenzt parallel). */
async function resolveUserNames(guild, ids) {
    const unique = [...new Set(ids.filter(Boolean))];
    const names = new Map();
    const client = guild.client;

    await Promise.all(unique.map(async (id) => {
        const member = guild.members.cache.get(id);
        if (member?.user?.username) return names.set(id, member.user.username);
        const user = client.users.cache.get(id);
        if (user?.username) return names.set(id, user.username);
        const cachedName = userNameCache.get(id);
        if (cachedName) return names.set(id, cachedName);
        if (unknownUsers.has(id) || !/^\d{17,20}$/.test(id)) return names.set(id, `Unknown (${String(id).slice(-4)})`);

        const fetched = await nameLimiter(() => client.users.fetch(id).catch(() => null));
        if (fetched?.username) {
            userNameCache.set(id, fetched.username);
            names.set(id, fetched.username);
        } else {
            unknownUsers.set(id, true);
            names.set(id, `Unknown (${String(id).slice(-4)})`);
        }
    }));

    return names;
}

/**
 * Mitglied aus einer User-Option eines Slash-Commands: Discord liefert die
 * Mitgliedsdaten bereits im Interaction-Payload (resolved.members) mit – ein
 * zusätzlicher REST-Fetch ist nur nötig, wenn diese fehlen.
 */
async function resolveOptionMember(interaction, optionName = 'user') {
    const member = interaction.options.getMember(optionName);
    if (member && member.roles && typeof member.roles.highest !== 'undefined') return member;
    const user = interaction.options.getUser(optionName);
    if (!user) return null;
    return getMember(interaction.guild, user.id);
}

function _resetForTests() {
    negativeMembers.map.clear();
    inflight.clear();
    userNameCache.map.clear();
    unknownUsers.map.clear();
}

module.exports = { getMember, resolveUserNames, resolveOptionMember, _resetForTests };
