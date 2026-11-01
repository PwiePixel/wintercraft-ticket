'use strict';

/**
 * Lokales Budget für Kanal-Umbenennungen (Name/Topic).
 *
 * Discord behandelt Name- und Topic-Änderungen an Kanälen mit einem eigenen,
 * sehr engen Sub-Limit (in der Praxis 2 Änderungen pro 10 Minuten und Kanal;
 * @discordjs/rest führt dafür eine eigene "Sublimit"-Queue). Ohne Vorabprüfung
 * würde der Bot bei einer dritten Änderung bis zu 10 Minuten blockierend warten.
 *
 * Diese Klasse verhindert das vorausschauend: Aufrufer erfahren sofort, ab wann
 * die nächste Umbenennung möglich ist, und planen sie zeitversetzt ein.
 * Die Werte sind konfigurierbar (CHANNEL_RENAME_LIMIT / CHANNEL_RENAME_WINDOW_SECONDS);
 * maßgeblich bleiben immer die Rate-Limit-Header von Discord.
 */

const SAFETY_MS = 1500;

class RenameGuard {
    constructor({ limit = 2, windowMs = 10 * 60 * 1000 } = {}) {
        this.limit = limit;
        this.windowMs = windowMs;
        this.history = new Map();
    }

    prune(channelId, now) {
        const list = (this.history.get(channelId) || []).filter(ts => now - ts < this.windowMs);
        if (list.length) this.history.set(channelId, list);
        else this.history.delete(channelId);
        return list;
    }

    /** Millisekunden bis zur nächsten erlaubten Umbenennung (0 = sofort möglich). */
    waitMs(channelId, now = Date.now()) {
        const list = this.prune(channelId, now);
        if (list.length < this.limit) return 0;
        return Math.max(0, list[list.length - this.limit] + this.windowMs - now + SAFETY_MS);
    }

    record(channelId, now = Date.now()) {
        const list = this.prune(channelId, now);
        list.push(now);
        this.history.set(channelId, list);
    }

    forget(channelId) {
        this.history.delete(channelId);
    }
}

const renameGuard = new RenameGuard({
    limit: Number.parseInt(process.env.CHANNEL_RENAME_LIMIT, 10) || 2,
    windowMs: (Number.parseInt(process.env.CHANNEL_RENAME_WINDOW_SECONDS, 10) || 600) * 1000,
});

module.exports = { RenameGuard, renameGuard };
