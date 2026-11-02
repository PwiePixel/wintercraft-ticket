#!/usr/bin/env node
'use strict';

/**
 * Hilfsprogramm für install.sh – ohne externe Abhängigkeiten (Node >= 20).
 *
 *   inspect-db <datei>                          Prüft eine (alte) db.json und zeigt eine Zusammenfassung
 *   find-db [--roots a,b] [--exclude pfad]      Sucht auf dem Server nach alten db.json-Dateien (Ausgabe: TSV)
 *   import-data <quelle> <datenordner> [--overwrite] [--dry-run]
 *                                               Übernimmt db.json, Transkripte, settings.json/warnings.json
 *   env-status <env-datei>...                   Welche Einstellungen sind gesetzt? (nur Namen, nie Werte)
 *   env-get <env-datei> <NAME>                  Gibt einen NICHT geheimen Wert aus (z. B. PUBLIC_URL)
 *   write-env <env-datei> --template <datei> [--from <alte .env>] [--dry-run]
 *                                               Schreibt/ergänzt die .env; Werte über WCT_ENV_<NAME>
 *   check-token [--env <datei>]...              Prüft das Bot-Token bei Discord (Ausgabe: TSV, ohne Token)
 *   invite-url <application-id>                 Einladungslink mit den Rechten, die der Bot braucht
 *   tunnel-id <name>                            ID eines Cloudflare Tunnels aus "cloudflared tunnel list -o json" (stdin)
 *   old-tunnels <aktueller-name>                Ältere, nicht verbundene Tunnel dieses Bots (stdin, je Zeile ein Name)
 *
 * Tokens, Secrets und API-Keys werden nie ausgegeben.
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const KNOWN_COLLECTIONS = ['settings', 'tickets', 'panels', 'warnings', 'tempvoices', 'transcriptMeta', 'ticketHistory', 'modActions', 'departments', 'ticketCounters'];
const SECRET_KEY = /(TOKEN|SECRET|PASSWORD|API_KEY|PUBLIC_KEY)/;
const STATUS_KEYS = [
    'DISCORD_TOKEN', 'DISCORD_CLIENT_ID', 'DISCORD_CLIENT_SECRET', 'DISCORD_PUBLIC_KEY', 'PUBLIC_URL', 'SESSION_SECRET',
    'METRICS_TOKEN', 'USER_LOOKUP_API_BASE_URL', 'USER_LOOKUP_API_KEY', 'TRANSCRIPT_PORT', 'WEB_HOST', 'DATA_DIR',
];
const GENERATED_SECRETS = ['SESSION_SECRET', 'METRICS_TOKEN'];

// Rechte, die der Bot braucht (Discord-Permission-Bits, siehe Developer-Dokumentation "Permissions").
const INVITE_PERMISSIONS = [
    1n << 10n, // VIEW_CHANNEL
    1n << 4n, // MANAGE_CHANNELS (Ticket- und TempVoice-Kanäle)
    1n << 28n, // MANAGE_ROLES (Rechte in Ticket-Kanälen)
    1n << 1n, // KICK_MEMBERS
    1n << 2n, // BAN_MEMBERS
    1n << 40n, // MODERATE_MEMBERS (Timeout)
    1n << 11n, // SEND_MESSAGES
    1n << 38n, // SEND_MESSAGES_IN_THREADS
    1n << 36n, // CREATE_PRIVATE_THREADS (Team-Thread)
    1n << 34n, // MANAGE_THREADS
    1n << 13n, // MANAGE_MESSAGES (/clear)
    1n << 14n, // EMBED_LINKS
    1n << 15n, // ATTACH_FILES (Transkripte)
    1n << 16n, // READ_MESSAGE_HISTORY (Transkripte)
    1n << 17n, // MENTION_EVERYONE (Team-Rollen benachrichtigen)
    1n << 20n, // CONNECT
    1n << 24n, // MOVE_MEMBERS (TempVoice)
];

// Application-Flags (Discord-Dokumentation "Application Object → Application Flags").
const FLAG_MEMBERS = (1 << 14) | (1 << 15);
const FLAG_MESSAGE_CONTENT = (1 << 18) | (1 << 19);

function fail(message, code = 1) {
    process.stderr.write(`${message}\n`);
    process.exit(code);
}

function argValue(args, name) {
    const index = args.indexOf(name);
    return index >= 0 ? args[index + 1] : undefined;
}

function argValues(args, name) {
    const values = [];
    args.forEach((arg, i) => { if (arg === name && args[i + 1]) values.push(args[i + 1]); });
    return values;
}

/** Kein Tabulator/Zeilenumbruch in TSV-Feldern (Werte stammen z. T. von Discord). */
function tsvSafe(value) {
    return String(value ?? '').replace(/[\t\r\n]+/g, ' ');
}

// ---------------------------------------------------------------------------
// Datenbank
// ---------------------------------------------------------------------------

function readDb(file) {
    let raw;
    try {
        raw = fs.readFileSync(file, 'utf8').trim();
    } catch (error) {
        return { ok: false, reason: 'read', message: error.code === 'ENOENT' ? 'Datei nicht gefunden' : error.message };
    }
    if (!raw) return { ok: false, reason: 'empty', message: 'Datei ist leer' };
    let data;
    try {
        data = JSON.parse(raw);
    } catch (error) {
        return { ok: false, reason: 'json', message: `kein gültiges JSON (${error.message})` };
    }
    if (!data || typeof data !== 'object' || Array.isArray(data) || !KNOWN_COLLECTIONS.some(key => data[key] && typeof data[key] === 'object')) {
        return { ok: false, reason: 'notdb', message: 'keine Datenbank dieses Bots' };
    }
    return { ok: true, data };
}

function summarize(data) {
    const tickets = Object.values(data.tickets || {}).filter(t => t && typeof t === 'object');
    const guilds = new Set([...Object.keys(data.settings || {}), ...tickets.map(t => t.guildId)].filter(Boolean));
    let warnings = 0;
    for (const perUser of Object.values(data.warnings || {})) {
        for (const list of Object.values(perUser || {})) if (Array.isArray(list)) warnings += list.length;
    }
    return {
        schemaVersion: Number(data.meta?.schemaVersion) || 1,
        guilds: guilds.size,
        // Gelöschte Panels, die nur noch für laufende Tickets aufbewahrt werden, zählen nicht mit.
        panels: Object.values(data.panels || {}).filter(p => !p?.deletedAt).length,
        tickets: tickets.length,
        openTickets: tickets.filter(t => t.status === undefined || t.status === 'open').length,
        closedTickets: tickets.filter(t => t.status === 'closed').length,
        warnings,
        transcripts: Object.keys(data.transcriptMeta || {}).length,
        departments: Object.keys(data.departments || {}).length,
    };
}

function describe(summary) {
    return `Server: ${summary.guilds} · Panels: ${summary.panels} · Tickets: ${summary.tickets} `
        + `(offen ${summary.openTickets}, geschlossen ${summary.closedTickets}) · Verwarnungen: ${summary.warnings} · Transkripte: ${summary.transcripts}`;
}

function cmdInspectDb([file]) {
    if (!file) fail('Aufruf: inspect-db <datei>', 2);
    const result = readDb(file);
    if (!result.ok) fail(`✖ ${file}: ${result.message}`, result.reason === 'json' || result.reason === 'empty' ? 3 : 4);
    const summary = summarize(result.data);
    console.log(`✔ Gültige Bot-Datenbank: ${path.resolve(file)}`);
    console.log(`  ${describe(summary)}`);
    console.log(summary.schemaVersion < 2
        ? '  Format: bisherige Version – wird beim ersten Start automatisch umgestellt (vorher Backup).'
        : `  Format: aktuelle Version (Schema ${summary.schemaVersion}).`);
}

const SKIP_DIRS = new Set(['node_modules', '.git', 'proc', 'sys', 'dev', 'run', 'snap', 'lost+found', '.cache', '.npm', '.local', 'backups']);

function findDbFiles({ roots, exclude = [], maxDepth = 7, limit = 30 }) {
    const excluded = exclude.map(p => path.resolve(p));
    const found = [];
    function walk(dir, depth) {
        if (depth > maxDepth || found.length >= limit) return;
        if (excluded.some(p => dir === p || dir.startsWith(`${p}${path.sep}`))) return;
        let entries;
        try {
            entries = fs.readdirSync(dir, { withFileTypes: true });
        } catch {
            return;
        }
        for (const entry of entries) {
            if (found.length >= limit) return;
            if (entry.isSymbolicLink()) continue;
            const full = path.join(dir, entry.name);
            if (entry.isDirectory()) {
                if (!SKIP_DIRS.has(entry.name)) walk(full, depth + 1);
            } else if (entry.isFile() && entry.name === 'db.json') {
                const result = readDb(full);
                if (result.ok) {
                    const stat = fs.statSync(full);
                    found.push({ path: full, mtime: stat.mtime, summary: summarize(result.data) });
                }
            }
        }
    }
    for (const root of roots) walk(path.resolve(root), 0);
    return found.sort((a, b) => b.mtime - a.mtime);
}

function cmdFindDb(args) {
    const roots = (argValue(args, '--roots') || '/root,/home,/opt,/srv,/var/lib,/var/www,/usr/local').split(',').filter(Boolean);
    const results = findDbFiles({ roots, exclude: argValues(args, '--exclude') });
    for (const r of results) {
        console.log([r.path, r.mtime.toISOString().slice(0, 16).replace('T', ' '), r.summary.tickets, r.summary.openTickets, r.summary.panels].map(tsvSafe).join('\t'));
    }
}

function copyMissingFiles(fromDir, toDir, { dryRun }) {
    let copied = 0;
    let skipped = 0;
    if (!dryRun) fs.mkdirSync(toDir, { recursive: true });
    for (const entry of fs.readdirSync(fromDir, { withFileTypes: true })) {
        const from = path.join(fromDir, entry.name);
        const to = path.join(toDir, entry.name);
        if (entry.isDirectory()) {
            const sub = copyMissingFiles(from, to, { dryRun });
            copied += sub.copied;
            skipped += sub.skipped;
        } else if (entry.isFile()) {
            if (fs.existsSync(to)) {
                skipped++;
            } else {
                if (!dryRun) fs.copyFileSync(from, to);
                copied++;
            }
        }
    }
    return { copied, skipped };
}

function timestamp() {
    return new Date().toISOString().replace(/[:.]/g, '-');
}

/**
 * Übernimmt Altdaten. Quelle: eine db.json, settings.json/warnings.json (sehr alte Version),
 * ein alter data-Ordner oder der Ordner einer alten Installation.
 */
function importData(source, dataDir, { overwrite = false, dryRun = false } = {}) {
    const src = path.resolve(source);
    if (!fs.existsSync(src)) return { ok: false, code: 2, message: `Nicht gefunden: ${src}` };
    const report = { db: null, legacy: [], transcripts: null, oldEnv: null, backup: null };
    let dbFile = null;
    const legacyFiles = [];
    let transcriptsDir = null;

    if (fs.statSync(src).isDirectory()) {
        for (const base of [src, path.join(src, 'data')]) {
            if (!dbFile && fs.existsSync(path.join(base, 'db.json'))) dbFile = path.join(base, 'db.json');
            for (const name of ['settings.json', 'warnings.json']) {
                const candidate = path.join(base, name);
                if (fs.existsSync(candidate) && !legacyFiles.some(f => path.basename(f) === name)) legacyFiles.push(candidate);
            }
            if (!transcriptsDir && fs.existsSync(path.join(base, 'transcripts'))) transcriptsDir = path.join(base, 'transcripts');
        }
        if (fs.existsSync(path.join(src, '.env'))) report.oldEnv = path.join(src, '.env');
    } else if (['settings.json', 'warnings.json'].includes(path.basename(src))) {
        legacyFiles.push(src);
    } else {
        dbFile = src;
    }
    if (!dbFile && legacyFiles.length === 0 && !transcriptsDir) {
        return { ok: false, code: 4, message: `In ${src} wurden keine Bot-Daten gefunden (db.json, settings.json, warnings.json oder transcripts/).` };
    }

    const target = path.join(dataDir, 'db.json');
    if (dbFile) {
        const result = readDb(dbFile);
        if (!result.ok) return { ok: false, code: result.reason === 'json' || result.reason === 'empty' ? 3 : 4, message: `${dbFile}: ${result.message}` };
        const sameAsTarget = fs.existsSync(target) && fs.readFileSync(target).equals(fs.readFileSync(dbFile));
        if (fs.existsSync(target) && !sameAsTarget) {
            const existing = readDb(target);
            if (existing.ok && !overwrite) {
                return {
                    ok: false, code: 5,
                    message: `Im Zielordner gibt es bereits eine Datenbank (${describe(summarize(existing.data))}). `
                        + 'Zum Ersetzen erneut mit --overwrite aufrufen – die vorhandene wird vorher gesichert.',
                };
            }
            report.backup = path.join(dataDir, 'backups', `pre-import-${timestamp()}.json`);
            if (!dryRun) {
                fs.mkdirSync(path.dirname(report.backup), { recursive: true });
                fs.copyFileSync(target, report.backup);
            }
        }
        if (!sameAsTarget && !dryRun) {
            fs.mkdirSync(dataDir, { recursive: true });
            const tmp = `${target}.import-tmp`;
            fs.copyFileSync(dbFile, tmp);
            fs.renameSync(tmp, target);
        }
        report.db = { from: dbFile, summary: summarize(result.data), unchanged: sameAsTarget };
    }
    for (const file of legacyFiles) {
        const to = path.join(dataDir, path.basename(file));
        if (fs.existsSync(to)) continue;
        if (!dryRun) {
            fs.mkdirSync(dataDir, { recursive: true });
            fs.copyFileSync(file, to);
        }
        report.legacy.push(path.basename(file));
    }
    if (transcriptsDir) report.transcripts = { from: transcriptsDir, ...copyMissingFiles(transcriptsDir, path.join(dataDir, 'transcripts'), { dryRun }) };
    return { ok: true, report };
}

function cmdImportData(args) {
    const [source, dataDir] = args.filter(a => !a.startsWith('--'));
    if (!source || !dataDir) fail('Aufruf: import-data <quelle> <datenordner> [--overwrite] [--dry-run]', 2);
    const dryRun = args.includes('--dry-run');
    const result = importData(source, dataDir, { overwrite: args.includes('--overwrite'), dryRun });
    if (!result.ok) fail(`✖ ${result.message}`, result.code);
    const { report } = result;
    const prefix = dryRun ? '[Probelauf] ' : '';
    if (report.backup) console.log(`${prefix}Vorhandene Datenbank gesichert: ${report.backup}`);
    if (report.db) {
        console.log(report.db.unchanged
            ? `${prefix}Datenbank ist bereits übernommen (${report.db.from}).`
            : `${prefix}✔ Datenbank übernommen: ${report.db.from}`);
        console.log(`  ${describe(report.db.summary)}`);
    }
    if (report.legacy.length) console.log(`${prefix}✔ Alte Dateien übernommen: ${report.legacy.join(', ')}`);
    if (report.transcripts) console.log(`${prefix}✔ Transkripte: ${report.transcripts.copied} kopiert, ${report.transcripts.skipped} schon vorhanden`);
    if (report.oldEnv) console.log(`OLD_ENV\t${report.oldEnv}`);
}

// ---------------------------------------------------------------------------
// .env
// ---------------------------------------------------------------------------

function parseValue(raw) {
    const value = raw.trim();
    if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
        return value.slice(1, -1).replace(/\\n/g, '\n').replace(/\\"/g, '"').replace(/\\\\/g, '\\');
    }
    if (value.length >= 2 && value.startsWith("'") && value.endsWith("'")) return value.slice(1, -1);
    return value.replace(/\s+#.*$/, '').trim();
}

function parseEnv(text) {
    const values = {};
    for (const rawLine of String(text).split(/\r?\n/)) {
        const match = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=(.*)$/.exec(rawLine);
        if (match) values[match[1]] = parseValue(match[2]);
    }
    return values;
}

function readEnvFile(file) {
    try {
        return parseEnv(fs.readFileSync(file, 'utf8'));
    } catch {
        return {};
    }
}

/** Darstellung, die dotenv UND systemd (EnvironmentFile) gleich verstehen. */
function formatValue(value) {
    const v = String(value ?? '');
    if (v === '' || /^[A-Za-z0-9_./:@+,=-]+$/.test(v)) return v;
    if (!v.includes("'") && !v.includes('\n')) return `'${v}'`;
    return `"${v.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n')}"`;
}

function renderEnv(templateText, values) {
    const known = new Set();
    const lines = templateText.split(/\r?\n/).map((line) => {
        const active = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line);
        if (active) {
            known.add(active[1]);
            const value = Object.prototype.hasOwnProperty.call(values, active[1]) ? values[active[1]] : parseValue(active[2]);
            return `${active[1]}=${formatValue(value)}`;
        }
        // Auskommentierte Optionen ("# NAME=wert") nur aktivieren, wenn ein Wert vorliegt.
        const commented = /^#\s*([A-Z_][A-Z0-9_]*)=(.*)$/.exec(line);
        if (commented) {
            known.add(commented[1]);
            const value = values[commented[1]];
            if (value !== undefined && value !== '') return `${commented[1]}=${formatValue(value)}`;
        }
        return line;
    });
    const extra = Object.keys(values).filter(key => !known.has(key) && values[key] !== undefined && values[key] !== '');
    if (extra.length) {
        lines.push('', '# --- Weitere Einstellungen (aus der bisherigen Konfiguration übernommen) ---', ...extra.map(key => `${key}=${formatValue(values[key])}`));
    }
    return `${lines.join('\n').replace(/\n+$/, '')}\n`;
}

/**
 * Vorrang: ausdrückliche Angabe (WCT_ENV_*) > bestehende .env > alte .env > Vorlage.
 * SESSION_SECRET und METRICS_TOKEN werden erzeugt, falls sie nirgends gesetzt sind.
 */
function buildEnv({ templateText, existing = {}, old = {}, overrides = {} }) {
    const templateValues = parseEnv(templateText);
    const values = {};
    const keys = new Set([...Object.keys(templateValues), ...Object.keys(existing), ...Object.keys(old), ...Object.keys(overrides)]);
    for (const key of keys) {
        if (Object.prototype.hasOwnProperty.call(overrides, key)) {
            values[key] = overrides[key];
            continue;
        }
        const picked = [existing[key], old[key]].find(v => v !== undefined && v !== '');
        if (picked !== undefined) values[key] = picked;
    }
    const generated = [];
    for (const key of GENERATED_SECRETS) {
        if (!values[key]) {
            values[key] = crypto.randomBytes(48).toString('hex');
            generated.push(key);
        }
    }
    return { text: renderEnv(templateText, values), values, generated };
}

function overridesFromEnvironment() {
    const overrides = {};
    for (const [key, value] of Object.entries(process.env)) {
        if (key.startsWith('WCT_ENV_')) overrides[key.slice('WCT_ENV_'.length)] = value;
    }
    return overrides;
}

function cmdWriteEnv(args) {
    const file = args[0];
    const template = argValue(args, '--template');
    if (!file || !template) fail('Aufruf: write-env <env-datei> --template <datei> [--from <alte .env>] [--dry-run]', 2);
    const fromFiles = argValues(args, '--from');
    const old = Object.assign({}, ...fromFiles.reverse().map(readEnvFile));
    const result = buildEnv({
        templateText: fs.readFileSync(template, 'utf8'),
        existing: readEnvFile(file),
        old,
        overrides: overridesFromEnvironment(),
    });
    const set = STATUS_KEYS.filter(key => result.values[key]);
    if (args.includes('--dry-run')) {
        console.log(`[Probelauf] .env würde geschrieben: ${file} (gesetzt: ${set.join(', ') || '–'})`);
        return;
    }
    const tmp = `${file}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, result.text, { mode: 0o600 });
    fs.chmodSync(tmp, 0o600);
    fs.renameSync(tmp, file);
    console.log(`✔ .env gespeichert: ${file}`);
    if (result.generated.length) console.log(`  Automatisch erzeugt: ${result.generated.join(', ')}`);
}

function cmdEnvStatus(files) {
    if (!files.length) fail('Aufruf: env-status <env-datei>...', 2);
    const merged = Object.assign({}, ...files.slice().reverse().map(readEnvFile));
    for (const key of STATUS_KEYS) console.log(`${key}\t${merged[key] ? 'set' : 'empty'}`);
}

function cmdEnvGet([file, key]) {
    if (!file || !key) fail('Aufruf: env-get <env-datei> <NAME>', 2);
    if (SECRET_KEY.test(key)) fail(`${key} ist geheim und wird nicht ausgegeben.`, 2);
    const value = readEnvFile(file)[key];
    if (value) console.log(value);
}

// ---------------------------------------------------------------------------
// Discord
// ---------------------------------------------------------------------------

async function discordGet(api, route, token) {
    return fetch(`${api}${route}`, {
        headers: { Authorization: `Bot ${token}`, 'User-Agent': 'DiscordBot (https://github.com/PwiePixel/wintercraft-ticket, 1.0)' },
        signal: AbortSignal.timeout(10_000),
    });
}

async function checkToken({ token, api = 'https://discord.com/api/v10' }) {
    if (!token) return { ok: false, reason: 'missing' };
    let me;
    try {
        me = await discordGet(api, '/users/@me', token);
    } catch (error) {
        return { ok: false, reason: 'network', detail: error.name === 'TimeoutError' ? 'Zeitüberschreitung' : error.message };
    }
    if (me.status === 401) return { ok: false, reason: 'invalid' };
    if (!me.ok) return { ok: false, reason: `http_${me.status}` };
    const user = await me.json();
    // "Get Current Application" liefert ID, Public Key, Flags (Intents) und OAuth2-Redirects.
    const appResponse = await discordGet(api, '/applications/@me', token).catch(() => null);
    const app = appResponse?.ok ? await appResponse.json() : null;
    const flags = Number(app?.flags || 0);
    return {
        ok: true,
        bot: user.username,
        botId: user.id,
        applicationId: app?.id || user.id,
        verifyKey: app?.verify_key || '',
        intentMembers: app ? Boolean(flags & FLAG_MEMBERS) : null,
        intentMessageContent: app ? Boolean(flags & FLAG_MESSAGE_CONTENT) : null,
        redirectUris: app?.redirect_uris || [],
    };
}

async function cmdCheckToken(args) {
    const fromFiles = argValues(args, '--env');
    const token = process.env.DISCORD_TOKEN || fromFiles.map(readEnvFile).map(v => v.DISCORD_TOKEN).find(Boolean);
    const result = await checkToken({ token, api: process.env.WCT_DISCORD_API || undefined });
    const rows = [['ok', result.ok ? 'yes' : 'no']];
    if (!result.ok) {
        rows.push(['reason', result.reason]);
        if (result.detail) rows.push(['detail', result.detail]);
    } else {
        rows.push(['bot', result.bot], ['botId', result.botId], ['applicationId', result.applicationId], ['verifyKey', result.verifyKey]);
        rows.push(['intentMembers', String(result.intentMembers)], ['intentMessageContent', String(result.intentMessageContent)]);
        rows.push(['redirectUris', result.redirectUris.join(' ')]);
    }
    for (const [key, value] of rows) console.log(`${key}\t${tsvSafe(value)}`);
    process.exit(result.ok ? 0 : 1);
}

function inviteUrl(applicationId) {
    const permissions = INVITE_PERMISSIONS.reduce((sum, bit) => sum | bit, 0n);
    return `https://discord.com/oauth2/authorize?client_id=${encodeURIComponent(applicationId)}&scope=bot+applications.commands&permissions=${permissions}`;
}

function cmdInviteUrl([applicationId]) {
    if (!/^\d{17,20}$/.test(applicationId || '')) fail('Aufruf: invite-url <application-id>', 2);
    console.log(inviteUrl(applicationId));
}

// ---------------------------------------------------------------------------
// Cloudflare Tunnel (Ausgabe von "cloudflared tunnel list -o json")
// ---------------------------------------------------------------------------

const TUNNEL_PREFIX = 'wintercraft-ticket-';

function parseTunnelList(text) {
    try {
        const list = JSON.parse(String(text || '').trim() || '[]');
        return Array.isArray(list) ? list : [];
    } catch {
        return [];
    }
}

function isDeleted(tunnel) {
    return Boolean(tunnel.deleted_at) && !String(tunnel.deleted_at).startsWith('0001-');
}

function tunnelId(list, name) {
    return list.find(t => t && t.name === name && !isDeleted(t))?.id || '';
}

function oldTunnels(list, currentName) {
    return list
        .filter(t => t && typeof t.name === 'string' && t.name.startsWith(TUNNEL_PREFIX) && t.name !== currentName)
        .filter(t => !isDeleted(t) && (!Array.isArray(t.connections) || t.connections.length === 0))
        .map(t => t.name);
}

function readStdin() {
    try {
        return fs.readFileSync(0, 'utf8');
    } catch {
        return '';
    }
}

function cmdTunnelId([name]) {
    if (!name) fail('Aufruf: tunnel-id <name> < liste.json', 2);
    const id = tunnelId(parseTunnelList(readStdin()), name);
    if (id) console.log(id);
}

function cmdOldTunnels([currentName]) {
    if (!currentName) fail('Aufruf: old-tunnels <aktueller-name> < liste.json', 2);
    for (const name of oldTunnels(parseTunnelList(readStdin()), currentName)) console.log(name);
}

// ---------------------------------------------------------------------------

const COMMANDS = {
    'inspect-db': cmdInspectDb,
    'find-db': cmdFindDb,
    'import-data': cmdImportData,
    'env-status': cmdEnvStatus,
    'env-get': cmdEnvGet,
    'write-env': cmdWriteEnv,
    'check-token': cmdCheckToken,
    'invite-url': cmdInviteUrl,
    'tunnel-id': cmdTunnelId,
    'old-tunnels': cmdOldTunnels,
};

if (require.main === module) {
    const [command, ...args] = process.argv.slice(2);
    const handler = COMMANDS[command];
    if (!handler) fail(`Unbekannter Befehl. Verfügbar: ${Object.keys(COMMANDS).join(', ')}`, 2);
    Promise.resolve(handler(args)).catch(error => fail(`Fehler: ${error.message}`, 1));
}

module.exports = {
    readDb, summarize, findDbFiles, importData, parseEnv, formatValue, renderEnv, buildEnv, checkToken, inviteUrl, INVITE_PERMISSIONS,
    parseTunnelList, tunnelId, oldTunnels,
};
