'use strict';

/**
 * Manuelles Backup der Datenbank (vor Updates/Migrationen empfohlen).
 *
 *   npm run db:backup                 → data/backups/manual-<zeitstempel>.json
 *   npm run db:backup -- --verify     → zusätzlich prüfen, ob die Kopie gültiges JSON ist
 *
 * Wiederherstellung (Rollback): Bot stoppen, gewünschte Sicherung nach
 * data/db.json kopieren, Bot starten (siehe MIGRATION.md).
 */

const fs = require('fs');
const path = require('path');

require('dotenv').config();
const dataDir = path.resolve(process.env.DATA_DIR || path.join(__dirname, '..', 'data'));
const source = path.join(dataDir, 'db.json');
const backupDir = path.join(dataDir, 'backups');

if (!fs.existsSync(source)) {
    console.error(`Keine Datenbank gefunden: ${source}`);
    process.exit(1);
}

fs.mkdirSync(backupDir, { recursive: true });
const target = path.join(backupDir, `manual-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
fs.copyFileSync(source, target);

if (process.argv.includes('--verify')) {
    JSON.parse(fs.readFileSync(target, 'utf8'));
}
console.log(`Backup erstellt: ${target}`);
