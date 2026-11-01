'use strict';

/**
 * Interaction-Runtime: gemeinsame Verarbeitungspipeline für Gateway- und
 * HTTP-Interactions.
 *
 *  1. Deduplizierung über die Interaction-ID (Gateway, HTTP, Resume-Replays,
 *     Replay-Angriffe) – jede Interaction wird genau einmal verarbeitet.
 *  2. Erstantwort:
 *       - Gateway: unverändert über POST /interactions/{id}/{token}/callback.
 *       - HTTP:    laut Discord-Dokumentation MUSS die Erstantwort als Antwort
 *                  auf den HTTP-Request erfolgen. Die Runtime fängt dazu den
 *                  Callback-Aufruf von discord.js ab und schreibt den Body in
 *                  die HTTP-Antwort. Folgeaktionen (editReply, followUp) laufen
 *                  wie gewohnt über die Webhook-Endpunkte.
 *  3. 3-Sekunden-Frist: Hat ein Handler nach INTERACTION_AUTODEFER_MS noch
 *     nicht geantwortet, bestätigt die Runtime die Interaction automatisch
 *     (deferReply bzw. deferUpdate). Spätere reply()/update()-Aufrufe des
 *     Handlers werden transparent in editReply/followUp übersetzt.
 *  4. Antwortet ein Handler gar nicht, wird die Interaction sauber
 *     abgeschlossen statt in "Interaktion fehlgeschlagen" zu enden.
 */

const {
    InteractionType,
    InteractionResponseType,
    MessageFlags,
    Routes,
} = require('discord.js');
const { createInteraction, UnsupportedInteractionError } = require('./factory');
const { moduleLogger } = require('../core/logger');
const { registry: defaultRegistry } = require('../core/metrics');
const { TtlCache } = require('../core/async');

const log = moduleLogger('interactions');

const CALLBACK_ROUTE = /^\/interactions\/(\d{17,20})\/([^/]+)\/callback$/;
const RT = InteractionResponseType;
const TYPE_NAMES = Object.fromEntries(Object.entries(RT).filter(([, v]) => typeof v === 'number').map(([k, v]) => [v, k]));
const UNKNOWN_INTERACTION = 10062;

const NOT_AVAILABLE_TEXT = '⚠️ Diese Aktion ist nicht (mehr) verfügbar oder konnte nicht verarbeitet werden.';
const STARTING_TEXT = '⏳ Der Bot startet gerade neu. Bitte versuche es in wenigen Sekunden erneut.';

function kindOf(interaction) {
    if (interaction.type === InteractionType.ApplicationCommand) return 'command';
    if (interaction.type === InteractionType.MessageComponent) return 'component';
    if (interaction.type === InteractionType.ModalSubmit) return 'modal';
    if (interaction.type === InteractionType.ApplicationCommandAutocomplete) return 'autocomplete';
    return 'other';
}

/** Kurzes, ID-freies Label für Logs/Metriken. */
function labelOf(interaction) {
    if (interaction.commandName) return `/${interaction.commandName}`;
    const id = interaction.customId;
    if (!id) return 'unknown';
    return id.replace(/\d{17,20}/g, ':id').replace(/_[A-Za-z0-9-]{6,}(_\d+)?$/, '_*').slice(0, 60);
}

function rawKind(payload) {
    if (payload.type === InteractionType.ApplicationCommand) return 'command';
    if (payload.type === InteractionType.MessageComponent) return 'component';
    if (payload.type === InteractionType.ModalSubmit) return 'modal';
    if (payload.type === InteractionType.ApplicationCommandAutocomplete) return 'autocomplete';
    return 'other';
}

function errorEmbedBody(text) {
    return { embeds: [{ description: text, color: 0xed4245 }], flags: MessageFlags.Ephemeral };
}

class InteractionRuntime {
    /**
     * @param {{ client: import('discord.js').Client, router: Function, deduper: object, autoDeferMs?: number, httpExpected?: boolean, registry?: object }} options
     */
    constructor({ client, router, deduper, autoDeferMs = 2000, httpExpected = false, registry = defaultRegistry }) {
        this.client = client;
        this.router = router;
        this.deduper = deduper;
        this.autoDeferMs = autoDeferMs;
        this.httpExpected = httpExpected;
        this.contexts = new TtlCache({ ttlMs: 15 * 60 * 1000, maxSize: 20_000 });
        this.installed = false;
        this.lastGatewayWarnAt = 0;

        this.m = {
            received: registry.counter('interactions_received_total', 'Empfangene Interactions nach Quelle und Art'),
            duplicates: registry.counter('interactions_duplicates_total', 'Verworfene doppelte Interactions nach Quelle'),
            responses: registry.counter('interactions_initial_responses_total', 'Erstantworten nach Quelle und Antworttyp'),
            ackMs: registry.histogram('interactions_ack_ms', 'Zeit vom Empfang bis zur Erstantwort in ms (Frist: 3000 ms)', [50, 100, 250, 500, 1000, 1500, 2000, 2500, 3000, 5000]),
            autoDeferred: registry.counter('interactions_autodeferred_total', 'Automatisch bestätigte Interactions (Handler zu langsam) nach Quelle und Art'),
            unanswered: registry.counter('interactions_unanswered_total', 'Vom Handler unbeantwortete und von der Runtime abgeschlossene Interactions'),
            expired: registry.counter('interactions_expired_total', 'Abgelaufene Interactions (Discord-Fehler 10062) nach Quelle'),
            errors: registry.counter('interactions_handler_errors_total', 'Unbehandelte Fehler in Interaction-Handlern nach Art'),
            duration: registry.histogram('interactions_handler_duration_ms', 'Gesamtlaufzeit der Interaction-Handler in ms', [10, 50, 100, 250, 500, 1000, 2500, 5000, 15000, 60000]),
            inflight: registry.gauge('interactions_inflight', 'Aktuell laufende Interaction-Handler'),
        };
        this.inflight = 0;
    }

    /** Fängt Callback-Aufrufe von discord.js ab (einmalig). */
    install() {
        if (this.installed) return;
        this.installed = true;
        const rest = this.client.rest;
        this.originalPost = rest.post.bind(rest);
        this.restPatch = rest.patch.bind(rest);
        rest.post = (route, options = {}) => {
            const match = typeof route === 'string' ? CALLBACK_ROUTE.exec(route) : null;
            if (match) {
                const ctx = this.contexts.get(match[1]);
                if (ctx) return this.onCallback(ctx, route, options);
            }
            return this.originalPost(route, options);
        };
    }

    createContext(interaction, source, extras = {}) {
        return {
            id: interaction.id,
            token: interaction.token,
            applicationId: interaction.applicationId,
            source,
            kind: kindOf(interaction),
            fromMessage: interaction.isModalSubmit?.() ? Boolean(interaction.isFromMessage?.()) : interaction.type === InteractionType.MessageComponent,
            label: labelOf(interaction),
            receivedAt: extras.receivedAt || Date.now(),
            state: 'pending',
            autoDeferType: null,
            responding: null,
            timer: null,
            sendHttp: extras.sendHttp || null,
        };
    }

    // ------------------------------------------------------------------
    // Eingänge
    // ------------------------------------------------------------------

    async handleGateway(interaction) {
        const receivedAt = Date.now();
        if (!(await this.deduper.claim(interaction.id))) {
            this.m.duplicates.inc({ source: 'gateway' });
            log.debug('Doppelte Interaction verworfen', { source: 'gateway', label: labelOf(interaction) });
            return;
        }
        if (this.httpExpected && Date.now() - this.lastGatewayWarnAt > 10 * 60_000) {
            this.lastGatewayWarnAt = Date.now();
            log.warn('Interaction kam über das Gateway, obwohl HTTP-Interactions aktiv sind – ist die "Interactions Endpoint URL" im Developer Portal gesetzt?');
        }
        const ctx = this.createContext(interaction, 'gateway', { receivedAt });
        await this.run(interaction, ctx);
    }

    /**
     * Verarbeitet eine bereits signaturgeprüfte HTTP-Interaction.
     * @param {object} payload Geparster Interaction-Payload
     * @param {(status: number, body: object) => Promise<void>} respond Schreibt die HTTP-Antwort (nur einmal aufrufbar)
     */
    async handleHttp(payload, respond) {
        const receivedAt = Date.now();
        const kind = rawKind(payload);
        if (!(await this.deduper.claim(payload.id))) {
            this.m.duplicates.inc({ source: 'http' });
            log.warn('Doppelte HTTP-Interaction abgewiesen (Replay)', { kind });
            await respond(409, { error: 'duplicate interaction' });
            return;
        }

        if (!this.client.isReady()) {
            this.m.received.inc({ source: 'http', kind });
            await respond(200, kind === 'autocomplete'
                ? { type: RT.ApplicationCommandAutocompleteResult, data: { choices: [] } }
                : { type: RT.ChannelMessageWithSource, data: errorEmbedBody(STARTING_TEXT) });
            return;
        }

        let interaction;
        try {
            interaction = createInteraction(this.client, payload);
        } catch (error) {
            const unsupported = error instanceof UnsupportedInteractionError;
            if (!unsupported) log.error('HTTP-Interaction konnte nicht aufgebaut werden', { kind, err: error });
            await respond(200, kind === 'autocomplete'
                ? { type: RT.ApplicationCommandAutocompleteResult, data: { choices: [] } }
                : { type: RT.ChannelMessageWithSource, data: errorEmbedBody(NOT_AVAILABLE_TEXT) });
            return;
        }

        const ctx = this.createContext(interaction, 'http', { receivedAt, sendHttp: (body) => respond(200, body) });
        await this.run(interaction, ctx);
    }

    // ------------------------------------------------------------------
    // Ausführung
    // ------------------------------------------------------------------

    async run(interaction, ctx) {
        this.m.received.inc({ source: ctx.source, kind: ctx.kind });
        this.contexts.set(ctx.id, ctx);
        this.armTimer(ctx);
        this.inflight++;
        this.m.inflight.set(this.inflight);
        const started = performance.now();
        try {
            await this.router(interaction, this.client);
        } catch (error) {
            this.m.errors.inc({ kind: ctx.kind });
            log.error('Unbehandelter Fehler im Interaction-Handler', { label: ctx.label, source: ctx.source, err: error });
        } finally {
            this.inflight--;
            this.m.inflight.set(this.inflight);
            this.m.duration.observe({ kind: ctx.kind }, performance.now() - started);
            await this.finalize(ctx).catch(error => log.warn('Abschluss der Interaction fehlgeschlagen', { label: ctx.label, err: error }));
        }
    }

    armTimer(ctx) {
        // HTTP: auch bei deaktiviertem Auto-Defer eine harte Grenze, damit der Request nie hängt.
        const delay = this.autoDeferMs > 0 ? this.autoDeferMs : (ctx.source === 'http' ? 2700 : 0);
        if (!delay || ctx.kind === 'autocomplete') return;
        const remaining = Math.max(0, delay - (Date.now() - ctx.receivedAt));
        ctx.timer = setTimeout(() => void this.autoDefer(ctx), remaining);
        ctx.timer.unref?.();
    }

    clearTimer(ctx) {
        if (ctx.timer) {
            clearTimeout(ctx.timer);
            ctx.timer = null;
        }
    }

    deferTypeFor(ctx) {
        return ctx.kind === 'component' || (ctx.kind === 'modal' && ctx.fromMessage)
            ? RT.DeferredMessageUpdate
            : RT.DeferredChannelMessageWithSource;
    }

    async sendInitial(ctx, body, options = {}) {
        if (ctx.source === 'http') {
            await ctx.sendHttp(body);
            return undefined;
        }
        return this.originalPost(Routes.interactionCallback(ctx.id, ctx.token), {
            body,
            auth: false,
            ...(options.files ? { files: options.files } : {}),
            ...(options.query ? { query: options.query } : {}),
        });
    }

    async autoDefer(ctx) {
        if (ctx.state !== 'pending') return;
        const type = this.deferTypeFor(ctx);
        const body = type === RT.DeferredChannelMessageWithSource ? { type, data: { flags: MessageFlags.Ephemeral } } : { type };
        ctx.state = 'responding';
        ctx.responding = (async () => {
            try {
                await this.sendInitial(ctx, body);
                ctx.state = 'auto-deferred';
                ctx.autoDeferType = type;
                this.m.autoDeferred.inc({ source: ctx.source, kind: ctx.kind });
                this.m.ackMs.observe({ source: ctx.source }, Date.now() - ctx.receivedAt);
                log.warn('Interaction automatisch bestätigt – Handler war zu langsam für die 3-Sekunden-Frist', {
                    label: ctx.label, source: ctx.source, kind: ctx.kind, afterMs: Date.now() - ctx.receivedAt,
                });
            } catch (error) {
                ctx.state = 'failed';
                if (error?.code === UNKNOWN_INTERACTION) this.m.expired.inc({ source: ctx.source });
                log.warn('Automatische Bestätigung fehlgeschlagen', { label: ctx.label, err: error });
            }
        })();
        await ctx.responding;
    }

    /** Wird für jeden Callback-POST von discord.js aufgerufen, der zu einer laufenden Interaction gehört. */
    async onCallback(ctx, route, options) {
        // Läuft gerade eine (automatische) Erstantwort, erst deren Ergebnis abwarten.
        while (ctx.state === 'responding' && ctx.responding) {
            await ctx.responding;
        }

        const body = options.body || {};
        const files = options.files;
        const withResponse = typeof options.query?.get === 'function' && options.query.get('with_response') === 'true';

        if (ctx.state === 'pending') {
            this.clearTimer(ctx);
            ctx.state = 'responding';
            let resolveResponding;
            ctx.responding = new Promise(resolve => { resolveResponding = resolve; });
            try {
                let result;
                if (ctx.source === 'http' && files?.length) {
                    // Dateien gehören nicht in die HTTP-Erstantwort: bestätigen und Inhalt per Webhook nachreichen.
                    const isUpdate = body.type === RT.UpdateMessage || body.type === RT.DeferredMessageUpdate;
                    const deferType = isUpdate ? RT.DeferredMessageUpdate : RT.DeferredChannelMessageWithSource;
                    await this.sendInitial(ctx, deferType === RT.DeferredChannelMessageWithSource
                        ? { type: deferType, data: { flags: (body.data?.flags || 0) & MessageFlags.Ephemeral } }
                        : { type: deferType });
                    ctx.state = 'acknowledged';
                    if (body.type === RT.ChannelMessageWithSource || body.type === RT.UpdateMessage) {
                        await this.editOriginal(ctx, body.data, files);
                    }
                } else if (ctx.source === 'http') {
                    await ctx.sendHttp(body);
                    ctx.state = 'acknowledged';
                } else {
                    // Gateway: Aufruf unverändert an Discord weiterreichen.
                    result = await this.originalPost(route, options);
                    ctx.state = 'acknowledged';
                }
                this.m.responses.inc({ source: ctx.source, type: TYPE_NAMES[body.type] || String(body.type) });
                this.m.ackMs.observe({ source: ctx.source }, Date.now() - ctx.receivedAt);
                if (ctx.source === 'http' && withResponse) return this.syntheticCallbackResponse(ctx, body);
                return result;
            } catch (error) {
                ctx.state = 'failed';
                if (error?.code === UNKNOWN_INTERACTION) {
                    this.m.expired.inc({ source: ctx.source });
                    log.warn('Interaction war bereits abgelaufen (verspätete Zustellung oder > 3 s)', { label: ctx.label, source: ctx.source, ageMs: Date.now() - ctx.receivedAt });
                }
                throw error;
            } finally {
                resolveResponding();
            }
        }

        if (ctx.state === 'auto-deferred') {
            return this.translateAfterAutoDefer(ctx, body, files, withResponse);
        }

        // "acknowledged"/"failed": unverändert an Discord weiterreichen (Discord meldet ggf. 40060/10062).
        return this.originalPost(route, options);
    }

    async translateAfterAutoDefer(ctx, body, files, withResponse) {
        switch (body.type) {
            case RT.DeferredChannelMessageWithSource:
            case RT.DeferredMessageUpdate:
                break; // bereits bestätigt
            case RT.ChannelMessageWithSource:
                if (ctx.autoDeferType === RT.DeferredChannelMessageWithSource) {
                    if (!((body.data?.flags || 0) & MessageFlags.Ephemeral)) {
                        log.debug('Antwort nach Auto-Defer bleibt ephemeral (Sichtbarkeit wird beim Defer festgelegt)', { label: ctx.label });
                    }
                    await this.editOriginal(ctx, body.data, files);
                } else {
                    await this.followUp(ctx, body.data, files);
                }
                break;
            case RT.UpdateMessage:
                await this.editOriginal(ctx, body.data, files);
                break;
            default: {
                const error = new Error('Diese Antwort (z. B. ein Modal) ist nach der automatischen Bestätigung nicht mehr möglich.');
                error.code = 'INTERACTION_AUTO_DEFERRED';
                throw error;
            }
        }
        return withResponse ? this.syntheticCallbackResponse(ctx, body) : undefined;
    }

    async editOriginal(ctx, data, files) {
        const route = Routes.webhookMessage(ctx.applicationId, ctx.token, '@original');
        let lastError;
        for (let attempt = 0; attempt < 3; attempt++) {
            try {
                return await this.restPatch(route, { body: data || {}, files, auth: false });
            } catch (error) {
                lastError = error;
                // Kurzes Rennen zwischen HTTP-Erstantwort und Webhook-Bearbeitung abfangen.
                if (error?.code !== 10008 && error?.code !== 10015) throw error;
                await new Promise(resolve => setTimeout(resolve, 250 * (attempt + 1)));
            }
        }
        throw lastError;
    }

    async followUp(ctx, data, files) {
        return this.originalPost(Routes.webhook(ctx.applicationId, ctx.token), { body: data || {}, files, auth: false });
    }

    syntheticCallbackResponse(ctx, body) {
        return {
            interaction: {
                id: ctx.id,
                type: body.type,
                response_message_id: null,
                response_message_loading: body.type === RT.DeferredChannelMessageWithSource,
                response_message_ephemeral: Boolean((body.data?.flags || 0) & MessageFlags.Ephemeral),
            },
            resource: null,
        };
    }

    /** Schließt Interactions ab, die der Handler nicht beantwortet hat. */
    async finalize(ctx) {
        this.clearTimer(ctx);
        while (ctx.state === 'responding' && ctx.responding) {
            await ctx.responding;
        }
        if (ctx.state !== 'pending') return;

        let body;
        if (ctx.kind === 'autocomplete') body = { type: RT.ApplicationCommandAutocompleteResult, data: { choices: [] } };
        else if (ctx.kind === 'component' || (ctx.kind === 'modal' && ctx.fromMessage)) body = { type: RT.DeferredMessageUpdate };
        else body = { type: RT.ChannelMessageWithSource, data: errorEmbedBody(NOT_AVAILABLE_TEXT) };

        ctx.state = 'responding';
        try {
            await this.sendInitial(ctx, body);
            ctx.state = 'acknowledged';
            this.m.unanswered.inc({ source: ctx.source, kind: ctx.kind });
            log.debug('Unbeantwortete Interaction abgeschlossen', { label: ctx.label, kind: ctx.kind, responseType: TYPE_NAMES[body.type] });
        } catch (error) {
            ctx.state = 'failed';
            if (error?.code === UNKNOWN_INTERACTION) this.m.expired.inc({ source: ctx.source });
        }
    }

    snapshot() {
        return {
            inflight: this.inflight,
            trackedContexts: this.contexts.size,
            received: this.m.received.total(),
            duplicates: this.m.duplicates.total(),
            autoDeferred: this.m.autoDeferred.total(),
            expired: this.m.expired.total(),
            ackMs: this.m.ackMs.summaryAll(),
        };
    }
}

module.exports = { InteractionRuntime, labelOf, kindOf, CALLBACK_ROUTE };
