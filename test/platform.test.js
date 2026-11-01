'use strict';

const { dataDir } = require('./helpers/env');

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const express = require('express');
const { Collection, SlashCommandBuilder } = require('discord.js');
const store = require('../utils/store');
const { createLogger, redactString } = require('../core/logger');
const { computeBackoff, applyRestartBackoff } = require('../gateway/startupGuard');
const { syncCommands, hashCommands, commandsPayload } = require('../gateway/commandRegistry');
const { buildHealthRouter } = require('../web/health');
const { sanitizeNext } = require('../web/auth');
const { securityHeaders } = require('../web/server');
const { MockDiscordApi } = require('./helpers/mockDiscordApi');
const { REST } = require('discord.js');

const ROOT = path.join(__dirname, '..');

function runStoreProcess(dir, script) {
    return spawnSync(process.execPath, ['-e', script], {
        cwd: ROOT,
        env: { ...process.env, DATA_DIR: dir, NODE_ENV: 'test', LOG_LEVEL: 'silent' },
        encoding: 'utf8',
    });
}

describe('Datenbank (db.json)', () => {
    test('flush() garantiert Persistenz', async () => {
        store.updateSettings('900000000000000999', { autoArchiveHours: 7 });
        await store.flush();
        const onDisk = JSON.parse(fs.readFileSync(path.join(dataDir, 'db.json'), 'utf8'));
        assert.equal(onDisk.settings['900000000000000999'].autoArchiveHours, 7);
        assert.equal(onDisk.meta.schemaVersion, store.SCHEMA_VERSION);
    });

    test('Schreibfehler: flush() meldet Fehler nach Zeitlimit, Daten bleiben im Speicher, späterer Erfolg', async () => {
        store._setWriteFaultInjector(async () => { throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' }); });
        store.updateSettings('900000000000000998', { autoArchiveHours: 9 });
        await assert.rejects(store.flush({ timeoutMs: 600 }), { name: 'StoreUnavailableError' });
        assert.equal(store.getStoreHealth().healthy, false);
        assert.equal(store.getSettings('900000000000000998').autoArchiveHours, 9);
        store._setWriteFaultInjector(null);
        await store.flush({ timeoutMs: 8000 });
        assert.equal(store.getStoreHealth().healthy, true);
    });

    test('Beschädigte db.json wird gesichert und aus Backup wiederhergestellt (nie überschrieben)', () => {
        const dir = fs.mkdtempSync(path.join(dataDir, 'corrupt-'));
        fs.writeFileSync(path.join(dir, 'db.json.bak'), JSON.stringify({ settings: { g: { embedColor: 123 } }, meta: { schemaVersion: 2 } }));
        fs.writeFileSync(path.join(dir, 'db.json'), '{"settings": {"g": ');
        const result = runStoreProcess(dir, "const s=require('./utils/store'); console.log(JSON.stringify({c: s.getSettings('g').embedColor, h: s.getStoreHealth()}));");
        const out = JSON.parse(result.stdout.trim().split('\n').pop());
        assert.equal(out.c, 123);
        assert.equal(out.h.recoveredFromBackup, true);
        const preserved = fs.readdirSync(dir).filter(f => f.startsWith('db.json.corrupt-'));
        assert.equal(preserved.length, 1);
        assert.equal(fs.readFileSync(path.join(dir, preserved[0]), 'utf8'), '{"settings": {"g": ');
    });

    test('Fehlende oder leere db.json → Wiederherstellung aus Backup statt leerer Datenbank', () => {
        for (const variant of ['missing', 'empty']) {
            const dir = fs.mkdtempSync(path.join(dataDir, `${variant}-`));
            fs.writeFileSync(path.join(dir, 'db.json.bak'), JSON.stringify({ settings: { g: { embedColor: 456 } }, meta: { schemaVersion: 2 } }));
            if (variant === 'empty') fs.writeFileSync(path.join(dir, 'db.json'), '');
            const result = runStoreProcess(dir, "const s=require('./utils/store'); s.flush().then(()=>console.log(JSON.stringify({c: s.getSettings('g').embedColor, h: s.getStoreHealth()})));");
            assert.equal(result.status, 0, result.stderr);
            const out = JSON.parse(result.stdout.trim().split('\n').pop());
            assert.equal(out.c, 456, `${variant}: Daten aus Backup geladen`);
            assert.equal(out.h.recoveredFromBackup, true);
            const onDisk = JSON.parse(fs.readFileSync(path.join(dir, 'db.json'), 'utf8'));
            assert.equal(onDisk.settings.g.embedColor, 456, `${variant}: wiederhergestellte Daten gespeichert`);
        }
    });

    test('Neuinstallation ohne Backups startet mit leerer Datenbank', () => {
        const dir = fs.mkdtempSync(path.join(dataDir, 'fresh-'));
        const result = runStoreProcess(dir, "const s=require('./utils/store'); s.flush().then(()=>console.log(JSON.stringify({h: s.getStoreHealth(), panels: Object.keys(s.getAllPanels ? s.getAllPanels() : {}).length})));");
        assert.equal(result.status, 0, result.stderr);
        const out = JSON.parse(result.stdout.trim().split('\n').pop());
        assert.equal(out.h.recoveredFromBackup, false);
        assert.ok(fs.existsSync(path.join(dir, 'db.json')));
    });

    test('Migration v1 → v2 erstellt vorher ein Backup und erhält alle Daten', () => {
        const dir = fs.mkdtempSync(path.join(dataDir, 'migrate-'));
        const v1 = { settings: { g: { ticketCategoryId: '1' } }, tickets: { c: { guildId: 'g', status: 'open' } }, ticketCounters: { g: { cat: 41 } } };
        fs.writeFileSync(path.join(dir, 'db.json'), JSON.stringify(v1));
        const result = runStoreProcess(dir, "const s=require('./utils/store'); s.flush().then(()=>console.log('done'));");
        assert.equal(result.status, 0, result.stderr);
        const migrated = JSON.parse(fs.readFileSync(path.join(dir, 'db.json'), 'utf8'));
        assert.equal(migrated.meta.schemaVersion, 2);
        assert.equal(migrated.meta.migratedFrom, 1);
        assert.equal(migrated.ticketCounters.g.cat, 41);
        assert.deepEqual(migrated.tickets.c, v1.tickets.c);
        assert.ok(migrated.jobs && migrated.ticketCreations);
        const backups = fs.readdirSync(path.join(dir, 'backups')).filter(f => f.startsWith('db-pre-v2-'));
        assert.equal(backups.length, 1);
        assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'backups', backups[0]), 'utf8')), v1);
    });

    test('Prototype-Keys liefern keine Fremdobjekte', () => {
        assert.equal(store.getPanel('__proto__'), null);
        assert.equal(store.getTicket('constructor'), null);
        assert.equal(store.getDepartment('toString'), null);
    });

    test('Zähler-Rollback nur, wenn keine spätere Reservierung erfolgte', () => {
        const n1 = store.nextTicketNumber('rb', 'cat');
        const u1 = store.nextUserTicketCount('rb', 'cat', 'u');
        const n2 = store.nextTicketNumber('rb', 'cat');
        assert.equal(store.rollbackTicketCounters('rb', 'cat', 'u', n1, u1), true, 'User-Zähler zurückgegeben');
        assert.equal(store.nextTicketNumber('rb', 'cat'), n2 + 1, 'Ticketnummer nie doppelt vergeben');
    });
});

describe('Logging ohne Secrets', () => {
    test('Tokens, Interaction-Tokens, Header und E-Mails werden redigiert', () => {
        const token = ['MTEyMzQ1Njc4OTAxMjM0NTY3OA', 'GaBcDe', 'abcdefghijklmnopqrstuvwxyz0123456789AB'].join('.');
        const text = redactString(`token=${token} url=/api/v10/webhooks/123456789012345678/aW50ZXJhY3Rpb246MTIzNDU2Nzg5MDEyMzQ1Njc4OmFiYw/messages/%40original Bearer abcdef1234567890 mail max.mustermann@example.com`);
        assert.ok(!text.includes(token));
        assert.ok(!text.includes('aW50ZXJhY3Rpb246MTIz'));
        assert.ok(!text.includes('abcdef1234567890'));
        assert.ok(!text.includes('max.mustermann@'));
    });

    test('Bot-Token mit 17-stelliger ID und camelCase-Schlüssel werden redigiert', () => {
        const idSegment = Buffer.from('12345678901234567').toString('base64').replace(/=+$/, '');
        assert.equal(idSegment.length, 23);
        const token = [idSegment, 'GaBcDe', 'abcdefghijklmnopqrstuvwxyz0'].join('.');
        assert.ok(!redactString(`Login mit ${token} fehlgeschlagen`).includes(token));

        const lines = [];
        const logger = createLogger({ level: 'debug', format: 'json', stdout: { write: l => lines.push(l) }, stderr: { write: l => lines.push(l) } });
        logger.info('Konfiguration', {
            accessToken: 'a1', clientSecret: 'b2', botToken: 'c3', apiKey: 'd4', sessionSecret: 'e5', metricsToken: 'f6',
            refresh_token: 'g7', dbPassword: 'h8', userId: '123456789012345678', status: 'ok',
        });
        const entry = JSON.parse(lines[0]);
        for (const key of ['accessToken', 'clientSecret', 'botToken', 'apiKey', 'sessionSecret', 'metricsToken', 'refresh_token', 'dbPassword']) {
            assert.equal(entry[key], '[REDACTED]', key);
        }
        assert.equal(entry.userId, '123456789012345678', 'harmlose Felder bleiben erhalten');
        assert.equal(entry.status, 'ok');
    });

    test('sensible Felder werden in strukturierten Logs ersetzt', () => {
        const lines = [];
        const logger = createLogger({ format: 'json', stdout: { write: l => lines.push(l) }, stderr: { write: l => lines.push(l) } });
        logger.error('Fehler', { headers: { authorization: 'Bot abc.def.ghi', 'x-signature-ed25519': 'f'.repeat(128) }, err: Object.assign(new Error('boom'), { url: 'https://discord.com/api/v10/interactions/123456789012345678/aW50ZXJhY3Rpb246YWJjZGVmZ2hp/callback' }) });
        const entry = JSON.parse(lines[0]);
        assert.equal(entry.headers.authorization, '[REDACTED]');
        assert.equal(entry.headers['x-signature-ed25519'], '[REDACTED]');
        assert.ok(!entry.err.url.includes('aW50ZXJhY3Rpb246YWJj'));
    });
});

describe('Web-Sicherheit', () => {
    test('Open-Redirect-Schutz', () => {
        assert.equal(sanitizeNext('/t/abc'), '/t/abc');
        assert.equal(sanitizeNext('//evil.example'), '/dashboard');
        assert.equal(sanitizeNext('/\\evil.example'), '/dashboard');
        assert.equal(sanitizeNext('https://evil.example'), '/dashboard');
        assert.equal(sanitizeNext('/x\r\nSet-Cookie: a=b'), '/dashboard');
    });

    test('Sicherheits-Header und CSP', async () => {
        const app = express();
        app.use(securityHeaders);
        app.get('/', (req, res) => res.send('ok'));
        const server = app.listen(0);
        const res = await fetch(`http://127.0.0.1:${server.address().port}/`);
        server.close();
        assert.equal(res.headers.get('x-frame-options'), 'DENY');
        assert.equal(res.headers.get('referrer-policy'), 'no-referrer');
        assert.match(res.headers.get('content-security-policy'), /script-src https:\/\/cdn\.tailwindcss\.com/);
        assert.doesNotMatch(res.headers.get('content-security-policy'), /unsafe-eval/);
    });

    test('/metrics und /status nur mit Token bzw. lokal, /healthz öffentlich', async () => {
        const app = express();
        app.use(buildHealthRouter({ getStatus: () => ({ ok: true }), isReady: () => ({ ready: true, checks: {} }), metricsToken: 'geheim-12345' }));
        const server = app.listen(0);
        const base = `http://127.0.0.1:${server.address().port}`;
        assert.equal((await fetch(`${base}/healthz`)).status, 200);
        assert.equal((await fetch(`${base}/metrics`)).status, 401);
        assert.equal((await fetch(`${base}/metrics`, { headers: { authorization: 'Bearer falsch' } })).status, 401);
        assert.equal((await fetch(`${base}/metrics`, { headers: { authorization: 'Bearer geheim-12345' } })).status, 200);
        server.close();

        const local = express();
        local.set('trust proxy', 1);
        local.use(buildHealthRouter({ getStatus: () => ({}), isReady: () => ({ ready: false, checks: {} }) }));
        const s2 = local.listen(0);
        const b2 = `http://127.0.0.1:${s2.address().port}`;
        assert.equal((await fetch(`${b2}/status`)).status, 200, 'lokal ohne Proxy erlaubt');
        assert.equal((await fetch(`${b2}/status`, { headers: { 'x-forwarded-for': '127.0.0.1' } })).status, 403, 'über Proxy/Spoofing gesperrt');
        assert.equal((await fetch(`${b2}/readyz`)).status, 503);
        s2.close();
    });
});

describe('Startschutz & Command-Synchronisation', () => {
    test('Backoff erst ab zu vielen Neustarts, exponentiell und gedeckelt', () => {
        const opts = { maxRestarts: 5, windowMs: 600_000, backoffBaseMs: 30_000, backoffMaxMs: 900_000 };
        const now = 10_000_000;
        const starts = n => Array.from({ length: n }, (_, i) => now - i * 1000);
        assert.equal(computeBackoff(starts(5), now, opts).delayMs, 0);
        assert.equal(computeBackoff(starts(6), now, opts).delayMs, 30_000);
        assert.equal(computeBackoff(starts(8), now, opts).delayMs, 120_000);
        assert.equal(computeBackoff(starts(40), now, opts).delayMs, 900_000);
        assert.equal(computeBackoff(starts(20).map(t => t - 3_600_000), now, opts).delayMs, 0, 'alte Starts zählen nicht');
    });

    test('Startchronik wird persistiert', async () => {
        const dir = fs.mkdtempSync(path.join(dataDir, 'startup-'));
        const startup = { maxRestarts: 100, windowMs: 600_000, backoffBaseMs: 0, backoffMaxMs: 0 };
        await applyRestartBackoff({ dataDir: dir, startup });
        await applyRestartBackoff({ dataDir: dir, startup });
        const state = JSON.parse(fs.readFileSync(path.join(dir, 'runtime-state.json'), 'utf8'));
        assert.equal(state.starts.length, 2);
    });

    test('Commands werden nur bei Änderungen registriert', async () => {
        const api = await new MockDiscordApi().start();
        const rest = new REST({ api: api.baseUrl }).setToken('t');
        const commands = new Collection([['ping', { data: new SlashCommandBuilder().setName('ping').setDescription('Ping') }]]);
        const params = { rest, applicationId: '900000000000000001', commands, guildIds: ['800000000000000777'] };
        const first = await syncCommands(params);
        const second = await syncCommands(params);
        assert.deepEqual(first.synced, ['800000000000000777']);
        assert.deepEqual(second.skipped, ['800000000000000777']);
        assert.equal(api.requestsFor('PUT', '/applications/:id/guilds/:id/commands').length, 1);
        assert.equal(api.requestsFor('PUT', '/applications/:id/commands').length, 1, 'globale Commands nur einmal geleert');

        commands.set('pong', { data: new SlashCommandBuilder().setName('pong').setDescription('Pong') });
        const third = await syncCommands(params);
        assert.deepEqual(third.synced, ['800000000000000777']);
        await syncCommands({ ...params, mode: 'force' });
        assert.equal(api.requestsFor('PUT', '/applications/:id/guilds/:id/commands').length, 3);
        assert.equal(hashCommands(commandsPayload(commands)).length, 64);
        await api.stop();
    });

    test('Alle Bot-Commands sind gültig und eindeutig', () => {
        const { loadCommands } = require('../gateway/loader');
        const fake = { commands: new Collection() };
        loadCommands(fake, path.join(ROOT, 'commands'));
        const names = [...fake.commands.keys()];
        assert.ok(names.length >= 20);
        for (const command of fake.commands.values()) {
            const json = command.data.toJSON();
            assert.ok(json.name && json.description, `Command ${json.name} unvollständig`);
        }
    });
});
