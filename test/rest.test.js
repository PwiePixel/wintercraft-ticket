'use strict';

require('./helpers/env');

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { Client, Routes } = require('discord.js');
const { MockDiscordApi } = require('./helpers/mockDiscordApi');
const { createRestMonitor, routeFromUrl } = require('../rest/monitor');
const { buildClientOptions, buildRejectOnRateLimit } = require('../gateway/clientOptions');
const { RenameGuard } = require('../rest/renameGuard');
const memberLookup = require('../rest/memberLookup');
const { loadConfig } = require('../core/config');
const { Registry } = require('../core/metrics');
const fx = require('./helpers/fixtures');

describe('Zentraler REST-Manager', () => {
    let api;
    let client;
    let registry;
    let monitor;

    before(async () => {
        api = await new MockDiscordApi().start();
        registry = new Registry();
        monitor = createRestMonitor({ registry });
        const config = loadConfig({ ...process.env, DISCORD_TOKEN: 'x', REST_MAX_RATE_LIMIT_WAIT_MS: '2000' });
        client = new Client(buildClientOptions(config, { api: api.baseUrl, makeRequest: monitor.makeRequest }));
        client.rest.setToken('test-token');
        monitor.attach(client.rest);
    });

    after(async () => {
        await api.stop();
    });

    test('Routen-Normalisierung ohne IDs und Tokens (begrenzte Kardinalität)', () => {
        assert.equal(routeFromUrl('https://discord.com/api/v10/channels/123456789012345678/messages/123456789012345679'), '/channels/:id/messages/:id');
        assert.equal(routeFromUrl('https://discord.com/api/v10/webhooks/123456789012345678/aW50ZXJhY3Rpb246abc/messages/%40original'), '/webhooks/:id/:token/messages/@original');
        assert.equal(routeFromUrl('https://discord.com/api/v10/interactions/123456789012345678/aW50abc/callback'), '/interactions/:id/:token/callback');
    });

    test('HTTP 429 wird korrekt behandelt (Wartezeit, Retry) und gemessen', async () => {
        api.failNext({ method: 'POST', route: '/channels/:id/messages', status: 429, retryAfter: 0.3 });
        const started = Date.now();
        await client.rest.post(Routes.channelMessages('123456789012345678'), { body: { content: 'hi' } });
        assert.ok(Date.now() - started >= 250, 'hat retry_after abgewartet');
        assert.equal(registry.get('discord_rest_429_total').total(), 1);
        assert.equal(registry.get('discord_rest_requests_total').get({ method: 'POST', route: '/channels/:id/messages', status: '429' }), 1);
        assert.equal(registry.get('discord_rest_requests_total').get({ method: 'POST', route: '/channels/:id/messages', status: '200' }), 1);
    });

    test('Bucket-Limits aus Headern: vorausschauendes Warten statt 429-Sturm', async () => {
        api.setLimit('POST /channels/:id/typing', 2, 600);
        const before429 = registry.get('discord_rest_429_total').total();
        const results = await Promise.all(Array.from({ length: 6 }, () => client.rest.post(Routes.channelTyping('223456789012345678')).then(() => 'ok', e => e)));
        assert.ok(results.every(r => r === 'ok'), 'alle Anfragen erfolgreich');
        assert.ok(registry.get('discord_rest_ratelimit_waits_total').total() >= 1, 'discord.js wartet vorausschauend');
        // Bei der Entdeckung eines neuen Buckets kann discord.js systembedingt einzelne 429 erhalten – danach wird vorausschauend gewartet.
        assert.ok(registry.get('discord_rest_429_total').total() - before429 <= 2, 'begrenzte Zahl an 429 statt eines Sturms');
    });

    test('5xx wird mit Retry wiederholt', async () => {
        api.failNext({ method: 'GET', route: '/users/:id', status: 502, times: 1 });
        api.users.set('323456789012345678', fx.userPayload('323456789012345678'));
        const user = await client.rest.get(Routes.user('323456789012345678'));
        assert.equal(user.id, '323456789012345678');
        assert.equal(registry.get('discord_rest_errors_total').get({ route: '/users/:id', status: '502' }), 1);
    });

    test('Lange Rate-Limits auf Kanal-Routen werden nicht blockierend gemeldet (RateLimitError)', async () => {
        api.failNext({ method: 'PATCH', route: '/channels/:id', status: 429, retryAfter: 5 });
        await assert.rejects(
            client.rest.patch(Routes.channel('423456789012345678'), { body: { name: 'neu' } }),
            (error) => error.constructor.name === 'RateLimitError' && error.retryAfter >= 5000 && require('../core/errors').isRateLimitError(error),
        );
    });

    test('rejectOnRateLimit: nur definierte Routen und nur lange Wartezeiten', () => {
        const reject = buildRejectOnRateLimit(30_000);
        assert.equal(reject({ method: 'PATCH', route: '/channels/:id', timeToReset: 60_000 }), true);
        assert.equal(reject({ method: 'PATCH', route: '/channels/:id', timeToReset: 2000 }), false);
        assert.equal(reject({ method: 'POST', route: '/channels/:id/messages', timeToReset: 60_000 }), false);
    });
});

describe('Umbenennungs-Budget', () => {
    test('erlaubt 2 Umbenennungen pro Fenster, danach Wartezeit', () => {
        const guard = new RenameGuard({ limit: 2, windowMs: 10_000 });
        const t0 = 1_000_000;
        assert.equal(guard.waitMs('c', t0), 0);
        guard.record('c', t0);
        guard.record('c', t0 + 1000);
        const wait = guard.waitMs('c', t0 + 2000);
        assert.ok(wait >= 8000 && wait <= 10_000, `Wartezeit ${wait}`);
        assert.equal(guard.waitMs('c', t0 + 12_000), 0);
    });
});

describe('Mitglieder-Lookup', () => {
    let api;
    let client;
    let guild;

    before(async () => {
        api = await new MockDiscordApi().start();
        ({ client, guild } = fx.createTestClient(api));
        memberLookup._resetForTests();
    });
    after(async () => { await api.stop(); });

    test('Cache zuerst, Negativ-Cache für Nicht-Mitglieder, In-Flight-Deduplizierung', async () => {
        const member = await memberLookup.getMember(guild, fx.IDS.bot);
        assert.equal(member.id, fx.IDS.bot);
        assert.equal(api.requests.length, 0, 'aus dem Cache, kein REST');

        const ghost = '523456789012345678';
        const results = await Promise.all([1, 2, 3].map(() => memberLookup.getMember(guild, ghost)));
        assert.deepEqual(results, [null, null, null]);
        assert.equal(api.requestsFor('GET', '/guilds/:id/members/:id').length, 1, 'parallele Anfragen geteilt');
        await memberLookup.getMember(guild, ghost);
        assert.equal(api.requestsFor('GET', '/guilds/:id/members/:id').length, 1, 'Negativ-Cache greift');
    });

    test('Namensauflösung: begrenzt, über Nutzer-Endpunkt auch für ehemalige Mitglieder', async () => {
        const ids = Array.from({ length: 12 }, (_, i) => `6234567890123456${String(i).padStart(2, '0')}`);
        for (const id of ids.slice(0, 6)) api.users.set(id, fx.userPayload(id, `name${id.slice(-2)}`));
        const names = await memberLookup.resolveUserNames(guild, [...ids, ...ids]);
        assert.equal(names.get(ids[0]), 'name00');
        assert.match(names.get(ids[11]), /^Unknown/);
        assert.equal(api.requestsFor('GET', '/users/:id').length, 12, 'jede ID genau einmal');
        await memberLookup.resolveUserNames(guild, ids);
        assert.equal(api.requestsFor('GET', '/users/:id').length, 12, 'zweiter Aufruf komplett aus Caches');
        void client;
    });
});
