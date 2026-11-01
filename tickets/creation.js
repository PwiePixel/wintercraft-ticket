'use strict';

/**
 * Idempotente, wiederaufnehmbare Ticket-Erstellung.
 *
 * Ablauf
 * ------
 * Interaction-Handler (innerhalb der 3-Sekunden-Frist bereits mit deferReply bestätigt):
 *   1. Duplikat-Prüfungen (synchron → im Prozess atomar):
 *        a) dieselbe Interaction wurde schon verarbeitet (Redelivery/Replay)
 *        b) für Nutzer+Kategorie läuft bereits eine Erstellung (Mehrfachklick)
 *        c) Nutzer hat bereits ein offenes Ticket in der Kategorie (Limit, konfigurierbar)
 *   2. Ticketnummern reservieren + Erstellungs-Datensatz "pending" anlegen.
 *   3. Write-Ahead: flush() – erst wenn der Datensatz sicher auf der Platte liegt,
 *      entstehen Discord-Ressourcen (sonst sauberer Abbruch, Zähler-Rollback).
 *   4. Job "ticket.create" einreihen (Schlüssel = Erstellungs-ID, Gruppe = Nutzer).
 *
 * Job "ticket.create" (Queue, mit Retry/Backoff, nach Neustart fortgesetzt):
 *   - Kanal anlegen – oder einen bereits angelegten Kanal wiederfinden (Marker im
 *     Kanal-Topic), falls der Prozess zwischen Erstellung und Speicherung abstürzte.
 *   - Setup-Schritte einzeln quittiert (Willkommen, Antworten, Ping, Account-Karte),
 *     d. h. ein Wiederholungsversuch setzt genau dort fort, wo er abbrach.
 *   - Nutzer erhält den Link über die Interaction-Webhook-Antwort.
 */

const crypto = require('node:crypto');
const { ChannelType, OverwriteType, PermissionFlagsBits, MessageFlags, InteractionWebhook } = require('discord.js');
const store = require('../utils/store');
const services = require('../core/services');
const E = require('../utils/embeds');
const { buildTicketWelcomeContainer, buildTicketAnswersEmbed } = require('../utils/v2-embeds');
const { postAccountCard } = require('../utils/accountLookupCard');
const { buildTicketOpenEmbed } = require('../utils/userLookupEmbed');
const { OPENER_PERMS, STAFF_PERMS } = require('./permissions');
const { KeyedMutex } = require('../core/async');
const { RetryableJobError, PermanentJobError, isRateLimitError, classifyError } = require('../core/errors');
const { moduleLogger } = require('../core/logger');
const { registry } = require('../core/metrics');

const log = moduleLogger('tickets');

const JOB_CREATE = 'ticket.create';
const CATEGORY_CHANNEL_LIMIT = 50;
const overflowMutex = new KeyedMutex();

const m = {
    requested: registry.counter('tickets_creation_requests_total', 'Angeforderte Ticket-Erstellungen (nach bestandener Duplikatprüfung)'),
    created: registry.counter('tickets_created_total', 'Erfolgreich erstellte Tickets'),
    failed: registry.counter('tickets_creation_failed_total', 'Fehlgeschlagene Ticket-Erstellungen nach Grund'),
    duplicates: registry.counter('tickets_duplicate_attempts_total', 'Verhinderte doppelte Ticket-Erstellungen nach Grund'),
    duration: registry.histogram('tickets_creation_duration_ms', 'Dauer von der Anforderung bis zum fertigen Ticket-Kanal in ms', [250, 500, 1000, 2000, 3000, 5000, 10000, 30000, 60000, 120000]),
    creating: registry.gauge('tickets_creating', 'Gleichzeitig laufende Ticket-Erstellungen'),
    recovered: registry.counter('tickets_recovered_total', 'Nach Neustart wiederaufgenommene oder wiedergefundene Erstellungen'),
    overflow: registry.counter('tickets_overflow_categories_created_total', 'Automatisch angelegte Überlauf-Kategorien'),
};

function newCreationId() {
    return `tc_${Date.now().toString(36)}${crypto.randomBytes(4).toString('hex')}`;
}

function buildTicketChannelName(categoryLabel, user) {
    const base = categoryLabel.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'ticket';
    const raw = `${base}-${user.username}`.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '');
    return (raw || `ticket-${user.id.slice(-4)}`).slice(0, 90);
}

function padNumber(n) {
    return String(n).padStart(4, '0');
}

function buildTopic({ userTag, userId, label, ticketNumber, userTicketCount }) {
    return `Ticket von ${userTag} (${userId}) — ${label} — Ticket #${padNumber(ticketNumber)} (${userTicketCount}. Ticket dieses Nutzers in dieser Kategorie)`;
}

/** Eindeutiger Teil des Topics (Nutzer-ID + Kategorie + fortlaufende Nummer) – dient zum Wiederfinden nach Abstürzen. */
function topicMarker(creation) {
    return `(${creation.userId}) — ${creation.categoryLabel} — Ticket #${padNumber(creation.ticketNumber)}`;
}

function findChannelByMarker(guild, creation) {
    const marker = topicMarker(creation);
    return guild.channels.cache.find(c => c.type === ChannelType.GuildText && typeof c.topic === 'string' && c.topic.includes(marker)) || null;
}

function childCount(guild, categoryId) {
    return guild.channels.cache.filter(c => c.parentId === categoryId).size;
}

/**
 * Ermittelt die Ziel-Kategorie. Ist die konfigurierte Kategorie voll (Discord-Limit:
 * 50 Kanäle), wird eine bestehende oder neue Überlauf-Kategorie mit denselben
 * Berechtigungen verwendet, statt dass die Ticket-Erstellung fehlschlägt.
 */
async function resolveParentCategory(guild) {
    const settings = store.getSettings(guild.id);
    if (!settings.ticketCategoryId) return undefined;
    const main = guild.channels.cache.get(settings.ticketCategoryId)
        || await guild.channels.fetch(settings.ticketCategoryId).catch(() => null);
    if (!main || main.type !== ChannelType.GuildCategory) return undefined;
    if (childCount(guild, main.id) < CATEGORY_CHANNEL_LIMIT) return main.id;

    const findFree = () => {
        const ids = store.getSettings(guild.id).ticketOverflowCategoryIds || [];
        return ids.find(id => {
            const cat = guild.channels.cache.get(id);
            return cat?.type === ChannelType.GuildCategory && childCount(guild, id) < CATEGORY_CHANNEL_LIMIT;
        });
    };
    const free = findFree();
    if (free) return free;

    return overflowMutex.run(guild.id, async () => {
        const again = findFree();
        if (again) return again;
        const existing = (store.getSettings(guild.id).ticketOverflowCategoryIds || []).filter(id => guild.channels.cache.has(id));
        try {
            const overflow = await guild.channels.create({
                name: `${main.name} (${existing.length + 2})`.slice(0, 100),
                type: ChannelType.GuildCategory,
                permissionOverwrites: main.permissionOverwrites.cache.map(o => ({
                    id: o.id, type: o.type, allow: o.allow.bitfield, deny: o.deny.bitfield,
                })),
                reason: 'Ticket-Kategorie voll (Discord-Limit 50 Kanäle) – Überlauf-Kategorie',
            });
            store.updateSettings(guild.id, { ticketOverflowCategoryIds: [...existing, overflow.id] });
            m.overflow.inc();
            log.warn('Ticket-Kategorie ist voll – Überlauf-Kategorie angelegt', { guildId: guild.id, categoryId: overflow.id });
            return overflow.id;
        } catch (error) {
            log.error('Überlauf-Kategorie konnte nicht angelegt werden – Ticket wird ohne Kategorie erstellt', { guildId: guild.id, err: error });
            return undefined;
        }
    });
}

async function notifyUser(creation, payload) {
    const hook = creation.webhook;
    if (!hook?.token || !hook.applicationId) return false;
    if (Date.now() > (hook.expiresAt || 0) - 5000) return false;
    try {
        const client = services.get('client');
        await new InteractionWebhook(client, hook.applicationId, hook.token).editMessage('@original', payload);
        return true;
    } catch (error) {
        log.debug('Nutzer konnte nicht über die Interaction benachrichtigt werden', { creationId: creation.id, err: error });
        return false;
    }
}

function userFacingError(error) {
    const code = error?.code;
    if (code === 50013 || code === 50001) return '❌ Fehler beim Erstellen des Tickets. Der Bot braucht das Recht, **Kanäle zu verwalten**.';
    if (code === 30013) return '❌ Der Server hat die maximale Anzahl an Kanälen erreicht. Bitte informiere das Team.';
    return '❌ Fehler beim Erstellen des Tickets. Bitte versuche es in einem Moment erneut.';
}

// ---------------------------------------------------------------------------
// Anforderung (Interaction-Handler)
// ---------------------------------------------------------------------------

/**
 * @param {import('discord.js').ButtonInteraction|import('discord.js').StringSelectMenuInteraction|import('discord.js').ModalSubmitInteraction} interaction bereits deferred
 * @returns {Promise<{ status: string, creationId?: string, channelId?: string }>}
 */
async function requestTicketCreation(interaction, { panelId, category, answers = [] }) {
    const guild = interaction.guild;
    const user = interaction.user;

    const replay = store.findCreationByInteraction(interaction.id);
    if (replay) {
        m.duplicates.inc({ reason: 'interaction_replay' });
        log.warn('Erneut zugestellte Interaction – kein zweites Ticket', { creationId: replay.id });
        return { status: 'duplicate_interaction', creationId: replay.id };
    }

    const active = store.findActiveCreation(guild.id, user.id, category.id);
    if (active) {
        m.duplicates.inc({ reason: 'in_flight' });
        await interaction.editReply(E.warn('⏳ Dein Ticket wird gerade erstellt – einen Moment bitte, du bekommst gleich den Link.'));
        return { status: 'in_flight', creationId: active.id };
    }

    const limit = store.getSettings(guild.id).openTicketLimitPerCategory;
    if (limit > 0) {
        const open = store.findOpenTicketsByUser(guild.id, user.id, category.id)
            .filter(t => guild.channels.cache.has(t.channelId));
        if (open.length >= limit) {
            m.duplicates.inc({ reason: 'open_ticket_limit' });
            await interaction.editReply(E.warn(`📌 Du hast in dieser Kategorie bereits ein offenes Ticket: <#${open[0].channelId}>`));
            return { status: 'open_ticket_exists', channelId: open[0].channelId };
        }
    }

    // Reservierung + Datensatz: synchron und damit im Prozess atomar.
    const ticketNumber = store.nextTicketNumber(guild.id, category.id);
    const userTicketCount = store.nextUserTicketCount(guild.id, category.id, user.id);
    const creation = store.createTicketCreation({
        id: newCreationId(),
        interactionId: interaction.id,
        guildId: guild.id,
        userId: user.id,
        userTag: user.tag,
        username: user.username,
        panelId,
        categoryId: category.id,
        categoryLabel: category.label,
        roleIds: [...(category.roleIds || [])],
        logChannelId: category.logChannelId || null,
        answers,
        ticketNumber,
        userTicketCount,
        status: 'pending',
        attempts: 0,
        webhook: {
            applicationId: interaction.applicationId,
            token: interaction.token,
            expiresAt: (interaction.createdTimestamp || Date.now()) + 15 * 60 * 1000,
        },
    });

    const rollback = () => {
        store.deleteTicketCreation(creation.id);
        store.rollbackTicketCounters(guild.id, category.id, user.id, ticketNumber, userTicketCount);
    };

    try {
        await store.flush({ timeoutMs: 3000 });
    } catch (error) {
        rollback();
        m.failed.inc({ reason: 'store_unavailable' });
        store.incrementDailyStat('ticketsFailed');
        log.error('Ticket-Erstellung abgebrochen – Datenbank nicht beschreibbar', { err: error });
        await interaction.editReply(E.error('❌ Dein Ticket konnte gerade nicht gespeichert werden (Datenbank vorübergehend nicht erreichbar). Bitte versuche es in einem Moment erneut.'));
        return { status: 'store_unavailable' };
    }

    try {
        await services.get('queue').enqueue(JOB_CREATE, { creationId: creation.id }, {
            key: `ticket-create:${creation.id}`,
            groupKey: `ticket-user:${guild.id}:${user.id}`,
        });
    } catch (error) {
        rollback();
        m.failed.inc({ reason: 'queue_unavailable' });
        store.incrementDailyStat('ticketsFailed');
        log.error('Ticket-Erstellung konnte nicht eingereiht werden', { err: error });
        await interaction.editReply(E.error('❌ Das Ticket-System ist gerade überlastet. Bitte versuche es in einem Moment erneut.'));
        return { status: 'queue_unavailable' };
    }

    m.requested.inc();
    return { status: 'queued', creationId: creation.id };
}

// ---------------------------------------------------------------------------
// Job "ticket.create"
// ---------------------------------------------------------------------------

async function runSetupSteps(guild, channel, creation) {
    const ticket = store.getTicket(channel.id);
    const setup = { ...(ticket?.setup || {}) };
    const persist = () => store.updateTicket(channel.id, { setup: { ...setup } });

    if (!setup.welcomeMessageId) {
        const welcomeContainer = buildTicketWelcomeContainer(guild.id, creation.userId, creation.categoryLabel, creation.roleIds, {
            ticketNumber: creation.ticketNumber,
            userTicketCount: creation.userTicketCount,
        });
        const message = await channel.send({ flags: [MessageFlags.IsComponentsV2], components: [welcomeContainer] });
        setup.welcomeMessageId = message.id;
        persist();
    }

    if (creation.answers?.length && !setup.answersMessageId) {
        const message = await channel.send({ embeds: [buildTicketAnswersEmbed(guild.id, creation.answers)] });
        setup.answersMessageId = message.id;
        persist();
    }

    if (creation.roleIds.length > 0 && !setup.pinged) {
        const mention = creation.roleIds.map(id => `<@&${id}>`).join(' ');
        const ping = await channel.send({ content: mention, allowedMentions: { roles: creation.roleIds } });
        setup.pinged = true;
        persist();
        ping.delete().catch(() => {});
    }
}

async function finishAccountCard(channel, creation) {
    const ticket = store.getTicket(channel.id);
    if (ticket?.setup?.accountCard) return;
    try {
        await postAccountCard(channel, creation.userId, creation.guildId, {
            buildEmbed: buildTicketOpenEmbed,
            triggeredBy: 'ticket-open',
        });
    } catch (error) {
        log.warn('Account-Karte konnte nicht gepostet werden', { channelId: channel.id, err: error });
    }
    store.updateTicket(channel.id, { setup: { ...(store.getTicket(channel.id)?.setup || {}), accountCard: true } });
}

async function runCreateJob({ creationId }, ctx) {
    const client = services.get('client');
    let creation = store.getTicketCreation(creationId);
    if (!creation) return { status: 'missing' };
    if (creation.status === 'failed') return { status: 'failed' };

    const guild = client.guilds.cache.get(creation.guildId);
    if (!guild) throw new RetryableJobError('Guild nicht im Cache (Gateway noch nicht bereit?)');

    if (creation.status !== 'created') {
        creation = store.updateTicketCreation(creationId, { status: 'creating', attempts: (creation.attempts || 0) + 1 });
    }

    m.creating.inc();
    try {
        let channel = creation.channelId ? guild.channels.cache.get(creation.channelId) : null;
        if (!channel) {
            channel = findChannelByMarker(guild, creation);
            if (channel) {
                m.recovered.inc();
                log.warn('Bereits angelegten Ticket-Kanal wiedergefunden (Wiederaufnahme nach Unterbrechung)', { creationId, channelId: channel.id });
            }
        }

        if (!channel) {
            const parent = await resolveParentCategory(guild);
            const user = client.users.cache.get(creation.userId) || { id: creation.userId, username: creation.username || 'ticket', tag: creation.userTag };
            try {
                channel = await guild.channels.create({
                    name: buildTicketChannelName(creation.categoryLabel, user),
                    type: ChannelType.GuildText,
                    parent,
                    topic: buildTopic({
                        userTag: creation.userTag, userId: creation.userId, label: creation.categoryLabel,
                        ticketNumber: creation.ticketNumber, userTicketCount: creation.userTicketCount,
                    }),
                    permissionOverwrites: [
                        { id: guild.id, deny: [PermissionFlagsBits.ViewChannel], type: OverwriteType.Role },
                        { id: creation.userId, allow: OPENER_PERMS, type: OverwriteType.Member },
                        ...creation.roleIds.map(roleId => ({ id: roleId, allow: STAFF_PERMS, type: OverwriteType.Role })),
                    ],
                    reason: `Support-Ticket von ${creation.userTag}`,
                });
            } catch (error) {
                if (isRateLimitError(error)) {
                    const waitSeconds = Math.ceil((Number(error.retryAfter || error.timeToReset) || 5000) / 1000);
                    if (!creation.rateLimitNotified) {
                        store.updateTicketCreation(creationId, { rateLimitNotified: true });
                        await notifyUser(creation, E.warn(`⏳ Gerade werden sehr viele Tickets erstellt. Dein Ticket wird in ca. ${waitSeconds} Sekunden angelegt – du musst nichts weiter tun.`));
                    }
                }
                throw error;
            }
        }

        if (!store.getTicket(channel.id)) {
            store.saveTicket(channel.id, {
                guildId: guild.id,
                openerId: creation.userId,
                roleIds: creation.roleIds,
                label: creation.categoryLabel,
                panelId: creation.panelId,
                categoryId: creation.categoryId,
                ticketNumber: creation.ticketNumber,
                userTicketCount: creation.userTicketCount,
                status: 'open',
                logChannelId: creation.logChannelId,
                createdAt: Date.now(),
                creationId,
                setup: {},
            });
        }
        creation = store.updateTicketCreation(creationId, { channelId: channel.id });
        // Kanal-ID möglichst sofort sichern; schlägt das fehl, findet der Marker den Kanal wieder.
        await store.flush({ timeoutMs: 5000 }).catch(error => log.warn('Kanal-ID noch nicht persistiert – Wiederherstellung über Topic-Marker möglich', { err: error }));

        await runSetupSteps(guild, channel, creation);

        if (creation.status !== 'created') {
            creation = store.updateTicketCreation(creationId, { status: 'created', completedAt: Date.now() });
            store.incrementDailyStat('ticketsCreated');
            m.created.inc();
            m.duration.observe(Date.now() - creation.createdAt);
            log.info('Ticket erstellt', { creationId, channelId: channel.id, attempt: ctx?.attempt });
        }

        await notifyUser(creation, E.success(`✅ Dein Ticket wurde erstellt! Hier geht's lang: <#${channel.id}>`));
        await finishAccountCard(channel, creation);
        store.updateTicketCreation(creationId, { webhook: null });
        return { channelId: channel.id };
    } finally {
        m.creating.dec();
    }
}

async function onCreateFailed({ creationId }, error) {
    const creation = store.getTicketCreation(creationId);
    if (!creation || creation.status === 'created') return;
    const classification = classifyError(error);
    if (!creation.channelId) {
        store.rollbackTicketCounters(creation.guildId, creation.categoryId, creation.userId, creation.ticketNumber, creation.userTicketCount);
    }
    store.updateTicketCreation(creationId, { status: 'failed', error: { message: String(error?.message || error).slice(0, 300), reason: classification.reason } });
    m.failed.inc({ reason: classification.reason });
    store.incrementDailyStat('ticketsFailed');
    const text = creation.channelId
        ? `⚠️ Dein Ticket wurde angelegt, aber nicht vollständig eingerichtet: <#${creation.channelId}>`
        : userFacingError(error);
    await notifyUser(creation, E.error(text));
    store.updateTicketCreation(creationId, { webhook: null });
}

/**
 * Wiederaufnahme nach Neustart: stellt sicher, dass für jede unvollständige
 * Erstellung ein Job existiert (Dedupe-Schlüssel verhindert Doppelungen) und
 * beendet sehr alte, hängengebliebene Erstellungen kontrolliert.
 */
async function recoverTicketCreations({ maxAgeMs = 24 * 60 * 60 * 1000 } = {}) {
    const queue = services.get('queue');
    let resumed = 0;
    let expired = 0;
    for (const creation of store.listUnfinishedCreations()) {
        if (Date.now() - creation.createdAt > maxAgeMs) {
            await onCreateFailed({ creationId: creation.id }, new PermanentJobError('Erstellung abgelaufen'));
            expired++;
            continue;
        }
        const { deduped } = await queue.enqueue(JOB_CREATE, { creationId: creation.id }, {
            key: `ticket-create:${creation.id}`,
            groupKey: `ticket-user:${creation.guildId}:${creation.userId}`,
        });
        if (!deduped) resumed++;
    }
    store.pruneTicketCreations();
    if (resumed || expired) {
        m.recovered.inc(resumed);
        log.warn('Unvollständige Ticket-Erstellungen nach Neustart behandelt', { resumed, expired });
    }
    return { resumed, expired };
}

function registerCreationJobs(queue, { concurrency = 4, timeoutMs = 90_000 } = {}) {
    queue.register(JOB_CREATE, runCreateJob, {
        concurrency,
        maxAttempts: 5,
        backoff: { baseMs: 1500, maxMs: 30_000 },
        timeoutMs,
        onFailed: onCreateFailed,
    });
}

module.exports = {
    JOB_CREATE,
    CATEGORY_CHANNEL_LIMIT,
    requestTicketCreation,
    runCreateJob,
    onCreateFailed,
    recoverTicketCreations,
    registerCreationJobs,
    buildTicketChannelName,
    buildTopic,
    topicMarker,
    findChannelByMarker,
    resolveParentCategory,
};
