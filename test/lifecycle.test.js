'use strict';

process.env.TICKET_DELETE_DELAY_MS = '200';
process.env.CHANNEL_RENAME_WINDOW_SECONDS = '2';
require('./helpers/env');

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { createHarness } = require('./helpers/harness');
const fx = require('./helpers/fixtures');
const store = require('../utils/store');
const { generateTranscript } = require('../utils/transcript');
const { sweepAutoArchive, JOB_ARCHIVE, runRenameJob, onArchiveFailed, MAX_AUTO_ARCHIVE_FAILURES } = require('../utils/ticket');
const { ticketLocks } = require('../tickets/locks');
const { renameGuard } = require('../rest/renameGuard');
const services = require('../core/services');

describe('Ticket-Lebenszyklus unter Mehrfachklicks', () => {
    let h;
    const staff = fx.userPayload(fx.snowflake(), 'teammitglied');
    const staff2 = fx.userPayload(fx.snowflake(), 'teammitglied2');

    before(async () => { h = await createHarness(); });
    after(async () => { await h.stop(); });

    async function openTicket() {
        const panelId = h.createPanel();
        const user = fx.userPayload(fx.snowflake());
        await h.postInteraction(fx.buttonInteraction({ customId: `applicationstart_${panelId}`, user }));
        await h.idle();
        const ticket = store.getAllTicketsFlat().find(t => t.panelId === panelId);
        return { channelId: ticket.channelId, user };
    }

    const asStaff = (payload) => payload;
    const staffButton = (customId, channelId, who = staff) => fx.buttonInteraction({ customId, user: who, channelId, roles: [fx.IDS.staffRole] });

    test('Schließen: Bestätigung, doppelter Klick → nur eine Schließen-Nachricht', async () => {
        const { channelId, user } = await openTicket();
        const confirm = await h.postInteraction(fx.buttonInteraction({ customId: 'close_ticket', user, channelId }));
        assert.equal(confirm.json.type, 4);
        assert.equal(confirm.json.data.flags, 64);
        assert.equal(confirm.json.data.components[0].components[0].custom_id, 'ticket_confirm_close');

        const clicks = [1, 2].map(() => fx.buttonInteraction({ customId: 'ticket_confirm_close', user, channelId }));
        await Promise.all(clicks.map(c => h.postInteraction(c)));
        await h.idle();
        assert.equal(store.getTicket(channelId).status, 'closed');
        const closedMessages = (h.api.messages.get(channelId) || []).filter(m => /Ticket geschlossen von/.test(m.embeds?.[0]?.description || ''));
        assert.equal(closedMessages.length, 1);
        const followUps = h.api.followUps.filter(f => clicks.some(c => c.token === f.token));
        assert.ok(followUps.some(f => /bereits geschlossen/.test(f.body?.embeds?.[0]?.description || '')));

        // Wiedereröffnen
        await h.postInteraction(fx.buttonInteraction({ customId: 'ticket_reopen', user, channelId }));
        await h.idle();
        assert.equal(store.getTicket(channelId).status, 'open');
    });

    test('Archivieren: Doppelklick + Befehl gleichzeitig → ein Transkript, ein Log-Post, Kanal gelöscht', async () => {
        const { channelId } = await openTicket();
        const transcriptsBefore = h.api.requests.filter(r => r.method === 'POST' && r.path === `/channels/${fx.IDS.logChannel}/messages`).length;
        const a = staffButton('ticket_archive', channelId);
        const b = staffButton('ticket_archive', channelId, staff2);
        const cmd = fx.commandInteraction({ name: 'archivieren', user: staff, channelId, roles: [fx.IDS.staffRole] });
        const results = await Promise.all([a, b, cmd].map(p => h.postInteraction(p)));
        assert.ok(results.every(r => r.status === 200));
        await h.idle();
        await h.waitFor(() => !store.getTicket(channelId), { timeoutMs: 5000 });

        const logPosts = h.api.requests.filter(r => r.method === 'POST' && r.path === `/channels/${fx.IDS.logChannel}/messages`);
        assert.equal(logPosts.length - transcriptsBefore, 1, 'genau ein Log-Post');
        assert.equal(logPosts.at(-1).files, 2, 'HTML + TXT angehängt');
        assert.equal(h.api.requests.filter(r => r.method === 'DELETE' && r.path === `/channels/${channelId}`).length, 1);
        const replies = [a, b, cmd].map((p, i) => [results[i].json?.data?.embeds?.[0]?.description || '', ...[...h.api.followUps, ...h.api.webhookEdits].filter(e => e.token === p.token).map(e => e.body?.embeds?.[0]?.description)].join(' '));
        assert.ok(replies.some(t => /wird bereits archiviert|wird gerade archiviert/.test(t)), 'Mehrfachauslösung wurde erkannt');
    });

    test('Archiv-Job nach Absturz: vorhandenes Transkript wird wiederverwendet, Log genau einmal', async () => {
        const { channelId } = await openTicket();
        const channel = h.guild.channels.cache.get(channelId);
        const ticket = store.getTicket(channelId);
        const transcript = await generateTranscript(channel, { guildId: fx.IDS.guild, openerId: ticket.openerId, roleIds: ticket.roleIds });
        // Zustand wie nach einem Absturz direkt nach dem Transkript-Schritt:
        store.updateTicket(channelId, { status: 'archiving', archive: { requestedAt: Date.now(), requestedBy: staff.id, previousStatus: 'open', transcriptId: transcript.id, fileBase: transcript.fileBase } });
        const messageFetchesBefore = h.api.requests.filter(r => r.method === 'GET' && r.path === `/channels/${channelId}/messages`).length;
        const logPostsBefore = h.api.requests.filter(r => r.method === 'POST' && r.path === `/channels/${fx.IDS.logChannel}/messages`).length;

        const { done } = await services.get('queue').enqueue(JOB_ARCHIVE, { channelId, guildId: fx.IDS.guild, closerId: staff.id }, { key: `ticket-archive:${channelId}` });
        await done;
        await h.waitFor(() => !store.getTicket(channelId), { timeoutMs: 5000 });
        assert.equal(h.api.requests.filter(r => r.method === 'GET' && r.path === `/channels/${channelId}/messages`).length, messageFetchesBefore, 'kein zweites Transkript');
        assert.equal(h.api.requests.filter(r => r.method === 'POST' && r.path === `/channels/${fx.IDS.logChannel}/messages`).length - logPostsBefore, 1);
    });

    test('Auto-Archivierung nach Fristablauf (übersteht Neustarts, da in der DB)', async () => {
        const { channelId } = await openTicket();
        store.updateTicket(channelId, { status: 'closed', closedAt: Date.now() - 1000, autoArchiveAt: Date.now() - 1 });
        const due = await sweepAutoArchive(h.client);
        assert.ok(due >= 1);
        await h.idle();
        await h.waitFor(() => !store.getTicket(channelId), { timeoutMs: 5000 });
    });

    test('Priorität: sofort in DB, Umbenennung gedrosselt (2 pro Fenster), letzte Änderung gewinnt', async () => {
        const { channelId } = await openTicket();
        const levels = ['low', 'medium', 'high', 'urgent'];
        for (const level of levels) {
            const res = await h.postInteraction(fx.selectInteraction({ customId: 'ticket_priority', values: [level], user: staff, channelId, roles: [fx.IDS.staffRole] }));
            assert.equal(res.json.type, 5);
            await h.waitFor(() => store.getTicket(channelId)?.priority === level);
        }
        assert.equal(store.getTicket(channelId).priority, 'urgent');
        // Fenster (2 s im Test) abwarten → der verzögerte Rename-Job setzt den finalen Namen.
        await h.waitFor(() => h.guild.channels.cache.get(channelId)?.name?.startsWith('🔴'), { timeoutMs: 8000 });
        const renames = h.api.requests.filter(r => r.method === 'PATCH' && r.path === `/channels/${channelId}` && r.body?.name);
        assert.ok(renames.length <= 3, `höchstens 3 Umbenennungen statt 4 (waren ${renames.length})`);
    });

    test('Priorität: Hinweis auf das Umbenennungslimit sieht nur, wer die Priorität setzt', async () => {
        const { channelId } = await openTicket();
        renameGuard.record(channelId);
        renameGuard.record(channelId); // 2 Umbenennungen im Fenster → Limit ausgeschöpft

        const payload = fx.commandInteraction({ name: 'priority', options: [{ type: 3, name: 'stufe', value: 'urgent' }], user: staff, channelId, roles: [fx.IDS.staffRole] });
        const res = await h.postInteraction(payload);
        assert.equal(res.json.type, 5);
        assert.ok(!(res.json.data?.flags & 64), 'Änderung steht öffentlich im Ticket');
        await h.waitFor(() => h.api.followUps.some(f => f.token === payload.token));

        const announcement = h.api.webhookEdits.find(e => e.token === payload.token).body.embeds[0].description;
        assert.equal(announcement, `🔴 Priorität wurde von <@${staff.id}> auf **Dringend** gesetzt.`);
        const notes = h.api.followUps.filter(f => f.token === payload.token);
        assert.equal(notes.length, 1);
        assert.equal(notes[0].body.flags & 64, 64, 'Hinweis ist nur für den Moderator sichtbar');
        assert.match(notes[0].body.embeds[0].description, /Kanalname wird <t:\d+:R> angepasst – Discord erlaubt nur 2 Umbenennungen pro 10 Minuten/);
        assert.equal(store.getTicket(channelId).priority, 'urgent', 'Priorität sofort gespeichert');

        // Nach Ablauf des Fensters zieht der Job den Kanalnamen nach.
        await h.idle();
        assert.ok(h.guild.channels.cache.get(channelId).name.startsWith('🔴'));
    });

    test('Priorität: zwei gleichzeitige Klicks auf dieselbe Stufe → nur eine Nachricht im Ticket', async () => {
        const { channelId } = await openTicket();
        const clicks = [staff, staff2].map(user => fx.selectInteraction({ customId: 'ticket_priority', values: ['high'], user, channelId, roles: [fx.IDS.staffRole] }));
        const responses = await Promise.all(clicks.map(click => h.postInteraction(click)));
        await h.idle();

        assert.deepEqual(responses.map(r => r.json.type), [5, 5]);
        assert.equal(responses.filter(r => r.json.data?.flags & 64).length, 1, 'zweite Antwort nur für den Klickenden');
        const texts = h.api.webhookEdits.filter(e => clicks.some(c => c.token === e.token)).map(e => e.body.embeds[0].description);
        assert.equal(texts.filter(t => /Priorität wurde von/.test(t)).length, 1, 'eine Ankündigung im Ticket');
        assert.equal(texts.filter(t => t === '🟠 Die Priorität ist bereits **Hoch**.').length, 1);
        assert.equal(store.getTicket(channelId).priority, 'high');
        const renames = h.api.requests.filter(r => r.method === 'PATCH' && r.path === `/channels/${channelId}` && r.body?.name);
        assert.equal(renames.length, 1, 'nur eine Umbenennung');
    });

    test('Priorität: Ticket aus dem Altbestand (Stufe nur im Kanalnamen) → gleiche Stufe wird nicht erneut angekündigt', async () => {
        const { channelId } = await openTicket();
        const channel = h.guild.channels.cache.get(channelId);
        channel.name = `🟡-${channel.name}`;
        assert.equal(store.getTicket(channelId).priority ?? null, null);

        const click = fx.selectInteraction({ customId: 'ticket_priority', values: ['medium'], user: staff, channelId, roles: [fx.IDS.staffRole] });
        const res = await h.postInteraction(click);
        await h.idle();
        assert.equal(res.json.data?.flags & 64, 64);
        assert.equal(h.api.webhookEdits.find(e => e.token === click.token).body.embeds[0].description, '🟡 Die Priorität ist bereits **Mittel**.');
        assert.equal(store.getTicket(channelId).priority, 'medium', 'Stufe wird in die Datenbank übernommen');
        assert.equal(h.api.requests.filter(r => r.method === 'PATCH' && r.path === `/channels/${channelId}` && r.body?.name).length, 0, 'keine Umbenennung');
    });

    test('Umbenennung: von Discord normalisierter Name gilt als aktuell → kein erneuter Rename', async () => {
        const { channelId } = await openTicket();
        store.updateTicket(channelId, { priority: 'high' });
        const renames = () => h.api.requests.filter(r => r.method === 'PATCH' && r.path === `/channels/${channelId}` && r.body?.name).length;
        assert.deepEqual(await runRenameJob({ channelId, guildId: fx.IDS.guild }), { renamed: true });
        assert.ok(h.guild.channels.cache.get(channelId).name.startsWith('🟠-'), 'Discord hat das Leerzeichen durch "-" ersetzt');
        assert.deepEqual(await runRenameJob({ channelId, guildId: fx.IDS.guild }), { unchanged: true });
        assert.equal(renames(), 1, 'Umbenennungslimit wird nicht verschwendet');

        store.updateTicket(channelId, { priority: null });
        await h.waitFor(async () => {
            try {
                return (await runRenameJob({ channelId, guildId: fx.IDS.guild })).renamed;
            } catch (error) {
                if (error?.defer) return false; // Limit-Fenster abwarten
                throw error;
            }
        }, { timeoutMs: 8000, intervalMs: 100 });
        assert.ok(!/^🟠/.test(h.guild.channels.cache.get(channelId).name), 'Präfix entfernt');
        assert.deepEqual(await runRenameJob({ channelId, guildId: fx.IDS.guild }), { unchanged: true });
    });

    test('Archivierung scheitert endgültig → Auto-Archivierung verschoben, nach 3 Fehlschlägen ausgesetzt', async () => {
        const { channelId } = await openTicket();
        for (let i = 1; i <= MAX_AUTO_ARCHIVE_FAILURES; i++) {
            store.updateTicket(channelId, { status: 'archiving', archive: { previousStatus: 'closed' }, autoArchiveAt: Date.now() - 1 });
            await onArchiveFailed({ channelId }, new Error('Discord nicht erreichbar'));
            const ticket = store.getTicket(channelId);
            assert.equal(ticket.status, 'closed');
            assert.equal(ticket.archiveFailures, i);
            if (i < MAX_AUTO_ARCHIVE_FAILURES) {
                assert.ok(ticket.autoArchiveAt > Date.now() + 50 * 60 * 1000, 'nächster automatischer Versuch frühestens in ca. 1 Stunde');
            } else {
                assert.equal(ticket.autoArchiveAt, null, 'automatische Archivierung ausgesetzt');
            }
        }
        await sweepAutoArchive(h.client);
        await h.idle();
        assert.equal(store.getTicket(channelId).status, 'closed', 'Sweep fasst das Ticket nicht mehr an');
        assert.equal(services.get('queue').list({ type: JOB_ARCHIVE }).filter(j => j.payload.channelId === channelId).length, 0);
    });

    test('Sweep: während des Laufs wieder geöffnetes Ticket wird nicht archiviert', async () => {
        const { channelId } = await openTicket();
        store.updateTicket(channelId, { status: 'closed', closedAt: Date.now() - 1000, autoArchiveAt: Date.now() - 1 });
        // Die Wiedereröffnung hält die Ticket-Sperre, während der Sweep das Ticket bereits als fällig gesammelt hat.
        const reopening = ticketLocks.run(channelId, async () => {
            await new Promise(r => setTimeout(r, 100));
            store.updateTicket(channelId, { status: 'open', closedAt: null, closedBy: null, autoArchiveAt: null });
        });
        const sweeping = sweepAutoArchive(h.client);
        const [, due] = await Promise.all([reopening, sweeping]);
        assert.ok(due >= 1, 'Ticket war beim Start des Sweeps fällig');
        await h.idle();
        assert.equal(store.getTicket(channelId).status, 'open');
        assert.equal(services.get('queue').list({ type: JOB_ARCHIVE }).filter(j => j.payload.channelId === channelId).length, 0, 'kein Archiv-Job');
    });

    test('Team-Thread: zwei gleichzeitige Klicks → genau ein privater Thread', async () => {
        const { channelId } = await openTicket();
        const clicks = [staff, staff2].map(who => staffButton('ticket_staffthread', channelId, who));
        await Promise.all(clicks.map(c => h.postInteraction(c)));
        await h.idle();
        assert.equal(h.api.requests.filter(r => r.method === 'POST' && r.path === `/channels/${channelId}/threads`).length, 1);
        assert.ok(store.getTicket(channelId).staffThreadId);
    });

    test('Nicht berechtigte Person darf nicht archivieren', async () => {
        const { channelId, user } = await openTicket();
        const res = await h.postInteraction(fx.buttonInteraction({ customId: 'ticket_archive', user, channelId }));
        assert.equal(res.json.type, 4);
        assert.match(res.json.data.embeds[0].description, /Nur die für dieses Ticket zuständige/);
        assert.equal(store.getTicket(channelId).status, 'open');
        void asStaff;
    });
});
