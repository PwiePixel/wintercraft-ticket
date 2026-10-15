const fs = require('fs');
const path = require('path');
const DATA_DIR = path.join(__dirname, '..', 'data');
const DB_FILE = path.join(DATA_DIR, 'db.json');
const OLD_SETTINGS_FILE = path.join(DATA_DIR, 'settings.json');
const OLD_WARNINGS_FILE = path.join(DATA_DIR, 'warnings.json');

if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
}

function emptyDb() {
    return {
        settings: {}, warnings: {}, tickets: {}, panels: {}, tempvoices: {},
        transcriptMeta: {}, ticketHistory: [], modActions: [], departments: {},
        lookupHistory: [],
        botStatus: null,
        ticketCounters: {},
        ticketUserCounters: {},
    };
}

const MAX_HISTORY_ENTRIES = 2000;
function loadDb() {
    try {
        if (fs.existsSync(DB_FILE)) {
            const raw = fs.readFileSync(DB_FILE, 'utf8').trim();
            if (raw) return { ...emptyDb(), ...JSON.parse(raw) };
        }
    } catch (error) {
        console.error('db.json konnte nicht gelesen werden, starte mit leerer DB:', error.message);
    }
    return emptyDb();
}

let db = loadDb();
let saveInFlight = false;
let saveQueued = false;
let flushWaiters = [];

function save() {
    saveQueued = true;
    if (!saveInFlight) {
        saveInFlight = true;
        setImmediate(runSave);
    }
}

function runSave() {
    saveQueued = false;

    const tmp = `${DB_FILE}.tmp`;
    const payload = JSON.stringify(db);

    fs.writeFile(tmp, payload, 'utf8', (writeError) => {
        if (writeError) {
            console.error('Konnte db.json nicht speichern:', writeError.message);
            saveInFlight = false;
            if (saveQueued) { saveInFlight = true; setImmediate(runSave); }
            else settleFlushWaiters();
            return;
        }

        fs.rename(tmp, DB_FILE, (renameError) => {
            if (renameError) console.error('Konnte db.json nicht speichern:', renameError.message);
            saveInFlight = false;
            if (saveQueued) { saveInFlight = true; setImmediate(runSave); }
            else settleFlushWaiters();
        });
    });
}

function settleFlushWaiters() {
    const waiters = flushWaiters;
    flushWaiters = [];
    for (const resolve of waiters) resolve();
}

function waitForPendingSave() {
    if (!saveInFlight && !saveQueued) return Promise.resolve();
    return new Promise((resolve) => flushWaiters.push(resolve));
}

function migrateOldFiles() {
    let changed = false;

    if (fs.existsSync(OLD_SETTINGS_FILE) && Object.keys(db.settings).length === 0) {
        try {
            db.settings = JSON.parse(fs.readFileSync(OLD_SETTINGS_FILE, 'utf8').trim() || '{}');
            changed = true;
            console.log('settings.json wurde nach db.json migriert.');
        } catch (e) { }
    }

    if (fs.existsSync(OLD_WARNINGS_FILE) && Object.keys(db.warnings).length === 0) {
        try {
            db.warnings = JSON.parse(fs.readFileSync(OLD_WARNINGS_FILE, 'utf8').trim() || '{}');
            changed = true;
            console.log('warnings.json wurde nach db.json migriert.');
        } catch (e) { }
    }

    if (changed) save();
}
migrateOldFiles();

if (!fs.existsSync(DB_FILE)) save();

const DEFAULT_SETTINGS = {
    ticketStaffRoleId: null,     
    ticketLogChannelId: null,   
    ticketCategoryId: null,     
    modLogChannelId: null,      
    embedColor: null,  
    tempvoiceChannelId: null, 
    lookupFullAccessRoleIds: [],
    autoArchiveHours: 48,
};

const DEFAULT_EMBED_COLOR = 0x3498db;

function getSettings(guildId) {
    return { ...DEFAULT_SETTINGS, ...(db.settings[guildId] || {}) };
}

function updateSettings(guildId, patch) {
    db.settings[guildId] = { ...DEFAULT_SETTINGS, ...(db.settings[guildId] || {}), ...patch };
    save();
    return db.settings[guildId];
}

function getEmbedColor(guildId) {
    const s = getSettings(guildId);
    return typeof s.embedColor === 'number' ? s.embedColor : DEFAULT_EMBED_COLOR;
}

function getWarnings(guildId, userId) {
    return (db.warnings[guildId] && db.warnings[guildId][userId]) || [];
}

function addWarning(guildId, userId, warning) {
    if (!db.warnings[guildId]) db.warnings[guildId] = {};
    if (!db.warnings[guildId][userId]) db.warnings[guildId][userId] = [];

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
    const perUser = db.warnings[guildId] || {};
    return Object.values(perUser).reduce((sum, list) => sum + list.length, 0);
}

function removeWarnings(guildId, userId, warnId = null) {
    if (!db.warnings[guildId] || !db.warnings[guildId][userId]) {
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

function savePanel(panelId, data) {
    db.panels[panelId] = data;
    save();
}

function getPanel(panelId) {
    return db.panels[panelId] || null;
}

function saveTicket(channelId, data) {
    db.tickets[channelId] = data;
    save();
}

function getTicket(channelId) {
    return db.tickets[channelId] || null;
}

function deleteTicket(channelId) {
    if (db.tickets[channelId]) {
        delete db.tickets[channelId];
        save();
    }
}

function getTicketsByGuild(guildId) {
    return Object.values(db.tickets).filter(t => t.guildId === guildId);
}

function getAllTicketsFlat() {
    return Object.entries(db.tickets).map(([channelId, t]) => ({ channelId, ...t }));
}

function nextTicketNumber(guildId, categoryId) {
    if (!db.ticketCounters[guildId]) db.ticketCounters[guildId] = {};
    const next = (db.ticketCounters[guildId][categoryId] || 0) + 1;
    db.ticketCounters[guildId][categoryId] = next;
    save();
    return next;
}

function nextUserTicketCount(guildId, categoryId, userId) {
    if (!db.ticketUserCounters[guildId]) db.ticketUserCounters[guildId] = {};
    if (!db.ticketUserCounters[guildId][categoryId]) db.ticketUserCounters[guildId][categoryId] = {};
    const next = (db.ticketUserCounters[guildId][categoryId][userId] || 0) + 1;
    db.ticketUserCounters[guildId][categoryId][userId] = next;
    save();
    return next;
}

function saveTempVoice(channelId, data) {
    db.tempvoices[channelId] = data;
    save();
}

function getTempVoice(channelId) {
    return db.tempvoices[channelId] || null;
}

function deleteTempVoice(channelId) {
    if (db.tempvoices[channelId]) {
        delete db.tempvoices[channelId];
        save();
    }
}

function getTempVoicesByGuild(guildId) {
    return Object.values(db.tempvoices).filter(t => t.guildId === guildId);
}

function getPanelsByGuild(guildId) {
    return Object.entries(db.panels)
        .filter(([, p]) => p.guildId === guildId)
        .map(([id, p]) => ({ id, ...p }));
}

function saveDepartment(id, data) {
    db.departments[id] = data;
    save();
}

function getDepartment(id) {
    return db.departments[id] || null;
}

function getDepartmentsByGuild(guildId) {
    return Object.entries(db.departments)
        .filter(([, d]) => d.guildId === guildId)
        .map(([id, d]) => ({ id, ...d }));
}

function deleteDepartment(id) {
    if (db.departments[id]) {
        delete db.departments[id];
        save();
    }
}

function saveTranscriptMeta(id, data) {
    db.transcriptMeta[id] = data;
    save();
}

function getTranscriptMeta(id) {
    return db.transcriptMeta[id] || null;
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

module.exports = {
    getSettings,
    updateSettings,
    getEmbedColor,
    DEFAULT_EMBED_COLOR,
    getWarnings,
    addWarning,
    removeWarnings,
    countWarnings,
    savePanel,
    getPanel,
    getPanelsByGuild,
    saveTicket,
    getTicket,
    deleteTicket,
    getTicketsByGuild,
    getAllTicketsFlat,
    nextTicketNumber,
    nextUserTicketCount,
    saveTempVoice,
    getTempVoice,
    deleteTempVoice,
    getTempVoicesByGuild,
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
    waitForPendingSave,
};
