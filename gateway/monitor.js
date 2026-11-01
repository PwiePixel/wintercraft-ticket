'use strict';

/**
 * Gateway-Monitoring.
 *
 * Erfasst (Metriken + strukturierte Logs):
 *  - Verbindungsstatus je Shard, Ping/Latenz
 *  - Reconnects, Session-Resumes (inkl. Anzahl nachgespielter Events)
 *  - Close-/Disconnect-Codes (inkl. Bedeutung)
 *  - Eingehende Dispatch-Events pro Typ und pro Minute
 *  - Ausgehende Gateway-Opcodes (Identify, Resume, Heartbeat, Presence,
 *    Request Guild Members …) inkl. 60-Sekunden-Fenster gegen das Limit von
 *    120 Events/60 s pro Verbindung
 *  - Auffällige Member-Anfragen (Opcode 8) inkl. Aufrufer-Stacktrace
 *  - RATE_LIMITED-Dispatches von Discord
 *  - Gateway-Fehler
 *
 * Wichtig: Das Monitoring ist rein beobachtend. Ausgehende Payloads werden
 * an genau einer Stelle gezählt (WebSocketManager#send von @discordjs/ws),
 * ohne Inhalt oder Reihenfolge zu verändern.
 */

const { Events, GatewayOpcodes, GatewayCloseCodes, Status } = require('discord.js');
const { registry: defaultRegistry } = require('../core/metrics');
const { moduleLogger } = require('../core/logger');
const { SlidingWindowCounter } = require('../core/async');

const log = moduleLogger('gateway');

const CLOSE_CODE_MEANING = {
    1000: 'Normal (Session beendet)',
    1001: 'Going away',
    1006: 'Verbindung abgebrochen (kein Close-Frame)',
    4000: 'Unbekannter Fehler (Resume möglich)',
    4001: 'Unbekannter Opcode gesendet',
    4002: 'Ungültiger Payload gesendet',
    4003: 'Nicht authentifiziert',
    4004: 'Authentifizierung fehlgeschlagen (Token ungültig)',
    4005: 'Bereits authentifiziert',
    4007: 'Ungültige Sequenz beim Resume',
    4008: 'Gateway-Rate-Limit überschritten',
    4009: 'Session-Timeout',
    4010: 'Ungültige Shard',
    4011: 'Sharding erforderlich',
    4012: 'Ungültige API-Version',
    4013: 'Ungültige Intents',
    4014: 'Nicht freigeschaltete (privilegierte) Intents',
    4200: 'Bewusst für Resume geschlossen',
};

const FATAL_CLOSE_CODES = new Set([
    GatewayCloseCodes.AuthenticationFailed,
    GatewayCloseCodes.InvalidShard,
    GatewayCloseCodes.ShardingRequired,
    GatewayCloseCodes.InvalidAPIVersion,
    GatewayCloseCodes.InvalidIntents,
    GatewayCloseCodes.DisallowedIntents,
]);

const STATUS_NAMES = Object.fromEntries(Object.entries(Status).filter(([, v]) => typeof v === 'number').map(([k, v]) => [v, k]));

function opName(op) {
    return GatewayOpcodes[op] || `Op${op}`;
}

function createGatewayMonitor(client, options = {}) {
    const {
        registry = defaultRegistry,
        memberRequestWarnPerMinute = 5,
        outgoingWarnPerMinute = 90,
        onFatalClose = null,
    } = options;

    const m = {
        status: registry.gauge('discord_gateway_shard_status', 'discord.js-Status je Shard (0 = Ready, siehe Status-Enum)'),
        connected: registry.gauge('discord_gateway_connected', '1 = alle Shards bereit'),
        ping: registry.gauge('discord_gateway_ping_ms', 'Heartbeat-Latenz je Shard in ms'),
        ready: registry.counter('discord_gateway_ready_total', 'Shard-READY-Ereignisse (neue Session nach IDENTIFY)'),
        resumes: registry.counter('discord_gateway_resumes_total', 'Erfolgreiche Session-Resumes'),
        replayed: registry.counter('discord_gateway_replayed_events_total', 'Beim Resume nachgespielte Events'),
        reconnects: registry.counter('discord_gateway_reconnects_total', 'Reconnect-Versuche (Resume oder neues IDENTIFY)'),
        closes: registry.counter('discord_gateway_close_codes_total', 'Gateway-Verbindungsabbrüche nach Close-Code'),
        disconnects: registry.counter('discord_gateway_fatal_disconnects_total', 'Nicht behebbare Disconnects nach Close-Code'),
        errors: registry.counter('discord_gateway_errors_total', 'Gateway-Fehler (shardError)'),
        dispatch: registry.counter('discord_gateway_dispatch_total', 'Eingehende Dispatch-Events (Opcode 0) nach Event-Typ'),
        dispatchPerMinute: registry.gauge('discord_gateway_dispatch_last_minute', 'Eingehende Dispatch-Events in den letzten 60 Sekunden'),
        outgoing: registry.counter('discord_gateway_outgoing_total', 'Ausgehende Gateway-Payloads nach Opcode'),
        outgoingPerMinute: registry.gauge('discord_gateway_outgoing_last_minute', 'Ausgehende Gateway-Payloads in den letzten 60 Sekunden (Limit: 120/60 s pro Verbindung)'),
        incomingOps: registry.counter('discord_gateway_incoming_ops_total', 'Eingehende Nicht-Dispatch-Opcodes (Reconnect, Invalid Session, Heartbeat-ACK …)'),
        memberRequests: registry.counter('discord_gateway_member_requests_total', 'Ausgehende Request-Guild-Members-Anfragen (Opcode 8)'),
        memberChunks: registry.counter('discord_gateway_member_chunks_total', 'Eingehende GUILD_MEMBERS_CHUNK-Events'),
        rateLimited: registry.counter('discord_gateway_rate_limited_total', 'RATE_LIMITED-Dispatches von Discord nach Opcode'),
        sendThrottled: registry.counter('discord_gateway_send_throttled_total', 'Vom Client gedrosselte Sendevorgänge (nahe 120/60 s)'),
        sessionRemaining: registry.gauge('discord_gateway_session_starts_remaining', 'Verbleibende IDENTIFY-Kontingente laut Discord (1000/24 h)'),
        invalidSessions: registry.counter('discord_gateway_invalid_sessions_total', 'Invalid-Session-Ereignisse (Opcode 9)'),
        zombies: registry.counter('discord_gateway_zombie_connections_total', 'Erkannte Zombie-Verbindungen (fehlendes Heartbeat-ACK)'),
    };

    const dispatchWindow = new SlidingWindowCounter(60_000);
    const outgoingWindow = new SlidingWindowCounter(60_000);
    const memberRequestWindow = new SlidingWindowCounter(60_000);
    const minuteHistory = []; // [{ at, dispatch, outgoing }]
    const shardState = new Map(); // shardId -> { status, lastReadyAt, lastCloseCode, lastCloseAt, reconnects, resumes }
    const lastCloses = [];
    let lastOutgoingWarnAt = 0;
    let lastMemberWarnAt = 0;
    let wrappedSend = false;
    const attachedShards = new WeakSet();

    function shard(id) {
        if (!shardState.has(id)) {
            shardState.set(id, { status: 'CONNECTING', lastReadyAt: null, lastCloseCode: null, lastCloseAt: null, reconnects: 0, resumes: 0 });
        }
        return shardState.get(id);
    }

    function recordClose(code, shardId, source) {
        const meaning = CLOSE_CODE_MEANING[code] || 'unbekannt';
        m.closes.inc({ code: String(code) });
        const state = shard(shardId);
        state.lastCloseCode = code;
        state.lastCloseAt = Date.now();
        lastCloses.push({ at: new Date().toISOString(), shardId, code, meaning });
        if (lastCloses.length > 20) lastCloses.shift();
        const level = code === 4200 ? 'info' : FATAL_CLOSE_CODES.has(code) ? 'error' : 'warn';
        log[level]('Gateway-Verbindung geschlossen', { shardId, code, meaning, source });
    }

    function attachShardListeners() {
        for (const [id, wsShard] of client.ws.shards) {
            if (attachedShards.has(wsShard)) continue;
            attachedShards.add(wsShard);
            wsShard.on('close', (event) => recordClose(event?.code, id, 'shard'));
        }
    }

    function wrapOutgoing() {
        if (wrappedSend) return;
        const manager = client.ws?._ws; // @discordjs/ws WebSocketManager (zentrale Sendestelle)
        if (!manager || typeof manager.send !== 'function') return;
        const original = manager.send.bind(manager);
        manager.send = (shardId, payload) => {
            try {
                countOutgoing(payload?.op, shardId);
            } catch { /* Monitoring darf nie das Senden verhindern. */ }
            return original(shardId, payload);
        };
        wrappedSend = true;
    }

    function countOutgoing(op, shardId) {
        if (op === undefined) return;
        m.outgoing.inc({ op: opName(op) });
        outgoingWindow.add();
        const perMinute = outgoingWindow.count();
        if (perMinute >= outgoingWarnPerMinute && Date.now() - lastOutgoingWarnAt > 60_000) {
            lastOutgoingWarnAt = Date.now();
            log.warn('Viele ausgehende Gateway-Events – nahe am Limit von 120 pro 60 s', { shardId, lastMinute: perMinute });
        }
        if (op === GatewayOpcodes.RequestGuildMembers) {
            m.memberRequests.inc();
            memberRequestWindow.add();
            const count = memberRequestWindow.count();
            if (count >= memberRequestWarnPerMinute && Date.now() - lastMemberWarnAt > 60_000) {
                lastMemberWarnAt = Date.now();
                const stack = new Error('Aufrufer').stack.split('\n').slice(3, 12).map(l => l.trim()).join(' | ');
                log.warn('Auffällig viele Member-Anfragen über das Gateway (Opcode 8)', { lastMinute: count, caller: stack });
            }
        }
    }

    const DEBUG_PATTERNS = [
        [/^Identifying\n/, () => m.outgoing.inc({ op: 'Identify' })],
        [/^Resuming session\n/, () => m.outgoing.inc({ op: 'Resume' })],
        [/Was about to hit the send rate limit, sleeping for ([\d.]+)ms/, (match, shardId) => {
            m.sendThrottled.inc();
            log.warn('Gateway-Sendelimit erreicht – discord.js drosselt ausgehende Events', { shardId, sleepMs: Math.round(Number(match[1])) });
        }],
        [/The WebSocket rate limit has been hit/, (match, shardId) => log.error('Discord hat die Verbindung wegen Gateway-Rate-Limit geschlossen (4008)', { shardId })],
        [/Invalid session; will attempt to resume: (true|false)/, (match, shardId) => {
            m.invalidSessions.inc({ resumable: match[1] });
            m.incomingOps.inc({ op: 'InvalidSession' });
            log.warn('Discord meldet ungültige Session (Opcode 9)', { shardId, resumable: match[1] === 'true' });
        }],
        [/Told to reconnect by Discord/, (match, shardId) => {
            m.incomingOps.inc({ op: 'Reconnect' });
            log.info('Discord fordert Reconnect an (Opcode 7)', { shardId });
        }],
        [/Heartbeat acknowledged, latency of (\d+)ms/, (match) => {
            m.incomingOps.inc({ op: 'HeartbeatAck' });
            m.outgoing.inc({ op: 'Heartbeat' });
            void match;
        }],
        [/Reason: Zombie connection/, (match, shardId) => {
            m.zombies.inc();
            log.warn('Zombie-Verbindung erkannt (kein Heartbeat-ACK) – Resume wird eingeleitet', { shardId });
        }],
        [/Session Limit Information\n\tTotal: (\d+)\n\tRemaining: (\d+)/, (match) => {
            m.sessionRemaining.set(Number(match[2]));
            log.info('Session-Start-Kontingent', { total: Number(match[1]), remaining: Number(match[2]) });
        }],
        [/Destroying shard\n\tReason: (.*)\n\tCode: (\d+)/, (match, shardId) => {
            log.debug('Shard wird geschlossen', { shardId, reason: match[1], code: Number(match[2]) });
        }],
    ];

    function onDebug(message) {
        if (typeof message !== 'string' || !message.startsWith('[WS =>')) return;
        const prefix = /^\[WS => (?:Shard (\d+)|Manager)\] /.exec(message);
        if (!prefix) return;
        const shardId = prefix[1] !== undefined ? Number(prefix[1]) : null;
        const body = message.slice(prefix[0].length);
        for (const [pattern, handler] of DEBUG_PATTERNS) {
            const match = pattern.exec(body);
            if (match) handler(match, shardId);
        }
    }

    function onRaw(packet, shardId) {
        if (!packet || packet.op !== 0) return;
        const type = packet.t || 'UNKNOWN';
        m.dispatch.inc({ event: type });
        dispatchWindow.add();
        if (type === 'GUILD_MEMBERS_CHUNK') m.memberChunks.inc();
        if (type === 'RATE_LIMITED') {
            const opcode = packet.d?.opcode;
            m.rateLimited.inc({ op: opName(opcode) });
            log.warn('Discord meldet Gateway-Rate-Limit (RATE_LIMITED)', {
                shardId, opcode, opcodeName: opName(opcode), retryAfterSeconds: packet.d?.retry_after, meta: packet.d?.meta,
            });
        }
    }

    function onShardReady(id, unavailable) {
        const state = shard(id);
        state.status = 'READY';
        state.lastReadyAt = Date.now();
        m.ready.inc();
        attachShardListeners();
        wrapOutgoing();
        log.info('Shard bereit (neue Session)', { shardId: id, unavailableGuilds: unavailable?.size ?? 0 });
    }

    function onShardResume(id, replayed) {
        const state = shard(id);
        state.status = 'READY';
        state.resumes++;
        m.resumes.inc();
        m.replayed.inc(replayed || 0);
        attachShardListeners();
        log.info('Session erfolgreich fortgesetzt (Resume)', { shardId: id, replayedEvents: replayed });
    }

    function onShardReconnecting(id) {
        const state = shard(id);
        state.status = 'RECONNECTING';
        state.reconnects++;
        m.reconnects.inc();
        attachShardListeners();
        log.warn('Shard verbindet sich neu', { shardId: id });
    }

    function onShardDisconnect(event, id) {
        const state = shard(id);
        state.status = 'DISCONNECTED';
        m.disconnects.inc({ code: String(event?.code) });
        log.error('Shard dauerhaft getrennt – kein automatischer Reconnect', {
            shardId: id, code: event?.code, meaning: CLOSE_CODE_MEANING[event?.code] || 'unbekannt',
        });
        if (FATAL_CLOSE_CODES.has(event?.code) && typeof onFatalClose === 'function') onFatalClose(event.code, id);
    }

    function onShardError(error, id) {
        m.errors.inc();
        log.error('Gateway-Fehler', { shardId: id, err: error });
    }

    function sample() {
        m.dispatchPerMinute.set(dispatchWindow.count());
        m.outgoingPerMinute.set(outgoingWindow.count());
        let allReady = client.ws.shards.size > 0;
        for (const [id, wsShard] of client.ws.shards) {
            m.status.set({ shard: String(id) }, wsShard.status);
            if (wsShard.ping >= 0) m.ping.set({ shard: String(id) }, wsShard.ping);
            if (wsShard.status !== Status.Ready) allReady = false;
            shard(id).status = STATUS_NAMES[wsShard.status] || String(wsShard.status);
        }
        m.connected.set(allReady ? 1 : 0);
    }

    function recordMinute() {
        minuteHistory.push({ at: new Date().toISOString(), dispatch: dispatchWindow.count(), outgoing: outgoingWindow.count() });
        if (minuteHistory.length > 60) minuteHistory.shift();
    }

    client.on(Events.ShardReady, onShardReady);
    client.on(Events.ShardResume, onShardResume);
    client.on(Events.ShardReconnecting, onShardReconnecting);
    client.on(Events.ShardDisconnect, onShardDisconnect);
    client.on(Events.ShardError, onShardError);
    client.on(Events.Debug, onDebug);
    client.on(Events.Raw, onRaw);
    registry.addCollector(sample);

    const minuteTimer = setInterval(recordMinute, 60_000);
    minuteTimer.unref();

    function snapshot() {
        sample();
        return {
            connected: m.connected.get() === 1,
            pingMs: client.ws.ping,
            shards: Object.fromEntries(shardState),
            dispatchLastMinute: dispatchWindow.count(),
            outgoingLastMinute: outgoingWindow.count(),
            memberRequestsLastMinute: memberRequestWindow.count(),
            totals: {
                ready: m.ready.total(),
                resumes: m.resumes.total(),
                reconnects: m.reconnects.total(),
                closes: m.closes.total(),
                rateLimited: m.rateLimited.total(),
                sendThrottled: m.sendThrottled.total(),
                memberRequests: m.memberRequests.total(),
            },
            lastCloses: [...lastCloses],
            perMinute: minuteHistory.slice(-15),
        };
    }

    return {
        snapshot,
        isConnected: () => {
            sample();
            return m.connected.get() === 1;
        },
        // Für Tests/Diagnose
        _countOutgoing: countOutgoing,
        _onDebug: onDebug,
        stop() {
            clearInterval(minuteTimer);
            client.off(Events.ShardReady, onShardReady);
            client.off(Events.ShardResume, onShardResume);
            client.off(Events.ShardReconnecting, onShardReconnecting);
            client.off(Events.ShardDisconnect, onShardDisconnect);
            client.off(Events.ShardError, onShardError);
            client.off(Events.Debug, onDebug);
            client.off(Events.Raw, onRaw);
        },
    };
}

module.exports = { createGatewayMonitor, CLOSE_CODE_MEANING, FATAL_CLOSE_CODES };
