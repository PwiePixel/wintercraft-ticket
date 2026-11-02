'use strict';

/**
 * Persistenz-Schicht (JSON-Datei-Datenbank data/db.json).
 *
 * Eigenschaften:
 *  - Alle Mutationen passieren synchron im Speicher → innerhalb des
 *    (einzigen) Bot-Prozesses atomar. Check-and-Set-Operationen ohne
 *    dazwischenliegendes await sind dadurch race-frei.
 *  - Persistenz: gebündeltes, atomares Schreiben (tmp-Datei → fsync → rename
 *    → fsync des Verzeichnisses). Ein Absturz hinterlässt nie eine halbe Datei.
 *  - flush(): wartet, bis der aktuelle Stand sicher auf der Platte liegt
 *    (Write-Ahead für kritische Schritte wie die Ticket-Erstellung). Schlägt
 *    das Schreiben fehl (Platte voll, I/O-Fehler …), wird mit Backoff erneut
 *    versucht; flush() liefert nach Ablauf des Zeitlimits einen Fehler.
 *  - Backups: rollierendes db.json.bak (stündlich) + tägliche Snapshots in
 *    data/backups (14 Tage). Eine beschädigte db.json wird NIE überschrieben,
 *    sondern beiseite gelegt und – falls vorhanden – aus dem Backup geladen.
 *  - Schema-Version + Migrationen (mit Backup vor jeder Migration).
 */

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { getConfig } = require('../core/config');
const { moduleLogger } = require('../core/logger');
const { registry } = require('../core/metrics');
const { StoreUnavailableError } = require('../core/errors');

const log = moduleLogger('store');

const DATA_DIR = getConfig().dataDir;
const DB_FILE = path.join(DATA_DIR, 'db.json');
const BACKUP_FILE = `${DB_FILE}.bak`;
const BACKUP_DIR = path.join(DATA_DIR, 'backups');
const OLD_SETTINGS_FILE = path.join(DATA_DIR, 'settings.json');
const OLD_WARNINGS_FILE = path.join(DATA_DIR, 'warnings.json');

const SCHEMA_VERSION = 2;
const MAX_HISTORY_ENTRIES = 2000;
const ROLLING_BACKUP_INTERVAL_MS = 60 * 60 * 1000;
const DAILY_BACKUP_RETENTION = 14;
const CREATION_RETENTION_MS = 24 * 60 * 60 * 1000;
const STATS_RETENTION_DAYS = 90;

const metricWrites = registry.counter('store_writes_total', 'Erfolgreiche Schreibvorgänge der Datenbank');
const metricWriteFailures = registry.counter('store_write_failures_total', 'Fehlgeschlagene Schreibvorgänge der Datenbank');
const metricWriteBytes = registry.counter('store_written_bytes_total', 'Geschriebene Bytes der Datenbank');
const metricWriteDuration = registry.histogram('store_write_duration_ms', 'Dauer eines atomaren Schreibvorgangs in ms', [1, 5, 10, 25, 50, 100, 250, 500, 1000, 5000]);
const metricMutations = registry.counter('store_mutations_total', 'Anzahl der Mutationen (save()-Aufrufe)');
const metricPending = registry.gauge('store_pending_mutations', 'Noch nicht persistierte Mutationen');
const metricHealthy = registry.gauge('store_healthy', '1 = letzter Schreibvorgang erfolgreich, 0 = Schreibfehler');

function ensureDirs() {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.mkdirSync(BACKUP_DIR, { recursive: true });
}
ensureDirs();

function emptyDb() {
    return {
        meta: { schemaVersion: SCHEMA_VERSION, createdAt: Date.now() },
        settings: {}, warnings: {}, tickets: {}, panels: {}, tempvoices: {},
        transcriptMeta: {}, ticketHistory: [], modActions: [], departments: {},
        lookupHistory: [],
        botStatus: null,
        ticketCounters: {},
        ticketUserCounters: {},
        // Ab Schema-Version 2:
        ticketCreations: {},
        jobs: {},
        commandSync: {},
        stats: { daily: {} },
    };
}

function timestamp() {
    return new Date().toISOString().replace(/[:.]/g, '-');
}

function isoDay(ms = Date.now()) {
    return new Date(ms).toISOString().slice(0, 10);
}

function readJsonFile(file) {
    const raw = fs.readFileSync(file, 'utf8').trim();
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('Inhalt ist kein JSON-Objekt');
    }
    return parsed;
}

function latestDailyBackup() {
    try {
        return fs.readdirSync(BACKUP_DIR)
            .filter(name => /^db-\d{4}-\d{2}-\d{2}\.json$/.test(name))
            .sort()
            .reverse()
            .map(name => path.join(BACKUP_DIR, name));
    } catch {
        return [];
    }
}

let loadInfo = { source: 'new', recovered: false };

/** Neuestes lesbares Backup (rollierendes .bak, dann tägliche Snapshots). */
function readNewestBackup() {
    for (const candidate of [BACKUP_FILE, ...latestDailyBackup()]) {
        if (!fs.existsSync(candidate)) continue;
        try {
            const data = readJsonFile(candidate);
            if (data) return { data, file: candidate };
        } catch (backupError) {
            log.error('Backup ist nicht lesbar', { backup: candidate, err: backupError });
        }
    }
    return null;
}

function loadDb() {
    if (!fs.existsSync(DB_FILE)) {
        // Fehlt db.json, obwohl Backups existieren, ist das kein Neustart "auf der grünen Wiese":
        // Wiederherstellen, statt mit einer leeren Datenbank die Backups zu überschreiben.
        const backup = readNewestBackup();
        if (backup) {
            log.warn('db.json fehlt – Datenbank aus dem neuesten Backup wiederhergestellt. Für einen bewussten Neuanfang auch db.json.bak und data/backups entfernen.', { backup: backup.file });
            loadInfo = { source: backup.file, recovered: true, reason: 'missing' };
            return backup.data;
        }
        loadInfo = { source: 'new', recovered: false };
        return null;
    }
    try {
        const data = readJsonFile(DB_FILE);
        if (!data) {
            const backup = readNewestBackup();
            if (backup) {
                log.warn('db.json ist leer – Datenbank aus dem neuesten Backup wiederhergestellt', { backup: backup.file });
                loadInfo = { source: backup.file, recovered: true, reason: 'empty' };
                return backup.data;
            }
            loadInfo = { source: 'empty', recovered: false };
            return null;
        }
        loadInfo = { source: 'primary', recovered: false };
        return data;
    } catch (error) {
        const corruptName = `${DB_FILE}.corrupt-${timestamp()}`;
        try {
            fs.renameSync(DB_FILE, corruptName);
        } catch (renameError) {
            log.error('Beschädigte db.json konnte nicht umbenannt werden', { err: renameError });
        }
        log.error('db.json ist beschädigt – Datei wurde gesichert, versuche Wiederherstellung aus Backup', { err: error, preservedAs: corruptName });

        const backup = readNewestBackup();
        if (backup) {
            log.warn('Datenbank aus Backup wiederhergestellt', { backup: backup.file });
            loadInfo = { source: backup.file, recovered: true, reason: 'corrupt' };
            return backup.data;
        }

        log.error('Kein lesbares Backup gefunden – starte mit leerer Datenbank. Die beschädigte Datei bleibt zur manuellen Rettung erhalten.', { preservedAs: corruptName });
        loadInfo = { source: 'none', recovered: false, corruptFile: corruptName };
        return null;
    }
}

function migrate(data, from) {
    if (from >= SCHEMA_VERSION) return false;
    if (fs.existsSync(DB_FILE)) {
        const backupName = path.join(BACKUP_DIR, `db-pre-v${SCHEMA_VERSION}-${timestamp()}.json`);
        fs.copyFileSync(DB_FILE, backupName);
        log.info('Backup vor Schema-Migration erstellt', { backup: backupName, from, to: SCHEMA_VERSION });
    }
    // v1 → v2: neue Collections (ticketCreations, jobs, commandSync, stats) werden über
    // emptyDb() ergänzt; bestehende Daten bleiben unverändert.
    data.meta = { ...(data.meta || {}), schemaVersion: SCHEMA_VERSION, migratedAt: Date.now(), migratedFrom: from };
    return true;
}

const loaded = loadDb();
// Schema-Version VOR dem Zusammenführen mit den Defaults bestimmen (Altbestand ohne meta = v1).
const loadedSchemaVersion = loaded ? (Number(loaded.meta?.schemaVersion) || 1) : SCHEMA_VERSION;
let db = loaded ? { ...emptyDb(), ...loaded } : emptyDb();
if (!db.stats || typeof db.stats !== 'object') db.stats = { daily: {} };
if (!db.stats.daily) db.stats.daily = {};
for (const key of ['ticketCreations', 'jobs', 'commandSync']) {
    if (!db[key] || typeof db[key] !== 'object' || Array.isArray(db[key])) db[key] = {};
}
const migrated = loaded ? migrate(db, loadedSchemaVersion) : false;

// ---------------------------------------------------------------------------
// Persistenz
// ---------------------------------------------------------------------------

// Bündelung: mehrere Änderungen innerhalb weniger Millisekunden → ein Schreibvorgang.
// flush() (kritische Schritte) umgeht die Verzögerung und schreibt sofort.
const WRITE_DEBOUNCE_MS = (() => {
    const parsed = Number.parseInt(process.env.DB_WRITE_DEBOUNCE_MS, 10);
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : 25;
})();

let mutationSeq = 0;
let persistedSeq = 0;
let writing = false;
let scheduleTimer = null;
let scheduleDue = Infinity;
let retryDelayMs = 0;
let lastWriteError = null;
let lastWriteAt = null;
let consecutiveFailures = 0;
let lastRollingBackupAt = (() => {
    try { return fs.statSync(BACKUP_FILE).mtimeMs; } catch { return 0; }
})();
let lastDailyBackupDay = (() => {
    const latest = latestDailyBackup()[0];
    return latest ? path.basename(latest).slice(3, 13) : null;
})();
let waiters = [];
let writeFaultInjector = null;

async function syncDirectory(dir) {
    let handle;
    try {
        handle = await fsp.open(dir, 'r');
        await handle.sync();
    } catch {
        // Nicht auf allen Plattformen möglich (z. B. Windows) – unkritisch.
    } finally {
        await handle?.close().catch(() => {});
    }
}

async function writeAtomic(payload) {
    if (writeFaultInjector) await writeFaultInjector();
    const tmp = `${DB_FILE}.tmp`;
    const handle = await fsp.open(tmp, 'w');
    try {
        await handle.writeFile(payload, 'utf8');
        await handle.sync();
    } finally {
        await handle.close();
    }
    await fsp.rename(tmp, DB_FILE);
    await syncDirectory(DATA_DIR);
}

async function maybeBackup() {
    const now = Date.now();
    if (now - lastRollingBackupAt >= ROLLING_BACKUP_INTERVAL_MS) {
        await fsp.copyFile(DB_FILE, BACKUP_FILE);
        lastRollingBackupAt = now;
    }
    const day = isoDay(now);
    if (day !== lastDailyBackupDay) {
        await fsp.copyFile(DB_FILE, path.join(BACKUP_DIR, `db-${day}.json`));
        lastDailyBackupDay = day;
        const dailies = latestDailyBackup();
        for (const old of dailies.slice(DAILY_BACKUP_RETENTION)) {
            await fsp.unlink(old).catch(() => {});
        }
    }
}

function settleWaiters() {
    const remaining = [];
    for (const waiter of waiters) {
        if (persistedSeq >= waiter.seq) {
            clearTimeout(waiter.timer);
            waiter.resolve();
        } else {
            remaining.push(waiter);
        }
    }
    waiters = remaining;
}

function scheduleWrite(delayMs = 0) {
    if (writing) return; // runWrite plant nach Abschluss selbst nach.
    const due = Date.now() + delayMs;
    if (scheduleTimer && scheduleDue <= due) return; // bereits früher oder gleich eingeplant
    if (scheduleTimer) clearTimeout(scheduleTimer);
    scheduleDue = due;
    // Bewusst NICHT unref(): ungespeicherte Daten halten den Prozess am Leben,
    // bis der Schreibversuch gelingt (Shutdown beendet explizit per process.exit).
    scheduleTimer = setTimeout(() => {
        scheduleTimer = null;
        scheduleDue = Infinity;
        void runWrite();
    }, delayMs);
}

async function runWrite() {
    if (persistedSeq >= mutationSeq) {
        settleWaiters();
        return;
    }
    writing = true;
    const seq = mutationSeq;
    const started = Date.now();
    try {
        const payload = JSON.stringify(db);
        await writeAtomic(payload);
        persistedSeq = seq;
        lastWriteError = null;
        lastWriteAt = Date.now();
        retryDelayMs = 0;
        if (consecutiveFailures > 0) {
            log.info('Datenbank wieder beschreibbar', { afterFailures: consecutiveFailures });
        }
        consecutiveFailures = 0;
        metricWrites.inc();
        metricWriteBytes.inc(Buffer.byteLength(payload));
        metricWriteDuration.observe(Date.now() - started);
        metricHealthy.set(1);
        await maybeBackup().catch(error => log.warn('Backup der Datenbank fehlgeschlagen', { err: error }));
    } catch (error) {
        lastWriteError = error;
        consecutiveFailures++;
        metricWriteFailures.inc();
        metricHealthy.set(0);
        retryDelayMs = Math.min(retryDelayMs ? retryDelayMs * 2 : 200, 5000);
        if (consecutiveFailures === 1 || consecutiveFailures % 10 === 0) {
            log.error('db.json konnte nicht gespeichert werden – erneuter Versuch folgt', {
                err: error, attempt: consecutiveFailures, retryInMs: retryDelayMs,
            });
        }
    } finally {
        writing = false;
    }
    metricPending.set(Math.max(0, mutationSeq - persistedSeq));
    settleWaiters();
    if (persistedSeq < mutationSeq) {
        scheduleWrite(lastWriteError ? retryDelayMs : (waiters.length ? 0 : WRITE_DEBOUNCE_MS));
    }
}

/** Markiert die Datenbank als geändert; der Schreibvorgang wird gebündelt. */
function save() {
    mutationSeq++;
    metricMutations.inc();
    metricPending.set(mutationSeq - persistedSeq);
    scheduleWrite(WRITE_DEBOUNCE_MS);
}

/**
 * Wartet, bis alle bisherigen Änderungen sicher persistiert sind.
 * @throws {StoreUnavailableError} wenn das innerhalb von timeoutMs nicht gelingt.
 */
function flush({ timeoutMs = 3000 } = {}) {
    const target = mutationSeq;
    if (persistedSeq >= target) return Promise.resolve();
    return new Promise((resolve, reject) => {
        const waiter = { seq: target, resolve, reject };
        waiter.timer = setTimeout(() => {
            waiters = waiters.filter(w => w !== waiter);
            reject(new StoreUnavailableError(
                `Datenbank konnte nicht innerhalb von ${timeoutMs} ms gespeichert werden`,
                lastWriteError || undefined,
            ));
        }, timeoutMs);
        waiters.push(waiter);
        scheduleWrite();
    });
}

/** Bestehende API (Shutdown): wartet auf ausstehende Schreibvorgänge, ohne zu werfen. */
function waitForPendingSave(timeoutMs = 5000) {
    return flush({ timeoutMs }).catch(error => {
        log.error('Ausstehende Änderungen konnten beim Warten nicht gespeichert werden', { err: error });
    });
}

function getStoreHealth() {
    return {
        healthy: !lastWriteError,
        lastWriteAt,
        lastWriteError: lastWriteError ? lastWriteError.message : null,
        consecutiveFailures,
        pendingMutations: Math.max(0, mutationSeq - persistedSeq),
        schemaVersion: db.meta?.schemaVersion || 1,
        loadedFrom: loadInfo.source,
        recoveredFromBackup: loadInfo.recovered,
        file: DB_FILE,
    };
}

/** Nur für Tests: simuliert Schreibfehler (Szenario "Datenbank kurzzeitig nicht erreichbar"). */
function _setWriteFaultInjector(fn) {
    writeFaultInjector = fn;
}

// ---------------------------------------------------------------------------
// Startup-Migrationen
// ---------------------------------------------------------------------------

function migrateOldFiles() {
    let changed = false;

    if (fs.existsSync(OLD_SETTINGS_FILE) && Object.keys(db.settings).length === 0) {
        try {
            db.settings = JSON.parse(fs.readFileSync(OLD_SETTINGS_FILE, 'utf8').trim() || '{}');
            changed = true;
            log.info('settings.json wurde nach db.json migriert.');
        } catch (error) {
            log.warn('settings.json konnte nicht migriert werden', { err: error });
        }
    }

    if (fs.existsSync(OLD_WARNINGS_FILE) && Object.keys(db.warnings).length === 0) {
        try {
            db.warnings = JSON.parse(fs.readFileSync(OLD_WARNINGS_FILE, 'utf8').trim() || '{}');
            changed = true;
            log.info('warnings.json wurde nach db.json migriert.');
        } catch (error) {
            log.warn('warnings.json konnte nicht migriert werden', { err: error });
        }
    }

    if (changed) save();
}
migrateOldFiles();

if (migrated) {
    log.info('Datenbank-Schema aktualisiert', { schemaVersion: SCHEMA_VERSION });
    save();
}
// Aus einem Backup wiederhergestellte Daten sofort wieder als gültige db.json sichern.
if (loadInfo.recovered || !fs.existsSync(DB_FILE)) save();

const has = (obj, key) => obj != null && typeof key === 'string' && Object.prototype.hasOwnProperty.call(obj, key);

// ---------------------------------------------------------------------------
// Einstellungen
// ---------------------------------------------------------------------------

const DEFAULT_SETTINGS = {
    // Alt: einzelne "Fallback-Team-Rolle". Bleibt als Spiegel der ersten Standard-Team-Rolle erhalten
    // (Rückweg auf ältere Versionen), maßgeblich ist ticketStaffRoleIds.
    ticketStaffRoleId: null,
    // Standard-Team-Rollen: Zugriff auf alle Tickets aller Kategorien (Bearbeiten, Verschieben, Schließen, Archivieren).
    ticketStaffRoleIds: [],
    ticketLogChannelId: null,
    ticketCategoryId: null,
    modLogChannelId: null,
    embedColor: null,
    tempvoiceChannelId: null,
    lookupFullAccessRoleIds: [],
    autoArchiveHours: 48,
    // Neu: maximale Anzahl gleichzeitig offener Tickets pro Nutzer und Kategorie (0 = unbegrenzt).
    openTicketLimitPerCategory: 1,
    // Neu: vom Bot angelegte Überlauf-Kategorien (Discord erlaubt max. 50 Kanäle pro Kategorie).
    ticketOverflowCategoryIds: [],
};

const DEFAULT_EMBED_COLOR = 0x3498db;

/** Höchstzahl der Standard-Team-Rollen (Discord-Auswahlmenüs erlauben bis zu 25). */
const MAX_STAFF_ROLES = 10;
const SNOWFLAKE = /^\d{17,20}$/;

function uniqueRoleIds(ids) {
    return [...new Set((Array.isArray(ids) ? ids : []).filter(id => typeof id === 'string' && SNOWFLAKE.test(id)))];
}

/**
 * Übernimmt die frühere Einzelrolle (ticketStaffRoleId) verlustfrei in die Liste der
 * Standard-Team-Rollen, solange die Liste noch nie gespeichert wurde. Eine bewusst
 * geleerte Liste bleibt leer.
 */
function withStaffRoleList(stored) {
    if (!stored || has(stored, 'ticketStaffRoleIds')) return stored;
    return { ...stored, ticketStaffRoleIds: stored.ticketStaffRoleId ? [stored.ticketStaffRoleId] : [] };
}

function getSettings(guildId) {
    const stored = has(db.settings, guildId) ? withStaffRoleList(db.settings[guildId]) : {};
    const settings = { ...DEFAULT_SETTINGS, ...stored };
    settings.ticketStaffRoleIds = uniqueRoleIds(settings.ticketStaffRoleIds);
    return settings;
}

function updateSettings(guildId, patch) {
    const current = has(db.settings, guildId) ? withStaffRoleList(db.settings[guildId]) : {};
    const next = { ...DEFAULT_SETTINGS, ...current, ...patch };
    if (has(patch, 'ticketStaffRoleIds')) {
        next.ticketStaffRoleIds = uniqueRoleIds(patch.ticketStaffRoleIds).slice(0, MAX_STAFF_ROLES);
    } else if (has(patch, 'ticketStaffRoleId')) {
        // Altes Einzelfeld (z. B. "Zurücksetzen"): wirkt auf die ganze Liste.
        next.ticketStaffRoleIds = patch.ticketStaffRoleId ? [patch.ticketStaffRoleId] : [];
    }
    next.ticketStaffRoleIds = uniqueRoleIds(next.ticketStaffRoleIds);
    next.ticketStaffRoleId = next.ticketStaffRoleIds[0] || null;
    db.settings[guildId] = next;
    save();
    return next;
}

function getEmbedColor(guildId) {
    const s = getSettings(guildId);
    return typeof s.embedColor === 'number' ? s.embedColor : DEFAULT_EMBED_COLOR;
}

// ---------------------------------------------------------------------------
// Verwarnungen
// ---------------------------------------------------------------------------

function getWarnings(guildId, userId) {
    return (has(db.warnings, guildId) && has(db.warnings[guildId], userId) && db.warnings[guildId][userId]) || [];
}

function addWarning(guildId, userId, warning) {
    if (!has(db.warnings, guildId)) db.warnings[guildId] = {};
    if (!has(db.warnings[guildId], userId)) db.warnings[guildId][userId] = [];

    const entry = {
        id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
        reason: warning.reason,
        moderatorId: warning.moderatorId,
        timestamp: Date.now(),
    };
    db.warnings[guildId][userId].push(entry);
    save();
    return { entry, total: db.warnings[guildId][userId].length };
}

function countWarnings(guildId) {
    const perUser = has(db.warnings, guildId) ? db.warnings[guildId] : {};
    return Object.values(perUser).reduce((sum, list) => sum + list.length, 0);
}

function removeWarnings(guildId, userId, warnId = null) {
    if (!has(db.warnings, guildId) || !has(db.warnings[guildId], userId)) {
        return { removed: 0, remaining: 0 };
    }

    const before = db.warnings[guildId][userId].length;
    if (warnId) {
        db.warnings[guildId][userId] = db.warnings[guildId][userId].filter(w => w.id !== warnId);
    } else {
        db.warnings[guildId][userId] = [];
    }

    const remaining = db.warnings[guildId][userId].length;
    save();
    return { removed: before - remaining, remaining };
}

// ---------------------------------------------------------------------------
// Panels
// ---------------------------------------------------------------------------

function savePanel(panelId, data) {
    db.panels[panelId] = data;
    save();
}

/**
 * Gelöschte Panels, die wegen noch laufender Tickets aufbewahrt werden (deletedAt),
 * liefern getPanel/getPanelsByGuild nur mit { includeDeleted: true }.
 */
function getPanel(panelId, { includeDeleted = false } = {}) {
    if (!has(db.panels, panelId)) return null;
    const panel = db.panels[panelId];
    return panel.deletedAt && !includeDeleted ? null : panel;
}

function getPanelsByGuild(guildId, { includeDeleted = false } = {}) {
    return Object.entries(db.panels)
        .filter(([, p]) => p.guildId === guildId && (includeDeleted || !p.deletedAt))
        .map(([id, p]) => ({ id, ...p }));
}

/** Tickets aus diesem Panel, die noch nicht archiviert sind. */
function countPanelTickets(panelId) {
    return Object.values(db.tickets).filter(t => t.panelId === panelId).length;
}

/**
 * Löscht ein Panel. Laufen noch Tickets aus diesem Panel, bleibt es als gelöscht markiert
 * gespeichert (die zuständigen Team-Rollen behalten so ihre Rechte in diesen Tickets) und
 * wird mit dem letzten dieser Tickets endgültig entfernt.
 *
 * @returns {{ deleted: boolean, ticketsLeft: number }}
 */
function deletePanel(panelId) {
    if (!has(db.panels, panelId)) return { deleted: false, ticketsLeft: 0 };
    const ticketsLeft = countPanelTickets(panelId);
    if (ticketsLeft === 0) {
        delete db.panels[panelId];
    } else {
        db.panels[panelId] = { ...db.panels[panelId], deletedAt: db.panels[panelId].deletedAt || Date.now() };
    }
    save();
    return { deleted: true, ticketsLeft };
}

/** Entfernt ein gelöschtes Panel endgültig, sobald kein Ticket mehr darauf verweist. */
function purgeDeletedPanel(panelId) {
    if (!panelId || !has(db.panels, panelId) || !db.panels[panelId].deletedAt) return;
    if (countPanelTickets(panelId) === 0) delete db.panels[panelId];
}

// ---------------------------------------------------------------------------
// Tickets
// ---------------------------------------------------------------------------

function saveTicket(channelId, data) {
    const previousPanelId = has(db.tickets, channelId) ? db.tickets[channelId].panelId : null;
    db.tickets[channelId] = data;
    if (previousPanelId !== data?.panelId) purgeDeletedPanel(previousPanelId);
    save();
}

/** Teil-Update eines Tickets (atomar im Speicher). */
function updateTicket(channelId, patch) {
    if (!has(db.tickets, channelId)) return null;
    const previousPanelId = db.tickets[channelId].panelId;
    db.tickets[channelId] = { ...db.tickets[channelId], ...patch };
    if (previousPanelId !== db.tickets[channelId].panelId) purgeDeletedPanel(previousPanelId);
    save();
    return db.tickets[channelId];
}

function getTicket(channelId) {
    return has(db.tickets, channelId) ? db.tickets[channelId] : null;
}

function deleteTicket(channelId) {
    if (has(db.tickets, channelId)) {
        const { panelId } = db.tickets[channelId];
        delete db.tickets[channelId];
        purgeDeletedPanel(panelId);
        save();
    }
}

function getTicketsByGuild(guildId) {
    return Object.values(db.tickets).filter(t => t.guildId === guildId);
}

function getAllTicketsFlat() {
    return Object.entries(db.tickets).map(([channelId, t]) => ({ channelId, ...t }));
}

/** Offene (nicht weich geschlossene/archivierte) Tickets eines Nutzers in einer Kategorie. */
function findOpenTicketsByUser(guildId, userId, categoryId) {
    return getAllTicketsFlat().filter(t =>
        t.guildId === guildId
        && t.openerId === userId
        && (categoryId === undefined || t.categoryId === categoryId)
        && (t.status === 'open' || t.status === undefined),
    );
}

function nextTicketNumber(guildId, categoryId) {
    if (!has(db.ticketCounters, guildId)) db.ticketCounters[guildId] = {};
    const next = (db.ticketCounters[guildId][categoryId] || 0) + 1;
    db.ticketCounters[guildId][categoryId] = next;
    save();
    return next;
}

function nextUserTicketCount(guildId, categoryId, userId) {
    if (!has(db.ticketUserCounters, guildId)) db.ticketUserCounters[guildId] = {};
    if (!has(db.ticketUserCounters[guildId], categoryId)) db.ticketUserCounters[guildId][categoryId] = {};
    const next = (db.ticketUserCounters[guildId][categoryId][userId] || 0) + 1;
    db.ticketUserCounters[guildId][categoryId][userId] = next;
    save();
    return next;
}

/**
 * Kompensation: gibt reservierte Zähler wieder frei, sofern seitdem keine
 * weitere Reservierung erfolgt ist (sonst bleibt eine Lücke – nie eine Doppelvergabe).
 */
function rollbackTicketCounters(guildId, categoryId, userId, ticketNumber, userTicketCount) {
    let changed = false;
    if (has(db.ticketCounters, guildId) && db.ticketCounters[guildId][categoryId] === ticketNumber) {
        db.ticketCounters[guildId][categoryId] = ticketNumber - 1;
        changed = true;
    }
    const perUser = has(db.ticketUserCounters, guildId) && has(db.ticketUserCounters[guildId], categoryId)
        ? db.ticketUserCounters[guildId][categoryId]
        : null;
    if (perUser && perUser[userId] === userTicketCount) {
        perUser[userId] = userTicketCount - 1;
        changed = true;
    }
    if (changed) save();
    return changed;
}

// ---------------------------------------------------------------------------
// Ticket-Erstellungen (Write-Ahead-Datensätze für idempotente Erstellung)
// ---------------------------------------------------------------------------

function createTicketCreation(record) {
    db.ticketCreations[record.id] = { ...record, createdAt: record.createdAt || Date.now(), updatedAt: Date.now() };
    save();
    return db.ticketCreations[record.id];
}

function getTicketCreation(id) {
    return has(db.ticketCreations, id) ? db.ticketCreations[id] : null;
}

function updateTicketCreation(id, patch) {
    if (!has(db.ticketCreations, id)) return null;
    db.ticketCreations[id] = { ...db.ticketCreations[id], ...patch, updatedAt: Date.now() };
    save();
    return db.ticketCreations[id];
}

function deleteTicketCreation(id) {
    if (has(db.ticketCreations, id)) {
        delete db.ticketCreations[id];
        save();
    }
}

function findCreationByInteraction(interactionId) {
    return Object.values(db.ticketCreations).find(c => c.interactionId === interactionId) || null;
}

/** Laufende (noch nicht abgeschlossene) Erstellung eines Nutzers in einer Kategorie. */
function findActiveCreation(guildId, userId, categoryId) {
    return Object.values(db.ticketCreations).find(c =>
        c.guildId === guildId && c.userId === userId && c.categoryId === categoryId
        && (c.status === 'pending' || c.status === 'creating'),
    ) || null;
}

function listUnfinishedCreations() {
    return Object.values(db.ticketCreations).filter(c => c.status === 'pending' || c.status === 'creating');
}

function pruneTicketCreations(now = Date.now()) {
    let removed = 0;
    for (const [id, creation] of Object.entries(db.ticketCreations)) {
        const finished = creation.status === 'created' || creation.status === 'failed';
        if (finished && now - (creation.updatedAt || creation.createdAt || 0) > CREATION_RETENTION_MS) {
            delete db.ticketCreations[id];
            removed++;
        }
    }
    if (removed) save();
    return removed;
}

// ---------------------------------------------------------------------------
// Job-Speicher (lokale, persistente Queue)
// ---------------------------------------------------------------------------

const jobStore = {
    get(id) {
        return has(db.jobs, id) ? db.jobs[id] : null;
    },
    put(job) {
        db.jobs[job.id] = job;
        save();
        return job;
    },
    remove(id) {
        if (has(db.jobs, id)) {
            delete db.jobs[id];
            save();
        }
    },
    all() {
        return Object.values(db.jobs);
    },
    touch() {
        save();
    },
};

// ---------------------------------------------------------------------------
// TempVoice
// ---------------------------------------------------------------------------

function saveTempVoice(channelId, data) {
    db.tempvoices[channelId] = data;
    save();
}

function getTempVoice(channelId) {
    return has(db.tempvoices, channelId) ? db.tempvoices[channelId] : null;
}

function deleteTempVoice(channelId) {
    if (has(db.tempvoices, channelId)) {
        delete db.tempvoices[channelId];
        save();
    }
}

function getTempVoicesByGuild(guildId) {
    return Object.values(db.tempvoices).filter(t => t.guildId === guildId);
}

function getAllTempVoicesFlat() {
    return Object.entries(db.tempvoices).map(([channelId, t]) => ({ channelId, ...t }));
}

// ---------------------------------------------------------------------------
// Departments
// ---------------------------------------------------------------------------

function saveDepartment(id, data) {
    db.departments[id] = data;
    save();
}

function getDepartment(id) {
    return has(db.departments, id) ? db.departments[id] : null;
}

function getDepartmentsByGuild(guildId) {
    return Object.entries(db.departments)
        .filter(([, d]) => d.guildId === guildId)
        .map(([id, d]) => ({ id, ...d }));
}

function deleteDepartment(id) {
    if (has(db.departments, id)) {
        delete db.departments[id];
        save();
    }
}

// ---------------------------------------------------------------------------
// Transkripte & Historien
// ---------------------------------------------------------------------------

function saveTranscriptMeta(id, data) {
    db.transcriptMeta[id] = data;
    save();
}

function getTranscriptMeta(id) {
    return has(db.transcriptMeta, id) ? db.transcriptMeta[id] : null;
}

function addTicketHistory(entry) {
    db.ticketHistory.push(entry);
    if (db.ticketHistory.length > MAX_HISTORY_ENTRIES) {
        db.ticketHistory = db.ticketHistory.slice(-MAX_HISTORY_ENTRIES);
    }
    save();
}

function getTicketHistory(guildId, limit = Infinity) {
    return db.ticketHistory
        .filter(e => e.guildId === guildId)
        .sort((a, b) => b.closedAt - a.closedAt)
        .slice(0, limit);
}

function addModAction(entry) {
    db.modActions.push(entry);
    if (db.modActions.length > MAX_HISTORY_ENTRIES) {
        db.modActions = db.modActions.slice(-MAX_HISTORY_ENTRIES);
    }
    save();
}

function getModActions(guildId, limit = Infinity) {
    return db.modActions
        .filter(e => e.guildId === guildId)
        .sort((a, b) => b.timestamp - a.timestamp)
        .slice(0, limit);
}

function getBotStatus() {
    return db.botStatus || null;
}

function setBotStatus(status) {
    db.botStatus = status;
    save();
}

function addLookupHistory(entry) {
    db.lookupHistory.push(entry);
    if (db.lookupHistory.length > MAX_HISTORY_ENTRIES) {
        db.lookupHistory = db.lookupHistory.slice(-MAX_HISTORY_ENTRIES);
    }
    save();
}

function getLookupHistory(guildId, limit = Infinity) {
    return db.lookupHistory
        .filter(e => e.guildId === guildId)
        .sort((a, b) => b.timestamp - a.timestamp)
        .slice(0, limit);
}

// ---------------------------------------------------------------------------
// Command-Synchronisation & Statistiken
// ---------------------------------------------------------------------------

function getCommandSync(scope) {
    return has(db.commandSync, scope) ? db.commandSync[scope] : null;
}

function setCommandSync(scope, data) {
    db.commandSync[scope] = { ...data, syncedAt: Date.now() };
    save();
}

function incrementDailyStat(key, amount = 1, ms = Date.now()) {
    const day = isoDay(ms);
    if (!has(db.stats.daily, day)) db.stats.daily[day] = {};
    db.stats.daily[day][key] = (db.stats.daily[day][key] || 0) + amount;
    const days = Object.keys(db.stats.daily).sort();
    for (const old of days.slice(0, Math.max(0, days.length - STATS_RETENTION_DAYS))) {
        delete db.stats.daily[old];
    }
    save();
}

function getDailyStats(days = 7) {
    return Object.keys(db.stats.daily).sort().slice(-days).map(day => ({ day, ...db.stats.daily[day] }));
}

function getTodayStat(key) {
    const day = isoDay();
    return has(db.stats.daily, day) ? db.stats.daily[day][key] || 0 : 0;
}

module.exports = {
    DATA_DIR,
    DB_FILE,
    SCHEMA_VERSION,
    MAX_STAFF_ROLES,
    getSettings,
    updateSettings,
    getEmbedColor,
    DEFAULT_EMBED_COLOR,
    DEFAULT_SETTINGS,
    getWarnings,
    addWarning,
    removeWarnings,
    countWarnings,
    savePanel,
    getPanel,
    getPanelsByGuild,
    countPanelTickets,
    deletePanel,
    saveTicket,
    updateTicket,
    getTicket,
    deleteTicket,
    getTicketsByGuild,
    getAllTicketsFlat,
    findOpenTicketsByUser,
    nextTicketNumber,
    nextUserTicketCount,
    rollbackTicketCounters,
    createTicketCreation,
    getTicketCreation,
    updateTicketCreation,
    deleteTicketCreation,
    findCreationByInteraction,
    findActiveCreation,
    listUnfinishedCreations,
    pruneTicketCreations,
    jobStore,
    saveTempVoice,
    getTempVoice,
    deleteTempVoice,
    getTempVoicesByGuild,
    getAllTempVoicesFlat,
    saveTranscriptMeta,
    getTranscriptMeta,
    addTicketHistory,
    getTicketHistory,
    addModAction,
    getModActions,
    saveDepartment,
    getDepartment,
    getDepartmentsByGuild,
    deleteDepartment,
    addLookupHistory,
    getLookupHistory,
    getBotStatus,
    setBotStatus,
    getCommandSync,
    setCommandSync,
    incrementDailyStat,
    getDailyStats,
    getTodayStat,
    save,
    flush,
    waitForPendingSave,
    getStoreHealth,
    _setWriteFaultInjector,
};
