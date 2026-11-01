const fs = require('fs');
const http = require('http');
const https = require('https');
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const cookieParser = require('cookie-parser');
const cookieSession = require('cookie-session');
const { PORT, BASE_URL } = require('../utils/publicUrl');
const { TRANSCRIPTS_DIR } = require('../utils/transcript');
const { getTranscriptMeta } = require('../utils/store');
const { buildAuthRouter, requireAuth, canAccessTranscript } = require('./auth');
const { buildDashboardRouter } = require('./dashboard');
const { moduleLogger } = require('../core/logger');
const ID_PATTERN = /^[0-9a-f]{32}$/;

const log = moduleLogger('web');

function transcriptFilePath(id) {
    return path.join(TRANSCRIPTS_DIR, `${id}.html`);
}

function transcriptTextFilePath(id) {
    return path.join(TRANSCRIPTS_DIR, `${id}.txt`);
}

function statusPage({ emoji, title, message }) {
    return `<!DOCTYPE html>
<html lang="en" class="dark">
<head>
<meta charset="UTF-8">
<title>${title}</title>
<script src="https://cdn.tailwindcss.com"></script>
</head>
<body class="bg-[#313338] text-[#dbdee1] h-screen flex items-center justify-center">
  <div class="text-center px-4">
    <div class="text-5xl mb-4">${emoji}</div>
    <div class="text-xl font-semibold text-white mb-2">${title}</div>
    <div class="text-sm text-[#949ba4]">${message}</div>
  </div>
</body>
</html>`;
}

const notFoundPage = () => statusPage({ emoji: '🔍', title: 'Transcript Not Found', message: 'The link is invalid or the transcript has been removed.' });
const forbiddenPage = () => statusPage({ emoji: '⛔', title: 'Access Denied', message: 'You are either not the ticket creator or a member of the responsible team.' });

/**
 * Sicherheits-Header für alle HTML-Seiten. Die CSP erlaubt ausschließlich das
 * bereits genutzte Tailwind-CDN-Skript; Inline-Skripte und Event-Handler sind
 * blockiert (Schutz vor eingeschleustem HTML in Transkripten).
 */
function securityHeaders(req, res, next) {
    res.set({
        'X-Content-Type-Options': 'nosniff',
        'X-Frame-Options': 'DENY',
        'Referrer-Policy': 'no-referrer',
        'Cross-Origin-Opener-Policy': 'same-origin',
        'Content-Security-Policy': [
            "default-src 'none'",
            "script-src https://cdn.tailwindcss.com",
            "style-src 'unsafe-inline'",
            'img-src https: data:',
            'font-src https: data:',
            "connect-src 'none'",
            "base-uri 'none'",
            "form-action 'self'",
            "frame-ancestors 'none'",
        ].join('; '),
    });
    if (BASE_URL.startsWith('https://')) {
        res.set('Strict-Transport-Security', 'max-age=15552000');
    }
    next();
}

function resolveSessionSecret() {
    if (process.env.SESSION_SECRET) return process.env.SESSION_SECRET;
    // Kein fest eingebautes Default-Secret mehr: Mit einem öffentlich bekannten
    // Secret könnten Session-Cookies (und damit Identitäten) gefälscht werden.
    log.warn('SESSION_SECRET is not set — using a random per-process secret. Logins stay valid only until the next restart.');
    return crypto.randomBytes(48).toString('hex');
}

/**
 * @param {import('discord.js').Client} client
 * @param {{ routers?: import('express').Router[], tls?: { certFile: string, keyFile: string }, trustProxy?: number }} [options]
 */
function startTranscriptServer(client, options = {}) {
    const app = express();
    app.disable('x-powered-by');
    app.set('trust proxy', options.trustProxy ?? 1);

    // Interactions-Endpoint & Health-Routen zuerst: brauchen weder Cookies noch Sessions.
    for (const router of options.routers || []) app.use(router);

    const sessionSecret = resolveSessionSecret();
    const secureCookies = BASE_URL.startsWith('https://');

    app.use(securityHeaders);
    app.use(cookieParser(sessionSecret));
    app.use(cookieSession({
        name: 'wc_session',
        keys: [sessionSecret],
        maxAge: 7 * 24 * 60 * 60 * 1000,
        sameSite: 'lax',
        httpOnly: true,
        secure: secureCookies,
    }));

    app.use(buildAuthRouter());
    app.use(buildDashboardRouter(client));

    app.get('/', (req, res) => {
        res.type('text/plain').send('Wintercraft Bot – Web server is running.');
    });

    async function guardTranscriptAccess(req, res, id) {
        if (!ID_PATTERN.test(id)) {
            res.status(400).type('text/plain').send('Invalid transcript ID.');
            return false;
        }

        const meta = getTranscriptMeta(id);
        const guild = meta ? client.guilds.cache.get(meta.guildId) : null;
        const allowed = guild && await canAccessTranscript(guild, req.session.user.id, meta);
        if (!allowed) {
            res.status(403).type('text/html').send(forbiddenPage());
            return false;
        }

        return true;
    }

    app.get('/t/:id', requireAuth, async (req, res) => {
        const { id } = req.params;
        if (!await guardTranscriptAccess(req, res, id)) return;

        const file = transcriptFilePath(id);
        if (!fs.existsSync(file)) {
            return res.status(404).type('text/html').send(notFoundPage());
        }

        res.type('text/html').sendFile(file);
    });

    app.get('/t/:id/download', requireAuth, async (req, res) => {
        const { id } = req.params;
        if (!await guardTranscriptAccess(req, res, id)) return;

        const file = transcriptFilePath(id);
        if (!fs.existsSync(file)) {
            return res.status(404).type('text/html').send(notFoundPage());
        }

        res.download(file, `transcript-${id}.html`);
    });

    app.get('/t/:id/txt', requireAuth, async (req, res) => {
        const { id } = req.params;
        if (!await guardTranscriptAccess(req, res, id)) return;

        const file = transcriptTextFilePath(id);
        if (!fs.existsSync(file)) {
            return res.status(404).type('text/html').send(notFoundPage());
        }

        res.type('text/plain; charset=utf-8').sendFile(file);
    });

    app.get('/t/:id/txt/download', requireAuth, async (req, res) => {
        const { id } = req.params;
        if (!await guardTranscriptAccess(req, res, id)) return;

        const file = transcriptTextFilePath(id);
        if (!fs.existsSync(file)) {
            return res.status(404).type('text/html').send(notFoundPage());
        }

        res.download(file, `transcript-${id}.txt`);
    });

    // Fehlerbehandlung ohne interne Details nach außen.
    // eslint-disable-next-line no-unused-vars
    app.use((error, req, res, next) => {
        if (error?.type === 'entity.too.large') {
            return res.status(413).type('text/plain').send('Payload too large.');
        }
        log.error('Unhandled web error', { path: req.path, err: error });
        if (!res.headersSent) res.status(500).type('text/plain').send('Internal server error.');
    });

    const tls = options.tls;
    const server = tls?.certFile && tls?.keyFile
        ? https.createServer({ cert: fs.readFileSync(tls.certFile), key: fs.readFileSync(tls.keyFile) }, app)
        : http.createServer(app);

    // Schutz vor hängenden Verbindungen (Slowloris).
    server.headersTimeout = 20_000;
    server.requestTimeout = 30_000;
    server.keepAliveTimeout = 65_000;

    server.listen(options.port ?? PORT, options.host, () => {
        log.info(`Web server is running on port ${server.address().port} (${BASE_URL})`, { https: Boolean(tls?.certFile), host: options.host || 'alle Schnittstellen' });
        if (!process.env.PUBLIC_URL) {
            log.warn('PUBLIC_URL is not set — links will only work locally on this machine! Set PUBLIC_URL in your .env file to an externally accessible address.');
        }
        if (!process.env.DISCORD_CLIENT_ID || !process.env.DISCORD_CLIENT_SECRET) {
            log.warn('DISCORD_CLIENT_ID/DISCORD_CLIENT_SECRET are missing — Discord login will only work once both are configured in the .env file.');
        }
    });

    server.on('error', (error) => {
        log.error('Failed to start the web server', { err: error });
    });

    return server;
}

module.exports = { startTranscriptServer, securityHeaders };
