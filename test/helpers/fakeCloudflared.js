#!/usr/bin/env node
'use strict';

/**
 * Nachgebautes cloudflared für die Installer-Tests (keine Verbindung zu Cloudflare).
 *
 * Zustand in der Datei aus FAKE_CF_STATE:
 *   { tunnels: [{ id, name, connections }], dns: { "<host>": "<ziel>" }, calls: ["tunnel list -o json", ...] }
 *
 * Unterstützt: --version, tunnel login | list | create | token | route dns | ingress validate | delete
 * Wie das Original verlangen alle Tunnel-Befehle außer "login" die Anmeldung (cert.pem).
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const statePath = process.env.FAKE_CF_STATE;
const state = fs.existsSync(statePath) ? JSON.parse(fs.readFileSync(statePath, 'utf8')) : {};
state.tunnels = state.tunnels || [];
state.dns = state.dns || {};
state.calls = state.calls || [];

const args = process.argv.slice(2);
state.calls.push(args.join(' '));

function save() {
    fs.writeFileSync(statePath, JSON.stringify(state, null, 2));
}
function out(text) {
    process.stdout.write(`${text}\n`);
}
function fail(text) {
    process.stderr.write(`${text}\n`);
    save();
    process.exit(1);
}
function option(list, ...names) {
    for (const name of names) {
        const index = list.indexOf(name);
        if (index >= 0) return list[index + 1];
    }
    return undefined;
}
function positional(list) {
    const values = [];
    for (let i = 0; i < list.length; i++) {
        if (list[i].startsWith('--') || list[i] === '-o') {
            if (!['--overwrite-dns'].includes(list[i])) i++;
            continue;
        }
        values.push(list[i]);
    }
    return values;
}
function requireCert() {
    const cert = process.env.TUNNEL_ORIGIN_CERT || path.join(process.env.HOME || '/root', '.cloudflared', 'cert.pem');
    if (!fs.existsSync(cert)) fail('Cannot determine default origin certificate path. No file cert.pem in [~/.cloudflared]');
}
function findTunnel(name) {
    return state.tunnels.find(t => t.name === name && !t.deleted);
}
function writeCredentials(file, tunnel) {
    fs.writeFileSync(file, JSON.stringify({ AccountTag: 'konto', TunnelSecret: 'Z2VoZWlt', TunnelID: tunnel.id }));
}

if (args[0] === '--version') {
    out('cloudflared version 2025.1.0 (built 2025-01-01-0000 UTC)');
    save();
    process.exit(0);
}
if (args[0] !== 'tunnel') fail(`Unbekannter Befehl: ${args.join(' ')}`);

let rest = args.slice(1);
let config;
if (rest[0] === '--config') {
    config = rest[1];
    rest = rest.slice(2);
}

switch (rest[0]) {
    case 'login': {
        const cert = path.join(process.env.HOME, '.cloudflared', 'cert.pem');
        out('Please open the following URL and log in with your Cloudflare account:\n\nhttps://dash.cloudflare.com/argotunnel?aud=&callback=https%3A%2F%2Flogin.example%2Ftest\n');
        fs.mkdirSync(path.dirname(cert), { recursive: true });
        fs.writeFileSync(cert, 'NACHGEBAUTES ORIGIN-ZERTIFIKAT');
        out(`You have successfully logged in.\nIf you wish to copy your credentials to a server, they have been saved to:\n${cert}`);
        break;
    }
    case 'list':
        requireCert();
        out(JSON.stringify(state.tunnels.filter(t => !t.deleted).map(({ deleted, ...t }) => t)));
        break;
    case 'create': {
        requireCert();
        const [, name] = positional(rest);
        const file = option(rest, '--credentials-file', '--cred-file');
        if (findTunnel(name)) fail(`Failed to create tunnel: A tunnel with that name already exists`);
        if (file && fs.existsSync(file)) fail(`${file} already exists`);
        const tunnel = { id: crypto.randomUUID(), name, created_at: new Date().toISOString(), deleted_at: '0001-01-01T00:00:00Z', connections: [] };
        state.tunnels.push(tunnel);
        if (file) writeCredentials(file, tunnel);
        out(`Created tunnel ${name} with id ${tunnel.id}`);
        break;
    }
    case 'token': {
        requireCert();
        const [, name] = positional(rest);
        const tunnel = findTunnel(name);
        if (!tunnel) fail(`tunnel ${name} not found`);
        const file = option(rest, '--cred-file', '--credentials-file');
        if (file) writeCredentials(file, tunnel);
        else out('ZWluLWdlaGVpbWVyLXRva2Vu');
        break;
    }
    case 'route': {
        requireCert();
        const overwrite = rest.includes('--overwrite-dns');
        const [, , name, host] = positional(rest);
        const tunnel = findTunnel(name);
        if (!tunnel) fail(`tunnel ${name} not found`);
        const target = `${tunnel.id}.cfargotunnel.com`;
        if (state.dns[host] === target) {
            out(`${host} is already configured to route to your tunnel tunnelID=${tunnel.id}`);
            break;
        }
        if (state.dns[host] && !overwrite) {
            fail(`Failed to add route: code: 1003, reason: Failed to create record ${host} with err An A, AAAA, or CNAME record with that host already exists.`);
        }
        state.dns[host] = target;
        out(`Added CNAME ${host} which will route to this tunnel tunnelID=${tunnel.id}`);
        break;
    }
    case 'ingress': {
        const text = fs.readFileSync(config, 'utf8');
        const lines = text.trim().split('\n');
        if (!/^tunnel: \S+/m.test(text) || !/^\s*- service: http_status:404$/.test(lines[lines.length - 1])) {
            fail('Validation failed: The last ingress rule must match all URLs');
        }
        out(`Validating rules from ${config}\nOK`);
        break;
    }
    case 'delete': {
        requireCert();
        const [, name] = positional(rest);
        const tunnel = findTunnel(name);
        if (!tunnel) fail(`tunnel ${name} not found`);
        if (tunnel.connections?.length) fail('Cannot delete tunnel because it has active connections');
        tunnel.deleted = true;
        out(`Deleted tunnel ${name}`);
        break;
    }
    default:
        fail(`Unbekannter tunnel-Befehl: ${rest[0]}`);
}
save();
