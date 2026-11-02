'use strict';

/**
 * Ticket-Panels löschen (/delete-panel): Rückfrage und Löschen.
 *
 * Gelöscht werden das Panel in der Datenbank und die veröffentlichte Panel-Nachricht.
 * Laufende Tickets aus dem Panel bleiben unverändert: Sie speichern Team-Rollen und
 * Log-Kanal selbst, und das Panel bleibt bis zu ihrer Archivierung als gelöscht markiert
 * gespeichert (siehe store.deletePanel).
 */

const { ActionRowBuilder, ButtonBuilder, ButtonStyle } = require('discord.js');
const { getPanel, deletePanel, countPanelTickets } = require('./store');
const { deleteDraft, panelLabel } = require('./panelBuilder');
const { moduleLogger } = require('../core/logger');
const E = require('./embeds');

const log = moduleLogger('panels');
// Kanal bzw. Nachricht gibt es nicht mehr – dann ist die Nachricht ohnehin weg.
const ALREADY_GONE = new Set([10003, 10008]);

function renderPanelDeleteConfirm(panelId, panel) {
    const tickets = countPanelTickets(panelId);
    const lines = [
        `🗑️ Panel **${panelLabel(panel)}** wirklich löschen?`,
        '',
        panel.channelId && panel.messageId
            ? `• Die Panel-Nachricht in <#${panel.channelId}> wird gelöscht.`
            : '• Zu diesem Panel ist keine veröffentlichte Nachricht gespeichert.',
        `• Über die ${panel.categories?.length || 0} Kategorie(n) lassen sich keine neuen Tickets mehr öffnen.`,
        tickets
            ? `• ${tickets} laufende(s) Ticket(s) aus diesem Panel bleiben bestehen und funktionieren normal weiter.`
            : '• Aus diesem Panel laufen keine Tickets mehr.',
        '',
        'Das Löschen lässt sich nicht rückgängig machen.',
    ];
    return {
        embeds: [E.embed(lines.join('\n'), E.COLORS.warn)],
        components: [new ActionRowBuilder().addComponents(
            new ButtonBuilder().setCustomId(`pdel_confirm_${panelId}`).setLabel('Endgültig löschen').setEmoji('🗑️').setStyle(ButtonStyle.Danger),
            new ButtonBuilder().setCustomId('pdel_cancel').setLabel('Abbrechen').setEmoji('❌').setStyle(ButtonStyle.Secondary)
        )],
    };
}

/** @returns {Promise<'deleted' | 'gone' | 'failed'>} */
async function deletePanelMessage(guild, channelId, messageId) {
    try {
        const channel = guild.channels.cache.get(channelId) || await guild.channels.fetch(channelId);
        if (!channel) return 'gone';
        await channel.messages.delete(messageId);
        return 'deleted';
    } catch (error) {
        if (ALREADY_GONE.has(error?.code)) return 'gone';
        log.warn('Panel-Nachricht konnte nicht gelöscht werden', { guildId: guild.id, channelId, code: error?.code, error: error?.message });
        return 'failed';
    }
}

/**
 * Löscht das Panel. Prüfen und Löschen in der Datenbank laufen ohne await dazwischen,
 * damit ab sofort keine neuen Tickets mehr aus dem Panel entstehen und ein zweiter Klick
 * auf „Endgültig löschen“ nichts doppelt tut.
 *
 * @returns {Promise<{ ok: boolean, text: string }>}
 */
async function deletePublishedPanel(guild, panelId) {
    const panel = getPanel(panelId);
    if (!panel || panel.guildId !== guild.id) {
        return { ok: false, text: '❌ Dieses Panel existiert nicht mehr.' };
    }
    const { ticketsLeft } = deletePanel(panelId);
    deleteDraft(panelId); // ein offener /edit-panel-Entwurf dieses Panels verfällt

    const message = panel.channelId && panel.messageId
        ? await deletePanelMessage(guild, panel.channelId, panel.messageId)
        : 'none';
    log.info('Ticket-Panel gelöscht', { guildId: guild.id, panelId, message, ticketsLeft });

    const lines = [`✅ Panel **${panelLabel(panel)}** wurde gelöscht und erscheint nicht mehr in \`/edit-panel\`.`];
    if (message === 'deleted') lines.push(`🧹 Die Panel-Nachricht in <#${panel.channelId}> wurde entfernt.`);
    if (message === 'gone') lines.push('ℹ️ Die Panel-Nachricht war bereits gelöscht.');
    if (message === 'failed') {
        lines.push(`⚠️ Die Panel-Nachricht in <#${panel.channelId}> konnte nicht gelöscht werden – bitte von Hand löschen. Über sie lassen sich keine Tickets mehr öffnen.`);
    }
    if (ticketsLeft) lines.push(`🎫 ${ticketsLeft} laufende(s) Ticket(s) aus diesem Panel bleiben bestehen und funktionieren normal weiter.`);
    return { ok: message !== 'failed', text: lines.join('\n') };
}

module.exports = { renderPanelDeleteConfirm, deletePublishedPanel };
