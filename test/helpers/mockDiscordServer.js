'use strict';

/**
 * Startet die Mock-Discord-API als eigenständigen Prozess (für Lasttests,
 * damit Ressourcenmessungen nur den Bot-Prozess erfassen).
 *
 *   node test/helpers/mockDiscordServer.js --latency 80 --jitter 40 \
 *        --limit "POST /guilds/:id/channels=10/10000" --limit "POST /channels/:id/messages=5/5000"
 *
 * Gibt nach dem Start eine Zeile "READY <baseUrl>" aus.
 */

const { MockDiscordApi } = require('./mockDiscordApi');

function parseArgs(argv) {
    const args = { latency: 0, jitter: 0, limits: [] };
    for (let i = 0; i < argv.length; i++) {
        if (argv[i] === '--latency') args.latency = Number(argv[++i]);
        else if (argv[i] === '--jitter') args.jitter = Number(argv[++i]);
        else if (argv[i] === '--limit') args.limits.push(argv[++i]);
        else if (argv[i] === '--valid-token') args.validToken = argv[++i];
    }
    return args;
}

(async () => {
    const args = parseArgs(process.argv.slice(2));
    const api = new MockDiscordApi({ latencyMs: args.latency, jitterMs: args.jitter });
    if (args.validToken) api.validToken = args.validToken;
    for (const spec of args.limits) {
        const [key, rule] = spec.split('=');
        const [limit, windowMs] = rule.split('/').map(Number);
        api.setLimit(key, limit, windowMs);
    }
    await api.start();
    process.stdout.write(`READY ${api.baseUrl}\n`);
    process.on('SIGTERM', async () => {
        await api.stop();
        process.exit(0);
    });
})();
