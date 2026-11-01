'use strict';

/**
 * Installer: Hilfsprogramm (scripts/install-helper.js) und install.sh im Probelauf.
 * Läuft ohne Netzwerk – Discord ist die Mock-API, "origin" ein lokales Repository.
 */

const { dataDir } = require('./helpers/env');

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync, spawn } = require('node:child_process');
const dotenv = require('dotenv');
const { PermissionFlagsBits, PermissionsBitField } = require('discord.js');
const helper = require('../scripts/install-helper');
const { MockDiscordApi } = require('./helpers/mockDiscordApi');

const ROOT = path.join(__dirname, '..');
const HELPER = path.join(ROOT, 'scripts', 'install-helper.js');
const TOKEN = 'installer.test.token';

function tmpDir(name) {
    return fs.mkdtempSync(path.join(dataDir, `${name}-`));
}

function runHelper(args, env = {}) {
    return spawnSync(process.execPath, [HELPER, ...args], { encoding: 'utf8', env: { ...process.env, ...env } });
}

/**
 * Asynchron ausführen – nötig, sobald die Mock-API in diesem Prozess antworten muss
 * (spawnSync würde die Ereignisschleife und damit den Mock blockieren).
 */
function runAsync(command, args, { env = {}, timeoutMs = 120_000 } = {}) {
    return new Promise((resolve) => {
        const child = spawn(command, args, { env: { ...process.env, ...env } });
        let stdout = '';
        let stderr = '';
        child.stdout.on('data', chunk => { stdout += chunk; });
        child.stderr.on('data', chunk => { stderr += chunk; });
        const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
        child.on('close', (status) => {
            clearTimeout(timer);
            resolve({ status, stdout, stderr });
        });
    });
}

function legacyDb() {
    const G = '800000000000000001';
    return {
        settings: { [G]: { ticketStaffRoleId: '800000000000000012', ticketCategoryId: '800000000000000100' } },
        tickets: {
            '800000000000000201': { guildId: G, openerId: '7001', roleIds: [], label: 'Support', status: 'open', ticketNumber: 41 },
            '800000000000000202': { guildId: G, openerId: '7002', roleIds: [], label: 'Support', status: 'closed', ticketNumber: 40 },
        },
        panels: { p1: { guildId: G, categories: [] } },
        warnings: { [G]: { '7003': [{ id: 'a', reason: 'x' }, { id: 'b', reason: 'y' }] } },
        ticketCounters: { [G]: { c: 41 } },
    };
}

/** Alte Installation wie auf einem Server: Ordner mit main.js, data/db.json, Transkripten und .env. */
function oldInstallation() {
    const dir = tmpDir('alt');
    fs.mkdirSync(path.join(dir, 'data', 'transcripts'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'wintercraft-ticket-ot' }));
    fs.writeFileSync(path.join(dir, 'main.js'), '');
    fs.writeFileSync(path.join(dir, 'data', 'db.json'), JSON.stringify(legacyDb()));
    fs.writeFileSync(path.join(dir, 'data', 'transcripts', 't1.html'), '<html>alt</html>');
    fs.writeFileSync(path.join(dir, '.env'), 'DISCORD_TOKEN=alter.token.wert\nDISCORD_CLIENT_SECRET=altes-secret\nMEIN_EIGENER_WERT=bleibt\n');
    return dir;
}

describe('Installer-Hilfsprogramm', () => {
    test('inspect-db erkennt alte Datenbanken, kaputtes JSON und fremde Dateien', () => {
        const dir = tmpDir('inspect');
        fs.writeFileSync(path.join(dir, 'ok.json'), JSON.stringify(legacyDb()));
        fs.writeFileSync(path.join(dir, 'kaputt.json'), '{"settings": {');
        fs.writeFileSync(path.join(dir, 'fremd.json'), JSON.stringify({ name: 'irgendwas', version: 1 }));

        const okRun = runHelper(['inspect-db', path.join(dir, 'ok.json')]);
        assert.equal(okRun.status, 0);
        assert.match(okRun.stdout, /Tickets: 2 \(offen 1, geschlossen 1\) · Verwarnungen: 2/);
        assert.match(okRun.stdout, /bisherige Version – wird beim ersten Start automatisch umgestellt/);
        assert.equal(runHelper(['inspect-db', path.join(dir, 'kaputt.json')]).status, 3);
        assert.equal(runHelper(['inspect-db', path.join(dir, 'fremd.json')]).status, 4);
    });

    test('find-db findet alte Datenbanken, überspringt node_modules und fremde db.json', () => {
        const root = tmpDir('suche');
        fs.mkdirSync(path.join(root, 'bot', 'data'), { recursive: true });
        fs.writeFileSync(path.join(root, 'bot', 'data', 'db.json'), JSON.stringify(legacyDb()));
        fs.mkdirSync(path.join(root, 'bot', 'node_modules', 'x'), { recursive: true });
        fs.writeFileSync(path.join(root, 'bot', 'node_modules', 'x', 'db.json'), JSON.stringify(legacyDb()));
        fs.mkdirSync(path.join(root, 'anderes'), { recursive: true });
        fs.writeFileSync(path.join(root, 'anderes', 'db.json'), JSON.stringify({ users: [] }));

        const run = runHelper(['find-db', '--roots', root]);
        assert.equal(run.status, 0);
        const rows = run.stdout.trim().split('\n').filter(Boolean).map(line => line.split('\t'));
        assert.equal(rows.length, 1);
        assert.equal(rows[0][0], path.join(root, 'bot', 'data', 'db.json'));
        assert.deepEqual(rows[0].slice(2), ['2', '1', '1'], 'Tickets, offen, Panels');
    });

    test('import-data übernimmt db.json, Transkripte und meldet die alte .env', () => {
        const old = oldInstallation();
        const target = path.join(tmpDir('neu'), 'data');
        const run = runHelper(['import-data', old, target]);
        assert.equal(run.status, 0, run.stderr);
        assert.deepEqual(JSON.parse(fs.readFileSync(path.join(target, 'db.json'), 'utf8')), legacyDb());
        assert.ok(fs.existsSync(path.join(target, 'transcripts', 't1.html')));
        assert.match(run.stdout, new RegExp(`OLD_ENV\\t${path.join(old, '.env').replace(/[.]/g, '\\.')}`));
    });

    test('import-data überschreibt eine vorhandene Datenbank nur mit --overwrite – und sichert sie vorher', () => {
        const old = oldInstallation();
        const target = path.join(tmpDir('vorhanden'), 'data');
        fs.mkdirSync(path.join(target, 'transcripts'), { recursive: true });
        const current = { settings: { g: { embedColor: 1 } }, tickets: {} };
        fs.writeFileSync(path.join(target, 'db.json'), JSON.stringify(current));
        fs.writeFileSync(path.join(target, 'transcripts', 't1.html'), 'neuer');

        const refused = runHelper(['import-data', old, target]);
        assert.equal(refused.status, 5);
        assert.deepEqual(JSON.parse(fs.readFileSync(path.join(target, 'db.json'), 'utf8')), current, 'unverändert');

        const forced = runHelper(['import-data', old, target, '--overwrite']);
        assert.equal(forced.status, 0, forced.stderr);
        assert.deepEqual(JSON.parse(fs.readFileSync(path.join(target, 'db.json'), 'utf8')), legacyDb());
        const backups = fs.readdirSync(path.join(target, 'backups')).filter(f => f.startsWith('pre-import-'));
        assert.equal(backups.length, 1);
        assert.deepEqual(JSON.parse(fs.readFileSync(path.join(target, 'backups', backups[0]), 'utf8')), current);
        assert.equal(fs.readFileSync(path.join(target, 'transcripts', 't1.html'), 'utf8'), 'neuer', 'vorhandene Transkripte bleiben');
    });

    test('import-data im Probelauf verändert nichts', () => {
        const old = oldInstallation();
        const target = path.join(tmpDir('probe'), 'data');
        const run = runHelper(['import-data', old, target, '--dry-run']);
        assert.equal(run.status, 0, run.stderr);
        assert.match(run.stdout, /\[Probelauf\]/);
        assert.equal(fs.existsSync(target), false);
    });

    test('write-env: Vorrang Angabe > bestehende .env > alte .env, Secrets werden erzeugt, Rechte 600', () => {
        const dir = tmpDir('env');
        const envFile = path.join(dir, '.env');
        fs.writeFileSync(envFile, 'PUBLIC_URL=https://bestehend.example\nTRANSCRIPT_PORT=3100\n', { mode: 0o644 });
        const old = path.join(dir, 'alt.env');
        fs.writeFileSync(old, 'DISCORD_CLIENT_SECRET=altes-secret\nPUBLIC_URL=https://alt.example\nMEIN_EIGENER_WERT=bleibt\n');

        const run = runHelper(['write-env', envFile, '--template', path.join(ROOT, '.env.example'), '--from', old], {
            WCT_ENV_DISCORD_TOKEN: 'neues.token.wert',
            WCT_ENV_USER_LOOKUP_API_KEY: 'key mit leerzeichen # und raute',
        });
        assert.equal(run.status, 0, run.stderr);
        assert.equal(fs.statSync(envFile).mode & 0o777, 0o600);
        const text = fs.readFileSync(envFile, 'utf8');
        const values = dotenv.parse(text);
        assert.equal(values.DISCORD_TOKEN, 'neues.token.wert');
        assert.equal(values.PUBLIC_URL, 'https://bestehend.example', 'bestehender Wert vor alter .env');
        assert.equal(values.TRANSCRIPT_PORT, '3100');
        assert.equal(values.DISCORD_CLIENT_SECRET, 'altes-secret', 'aus alter .env übernommen');
        assert.equal(values.USER_LOOKUP_API_KEY, 'key mit leerzeichen # und raute', 'Sonderzeichen sicher geschrieben');
        assert.equal(values.MEIN_EIGENER_WERT, 'bleibt', 'unbekannte Einstellungen gehen nicht verloren');
        assert.match(values.SESSION_SECRET, /^[0-9a-f]{96}$/);
        assert.match(values.METRICS_TOKEN, /^[0-9a-f]{96}$/);
        assert.match(text, /# --- Discord \(Developer Portal/, 'Kommentare der Vorlage bleiben');
        for (const secret of ['neues.token.wert', 'altes-secret', values.SESSION_SECRET]) {
            assert.ok(!run.stdout.includes(secret) && !run.stderr.includes(secret), 'kein Secret in der Ausgabe');
        }

        // Erneuter Lauf ohne Angaben: alles bleibt, Secrets werden nicht neu erzeugt.
        const again = runHelper(['write-env', envFile, '--template', path.join(ROOT, '.env.example')]);
        assert.equal(again.status, 0, again.stderr);
        assert.deepEqual(dotenv.parse(fs.readFileSync(envFile, 'utf8')), values);
    });

    test('env-status und env-get geben nie geheime Werte aus', () => {
        const dir = tmpDir('status');
        const envFile = path.join(dir, '.env');
        fs.writeFileSync(envFile, 'DISCORD_TOKEN=geheim.token.wert\nPUBLIC_URL=https://x.example\n');
        const status = runHelper(['env-status', envFile]);
        assert.match(status.stdout, /DISCORD_TOKEN\tset/);
        assert.match(status.stdout, /DISCORD_CLIENT_SECRET\tempty/);
        assert.ok(!status.stdout.includes('geheim.token.wert'));
        assert.equal(runHelper(['env-get', envFile, 'PUBLIC_URL']).stdout.trim(), 'https://x.example');
        const refused = runHelper(['env-get', envFile, 'DISCORD_TOKEN']);
        assert.notEqual(refused.status, 0);
        assert.ok(!refused.stdout.includes('geheim') && !refused.stderr.includes('geheim.token.wert'));
    });

    test('invite-url enthält genau die benötigten Bot-Rechte', () => {
        const needed = ['ViewChannel', 'ManageChannels', 'ManageRoles', 'KickMembers', 'BanMembers', 'ModerateMembers', 'SendMessages',
            'SendMessagesInThreads', 'CreatePrivateThreads', 'ManageThreads', 'ManageMessages', 'EmbedLinks', 'AttachFiles',
            'ReadMessageHistory', 'MentionEveryone', 'Connect', 'MoveMembers'];
        const expected = new PermissionsBitField(needed.map(name => PermissionFlagsBits[name])).bitfield;
        const url = new URL(helper.inviteUrl('900000000000000001'));
        assert.equal(url.searchParams.get('permissions'), String(expected));
        assert.equal(url.searchParams.get('scope'), 'bot applications.commands');
        assert.ok(!new PermissionsBitField(expected).has(PermissionFlagsBits.Administrator), 'kein Administrator-Recht');
    });

    describe('check-token gegen die Discord-Mock-API', () => {
        let api;
        before(async () => {
            api = await new MockDiscordApi().start();
            api.validToken = TOKEN;
        });
        after(async () => { await api.stop(); });

        const parse = (stdout) => Object.fromEntries(stdout.trim().split('\n').map(line => line.split('\t')));

        test('gültiges Token: Bot, Application-ID, Public Key, Intents – ohne das Token auszugeben', async () => {
            const run = await runAsync(process.execPath, [HELPER, 'check-token'], { env: { DISCORD_TOKEN: TOKEN, WCT_DISCORD_API: `${api.baseUrl}/v10` } });
            assert.equal(run.status, 0, run.stderr);
            const result = parse(run.stdout);
            assert.equal(result.ok, 'yes');
            assert.equal(result.applicationId, api.applicationId);
            assert.match(result.verifyKey, /^[0-9a-f]{64}$/);
            assert.equal(result.intentMembers, 'true');
            assert.equal(result.intentMessageContent, 'true');
            assert.ok(!run.stdout.includes(TOKEN));
        });

        test('Token aus der .env, fehlende Intents werden erkannt', async () => {
            api.applicationFlags = 0;
            try {
                const envFile = path.join(tmpDir('token'), '.env');
                fs.writeFileSync(envFile, `DISCORD_TOKEN=${TOKEN}\n`);
                const run = await runAsync(process.execPath, [HELPER, 'check-token', '--env', envFile], { env: { DISCORD_TOKEN: '', WCT_DISCORD_API: `${api.baseUrl}/v10` } });
                const result = parse(run.stdout);
                assert.equal(result.ok, 'yes');
                assert.equal(result.intentMembers, 'false');
                assert.equal(result.intentMessageContent, 'false');
            } finally {
                api.applicationFlags = (1 << 15) | (1 << 19);
            }
        });

        test('ungültiges Token wird abgelehnt', async () => {
            const run = await runAsync(process.execPath, [HELPER, 'check-token'], { env: { DISCORD_TOKEN: 'falsch.token.wert', WCT_DISCORD_API: `${api.baseUrl}/v10` } });
            assert.equal(run.status, 1);
            assert.equal(parse(run.stdout).reason, 'invalid');
            assert.ok(!run.stdout.includes('falsch.token.wert'));
        });
    });
});

const bashAvailable = spawnSync('bash', ['--version']).status === 0;

describe('install.sh', { skip: !bashAvailable && 'bash nicht verfügbar' }, () => {
    let api;
    before(async () => {
        api = await new MockDiscordApi().start();
        api.validToken = TOKEN;
    });
    after(async () => { await api.stop(); });

    test('Syntax ist gültig (bash -n) und – falls vorhanden – ohne shellcheck-Befunde', (t) => {
        const syntax = spawnSync('bash', ['-n', path.join(ROOT, 'install.sh')], { encoding: 'utf8' });
        assert.equal(syntax.status, 0, syntax.stderr);
        const shellcheck = spawnSync('shellcheck', ['-x', path.join(ROOT, 'install.sh')], { encoding: 'utf8', env: { ...process.env, LC_ALL: 'C.UTF-8' } });
        if (shellcheck.error) {
            t.diagnostic('shellcheck nicht installiert – übersprungen');
            return;
        }
        assert.equal(shellcheck.status, 0, shellcheck.stdout);
    });

    /** Minimaler Programmordner mit lokalem "origin" (kein Netzwerk nötig). */
    function fakeCheckout() {
        const dir = tmpDir('checkout');
        for (const file of ['install.sh', 'package.json', 'main.js', '.env.example', 'scripts/install-helper.js', 'deploy/systemd/wintercraft-ticket.service']) {
            fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
            fs.copyFileSync(path.join(ROOT, file), path.join(dir, file));
        }
        const git = (...args) => {
            const result = spawnSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', ...args], { cwd: dir, encoding: 'utf8' });
            assert.equal(result.status, 0, result.stderr);
        };
        git('init', '-q', '-b', 'main');
        git('add', '-A');
        git('commit', '-qm', 'Teststand');
        const origin = `${dir}-origin.git`;
        assert.equal(spawnSync('git', ['clone', '-q', '--bare', dir, origin]).status, 0);
        git('remote', 'add', 'origin', origin);
        git('fetch', '-q', 'origin');
        return dir;
    }

    function runInstaller(dir, args, env) {
        return runAsync('bash', [path.join(dir, 'install.sh'), ...args], { env: { WCT_DISCORD_API: `${api.baseUrl}/v10`, ...env } });
    }

    test('Probelauf: alle Schritte geplant, nichts verändert, kein Secret in der Ausgabe', async () => {
        const dir = fakeCheckout();
        const old = oldInstallation();
        const run = await runInstaller(dir, ['--dry-run', '--non-interactive', '--no-service', '--branch', 'main'], {
            WCT_TOKEN: TOKEN, WCT_DOMAIN: 'tickets.example.de', WCT_HTTPS: 'caddy', WCT_IMPORT: old,
        });
        const out = run.stdout + run.stderr;
        assert.equal(run.status, 0, out);
        for (const expected of [
            /git, curl und Node\.js .* sind vorhanden/,
            /\[Probelauf\] npm ci --omit=dev/,
            /\[Probelauf\] ✔ Datenbank übernommen/,
            /Einstellungen der alten Installation werden übernommen/,
            /✔ Bot-Token gültig – angemeldet als Wintercraft/,
            /\[Probelauf\] \.env würde geschrieben: .*\(gesetzt: DISCORD_TOKEN, DISCORD_CLIENT_ID, DISCORD_CLIENT_SECRET, PUBLIC_URL/,
            /Caddyfile: Eintrag für tickets\.example\.de → 127\.0\.0\.1:3000/,
            /Probelauf beendet – es wurde nichts verändert/,
        ]) assert.match(out, expected);
        assert.equal(fs.existsSync(path.join(dir, '.env')), false, 'keine .env geschrieben');
        assert.equal(fs.existsSync(path.join(dir, 'data')), false, 'keine Daten geschrieben');
        for (const secret of [TOKEN, 'alter.token.wert', 'altes-secret']) assert.ok(!out.includes(secret), `${secret} nicht in der Ausgabe`);
    });

    test('ungültiges Token → klarer Abbruch', async () => {
        const dir = fakeCheckout();
        const run = await runInstaller(dir, ['--dry-run', '--non-interactive', '--no-service', '--branch', 'main'], { WCT_TOKEN: 'falsch.token.wert' });
        assert.equal(run.status, 1);
        assert.match(run.stderr, /Discord lehnt WCT_TOKEN ab \(invalid\)/);
        assert.ok(!(run.stdout + run.stderr).includes('falsch.token.wert'));
    });

    test('--help beschreibt die Optionen', () => {
        const run = spawnSync('bash', [path.join(ROOT, 'install.sh'), '--help'], { encoding: 'utf8' });
        assert.equal(run.status, 0);
        assert.match(run.stdout, /--update/);
        assert.match(run.stdout, /--import PFAD/);
    });
});
