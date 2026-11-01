'use strict';

/**
 * Muss in jeder Testdatei als ERSTES geladen werden: isoliert das Datenverzeichnis
 * und schaltet Logs stumm (LOG_LEVEL=silent), bevor Module mit Seiteneffekten
 * (z. B. utils/store.js) geladen werden.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wc-test-'));

process.env.NODE_ENV = 'test';
process.env.DATA_DIR = dataDir;
process.env.LOG_LEVEL = process.env.TEST_LOG_LEVEL || 'silent';
process.env.LOG_FORMAT = 'pretty';
process.env.PUBLIC_URL = process.env.PUBLIC_URL || 'http://127.0.0.1:3999';
process.env.SESSION_SECRET = process.env.SESSION_SECRET || 'test-session-secret-0123456789abcdef0123456789';

process.on('exit', () => {
    try {
        fs.rmSync(dataDir, { recursive: true, force: true });
    } catch {
        // Aufräumen ist best effort.
    }
});

module.exports = { dataDir };
