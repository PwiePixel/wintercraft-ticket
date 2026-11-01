'use strict';

/**
 * Simuliertes Discord-Gateway (WebSocket) für Verbindungs-, Resume- und
 * Reconnect-Tests mit dem echten discord.js-Client.
 */

const http = require('node:http');
const { WebSocketServer } = require('ws');
const { rawGuild, botUser, IDS } = require('./fixtures');

class MockGateway {
    constructor({ heartbeatInterval = 800 } = {}) {
        this.heartbeatInterval = heartbeatInterval;
        this.sockets = new Set();
        this.received = []; // { op, d }
        this.sessionId = null;
        this.seq = 0;
        this.sessions = 0;
        this.resumeAccepted = true;
    }

    async start() {
        this.server = http.createServer();
        this.wss = new WebSocketServer({ server: this.server });
        this.wss.on('connection', (ws) => this.onConnection(ws));
        await new Promise(resolve => this.server.listen(0, '127.0.0.1', resolve));
        this.url = `ws://127.0.0.1:${this.server.address().port}`;
        return this;
    }

    async stop() {
        for (const ws of this.sockets) ws.terminate();
        await new Promise(resolve => this.wss.close(() => resolve()));
        await new Promise(resolve => this.server.close(() => resolve()));
    }

    send(ws, payload) {
        if (ws.readyState === 1) ws.send(JSON.stringify(payload));
    }

    dispatch(ws, t, d) {
        this.send(ws, { op: 0, t, s: ++this.seq, d });
    }

    broadcast(payload) {
        for (const ws of this.sockets) this.send(ws, payload);
    }

    closeAll(code, reason = '') {
        for (const ws of this.sockets) ws.close(code, reason);
    }

    count(op) {
        return this.received.filter(p => p.op === op).length;
    }

    onConnection(ws) {
        this.sockets.add(ws);
        ws.on('close', () => this.sockets.delete(ws));
        this.send(ws, { op: 10, d: { heartbeat_interval: this.heartbeatInterval } });
        ws.on('message', (raw) => {
            const payload = JSON.parse(raw.toString());
            this.received.push(payload);
            switch (payload.op) {
                case 1:
                    this.send(ws, { op: 11 });
                    break;
                case 2: {
                    this.sessions++;
                    this.sessionId = `session-${this.sessions}`;
                    this.seq = 0;
                    this.dispatch(ws, 'READY', {
                        v: 10,
                        user: { ...botUser, verified: true, mfa_enabled: false, flags: 0 },
                        guilds: [{ id: IDS.guild, unavailable: true }],
                        session_id: this.sessionId,
                        resume_gateway_url: this.url,
                        shard: payload.d.shard,
                        application: { id: IDS.bot, flags: 0 },
                    });
                    this.dispatch(ws, 'GUILD_CREATE', rawGuild());
                    break;
                }
                case 6:
                    if (this.resumeAccepted && payload.d.session_id === this.sessionId) {
                        this.dispatch(ws, 'RESUMED', {});
                    } else {
                        this.send(ws, { op: 9, d: false });
                    }
                    break;
                case 8:
                    this.dispatch(ws, 'GUILD_MEMBERS_CHUNK', {
                        guild_id: payload.d.guild_id,
                        members: [],
                        chunk_index: 0,
                        chunk_count: 1,
                        not_found: [],
                        nonce: payload.d.nonce,
                    });
                    break;
                default:
                    break;
            }
        });
    }
}

module.exports = { MockGateway };
