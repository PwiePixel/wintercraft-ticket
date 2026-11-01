'use strict';

require('./helpers/env');

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { Client, Events, GatewayOpcodes } = require('discord.js');
const { MockDiscordApi } = require('./helpers/mockDiscordApi');
const { MockGateway } = require('./helpers/mockGateway');
const { buildClientOptions, INTENTS } = require('../gateway/clientOptions');
const { createGatewayMonitor } = require('../gateway/monitor');
const { loadConfig } = require('../core/config');
const { Registry } = require('../core/metrics');
const fx = require('./helpers/fixtures');

function once(emitter, event, timeoutMs = 15_000) {
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`Timeout beim Warten auf ${event}`)), timeoutMs);
        emitter.once(event, (...args) => {
            clearTimeout(timer);
            resolve(args);
        });
    });
}

describe('Gateway-Verbindung mit echtem discord.js gegen Mock-Gateway', () => {
    let api;
    let gateway;
    let client;
    let monitor;
    let registry;
    const fatal = [];

    before(async () => {
        api = await new MockDiscordApi().start();
        gateway = await new MockGateway({ heartbeatInterval: 600 }).start();
        api.gatewayUrl = gateway.url;
        const config = loadConfig({ ...process.env, DISCORD_TOKEN: 'test-token' });
        client = new Client({ ...buildClientOptions(config, { api: api.baseUrl }), waitGuildTimeout: 2000 });
        registry = new Registry();
        monitor = createGatewayMonitor(client, { registry, onFatalClose: (code) => fatal.push(code), memberRequestWarnPerMinute: 1 });
        const ready = once(client, Events.ClientReady);
        await client.login('test-token');
        await ready;
    });

    after(async () => {
        monitor.stop();
        await client.destroy();
        await gateway.stop();
        await api.stop();
    });

    test('IDENTIFY nur mit den benötigten Intents', () => {
        const identify = gateway.received.find(p => p.op === GatewayOpcodes.Identify);
        const expected = INTENTS.reduce((acc, bit) => acc | Number(bit), 0);
        assert.equal(identify.d.intents, expected);
        assert.equal(gateway.count(GatewayOpcodes.Identify), 1);
        assert.equal(registry.get('discord_gateway_ready_total').total(), 1);
        assert.equal(client.guilds.cache.size, 1);
    });

    test('Heartbeats werden gesendet und quittiert', async () => {
        await new Promise(r => setTimeout(r, 1500));
        assert.ok(gateway.count(GatewayOpcodes.Heartbeat) >= 1);
        assert.ok(client.ws.ping >= 0);
    });

    test('Verbindungsabbruch (4000) → Session-Resume statt neuem IDENTIFY', async () => {
        const resumed = once(client, Events.ShardResume);
        gateway.closeAll(4000, 'unknown error');
        await resumed;
        assert.equal(gateway.count(GatewayOpcodes.Resume), 1);
        assert.equal(gateway.count(GatewayOpcodes.Identify), 1, 'kein zusätzliches IDENTIFY');
        assert.equal(registry.get('discord_gateway_resumes_total').total(), 1);
        assert.equal(registry.get('discord_gateway_close_codes_total').get({ code: '4000' }), 1);
        assert.ok(registry.get('discord_gateway_reconnects_total').total() >= 1);
    });

    test('Discord fordert Reconnect an (Opcode 7) → Resume', async () => {
        const resumed = once(client, Events.ShardResume);
        gateway.broadcast({ op: 7, d: null });
        await resumed;
        assert.equal(gateway.count(GatewayOpcodes.Resume), 2);
        assert.equal(registry.get('discord_gateway_incoming_ops_total').get({ op: 'Reconnect' }), 1);
    });

    test('Ausgehende Opcodes werden gezählt (Presence, Request Guild Members)', async () => {
        client.user.setPresence({ status: 'online', activities: [] });
        await client.guilds.cache.first().members.fetch();
        await new Promise(r => setTimeout(r, 100));
        assert.equal(registry.get('discord_gateway_outgoing_total').get({ op: 'PresenceUpdate' }), 1);
        assert.equal(registry.get('discord_gateway_member_requests_total').total(), 1);
        assert.equal(gateway.count(GatewayOpcodes.RequestGuildMembers), 1);
        assert.ok(monitor.snapshot().outgoingLastMinute >= 2);
    });

    test('RATE_LIMITED-Dispatch wird erkannt und gezählt', async () => {
        gateway.broadcast({ op: 0, t: 'RATE_LIMITED', s: ++gateway.seq, d: { opcode: 8, retry_after: 30, meta: { guild_id: fx.IDS.guild, nonce: 'x' } } });
        await new Promise(r => setTimeout(r, 100));
        assert.equal(registry.get('discord_gateway_rate_limited_total').get({ op: 'RequestGuildMembers' }), 1);
    });

    test('Ungültige Session (Opcode 9, nicht fortsetzbar) → neues IDENTIFY', async () => {
        const ready = once(client, Events.ShardReady, 20_000);
        gateway.broadcast({ op: 9, d: false });
        await ready;
        assert.equal(gateway.count(GatewayOpcodes.Identify), 2);
        assert.equal(registry.get('discord_gateway_invalid_sessions_total').get({ resumable: 'false' }), 1);
    });

    test('Nicht behebbarer Close-Code (4014) → kein Reconnect, Fatal-Hook', async () => {
        const disconnected = once(client, Events.ShardDisconnect);
        gateway.closeAll(4014, 'disallowed intents');
        await disconnected;
        assert.deepEqual(fatal, [4014]);
        assert.equal(registry.get('discord_gateway_fatal_disconnects_total').get({ code: '4014' }), 1);
        const identifies = gateway.count(GatewayOpcodes.Identify);
        await new Promise(r => setTimeout(r, 500));
        assert.equal(gateway.count(GatewayOpcodes.Identify), identifies, 'keine Identify-Schleife');
    });
});
