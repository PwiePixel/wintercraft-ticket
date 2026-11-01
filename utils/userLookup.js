const { addLookupHistory } = require('./store');

const BASE_URL = (process.env.USER_LOOKUP_API_BASE_URL || '').replace(/\/+$/, '');
const API_KEY = process.env.USER_LOOKUP_API_KEY || '';
const LOOKUP_TIMEOUT_MS = 8000;

const DISCORD_ID_PATTERN = /^\d{17,20}$/;
const MINECRAFT_NAME_PATTERN = /^[A-Za-z0-9_]{2,32}$/;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function isConfigured() {
    return Boolean(BASE_URL && API_KEY);
}

function detectIdentifierType(query) {
    const trimmed = query.trim();
    if (DISCORD_ID_PATTERN.test(trimmed)) return 'discord';
    if (EMAIL_PATTERN.test(trimmed)) return 'email';
    if (MINECRAFT_NAME_PATTERN.test(trimmed)) return 'minecraft';
    return null;
}

function maskIdentifier(type, value) {
    if (type !== 'email') return value;
    const [local, domain] = value.split('@');
    if (!domain) return '***';
    const visible = local.slice(0, 2) || local;
    return `${visible}${'*'.repeat(Math.max(1, local.length - visible.length))}@${domain}`;
}

async function callLookup(path, type, identifier, context = {}) {
    const { guildId = null, triggeredBy = 'unknown' } = context;
    const maskedIdentifier = maskIdentifier(type, identifier);

    console.log(`User-Lookup-Anfrage gesendet: Typ=${type} Wert=${maskedIdentifier} Quelle=${triggeredBy}${guildId ? ` Guild=${guildId}` : ''}`);

    const recordHistory = (status, found) => {
        addLookupHistory({
            guildId,
            type,
            status,
            found,
            triggeredBy,
            timestamp: Date.now(),
        });
    };

    if (!isConfigured()) {
        console.warn('User-Lookup-Antwort: nicht konfiguriert (503) – USER_LOOKUP_API_BASE_URL/USER_LOOKUP_API_KEY fehlen.');
        recordHistory(503, false);
        return {
            ok: false,
            status: 503,
            message: 'Der User-Lookup ist nicht konfiguriert (USER_LOOKUP_API_BASE_URL/USER_LOOKUP_API_KEY fehlen in der .env).',
        };
    }

    let response;
    try {
        response = await fetch(`${BASE_URL}${path}`, {
            headers: { 'x-api-key': API_KEY },
            // Externe API darf Ticket-Erstellung/Befehle nicht unbegrenzt blockieren.
            signal: AbortSignal.timeout(LOOKUP_TIMEOUT_MS),
        });
    } catch (error) {
        const reason = error?.name === 'TimeoutError' ? `keine Antwort innerhalb von ${LOOKUP_TIMEOUT_MS / 1000} s` : error.message;
        console.error(`User-Lookup-Antwort: Verbindungsfehler (${reason})`);
        recordHistory(0, false);
        return { ok: false, status: 0, message: `Verbindung zur User-Lookup-API fehlgeschlagen: ${reason}` };
    }

    let body = null;
    try {
        body = await response.json();
    } catch (error) {
    }

    if (response.status === 200) {
        console.log(`User-Lookup-Antwort: 200 OK, Account gefunden (Typ=${type})`);
        recordHistory(200, true);
        return { ok: true, user: body?.user };
    }

    const fallbackMessages = {
        400: 'Der Suchbegriff passt zu keinem gültigen Format.',
        401: 'Der API-Key wird vom Backend abgelehnt. Bitte USER_LOOKUP_API_KEY prüfen.',
        404: 'Kein Account gefunden.',
        429: 'Rate-Limit der User-Lookup-API erreicht, bitte kurz warten.',
        503: 'Die User-Lookup-API ist aktuell nicht verfügbar.',
    };

    console.log(`User-Lookup-Antwort: ${response.status} – ${fallbackMessages[response.status] || 'unerwarteter Fehler'}`);
    recordHistory(response.status, false);

    return {
        ok: false,
        status: response.status,
        message: body?.error || fallbackMessages[response.status] || `Unerwarteter Fehler (${response.status}).`,
    };
}

function lookupByMinecraftName(name, context = {}) {
    return callLookup(`/integration/users/by-minecraft-name/${encodeURIComponent(name.trim())}`, 'minecraft', name.trim(), context);
}

function lookupByDiscordId(discordId, context = {}) {
    return callLookup(`/integration/users/by-discord-id/${encodeURIComponent(discordId.trim())}`, 'discord', discordId.trim(), context);
}

function lookupByEmail(email, context = {}) {
    return callLookup(`/integration/users/by-email/${encodeURIComponent(email.trim())}`, 'email', email.trim(), context);
}

async function lookupAuto(query, context = {}) {
    const type = detectIdentifierType(query);
    if (!type) {
        console.log(`User-Lookup-Anfrage abgelehnt: unbekanntes Format ("${query}")`);
        addLookupHistory({
            guildId: context.guildId || null,
            type: 'unknown',
            status: 400,
            found: false,
            triggeredBy: context.triggeredBy || 'unknown',
            timestamp: Date.now(),
        });
        return {
            ok: false,
            status: 400,
            message: 'Der Suchbegriff sieht weder wie ein Minecraft-Name, eine Discord-ID noch eine E-Mail-Adresse aus.',
        };
    }
    if (type === 'discord') return lookupByDiscordId(query, context);
    if (type === 'email') return lookupByEmail(query, context);
    return lookupByMinecraftName(query, context);
}

module.exports = {
    isConfigured,
    detectIdentifierType,
    lookupByMinecraftName,
    lookupByDiscordId,
    lookupByEmail,
    lookupAuto,
};
