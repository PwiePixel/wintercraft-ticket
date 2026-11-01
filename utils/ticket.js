'use strict';

/**
 * Ticket-Lebenszyklus: Schließen, Wiedereröffnen, Archivieren, Team-Thread,
 * automatische Archivierung.
 *
 * Neu gegenüber der ursprünglichen Version:
 *  - Zustandsübergänge laufen unter einer Sperre pro Ticket → Mehrfachklicks
 *    erzeugen keine doppelten Nachrichten/Threads.
 *  - Archivieren ist ein Job (Queue) mit einzeln quittierten Schritten:
 *    Transkript → Log-Post → Historie → Hinweis im Kanal → Kanal löschen.
 *    Nach einem Neustart wird genau an der Abbruchstelle fortgesetzt; das
 *    verzögerte Löschen ist persistiert (vorher: setTimeout, ging beim
 *    Neustart verloren).
 *  - Doppelte Archivierung (Button + Befehl + Auto-Sweep) wird über den
 *    Job-Schlüssel dedupliziert.
 */

const { EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle, ChannelType, OverwriteType } = require('discord.js');
const {
    getSettings, getTicket, updateTicket, deleteTicket, addTicketHistory, getAllTicketsFlat, incrementDailyStat,
} = require('./store');
const { generateTranscript, loadTranscript, transcriptFileBase } = require('./transcript');
const { getPriorityFromName, stripPriorityPrefix, PRIORITIES } = require('./priority');
const { OPENER_PERMS, STAFF_PERMS } = require('../tickets/permissions');
const { ticketLocks, busyMessage } = require('../tickets/locks');
const services = require('../core/services');
const { withTimeout, TimeoutError } = require('../core/async');
const { RetryableJobError, DeferJobError, isRateLimitError } = require('../core/errors');
const { renameGuard } = require('../rest/renameGuard');
const { moduleLogger } = require('../core/logger');
const { registry } = require('../core/metrics');

const log = moduleLogger('tickets');

const DELETE_DELAY_MS = Number.parseInt(process.env.TICKET_DELETE_DELAY_MS, 10) || 5000;
const SWEEP_INTERVAL_MS = 5 * 60 * 1000;
const JOB_ARCHIVE = 'ticket.archive';
const JOB_DELETE_CHANNEL = 'ticket.deleteChannel';
const JOB_RENAME = 'ticket.rename';
const JOB_SYNC_STAFF_ROLES = 'ticket.syncStaffRoles';

/** Rechte einer Team-Rolle im Ticket-Kanal (entspricht STAFF_PERMS bei der Erstellung). */
const STAFF_OVERWRITE = {
    ViewChannel: true, SendMessages: true, ReadMessageHistory: true, AttachFiles: true, EmbedLinks: true, ManageMessages: true,
};

const archived = registry.counter('tickets_archived_total', 'Archivierte Tickets nach Ergebnis (deleted, locked)');
const closed = registry.counter('tickets_closed_total', 'Weich geschlossene Tickets');
const reopened = registry.counter('tickets_reopened_total', 'Wiedereröffnete Tickets');

function resolvePriority(ticket, channel) {
    if (ticket?.priority && PRIORITIES[ticket.priority]) return { level: ticket.priority, ...PRIORITIES[ticket.priority] };
    return getPriorityFromName(channel.name);
}

function buildTranscriptLinkRow(transcript) {
    return new ActionRowBuilder().addComponents(
        new ButtonBuilder().setStyle(ButtonStyle.Link).setURL(transcript.viewUrl).setLabel('Online ansehen').setEmoji('🔗'),
        new ButtonBuilder().setStyle(ButtonStyle.Link).setURL(transcript.downloadUrl).setLabel('HTML herunterladen').setEmoji('⬇️'),
        new ButtonBuilder().setStyle(ButtonStyle.Link).setURL(transcript.downloadTextUrl).setLabel('TXT herunterladen').setEmoji('📄')
    );
}

function archiveWaitMs() {
    const config = services.get('config', { optional: true });
    return config?.tickets?.archiveWaitMs || 5 * 60 * 1000;
}

/** Ist ein geschlossenes Ticket zur automatischen Archivierung fällig? */
function isAutoArchiveDue(ticket, now = Date.now()) {
    return ticket?.status === 'closed' && Boolean(ticket.autoArchiveAt) && ticket.autoArchiveAt <= now;
}

/**
 * Archiviert ein Ticket (Transkript + Löschen). Rückgabe wie bisher { ok, message? }.
 * @param {{ wait?: boolean, onlyIfDue?: boolean }} [options]
 *   wait=false: nur einreihen (Auto-Sweep)
 *   onlyIfDue=true: nur archivieren, wenn das Ticket (unter der Sperre geprüft) noch fällig ist –
 *                   z. B. wurde es zwischenzeitlich wieder geöffnet
 */
async function archiveTicket(channel, closer, { wait = true, onlyIfDue = false } = {}) {
    if (!channel || !getTicket(channel.id)) {
        return { ok: false, message: 'Dieser Kanal ist kein aktives Ticket.' };
    }

    const request = await ticketLocks.run(channel.id, async () => {
        const ticket = getTicket(channel.id);
        if (!ticket) return { ok: false, message: 'Dieser Kanal ist kein aktives Ticket.' };
        if (busyMessage(ticket)) return { ok: false, message: 'Dieses Ticket wird bereits archiviert.', alreadyArchiving: true };
        if (onlyIfDue && !isAutoArchiveDue(ticket)) return { ok: false, notDue: true, message: 'Ticket ist nicht (mehr) zur Archivierung fällig.' };

        updateTicket(channel.id, {
            status: 'archiving',
            archive: { requestedAt: Date.now(), requestedBy: closer.id, previousStatus: ticket.status || 'open' },
        });
        try {
            const { id, done } = await services.get('queue').enqueue(JOB_ARCHIVE, {
                channelId: channel.id,
                guildId: channel.guild.id,
                closerId: closer.id,
            }, { key: `ticket-archive:${channel.id}`, groupKey: `ticket:${channel.id}` });
            return { ok: true, jobId: id, done };
        } catch (error) {
            updateTicket(channel.id, { status: ticket.status || 'open', archive: null });
            log.error('Archivierung konnte nicht eingereiht werden', { channelId: channel.id, err: error });
            return { ok: false, message: 'Das Ticket konnte nicht archiviert werden.' };
        }
    });

    if (!request.ok || !wait) {
        const { done, ...rest } = request;
        return rest;
    }

    try {
        const result = await withTimeout(request.done, archiveWaitMs());
        return { ok: true, ...(result || {}) };
    } catch (error) {
        if (error instanceof TimeoutError) return { ok: true, pending: true };
        return { ok: false, message: 'Das Ticket konnte nicht archiviert werden.' };
    }
}

/** Job "ticket.archive": jeder Schritt wird quittiert und bei Wiederholung übersprungen. */
async function runArchiveJob({ channelId, guildId, closerId }, ctx) {
    const client = services.get('client');
    const ticket = getTicket(channelId);
    if (!ticket) return { ok: true, skipped: 'ticket_not_found' };

    const guild = client.guilds.cache.get(guildId);
    if (!guild) throw new RetryableJobError('Guild nicht im Cache');
    const channel = guild.channels.cache.get(channelId) || await guild.channels.fetch(channelId).catch(error => {
        if (error?.code === 10003) return null;
        throw error;
    });
    if (!channel) {
        deleteTicket(channelId);
        return { ok: true, skipped: 'channel_missing' };
    }

    const state = { ...(ticket.archive || {}) };
    const persist = () => updateTicket(channelId, { archive: { ...state } });
    const settings = getSettings(guild.id);
    const priority = resolvePriority(ticket, channel);
    const displayName = stripPriorityPrefix(channel.name);
    const closer = { id: closerId };

    // 1) Transkript (wiederholbar; nach dem letzten Fehlversuch: Kanal nur sperren)
    let transcript = null;
    if (state.transcriptId) {
        transcript = await loadTranscript(state.transcriptId, state.fileBase || transcriptFileBase(channel, ticket.ticketNumber)).catch(() => null);
    }
    if (!transcript) {
        try {
            transcript = await generateTranscript(channel, {
                guildId: guild.id,
                openerId: ticket.openerId,
                roleIds: ticket.roleIds || [],
                ticketNumber: ticket.ticketNumber || null,
                priorityLevel: ticket.priority || null,
            });
            state.transcriptId = transcript.id;
            state.fileBase = transcript.fileBase;
            persist();
        } catch (error) {
            const lastAttempt = !ctx || ctx.attempt >= ctx.maxAttempts;
            log.error('Transkript konnte nicht erstellt werden', { channelId, attempt: ctx?.attempt, err: error });
            if (!lastAttempt) throw new RetryableJobError('Transkript fehlgeschlagen', { cause: error });
            return lockInsteadOfDelete(channel, ticket, closer, displayName);
        }
    }

    const linkRow = buildTranscriptLinkRow(transcript);

    // 2) Log-Post mit beiden Dateien
    if (!state.logPosted) {
        const targetLogChannelId = ticket.logChannelId || settings.ticketLogChannelId;
        if (targetLogChannelId) {
            const logChannel = guild.channels.cache.get(targetLogChannelId)
                || await guild.channels.fetch(targetLogChannelId).catch(() => null);
            if (logChannel) {
                const embed = new EmbedBuilder()
                    .setColor(priority ? priority.color : 0x3498db)
                    .setTitle('🎫 Ticket archiviert')
                    .addFields(
                        { name: 'Ticket', value: ticket.ticketNumber ? `#${displayName} (#${String(ticket.ticketNumber).padStart(4, '0')})` : `#${displayName}`, inline: true },
                        { name: 'Ersteller', value: `<@${ticket.openerId}>`, inline: true },
                        { name: 'Archiviert von', value: `<@${closer.id}>`, inline: true },
                        { name: 'Team-Rolle(n)', value: ticket.roleIds?.length ? ticket.roleIds.map(id => `<@&${id}>`).join(' ') : '— keine —', inline: true },
                        { name: 'Priorität', value: priority ? `${priority.emoji} ${priority.name}` : '— nicht gesetzt —', inline: true }
                    )
                    .setTimestamp();

                try {
                    await logChannel.send({
                        embeds: [embed],
                        files: [transcript.attachment, transcript.textAttachment],
                        components: [linkRow],
                    });
                } catch (error) {
                    if (isRateLimitError(error) || (error?.status ?? 0) >= 500 || !error?.status) throw error; // wiederholen
                    log.error('Log-Kanal Fehler', { channelId: targetLogChannelId, err: error });
                }
            }
        }
        state.logPosted = true;
        persist();
    }

    // 3) Historie (genau einmal)
    if (!state.historyRecorded) {
        addTicketHistory({
            id: transcript.id,
            guildId: guild.id,
            openerId: ticket.openerId,
            label: ticket.label || displayName,
            ticketNumber: ticket.ticketNumber || null,
            priority: priority ? priority.level : null,
            closedBy: closer.id,
            closedAt: Date.now(),
        });
        state.historyRecorded = true;
        persist();
    }

    // 4) Hinweis im Ticket-Kanal
    if (!state.noticePosted) {
        await channel.send({
            embeds: [new EmbedBuilder().setColor(0xed4245).setDescription(
                '🗄️ Dieses Ticket wurde archiviert und wird in Kürze gelöscht.\nDas Transkript ist dauerhaft gespeichert und für das Team online abrufbar.'
            )],
            components: [linkRow],
        }).catch(() => {});
        state.noticePosted = true;
        persist();
    }

    // 5) Löschen persistent einplanen (übersteht Neustarts)
    if (!state.deleteScheduled) {
        await services.get('queue').enqueue(JOB_DELETE_CHANNEL, { channelId, guildId }, {
            key: `ticket-delete:${channelId}`,
            delayMs: DELETE_DELAY_MS,
        });
        state.deleteScheduled = true;
        persist();
        incrementDailyStat('ticketsArchived');
        archived.inc({ result: 'deleted' });
    }
    updateTicket(channelId, { status: 'archived' });

    return { ok: true, deleted: true, transcriptUrl: transcript.viewUrl };
}

/** Bisheriges Fallback-Verhalten, falls kein Transkript gespeichert werden konnte: Kanal sperren statt löschen. */
async function lockInsteadOfDelete(channel, ticket, closer, displayName) {
    try {
        if (ticket.openerId) {
            await channel.permissionOverwrites.delete(ticket.openerId).catch(() => {});
        }
        const closedName = `closed-${displayName}`.slice(0, 100);
        if (renameGuard.waitMs(channel.id) === 0) {
            await channel.setName(closedName).then(() => renameGuard.record(channel.id)).catch(() => {});
        }

        await channel.send({
            embeds: [new EmbedBuilder().setColor(0xed4245).setDescription(
                `🗄️ Ticket archiviert von <@${closer.id}>. Das Transkript konnte nicht gespeichert werden – ` +
                `der Kanal wurde daher nur gesperrt, nicht gelöscht.`
            )],
        }).catch(() => {});
    } catch (error) {
        log.error('Fehler beim Sperren des Ticket-Kanals', { channelId: channel.id, err: error });
        return { ok: false, message: 'Das Ticket konnte nicht archiviert werden.' };
    }
    deleteTicket(channel.id);
    incrementDailyStat('ticketsArchived');
    archived.inc({ result: 'locked' });
    return { ok: true, deleted: false };
}

/** Job "ticket.deleteChannel": löscht den Kanal und danach den Ticket-Datensatz. */
async function runDeleteChannelJob({ channelId, guildId }) {
    const client = services.get('client');
    const guild = client.guilds.cache.get(guildId);
    if (!guild) throw new RetryableJobError('Guild nicht im Cache');
    const channel = guild.channels.cache.get(channelId);
    if (channel) {
        try {
            await channel.delete('Ticket archiviert');
        } catch (error) {
            if (error?.code !== 10003) throw error; // 10003 = bereits gelöscht
        }
    }
    if (getTicket(channelId)) deleteTicket(channelId);
    renameGuard.forget(channelId);
    return { deleted: true };
}

/** Job "ticket.rename": setzt das Prioritäts-Emoji gemäß Datenbank (letzter Stand gewinnt). */
async function runRenameJob({ channelId, guildId }) {
    const client = services.get('client');
    const ticket = getTicket(channelId);
    if (!ticket || busyMessage(ticket)) return { skipped: true };
    const guild = client.guilds.cache.get(guildId);
    const channel = guild?.channels.cache.get(channelId);
    if (!channel) return { skipped: true };

    const base = stripPriorityPrefix(channel.name);
    const priority = ticket.priority && PRIORITIES[ticket.priority];
    const desired = (priority ? `${priority.emoji} ${base}` : base).slice(0, 100);
    // Discord normalisiert Textkanal-Namen (z. B. Leerzeichen → "-"), ein Stringvergleich mit
    // "desired" schlüge daher immer fehl und verbrauchte das Umbenennungslimit. Maßgeblich ist
    // allein das Prioritäts-Präfix.
    const currentLevel = getPriorityFromName(channel.name)?.level || null;
    if (currentLevel === (priority ? ticket.priority : null)) return { unchanged: true };

    const wait = renameGuard.waitMs(channelId);
    if (wait > 0) throw new DeferJobError('Discord-Umbenennungslimit', wait);
    try {
        await channel.setName(desired, 'Ticket-Priorität geändert');
        renameGuard.record(channelId);
    } catch (error) {
        if (isRateLimitError(error)) {
            throw new DeferJobError('Discord-Rate-Limit beim Umbenennen', Number(error.retryAfter || error.timeToReset) || 60_000);
        }
        throw error;
    }
    return { renamed: true };
}

async function softCloseTicket(channel, closer) {
    if (!channel) return { ok: false, message: 'Dieser Kanal ist kein aktives Ticket.' };
    return ticketLocks.run(channel.id, async () => {
        const ticket = getTicket(channel.id);
        if (!ticket) return { ok: false, message: 'Dieser Kanal ist kein aktives Ticket.' };
        if (busyMessage(ticket)) return { ok: false, message: busyMessage(ticket) };
        if (ticket.status === 'closed') return { ok: false, message: 'Dieses Ticket ist bereits geschlossen.' };

        const settings = getSettings(channel.guild.id);
        const hours = settings.autoArchiveHours || 48;
        const closedAt = Date.now();
        const autoArchiveAt = closedAt + hours * 60 * 60 * 1000;

        // Zustand zuerst (atomar) setzen, dann Discord-Aufrufe.
        updateTicket(channel.id, { status: 'closed', closedAt, closedBy: closer.id, autoArchiveAt, archiveFailures: 0 });

        if (ticket.openerId) {
            await channel.permissionOverwrites.edit(ticket.openerId, { SendMessages: false }).catch(() => {});
        }

        const embed = new EmbedBuilder()
            .setColor(0xed4245)
            .setDescription(
                `🔒 Ticket geschlossen von <@${closer.id}>.\n` +
                `Falls niemand bis <t:${Math.floor(autoArchiveAt / 1000)}:R> auf **🔓 Erneut öffnen** klickt, wird es automatisch archiviert (Transkript + Löschung).`
            );
        const row = new ActionRowBuilder().addComponents(
            new ButtonBuilder().setCustomId('ticket_reopen').setLabel('Erneut öffnen').setEmoji('🔓').setStyle(ButtonStyle.Success)
        );

        await channel.send({ embeds: [embed], components: [row] }).catch(() => {});
        closed.inc();
        return { ok: true, autoArchiveAt };
    });
}

async function reopenTicket(channel, reopener) {
    if (!channel) return { ok: false, message: 'Dieser Kanal ist kein aktives Ticket.' };
    return ticketLocks.run(channel.id, async () => {
        const ticket = getTicket(channel.id);
        if (!ticket) return { ok: false, message: 'Dieser Kanal ist kein aktives Ticket.' };
        if (busyMessage(ticket)) return { ok: false, message: busyMessage(ticket) };
        if (ticket.status !== 'closed') return { ok: false, message: 'Dieses Ticket ist nicht geschlossen.' };

        updateTicket(channel.id, { status: 'open', closedAt: null, closedBy: null, autoArchiveAt: null });

        if (ticket.openerId) {
            await channel.permissionOverwrites.edit(ticket.openerId, { SendMessages: true }).catch(() => {});
        }

        await channel.send({
            embeds: [new EmbedBuilder().setColor(0x57f287).setDescription(`🔓 Ticket wurde von <@${reopener.id}> erneut geöffnet.`)],
        }).catch(() => {});
        reopened.inc();
        return { ok: true };
    });
}

async function sweepAutoArchive(client) {
    const now = Date.now();
    const due = getAllTicketsFlat().filter(t => isAutoArchiveDue(t, now));

    for (const t of due) {
        const guild = client.guilds.cache.get(t.guildId);
        if (!guild) continue;

        const channel = guild.channels.cache.get(t.channelId) || await guild.channels.fetch(t.channelId).catch(() => null);
        if (!channel) {
            deleteTicket(t.channelId);
            continue;
        }

        // Fälligkeit wird unter der Ticket-Sperre erneut geprüft (Wiedereröffnung während des Sweeps).
        const result = await archiveTicket(channel, client.user, { wait: false, onlyIfDue: true }).catch(err => ({ ok: false, message: err.message }));
        if (!result.ok && !result.alreadyArchiving && !result.notDue) {
            log.error('Automatische Archivierung fehlgeschlagen', { channelId: t.channelId, reason: result.message });
        }
    }
    return due.length;
}

async function getOrCreateStaffThread(channel, member) {
    if (!channel) return { ok: false, message: 'Dieser Kanal ist kein aktives Ticket.' };
    return ticketLocks.run(channel.id, async () => {
        const ticket = getTicket(channel.id);
        if (!ticket) return { ok: false, message: 'Dieser Kanal ist kein aktives Ticket.' };
        if (busyMessage(ticket)) return { ok: false, message: busyMessage(ticket) };

        let thread = ticket.staffThreadId
            ? channel.threads?.cache.get(ticket.staffThreadId) || await channel.threads?.fetch(ticket.staffThreadId).catch(() => null)
            : null;

        const isNew = !thread;

        if (!thread) {
            thread = await channel.threads.create({
                name: `team-${stripPriorityPrefix(channel.name)}`.slice(0, 100),
                type: ChannelType.PrivateThread,
                invitable: false,
                reason: `Interner Team-Thread, angefordert von ${member.user?.tag || member.id}`,
            }).catch(err => {
                log.error('Team-Thread konnte nicht erstellt werden', { channelId: channel.id, err });
                return null;
            });

            if (!thread) {
                return { ok: false, message: 'Der Team-Thread konnte nicht erstellt werden (fehlt dem Bot das Recht "Private Threads erstellen"?).' };
            }

            updateTicket(channel.id, { staffThreadId: thread.id });

            const settings = getSettings(channel.guild.id);
            const logChannelId = ticket.logChannelId || settings.ticketLogChannelId;
            if (logChannelId) {
                const logChannel = channel.guild.channels.cache.get(logChannelId) || await channel.guild.channels.fetch(logChannelId).catch(() => null);
                if (logChannel) {
                    await logChannel.send({
                        embeds: [new EmbedBuilder().setColor(0x5865f2).setDescription(
                            `🧵 Interner Team-Thread für <#${channel.id}> wurde erstellt: ${thread.toString()}\n` +
                            `Team-Mitglieder treten per \`/staff-thread\` (im Ticket-Kanal ausführen) oder dem 🧵-Button dort bei – ` +
                            `niemand wird automatisch hinzugefügt.`
                        )],
                    }).catch(() => {});
                }
            }
        }

        await thread.members.add(member.id).catch(() => {});

        return { ok: true, thread, created: isNew };
    });
}

// ---------------------------------------------------------------------------
// Standard-Team-Rollen in bestehenden Ticket-Kanälen abgleichen
// ---------------------------------------------------------------------------

/** Ticket mit noch bestehendem, bearbeitbarem Kanal (nicht im Archiv-Vorgang). */
function isLiveTicket(ticket) {
    return ticket?.status === undefined || ticket.status === 'open' || ticket.status === 'closed';
}

function sameRoleSet(a, b) {
    const x = [...new Set(a || [])].sort();
    const y = [...new Set(b || [])].sort();
    return x.length === y.length && x.every((id, i) => id === y[i]);
}

/**
 * Plant für jedes Ticket eines Servers einen Abgleich der Standard-Team-Rollen ein
 * (nach einer Änderung der Einstellung bzw. einmalig nach dem Update für Bestandstickets).
 * Ein Job pro Kanal – Discord-Aufrufe laufen gedrosselt über die Queue.
 * @returns {Promise<number>} Anzahl eingeplanter Abgleiche
 */
async function scheduleStaffRoleSync(guildId, { onlyChanged = true } = {}) {
    const queue = services.get('queue', { optional: true });
    if (!queue) return 0;
    const desired = getSettings(guildId).ticketStaffRoleIds;
    let scheduled = 0;
    for (const ticket of getAllTicketsFlat()) {
        if (ticket.guildId !== guildId || !isLiveTicket(ticket)) continue;
        if (onlyChanged && sameRoleSet(ticket.staffRoleIdsApplied, desired)) continue;
        await queue.enqueue(JOB_SYNC_STAFF_ROLES, { channelId: ticket.channelId, guildId }, {
            key: `ticket-staffroles:${ticket.channelId}`,
            groupKey: `ticket:${ticket.channelId}`,
            // Ändert sich die Einstellung während eines laufenden Abgleichs, wird genau einmal nachgezogen.
            rerunIfRunning: true,
        });
        scheduled++;
    }
    if (scheduled) log.info('Standard-Team-Rollen werden in bestehenden Tickets abgeglichen', { guildId, tickets: scheduled });
    return scheduled;
}

/** Job "ticket.syncStaffRoles": trägt Standard-Team-Rollen ein bzw. entfernt nicht mehr gewählte. */
async function runSyncStaffRolesJob({ channelId, guildId }) {
    const client = services.get('client');
    const guild = client.guilds.cache.get(guildId);
    if (!guild) throw new RetryableJobError('Guild nicht im Cache');

    return ticketLocks.run(channelId, async () => {
        const ticket = getTicket(channelId);
        if (!ticket || !isLiveTicket(ticket)) return { skipped: 'not_live' };
        const channel = guild.channels.cache.get(channelId);
        if (!channel) return { skipped: 'channel_missing' };

        const desired = getSettings(guildId).ticketStaffRoleIds.filter(id => guild.roles.cache.has(id));
        const keep = new Set([...(ticket.roleIds || []), ...desired]);
        // Maßgeblich ist der eigene Datensatz, nicht der Kanal-Cache: discord.js aktualisiert
        // Rechte-Überschreibungen erst über ein späteres Gateway-Event (CHANNEL_UPDATE).
        const applied = new Set(ticket.staffRoleIdsApplied || []);
        let added = 0;
        let removed = 0;

        for (const roleId of desired) {
            if (applied.has(roleId)) continue;
            await channel.permissionOverwrites.edit(roleId, STAFF_OVERWRITE, { type: OverwriteType.Role, reason: 'Standard-Team-Rolle' });
            added++;
        }
        // Nur Rollen entfernen, die der Bot selbst als Standard-Team-Rolle eingetragen hat –
        // und nie die zuständige(n) Rolle(n) der Kategorie.
        for (const roleId of applied) {
            if (keep.has(roleId)) continue;
            try {
                await channel.permissionOverwrites.delete(roleId, 'Keine Standard-Team-Rolle mehr');
                removed++;
            } catch (error) {
                if (error?.code !== 10009 && error?.code !== 10011) throw error; // bereits entfernt bzw. Rolle gelöscht
            }
        }
        updateTicket(channelId, { staffRoleIdsApplied: desired });
        return { added, removed };
    });
}

/** Nach so vielen endgültig fehlgeschlagenen Archivierungen wird nicht mehr automatisch archiviert. */
const MAX_AUTO_ARCHIVE_FAILURES = 3;
/** Wartezeit bis zum nächsten automatischen Versuch nach einem Fehlschlag. */
const AUTO_ARCHIVE_RETRY_MS = 60 * 60 * 1000;

/**
 * Archiv-Job endgültig fehlgeschlagen: Ticket wieder bedienbar machen (erneutes Archivieren möglich).
 * War es geschlossen, wird die automatische Archivierung verschoben (sonst würde der Sweep alle
 * 5 Minuten erneut scheitern) und nach MAX_AUTO_ARCHIVE_FAILURES Fehlschlägen ganz ausgesetzt.
 */
async function onArchiveFailed({ channelId }, error) {
    const ticket = getTicket(channelId);
    if (!ticket || ticket.status !== 'archiving') return;
    const previousStatus = ticket.archive?.previousStatus || 'open';
    const archiveFailures = (ticket.archiveFailures || 0) + 1;
    const patch = { status: previousStatus, archiveFailures };
    if (previousStatus === 'closed') {
        patch.autoArchiveAt = archiveFailures >= MAX_AUTO_ARCHIVE_FAILURES ? null : Date.now() + AUTO_ARCHIVE_RETRY_MS;
    }
    updateTicket(channelId, patch);
    if (previousStatus === 'closed' && patch.autoArchiveAt === null) {
        log.error('Archivierung wiederholt fehlgeschlagen – automatische Archivierung ausgesetzt, bitte manuell archivieren', {
            channelId, archiveFailures, err: error,
        });
    } else {
        log.error('Archivierung endgültig fehlgeschlagen – Ticket wurde wieder freigegeben', {
            channelId, archiveFailures, nextAutoArchiveAt: patch.autoArchiveAt, err: error,
        });
    }
}

async function onDeleteFailed({ channelId }, error) {
    log.error('Ticket-Kanal konnte nicht gelöscht werden – bitte manuell löschen (der Datensatz wird dann automatisch entfernt)', { channelId, err: error });
}

function registerLifecycleJobs(queue) {
    queue.register(JOB_ARCHIVE, runArchiveJob, {
        concurrency: 2, maxAttempts: 3, backoff: { baseMs: 2000, maxMs: 30_000 }, timeoutMs: 5 * 60 * 1000, onFailed: onArchiveFailed,
    });
    queue.register(JOB_DELETE_CHANNEL, runDeleteChannelJob, {
        concurrency: 2, maxAttempts: 8, backoff: { baseMs: 2000, maxMs: 5 * 60 * 1000 }, onFailed: onDeleteFailed,
    });
    queue.register(JOB_RENAME, runRenameJob, { concurrency: 2, maxAttempts: 3, backoff: { baseMs: 5000, maxMs: 60_000 } });
    queue.register(JOB_SYNC_STAFF_ROLES, runSyncStaffRolesJob, { concurrency: 2, maxAttempts: 5, backoff: { baseMs: 2000, maxMs: 60_000 } });
}

module.exports = {
    archiveTicket,
    softCloseTicket,
    reopenTicket,
    sweepAutoArchive,
    getOrCreateStaffThread,
    buildTranscriptLinkRow,
    registerLifecycleJobs,
    runArchiveJob,
    runDeleteChannelJob,
    runRenameJob,
    runSyncStaffRolesJob,
    scheduleStaffRoleSync,
    STAFF_OVERWRITE,
    onArchiveFailed,
    isAutoArchiveDue,
    MAX_AUTO_ARCHIVE_FAILURES,
    OPENER_PERMS,
    STAFF_PERMS,
    SWEEP_INTERVAL_MS,
    DELETE_DELAY_MS,
    JOB_ARCHIVE,
    JOB_DELETE_CHANNEL,
    JOB_RENAME,
    JOB_SYNC_STAFF_ROLES,
};
