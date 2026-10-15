const fs = require('fs');
const path = require('path');
const express = require('express');
const cookieParser = require('cookie-parser');
const cookieSession = require('cookie-session');
const { PORT, BASE_URL } = require('../utils/publicUrl');
const { TRANSCRIPTS_DIR } = require('../utils/transcript');
const { getTranscriptMeta } = require('../utils/store');
const { buildAuthRouter, requireAuth, canAccessTranscript } = require('./auth');
const { buildDashboardRouter } = require('./dashboard');
const ID_PATTERN = /^[0-9a-f]{32}$/;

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

function startTranscriptServer(client) {
    const app = express();
    app.disable('x-powered-by');
    app.set('trust proxy', 1);

    const sessionSecret = process.env.SESSION_SECRET || 'wintercraft-dev-secret-please-change-in-production';
    if (!process.env.SESSION_SECRET) {
        console.warn('SESSION_SECRET is not set — please configure a random, secret value in your .env file!');
    }

    app.use(cookieParser(sessionSecret));
    app.use(cookieSession({
        name: 'wc_session',
        keys: [sessionSecret],
        maxAge: 7 * 24 * 60 * 60 * 1000,
        sameSite: 'lax',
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

    const server = app.listen(PORT, () => {
        console.log(`Web server is running on port ${PORT} (${BASE_URL})`);
        if (!process.env.PUBLIC_URL) {
            console.warn('PUBLIC_URL is not set — links will only work locally on this machine! Set PUBLIC_URL in your .env file to an externally accessible address.');
        }
        if (!process.env.DISCORD_CLIENT_ID || !process.env.DISCORD_CLIENT_SECRET) {
            console.warn('DISCORD_CLIENT_ID/DISCORD_CLIENT_SECRET are missing — Discord login will only work once both are configured in the .env file.');
        }
    });

    server.on('error', (error) => {
        console.error('Failed to start the web server:', error.message);
    });

    return server;
}

module.exports = { startTranscriptServer };
