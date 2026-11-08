'use strict';

/**
 * Simulierte Discord-REST-API für Tests und Lasttests.
 *
 * - Implementiert die vom Bot genutzten Endpunkte (Kanäle, Nachrichten,
 *   Berechtigungen, Interaction-Callbacks, Webhooks, Mitglieder, Commands, Threads).
 * - Optionale Rate-Limits pro Route (X-RateLimit-*-Header, 429 mit retry_after),
 *   Latenzsimulation und gezielte Fehlerinjektion.
 * - Zeichnet alle Anfragen für Assertions auf.
 *
 * Die simulierten Limits sind ANNAHMEN für Tests – Discord veröffentlicht keine
 * festen Werte pro Route, maßgeblich sind immer die Antwort-Header.
 */

const http = require('node:http');
const crypto = require('node:crypto');

const DISCORD_EPOCH = 1420070400000n;
let snowflakeCounter = 0n;

/** Discord-Limit für Kanäle pro Kategorie. */
const CATEGORY_CHILD_LIMIT = 50;

/** Textkanal-Namen normalisiert Discord (Kleinbuchstaben, Leerzeichen → "-"). */
function normalizeChannelName(type, name) {
    if (typeof name !== 'string') return name;
    if (type !== 0 && type !== 5) return name;
    return name.toLowerCase().replace(/\s+/g, '-');
}

function snowflake() {
    snowflakeCounter = (snowflakeCounter + 1n) % 4096n;
    return (((BigInt(Date.now()) - DISCORD_EPOCH) << 22n) | snowflakeCounter).toString();
}

function routeTemplate(pathname) {
    if (/^\/interactions\/\d+\/[^/]+\/callback$/.test(pathname)) return '/interactions/:id/:token/callback';
    return pathname
        .replace(/\/webhooks\/(\d+)\/[^/]+/, '/webhooks/:id/:token')
        .replace(/\d{17,20}/g, ':id')
        .replace('/messages/%40original', '/messages/@original');
}

function majorParameter(pathname) {
    const m = /^\/(channels|guilds)\/(\d+)/.exec(pathname) || /^\/webhooks\/(\d+)\/([^/]+)/.exec(pathname);
    return m ? m[2] || m[1] : 'global';
}

function parseMultipart(buffer, contentType) {
    const boundaryMatch = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(contentType || '');
    if (!boundaryMatch) return { json: null, files: 0 };
    const boundary = `--${boundaryMatch[1] || boundaryMatch[2]}`;
    const parts = buffer.toString('latin1').split(boundary);
    let json = null;
    let files = 0;
    for (const part of parts) {
        if (/name="payload_json"/.test(part)) {
            const body = part.split('\r\n\r\n').slice(1).join('\r\n\r\n').replace(/\r\n$/, '');
            json = JSON.parse(Buffer.from(body, 'latin1').toString('utf8'));
        } else if (/name="files\[\d+\]"/.test(part)) {
            files++;
        }
    }
    return { json, files };
}

class MockDiscordApi {
    constructor({ latencyMs = 0, jitterMs = 0, botUser, applicationId } = {}) {
        this.latencyMs = latencyMs;
        this.jitterMs = jitterMs;
        this.botUser = botUser || { id: '900000000000000001', username: 'Wintercraft', discriminator: '0', bot: true, avatar: null, global_name: null };
        this.applicationId = applicationId || this.botUser.id;
        this.requests = [];
        this.channels = new Map();
        this.messages = new Map(); // channelId -> [message]
        this.members = new Map(); // `${guildId}:${userId}` -> member
        this.bans = new Map(); // `${guildId}:${userId}` -> ban
        this.users = new Map();
        this.callbacks = [];
        this.webhookEdits = [];
        this.webhookDeletes = [];
        this.followUps = [];
        this.limits = new Map(); // "METHOD template" -> { limit, windowMs, global?: boolean }
        this.buckets = new Map(); // key -> { remaining, resetAt }
        this.failures = [];
        this.gatewayUrl = 'wss://gateway.discord.gg';
        this.sessionStartLimit = { total: 1000, remaining: 995, reset_after: 3_600_000, max_concurrency: 1 };
        // Für Installer-Tests: nur dieses Token gilt bei /users/@me und /applications/@me (null = jedes).
        this.validToken = null;
        // Application-Flags: Server Members + Message Content (Variante für Bots unter 100 Servern) aktiv.
        this.applicationFlags = (1 << 15) | (1 << 19);
        this.redirectUris = [];
        this.inflight = 0;
        this.maxInflight = 0;
    }

    /** Rate-Limit für eine Route simulieren, z. B. setLimit('POST /guilds/:id/channels', 5, 5000). */
    setLimit(key, limit, windowMs) {
        this.limits.set(key, { limit, windowMs });
    }

    /** Nächste(n) passende(n) Anfrage(n) mit Fehler beantworten. */
    failNext({ method, route, status = 500, code = 0, message = 'Injected failure', times = 1, retryAfter }) {
        this.failures.push({ method, route, status, code, message, times, retryAfter });
    }

    async start() {
        this.server = http.createServer((req, res) => {
            const chunks = [];
            req.on('data', c => chunks.push(c));
            req.on('end', () => {
                this.inflight++;
                this.maxInflight = Math.max(this.maxInflight, this.inflight);
                const delay = this.latencyMs + (this.jitterMs ? Math.random() * this.jitterMs : 0);
                setTimeout(() => {
                    try {
                        this.handle(req, res, Buffer.concat(chunks));
                    } catch (error) {
                        this.send(res, 500, { message: String(error.stack || error), code: 0 });
                    } finally {
                        this.inflight--;
                    }
                }, delay);
            });
        });
        await new Promise(resolve => this.server.listen(0, '127.0.0.1', resolve));
        this.port = this.server.address().port;
        this.baseUrl = `http://127.0.0.1:${this.port}/api`;
        return this;
    }

    async stop() {
        if (!this.server) return;
        this.server.closeAllConnections?.();
        await new Promise(resolve => this.server.close(resolve));
    }

    send(res, status, body, headers = {}) {
        if (status === 204) {
            res.writeHead(204, headers);
            res.end();
            return;
        }
        const payload = JSON.stringify(body ?? {});
        res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
        res.end(payload);
    }

    rateLimitHeaders(key, major) {
        const config = this.limits.get(key);
        if (!config) return { headers: {}, limited: false };
        const bucketKey = `${key}:${major}`;
        const now = Date.now();
        let bucket = this.buckets.get(bucketKey);
        if (!bucket || bucket.resetAt <= now) {
            bucket = { remaining: config.limit, resetAt: now + config.windowMs };
            this.buckets.set(bucketKey, bucket);
        }
        const hash = crypto.createHash('md5').update(key).digest('hex').slice(0, 16);
        if (bucket.remaining <= 0) {
            const retryAfter = (bucket.resetAt - now) / 1000;
            return {
                limited: true,
                retryAfter,
                headers: {
                    'X-RateLimit-Limit': String(config.limit),
                    'X-RateLimit-Remaining': '0',
                    'X-RateLimit-Reset-After': retryAfter.toFixed(3),
                    'X-RateLimit-Bucket': hash,
                    'X-RateLimit-Scope': 'user',
                    'Retry-After': String(Math.ceil(retryAfter)),
                },
            };
        }
        bucket.remaining--;
        return {
            limited: false,
            headers: {
                'X-RateLimit-Limit': String(config.limit),
                'X-RateLimit-Remaining': String(bucket.remaining),
                'X-RateLimit-Reset-After': ((bucket.resetAt - now) / 1000).toFixed(3),
                'X-RateLimit-Bucket': hash,
            },
        };
    }

    userRecord(userId) {
        return this.users.get(userId) || { id: String(userId), username: `user${String(userId).slice(-4)}`, discriminator: '0', avatar: null, global_name: null };
    }

    memberRecord(userId, { roles = [] } = {}) {
        return {
            user: this.userRecord(userId), roles, joined_at: new Date().toISOString(), deaf: false, mute: false, flags: 0,
            pending: false, nick: null, avatar: null, premium_since: null, communication_disabled_until: null,
        };
    }

    message(channelId, data, author = this.botUser) {
        const message = {
            id: snowflake(),
            channel_id: channelId,
            author,
            content: data.content || '',
            embeds: data.embeds || [],
            components: data.components || [],
            attachments: [],
            flags: data.flags || 0,
            timestamp: new Date().toISOString(),
            edited_timestamp: null,
            tts: false,
            mention_everyone: false,
            mentions: [],
            mention_roles: [],
            pinned: false,
            type: 0,
        };
        if (!this.messages.has(channelId)) this.messages.set(channelId, []);
        this.messages.get(channelId).push(message);
        return message;
    }

    handle(req, res, raw) {
        const url = new URL(req.url, 'http://localhost');
        const pathname = url.pathname.replace(/^\/api\/v\d+/, '');
        const method = req.method.toUpperCase();
        const template = routeTemplate(pathname);
        const key = `${method} ${template}`;
        const contentType = req.headers['content-type'] || '';
        let body = null;
        let files = 0;
        if (contentType.startsWith('multipart/form-data')) {
            const parsed = parseMultipart(raw, contentType);
            body = parsed.json;
            files = parsed.files;
        } else if (raw.length) {
            try { body = JSON.parse(raw.toString('utf8')); } catch { body = null; }
        }
        const record = { method, path: pathname, route: template, body, files, query: Object.fromEntries(url.searchParams), at: Date.now(), auth: req.headers.authorization ? 'bot' : 'none' };
        this.requests.push(record);

        const failureIndex = this.failures.findIndex(f => (!f.method || f.method === method) && (!f.route || f.route === template));
        if (failureIndex >= 0) {
            const failure = this.failures[failureIndex];
            failure.times--;
            if (failure.times <= 0) this.failures.splice(failureIndex, 1);
            const headers = failure.status === 429 ? { 'Retry-After': String(failure.retryAfter ?? 1), 'X-RateLimit-Scope': 'user' } : {};
            return this.send(res, failure.status, failure.status === 429
                ? { message: 'You are being rate limited.', retry_after: failure.retryAfter ?? 1, global: false }
                : { message: failure.message, code: failure.code }, headers);
        }

        const rl = this.rateLimitHeaders(key, majorParameter(pathname));
        if (rl.limited) {
            record.status = 429;
            return this.send(res, 429, { message: 'You are being rate limited.', retry_after: rl.retryAfter, global: false }, rl.headers);
        }
        const h = rl.headers;
        const ok = (status, payload) => {
            record.status = status;
            return this.send(res, status, payload, h);
        };

        // --- Steuer-/Statistik-Endpunkt (nur Test/Lasttest) ---
        if (pathname === '/__mock/stats') {
            const byRoute = {};
            for (const r of this.requests) {
                if (r.route === '/__mock/stats') continue;
                const k = `${r.method} ${r.route} ${r.status}`;
                byRoute[k] = (byRoute[k] || 0) + 1;
            }
            const since = Number(url.searchParams.get('since') || 0);
            return this.send(res, 200, {
                byRoute,
                maxInflight: this.maxInflight,
                webhookEdits: this.webhookEdits.filter(e => e.at >= since).map(e => ({ token: e.token, at: e.at, text: e.body?.embeds?.[0]?.description || e.body?.content || '' })),
            });
        }

        // --- Routen ---
        if (key === 'GET /gateway/bot') {
            return ok(200, { url: this.gatewayUrl, shards: 1, session_start_limit: this.sessionStartLimit });
        }

        if (pathname === '/users/@me' || pathname === '/applications/@me') {
            if (this.validToken && req.headers.authorization !== `Bot ${this.validToken}`) {
                return ok(401, { message: '401: Unauthorized', code: 0 });
            }
            if (pathname === '/users/@me' && method === 'GET') return ok(200, this.botUser);
            if (pathname === '/applications/@me' && method === 'GET') {
                return ok(200, {
                    id: this.applicationId, name: this.botUser.username, verify_key: 'ab'.repeat(32),
                    flags: this.applicationFlags, redirect_uris: this.redirectUris, bot: this.botUser,
                });
            }
        }

        let m;
        if (method === 'POST' && (m = /^\/guilds\/(\d+)\/channels$/.exec(pathname))) {
            const type = body.type ?? 0;
            const parentId = body.parent_id ?? null;
            if (parentId) {
                // Discord-Limit: höchstens 50 Kanäle pro Kategorie (Antwort wie bei Discord: 400 / 50035 mit Feldfehler).
                const children = [...this.channels.values()].filter(c => c.parent_id === parentId).length;
                if (children >= CATEGORY_CHILD_LIMIT) {
                    return ok(400, {
                        message: 'Invalid Form Body',
                        code: 50035,
                        errors: { parent_id: { _errors: [{ code: 'CHANNEL_PARENT_MAX_CHANNELS', message: `Maximum number of channels in category reached (${CATEGORY_CHILD_LIMIT})` }] } },
                    });
                }
            }
            const channel = {
                id: snowflake(),
                type,
                guild_id: m[1],
                name: normalizeChannelName(type, body.name),
                topic: body.topic ?? null,
                parent_id: parentId,
                position: this.channels.size,
                permission_overwrites: (body.permission_overwrites || []).map(o => ({ id: o.id, type: o.type ?? 0, allow: String(o.allow ?? '0'), deny: String(o.deny ?? '0') })),
                nsfw: false,
                rate_limit_per_user: 0,
                last_message_id: null,
                user_limit: body.user_limit ?? 0,
                bitrate: body.bitrate ?? 64000,
            };
            this.channels.set(channel.id, channel);
            return ok(201, channel);
        }
        if ((m = /^\/channels\/(\d+)$/.exec(pathname))) {
            const channel = this.channels.get(m[1]) || { id: m[1], type: 0, guild_id: null, name: 'unknown', permission_overwrites: [] };
            if (method === 'PATCH') {
                Object.assign(channel, body);
                if (typeof body.name === 'string') channel.name = normalizeChannelName(channel.type, body.name);
                this.channels.set(m[1], channel);
                return ok(200, channel);
            }
            if (method === 'DELETE') {
                this.channels.delete(m[1]);
                return ok(200, channel);
            }
            if (method === 'GET') {
                if (!this.channels.has(m[1])) return ok(404, { message: 'Unknown Channel', code: 10003 });
                return ok(200, channel);
            }
        }
        if ((m = /^\/channels\/(\d+)\/permissions\/(\d+)$/.exec(pathname))) {
            // Wie Discord: Überschreibungen am Kanal merken (PUT ersetzt, DELETE entfernt).
            const channel = this.channels.get(m[1]);
            if (channel) {
                const others = (channel.permission_overwrites || []).filter(o => o.id !== m[2]);
                channel.permission_overwrites = method === 'PUT'
                    ? [...others, { id: m[2], type: body?.type ?? 0, allow: String(body?.allow ?? '0'), deny: String(body?.deny ?? '0') }]
                    : others;
            }
            return ok(204);
        }
        if ((m = /^\/channels\/(\d+)\/messages$/.exec(pathname))) {
            if (method === 'POST') return ok(200, this.message(m[1], body || {}));
            if (method === 'GET') {
                const all = [...(this.messages.get(m[1]) || [])].reverse();
                const before = url.searchParams.get('before');
                const limit = Number(url.searchParams.get('limit') || 50);
                const start = before ? all.findIndex(msg => msg.id === before) + 1 : 0;
                return ok(200, all.slice(start, start + limit));
            }
        }
        if ((m = /^\/channels\/(\d+)\/messages\/(\d+)$/.exec(pathname))) {
            const list = this.messages.get(m[1]) || [];
            if (method === 'DELETE') {
                this.messages.set(m[1], list.filter(msg => msg.id !== m[2]));
                return ok(204);
            }
            const existing = list.find(msg => msg.id === m[2]);
            if (!existing) return ok(404, { message: 'Unknown Message', code: 10008 });
            if (method === 'GET') return ok(200, existing);
            if (method === 'PATCH') {
                for (const field of ['content', 'embeds', 'components', 'flags']) {
                    if (body && field in body) existing[field] = body[field];
                }
                existing.edited_timestamp = new Date().toISOString();
                return ok(200, existing);
            }
        }
        if ((m = /^\/channels\/(\d+)\/threads$/.exec(pathname)) && method === 'POST') {
            const parent = this.channels.get(m[1]);
            const thread = { id: snowflake(), type: body.type ?? 12, guild_id: parent?.guild_id, parent_id: m[1], name: body.name, thread_metadata: { archived: false, auto_archive_duration: 1440, locked: false, invitable: false }, member_count: 0, message_count: 0 };
            this.channels.set(thread.id, thread);
            return ok(201, thread);
        }
        if (/^\/channels\/(\d+)\/thread-members\/(\d+)$/.test(pathname)) return ok(204);
        if (/^\/channels\/(\d+)\/typing$/.test(pathname) && method === 'POST') return ok(204);
        if ((m = /^\/interactions\/(\d+)\/([^/]+)\/callback$/.exec(pathname)) && method === 'POST') {
            this.callbacks.push({ id: m[1], token: m[2], body, at: Date.now() });
            return ok(204);
        }
        if ((m = /^\/webhooks\/(\d+)\/([^/]+)\/messages\/(%40original|@original|\d+)$/.exec(pathname))) {
            const messageId = m[3] === '%40original' ? '@original' : m[3];
            if (method === 'PATCH') {
                this.webhookEdits.push({ token: m[2], messageId, body, at: Date.now() });
                return ok(200, this.message('0', body || {}));
            }
            if (method === 'GET') return ok(200, this.message('0', {}));
            if (method === 'DELETE') {
                this.webhookDeletes.push({ token: m[2], messageId, at: Date.now() });
                return ok(204);
            }
        }
        if ((m = /^\/webhooks\/(\d+)\/([^/]+)$/.exec(pathname)) && method === 'POST') {
            const message = this.message('0', body || {});
            this.followUps.push({ token: m[2], body, messageId: message.id, wait: url.searchParams.get('wait'), at: Date.now() });
            return ok(200, message);
        }
        if ((m = /^\/guilds\/(\d+)\/members\/(\d+)$/.exec(pathname))) {
            const key = `${m[1]}:${m[2]}`;
            if (method === 'GET') {
                const member = this.members.get(key);
                return member ? ok(200, member) : ok(404, { message: 'Unknown Member', code: 10007 });
            }
            if (method === 'PATCH') {
                // z. B. Timeout (communication_disabled_until), Nickname, Rollen
                const member = this.members.get(key) || this.memberRecord(m[2]);
                Object.assign(member, body || {});
                this.members.set(key, member);
                return ok(200, member);
            }
            if (method === 'DELETE') {
                // Kick
                this.members.delete(key);
                return ok(204);
            }
        }
        if ((m = /^\/guilds\/(\d+)\/bans\/(\d+)$/.exec(pathname))) {
            const key = `${m[1]}:${m[2]}`;
            if (method === 'PUT') {
                this.bans.set(key, { user: this.userRecord(m[2]), reason: null, deleteMessageSeconds: body?.delete_message_seconds ?? 0 });
                this.members.delete(key);
                return ok(204);
            }
            if (method === 'GET') {
                const ban = this.bans.get(key);
                return ban ? ok(200, { user: ban.user, reason: ban.reason }) : ok(404, { message: 'Unknown Ban', code: 10026 });
            }
            if (method === 'DELETE') {
                if (!this.bans.has(key)) return ok(404, { message: 'Unknown Ban', code: 10026 });
                this.bans.delete(key);
                return ok(204);
            }
        }
        if (pathname === '/users/@me/channels' && method === 'POST') {
            // DM-Kanal (z. B. Benachrichtigung bei Bann/Kick/Verwarnung)
            const dm = { id: snowflake(), type: 1, recipients: [this.userRecord(body?.recipient_id)], last_message_id: null };
            this.channels.set(dm.id, dm);
            return ok(200, dm);
        }
        if ((m = /^\/channels\/(\d+)\/messages\/bulk-delete$/.exec(pathname)) && method === 'POST') {
            const ids = new Set(body?.messages || []);
            const list = this.messages.get(m[1]) || [];
            this.messages.set(m[1], list.filter(msg => !ids.has(msg.id)));
            return ok(204);
        }
        if ((m = /^\/users\/(\d+)$/.exec(pathname)) && method === 'GET') {
            const user = this.users.get(m[1]);
            return user ? ok(200, user) : ok(404, { message: 'Unknown User', code: 10013 });
        }
        if ((m = /^\/applications\/(\d+)\/guilds\/(\d+)\/commands$/.exec(pathname)) && method === 'PUT') {
            return ok(200, (body || []).map(c => ({ ...c, id: snowflake(), application_id: m[1], guild_id: m[2], version: '1' })));
        }
        if (/^\/applications\/(\d+)\/commands$/.test(pathname) && method === 'PUT') {
            return ok(200, []);
        }

        record.status = 404;
        return this.send(res, 404, { message: `404: Not Found (${key})`, code: 0 });
    }

    requestsFor(method, route) {
        return this.requests.filter(r => r.method === method && r.route === route);
    }
}

module.exports = { MockDiscordApi, snowflake };
