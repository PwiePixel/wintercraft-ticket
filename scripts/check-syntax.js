'use strict';

/**
 * Syntaxprüfung aller JavaScript-Dateien (ohne node_modules).
 * Verhindert, dass ein Syntaxfehler (wie das versehentliche "-" in
 * events/interactionCreate.js) unbemerkt ausgeliefert wird.
 */

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const SKIP = new Set(['node_modules', '.git', 'data']);

function walk(dir, out = []) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (SKIP.has(entry.name)) continue;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full, out);
        else if (/\.(c?js)$/.test(entry.name)) out.push(full);
    }
    return out;
}

let failed = 0;
const files = walk(ROOT);
for (const file of files) {
    try {
        execFileSync(process.execPath, ['--check', file], { stdio: 'pipe' });
    } catch (error) {
        failed++;
        console.error(`✗ ${path.relative(ROOT, file)}\n${error.stderr?.toString() || error.message}`);
    }
}
console.log(failed ? `${failed} Datei(en) mit Syntaxfehlern` : `Syntax OK (${files.length} Dateien)`);
process.exit(failed ? 1 : 0);
