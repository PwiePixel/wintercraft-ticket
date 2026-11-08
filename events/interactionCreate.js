const {
    Events,
    ActionRowBuilder,
    ButtonBuilder,
    ButtonStyle,
    MessageFlags,
    ModalBuilder,
    TextInputBuilder,
    TextInputStyle,
    UserSelectMenuBuilder,
    StringSelectMenuBuilder,
    StringSelectMenuOptionBuilder,
} = require('discord.js');

const { archiveTicket, softCloseTicket, reopenTicket, getOrCreateStaffThread } = require('../utils/ticket');
const { requestTicketCreation } = require('../tickets/creation');
const { busyMessage } = require('../tickets/locks');
const {
    updateSettings, getPanel, getTicket, getTempVoice,
    getDepartment, deleteDepartment, getBotStatus, setBotStatus,
} = require('../utils/store');
const { PRIORITIES, respondToPriorityChange } = require('../utils/priority');
const { renameGuard } = require('../rest/renameGuard');
const {
    isModerator: isTempVoiceModerator,
    lockChannel: lockTempVoice,
    unlockChannel: unlockTempVoice,
    permitMember: permitIntoTempVoice,
    blockMember: blockFromTempVoice,
    unblockMember: unblockFromTempVoice,
    kickMember: kickFromTempVoice,
    changeOwner: changeTempVoiceOwner,
    setUserLimit: setTempVoiceUserLimit,
} = require('../utils/tempvoice');
const services = require('../core/services');
const {
    MAX_QUESTIONS,
    MAX_PANEL_TEXT,
    MAX_PANEL_NAME,
    createDraft,
    loadPanelIntoDraft,
    getDraft,
    deleteDraft,
    updatePanelText,
    addCategory,
    removeLastCategory,
    assignPendingCategoryRoles,
    assignPendingCategoryLogChannel,
    startEditingCategory,
    stopEditingCategory,
    updateEditingCategoryDetails,
    updateEditingCategoryRoles,
    updateEditingCategoryLogChannel,
    updateEditingCategoryQuestions,
    removeEditingCategory,
    buildFinalPanel,
    recordPublishedMessage,
    renderBuilder,
} = require('../utils/panelBuilder');
const {
    createDraft: createDeptDraft,
    getDraft: getDeptDraft,
    deleteDraft: deleteDeptDraft,
    renderRoleStep,
    finalizeDepartment,
} = require('../utils/departmentBuilder');
const {
    MAX_ROLES: SETUP_MAX_ROLES,
    ROLE_FIELDS: SETUP_ROLE_FIELDS,
    CHANNEL_FIELDS: SETUP_CHANNEL_FIELDS,
    resolveField: resolveSetupField,
    ACTIVITY_TYPES,
    renderOverview: renderSetupOverview,
    renderRoleEditor: renderSetupRoleEditor,
    renderChannelEditor: renderSetupChannelEditor,
    renderColorModal: renderSetupColorModal,
    renderStatusEditor: renderSetupStatusEditor,
    renderActivityModal: renderSetupActivityModal,
    renderFinal: renderSetupFinal,
} = require('../utils/setupWizard');
const { renderPanelDeleteConfirm, deletePublishedPanel } = require('../utils/panelDelete');
const { applyBotPresence } = require('../utils/botPresence');
const { isTeamMember, canArchiveTicket } = require('../utils/teamAccess');
const { scheduleStaffRoleSync } = require('../utils/ticket');
const E = require('../utils/embeds');
const { reportInteractionError } = require('../utils/interactionError');
const DRAFT_EXPIRED = E.warn('⏳ Dieser Entwurf ist abgelaufen. Starte neu mit `/create-panel`.', true);
const NOT_YOUR_DRAFT = E.error('❌ Dieser Entwurf gehört einer anderen Person.', true);
const finalize = (text, color) => ({ embeds: [E.embed(text, color)], components: [] });
const hasOwn = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);

/** Defense in depth: Entwürfe dürfen nur von ihrem Ersteller und nur im eigenen Server bedient werden. */
function ownsDraft(draft, interaction) {
    if (!draft) return false;
    if (draft.guildId && interaction.guild && draft.guildId !== interaction.guild.id) return false;
    return !draft.ownerId || draft.ownerId === interaction.user.id;
}

function renderCloseConfirmation() {
    return {
        embeds: [E.embed(
            '🔒 Möchtest du dieses Ticket wirklich schließen?\nEs kann danach jederzeit über **🔓 Erneut öffnen** wieder geöffnet werden, solange die Frist bis zur automatischen Archivierung nicht abgelaufen ist.',
            E.COLORS.warn
        )],
        components: [new ActionRowBuilder().addComponents(
            new ButtonBuilder().setCustomId('ticket_confirm_close').setLabel('Ja, schließen').setEmoji('✅').setStyle(ButtonStyle.Danger),
            new ButtonBuilder().setCustomId('ticket_cancel_close').setLabel('Abbrechen').setEmoji('❌').setStyle(ButtonStyle.Secondary)
        )],
        flags: [MessageFlags.Ephemeral],
    };
}

async function handlePanelBuilder(interaction) {
    const cid = interaction.customId;
    const idFrom = (prefix) => cid.slice(prefix.length);

    if (cid !== 'pb_create' && cid !== 'pb_editpanelpick') {
        const draft = getDraft(cid.slice(cid.lastIndexOf('_') + 1));
        if (draft && !ownsDraft(draft, interaction)) return interaction.reply(NOT_YOUR_DRAFT);
    }

    if (interaction.isModalSubmit() && cid === 'pb_create') {
        const text = interaction.fields.getTextInputValue('panel_text');
        const name = interaction.fields.getTextInputValue('panel_name') || null;
        const id = createDraft({ guildId: interaction.guild.id, text, name, channelId: interaction.channelId, ownerId: interaction.user.id });
        return interaction.reply({ ...renderBuilder(getDraft(id)), flags: [MessageFlags.Ephemeral] });
    }

    if (interaction.isStringSelectMenu() && cid === 'pb_editpanelpick') {
        const panelId = interaction.values[0];
        const panel = getPanel(panelId);
        if (!panel) {
            return interaction.update({ embeds: [E.embed('❌ Dieses Panel existiert nicht mehr.', E.COLORS.error)], components: [] });
        }
        loadPanelIntoDraft(panelId, panel, { ownerId: interaction.user.id });
        return interaction.update(renderBuilder(getDraft(panelId)));
    }

    if (interaction.isButton() && cid.startsWith('pb_edittext_')) {
        const draft = getDraft(idFrom('pb_edittext_'));
        if (!draft) return interaction.reply(DRAFT_EXPIRED);

        // Längere Texte aus dem Altbestand nicht abschneiden (Discord erlaubt höchstens 4000 Zeichen)
        const maxText = Math.min(4000, Math.max(MAX_PANEL_TEXT, draft.text.length));
        const textInput = new TextInputBuilder().setCustomId('panel_text').setLabel('Panel-Text (# = Überschrift)').setStyle(TextInputStyle.Paragraph).setRequired(true).setMaxLength(maxText);
        if (draft.text) textInput.setValue(draft.text.slice(0, maxText));
        const nameInput = new TextInputBuilder().setCustomId('panel_name').setLabel('Interner Name (optional)').setStyle(TextInputStyle.Short).setRequired(false).setMaxLength(MAX_PANEL_NAME);
        if (draft.name) nameInput.setValue(draft.name.slice(0, MAX_PANEL_NAME));

        const modal = new ModalBuilder().setCustomId(`pb_textmodal_${draft.id}`).setTitle('Panel-Text bearbeiten');
        modal.addComponents(
            new ActionRowBuilder().addComponents(textInput),
            new ActionRowBuilder().addComponents(nameInput)
        );
        return interaction.showModal(modal);
    }

    if (interaction.isModalSubmit() && cid.startsWith('pb_textmodal_')) {
        const draft = getDraft(idFrom('pb_textmodal_'));
        if (!draft) return interaction.reply(DRAFT_EXPIRED);
        const ok = updatePanelText(draft, {
            text: interaction.fields.getTextInputValue('panel_text'),
            name: interaction.fields.getTextInputValue('panel_name'),
        });
        if (!ok) return interaction.reply(E.error('❌ Der Panel-Text darf nicht leer sein.', true));
        return interaction.update(renderBuilder(draft));
    }

    if (interaction.isButton() && cid.startsWith('pb_addcat_')) {
        const draft = getDraft(idFrom('pb_addcat_'));
        if (!draft) return interaction.reply(DRAFT_EXPIRED);

        const modal = new ModalBuilder().setCustomId(`pb_catmodal_${draft.id}`).setTitle('Kategorie hinzufügen');
        modal.addComponents(
            new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('cat_name').setLabel('Name der Kategorie').setStyle(TextInputStyle.Short).setRequired(true).setMaxLength(100).setPlaceholder('z. B. Technik Ticket')),
            new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('cat_desc').setLabel('Kurzbeschreibung (max 100 Zeichen)').setStyle(TextInputStyle.Short).setRequired(true).setMaxLength(100).setPlaceholder('Für Fragen rund um den Minecraft-Server')),
            new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('cat_emoji').setLabel('Emoji (optional)').setStyle(TextInputStyle.Short).setRequired(false).setMaxLength(10).setPlaceholder('🖥️')),
            new ActionRowBuilder().addComponents(
                new TextInputBuilder()
                    .setCustomId('cat_questions')
                    .setLabel(`Formular-Fragen (optional, 1/Zeile, max. ${MAX_QUESTIONS})`)
                    .setStyle(TextInputStyle.Paragraph)
                    .setRequired(false)
                    .setMaxLength(1000)
                    .setPlaceholder('Was ist dein Anliegen?\nSeit wann besteht das Problem?')
            )
        );
        return interaction.showModal(modal);
    }

    if (interaction.isModalSubmit() && cid.startsWith('pb_catmodal_')) {
        const draft = getDraft(idFrom('pb_catmodal_'));
        if (!draft) return interaction.reply(DRAFT_EXPIRED);
        const questions = interaction.fields.getTextInputValue('cat_questions')
            .split('\n')
            .map(q => q.trim())
            .filter(Boolean)
            .slice(0, MAX_QUESTIONS);
        addCategory(draft, {
            name: interaction.fields.getTextInputValue('cat_name'),
            description: interaction.fields.getTextInputValue('cat_desc'),
            emoji: interaction.fields.getTextInputValue('cat_emoji')?.trim() || null,
            questions,
        });
        return interaction.update(renderBuilder(draft));
    }

    if (interaction.isRoleSelectMenu() && cid.startsWith('pb_catrole_')) {
        const draft = getDraft(idFrom('pb_catrole_'));
        if (!draft) return interaction.reply(DRAFT_EXPIRED);
        const ok = assignPendingCategoryRoles(draft, interaction.values);
        if (!ok) return interaction.reply(E.error('❌ Aktuell wartet keine Kategorie auf eine Rollenzuweisung.', true));
        return interaction.update(renderBuilder(draft));
    }

    if (interaction.isStringSelectMenu() && cid.startsWith('pb_catdept_')) {
        const draft = getDraft(idFrom('pb_catdept_'));
        if (!draft) return interaction.reply(DRAFT_EXPIRED);
        const department = getDepartment(interaction.values[0]);
        if (!department) return interaction.reply(E.error('❌ Dieses Department existiert nicht mehr.', true));
        const ok = assignPendingCategoryRoles(draft, department.roleIds);
        if (!ok) return interaction.reply(E.error('❌ Aktuell wartet keine Kategorie auf eine Rollenzuweisung.', true));
        return interaction.update(renderBuilder(draft));
    }

    if (interaction.isChannelSelectMenu() && cid.startsWith('pb_catlog_')) {
        const draft = getDraft(idFrom('pb_catlog_'));
        if (!draft) return interaction.reply(DRAFT_EXPIRED);
        const ok = assignPendingCategoryLogChannel(draft, interaction.values[0]);
        if (!ok) return interaction.reply(E.error('❌ Es gibt noch keine Kategorie, für die ein Log-Kanal gewählt werden kann. Füge zuerst eine Kategorie hinzu.', true));
        return interaction.update(renderBuilder(draft));
    }

    if (interaction.isChannelSelectMenu() && cid.startsWith('pb_channel_')) {
        const draft = getDraft(idFrom('pb_channel_'));
        if (!draft) return interaction.reply(DRAFT_EXPIRED);
        draft.channelId = interaction.values[0];
        return interaction.update(renderBuilder(draft));
    }

    if (interaction.isButton() && cid.startsWith('pb_delcat_')) {
        const draft = getDraft(idFrom('pb_delcat_'));
        if (!draft) return interaction.reply(DRAFT_EXPIRED);
        removeLastCategory(draft);
        return interaction.update(renderBuilder(draft));
    }

    if (interaction.isStringSelectMenu() && cid.startsWith('pb_editpick_')) {
        const draft = getDraft(idFrom('pb_editpick_'));
        if (!draft) return interaction.reply(DRAFT_EXPIRED);
        const ok = startEditingCategory(draft, parseInt(interaction.values[0], 10));
        if (!ok) return interaction.reply(E.error('❌ Diese Kategorie kann gerade nicht bearbeitet werden.', true));
        return interaction.update(renderBuilder(draft));
    }

    if (interaction.isStringSelectMenu() && cid.startsWith('pb_editdept_')) {
        const draft = getDraft(idFrom('pb_editdept_'));
        if (!draft) return interaction.reply(DRAFT_EXPIRED);
        const department = getDepartment(interaction.values[0]);
        if (!department) return interaction.reply(E.error('❌ Dieses Department existiert nicht mehr.', true));
        updateEditingCategoryRoles(draft, department.roleIds);
        return interaction.update(renderBuilder(draft));
    }

    if (interaction.isRoleSelectMenu() && cid.startsWith('pb_editrole_')) {
        const draft = getDraft(idFrom('pb_editrole_'));
        if (!draft) return interaction.reply(DRAFT_EXPIRED);
        updateEditingCategoryRoles(draft, interaction.values);
        return interaction.update(renderBuilder(draft));
    }

    if (interaction.isChannelSelectMenu() && cid.startsWith('pb_editlog_')) {
        const draft = getDraft(idFrom('pb_editlog_'));
        if (!draft) return interaction.reply(DRAFT_EXPIRED);
        updateEditingCategoryLogChannel(draft, interaction.values[0]);
        return interaction.update(renderBuilder(draft));
    }

    if (interaction.isButton() && cid.startsWith('pb_editdetails_')) {
        const draft = getDraft(idFrom('pb_editdetails_'));
        if (!draft) return interaction.reply(DRAFT_EXPIRED);
        const cat = draft.categories[draft.editingCategoryIndex];
        if (!cat) return interaction.reply(DRAFT_EXPIRED);

        const modal = new ModalBuilder().setCustomId(`pb_editdetailsmodal_${draft.id}`).setTitle('Kategorie bearbeiten');
        modal.addComponents(
            new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('cat_name').setLabel('Name der Kategorie').setStyle(TextInputStyle.Short).setRequired(true).setMaxLength(100).setValue(cat.label)),
            new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('cat_desc').setLabel('Kurzbeschreibung (max 100 Zeichen)').setStyle(TextInputStyle.Short).setRequired(true).setMaxLength(100).setValue(cat.description)),
            new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('cat_emoji').setLabel('Emoji (optional)').setStyle(TextInputStyle.Short).setRequired(false).setMaxLength(10).setValue(cat.emoji || ''))
        );
        return interaction.showModal(modal);
    }

    if (interaction.isModalSubmit() && cid.startsWith('pb_editdetailsmodal_')) {
        const draft = getDraft(idFrom('pb_editdetailsmodal_'));
        if (!draft) return interaction.reply(DRAFT_EXPIRED);
        const ok = updateEditingCategoryDetails(draft, {
            name: interaction.fields.getTextInputValue('cat_name'),
            description: interaction.fields.getTextInputValue('cat_desc'),
            emoji: interaction.fields.getTextInputValue('cat_emoji')?.trim() || null,
        });
        if (!ok) return interaction.reply(DRAFT_EXPIRED);
        return interaction.update(renderBuilder(draft));
    }

    if (interaction.isButton() && cid.startsWith('pb_editremove_')) {
        const draft = getDraft(idFrom('pb_editremove_'));
        if (!draft) return interaction.reply(DRAFT_EXPIRED);
        removeEditingCategory(draft);
        return interaction.update(renderBuilder(draft));
    }

    if (interaction.isButton() && cid.startsWith('pb_editdone_')) {
        const draft = getDraft(idFrom('pb_editdone_'));
        if (!draft) return interaction.reply(DRAFT_EXPIRED);
        stopEditingCategory(draft);
        return interaction.update(renderBuilder(draft));
    }

    if (interaction.isButton() && cid.startsWith('pb_editquestions_')) {
        const draft = getDraft(idFrom('pb_editquestions_'));
        if (!draft) return interaction.reply(DRAFT_EXPIRED);
        const cat = draft.categories[draft.editingCategoryIndex];
        if (!cat) return interaction.reply(DRAFT_EXPIRED);

        const modal = new ModalBuilder().setCustomId(`pb_editquestionsmodal_${draft.id}`).setTitle('Formular-Fragen (max. 5)');
        for (let i = 0; i < MAX_QUESTIONS; i++) {
            modal.addComponents(new ActionRowBuilder().addComponents(
                new TextInputBuilder()
                    .setCustomId(`q${i}`)
                    .setLabel(`Frage ${i + 1} (leer = keine)`)
                    .setStyle(TextInputStyle.Short)
                    .setRequired(false)
                    .setMaxLength(200)
                    .setValue(cat.questions?.[i] || '')
            ));
        }
        return interaction.showModal(modal);
    }

    if (interaction.isModalSubmit() && cid.startsWith('pb_editquestionsmodal_')) {
        const draft = getDraft(idFrom('pb_editquestionsmodal_'));
        if (!draft) return interaction.reply(DRAFT_EXPIRED);
        const questions = [];
        for (let i = 0; i < MAX_QUESTIONS; i++) {
            questions.push(interaction.fields.getTextInputValue(`q${i}`));
        }
        const ok = updateEditingCategoryQuestions(draft, questions);
        if (!ok) return interaction.reply(DRAFT_EXPIRED);
        return interaction.update(renderBuilder(draft));
    }

    if (interaction.isButton() && cid.startsWith('pb_publish_')) {
        const draft = getDraft(idFrom('pb_publish_'));
        if (!draft) return interaction.reply(DRAFT_EXPIRED);

        const missingRoles = draft.categories.some(c => c.roleIds.length === 0);
        if (draft.categories.length === 0 || !draft.channelId || missingRoles) {
            return interaction.reply(E.error('❌ Bitte für jede Kategorie mindestens eine Team-Rolle sowie einen Zielkanal festlegen.', true));
        }

        await interaction.deferUpdate();

        const channel = interaction.guild.channels.cache.get(draft.channelId)
            || await interaction.guild.channels.fetch(draft.channelId).catch(() => null);
        if (!channel) {
            return interaction.editReply(finalize('❌ Der gewählte Kanal existiert nicht mehr.', E.COLORS.error));
        }

        let sentMessage = null;
        try {
            const container = buildFinalPanel(draft);
            const payload = { components: [container], flags: [MessageFlags.IsComponentsV2], allowedMentions: { parse: [] } };

            if (draft.editingExistingPanel && draft.originalMessageId && draft.originalChannelId === draft.channelId) {
                const existingMessage = await channel.messages.fetch(draft.originalMessageId).catch(() => null);
                if (existingMessage) {
                    sentMessage = await existingMessage.edit(payload);
                }
            } else if (draft.editingExistingPanel && draft.originalMessageId && draft.originalChannelId && draft.originalChannelId !== draft.channelId) {
                const oldChannel = interaction.guild.channels.cache.get(draft.originalChannelId)
                    || await interaction.guild.channels.fetch(draft.originalChannelId).catch(() => null);
                if (oldChannel) {
                    await oldChannel.messages.delete(draft.originalMessageId).catch(() => {});
                }
            }

            if (!sentMessage) {
                sentMessage = await channel.send(payload);
            }

            recordPublishedMessage(draft.id, channel.id, sentMessage.id);
        } catch (error) {
            console.error('Fehler beim Veröffentlichen des Panels:', error);
            return interaction.editReply(finalize('❌ Panel konnte nicht gesendet werden. Hat der Bot Schreibrechte im Zielkanal?', E.COLORS.error));
        }

        deleteDraft(draft.id);
        return interaction.editReply(finalize(
            draft.editingExistingPanel ? `✅ Panel in <#${channel.id}> wurde aktualisiert!` : `✅ Panel wurde in <#${channel.id}> veröffentlicht!`,
            E.COLORS.success
        ));
    }

    if (interaction.isButton() && cid.startsWith('pb_cancel_')) {
        deleteDraft(idFrom('pb_cancel_'));
        return interaction.update(finalize('❌ Panel-Erstellung abgebrochen.', E.COLORS.error));
    }
}

/** /delete-panel: Panel auswählen → Rückfrage → löschen. */
async function handlePanelDelete(interaction) {
    const cid = interaction.customId;

    if (interaction.isStringSelectMenu() && cid === 'pdel_pick') {
        const panelId = interaction.values[0];
        const panel = getPanel(panelId);
        if (!panel || panel.guildId !== interaction.guild.id) {
            return interaction.update(finalize('❌ Dieses Panel existiert nicht mehr.', E.COLORS.error));
        }
        return interaction.update(renderPanelDeleteConfirm(panelId, panel));
    }

    if (interaction.isButton() && cid.startsWith('pdel_confirm_')) {
        await interaction.deferUpdate();
        const result = await deletePublishedPanel(interaction.guild, cid.slice('pdel_confirm_'.length));
        return interaction.editReply(finalize(result.text, result.ok ? E.COLORS.success : E.COLORS.warn));
    }

    if (interaction.isButton() && cid === 'pdel_cancel') {
        return interaction.update(finalize('↩️ Abgebrochen – das Panel bleibt unverändert.', E.accentColor(interaction.guild.id)));
    }
}

async function handleDepartmentBuilder(interaction) {
    const cid = interaction.customId;
    const idFrom = (prefix) => cid.slice(prefix.length);

    if (interaction.isModalSubmit() && cid === 'dept_create') {
        const name = interaction.fields.getTextInputValue('dept_name');
        const emoji = interaction.fields.getTextInputValue('dept_emoji')?.trim() || null;
        const id = createDeptDraft({ guildId: interaction.guild.id, name, emoji, ownerId: interaction.user.id });
        return interaction.reply({ ...renderRoleStep(getDeptDraft(id)), flags: [MessageFlags.Ephemeral] });
    }

    if (cid.startsWith('dept_role_') || cid.startsWith('dept_cancel_')) {
        const draft = getDeptDraft(cid.slice(cid.lastIndexOf('_') + 1));
        if (draft && !ownsDraft(draft, interaction)) return interaction.reply(NOT_YOUR_DRAFT);
    }

    if (interaction.isRoleSelectMenu() && cid.startsWith('dept_role_')) {
        const draft = getDeptDraft(idFrom('dept_role_'));
        if (!draft) return interaction.reply(E.warn('⏳ Dieser Entwurf ist abgelaufen. Starte neu mit `/department create`.', true));

        const department = finalizeDepartment(draft, interaction.values);
        deleteDeptDraft(draft.id);

        return interaction.update({
            embeds: [E.embed(
                `✅ Department **${department.emoji || '🏢'} ${department.name}** wurde erstellt!\n🎯 Team-Rolle(n): ${department.roleIds.map(id2 => `<@&${id2}>`).join(' ')}\n\nEs kann jetzt beim Erstellen von Ticket-Panels (\`/create-panel\`) ausgewählt werden.`,
                E.COLORS.success
            )],
            components: [],
        });
    }

    if (interaction.isButton() && cid.startsWith('dept_cancel_')) {
        deleteDeptDraft(idFrom('dept_cancel_'));
        return interaction.update({ embeds: [E.embed('❌ Department-Erstellung abgebrochen.', E.COLORS.error)], components: [] });
    }

    if (interaction.isStringSelectMenu() && cid === 'dept_delete_select') {
        const id = interaction.values[0];
        const department = getDepartment(id);
        if (!department) return interaction.update({ embeds: [E.embed('❌ Dieses Department existiert nicht mehr.', E.COLORS.error)], components: [] });

        deleteDepartment(id);
        return interaction.update({
            content: null,
            embeds: [E.embed(`🗑️ Department **${department.emoji || '🏢'} ${department.name}** wurde gelöscht.\n\nBereits veröffentlichte Ticket-Panels behalten ihre zugewiesenen Rollen weiterhin (Departments sind nur eine Vorlage für neue Kategorien).`, E.COLORS.success)],
            components: [],
        });
    }
}

const HEX_PATTERN = /^#?([0-9a-f]{6})$/i;
const VALID_PRESENCES = ['online', 'idle', 'dnd', 'invisible'];

function setupErrorView(message) {
    return {
        embeds: [E.embed(message, E.COLORS.error)],
        components: [new ActionRowBuilder().addComponents(
            new ButtonBuilder().setCustomId('setup_back').setLabel('Zurück').setEmoji('🔙').setStyle(ButtonStyle.Secondary)
        )],
    };
}

/** Nach einer Änderung der Standard-Team-Rollen: bestehende Tickets im Hintergrund anpassen. */
async function syncStaffRolesAfterChange(guildId) {
    try {
        await scheduleStaffRoleSync(guildId);
    } catch (error) {
        console.error('Abgleich der Standard-Team-Rollen konnte nicht eingeplant werden:', error.message);
    }
}

async function handleSetupWizard(interaction, client) {
    const cid = interaction.customId;
    const guildId = interaction.guild.id;

    if (interaction.isButton() && cid === 'setup_edit_activity') {
        return interaction.showModal(renderSetupActivityModal());
    }
    if (interaction.isButton() && cid === 'setup_edit_embedColor') {
        return interaction.showModal(renderSetupColorModal());
    }

    await interaction.deferUpdate();

    if (interaction.isButton() && (cid === 'setup_back' || cid === 'setup_refresh')) {
        return interaction.editReply(renderSetupOverview(guildId));
    }
    if (interaction.isButton() && cid === 'setup_done') {
        return interaction.editReply(renderSetupFinal());
    }

    if (interaction.isButton() && cid.startsWith('setup_edit_')) {
        const field = resolveSetupField(cid.slice('setup_edit_'.length));
        if (field === 'botStatus') return interaction.editReply(renderSetupStatusEditor(guildId));
        if (hasOwn(SETUP_ROLE_FIELDS, field)) return interaction.editReply(renderSetupRoleEditor(guildId, field));
        if (hasOwn(SETUP_CHANNEL_FIELDS, field)) return interaction.editReply(renderSetupChannelEditor(guildId, field));
        return;
    }

    if (interaction.isButton() && cid.startsWith('setup_reset_')) {
        const field = resolveSetupField(cid.slice('setup_reset_'.length));
        if (field === 'botStatus') {
            setBotStatus(null);
            applyBotPresence(client, null);
            return interaction.editReply(renderSetupStatusEditor(guildId));
        }
        if (hasOwn(SETUP_ROLE_FIELDS, field)) {
            updateSettings(guildId, { [field]: SETUP_ROLE_FIELDS[field].multi ? [] : null });
            if (field === 'ticketStaffRoleIds') await syncStaffRolesAfterChange(guildId);
            return interaction.editReply(renderSetupRoleEditor(guildId, field));
        }
        if (hasOwn(SETUP_CHANNEL_FIELDS, field)) {
            updateSettings(guildId, { [field]: null });
            return interaction.editReply(renderSetupChannelEditor(guildId, field));
        }
        return;
    }

    if (interaction.isButton() && cid.startsWith('setup_presence_')) {
        const presence = cid.slice('setup_presence_'.length);
        if (!VALID_PRESENCES.includes(presence)) return;
        const status = { ...(getBotStatus() || {}), presence };
        setBotStatus(status);
        applyBotPresence(client, status);
        return interaction.editReply(renderSetupStatusEditor(guildId));
    }

    if (interaction.isRoleSelectMenu() && cid.startsWith('setup_select_')) {
        const field = resolveSetupField(cid.slice('setup_select_'.length));
        const meta = hasOwn(SETUP_ROLE_FIELDS, field) ? SETUP_ROLE_FIELDS[field] : null;
        if (!meta) return;
        // @everyone und vom System verwaltete Rollen (Bots, Booster) sind keine Team-Rollen.
        const values = field !== 'ticketStaffRoleIds' ? interaction.values : interaction.values.filter(id => {
            const role = interaction.guild.roles.cache.get(id);
            return id !== guildId && !role?.managed;
        });
        updateSettings(guildId, { [field]: meta.multi ? values.slice(0, meta.max || SETUP_MAX_ROLES) : (values[0] || null) });
        if (field === 'ticketStaffRoleIds') await syncStaffRolesAfterChange(guildId);
        return interaction.editReply(renderSetupRoleEditor(guildId, field));
    }

    if (interaction.isChannelSelectMenu() && cid.startsWith('setup_select_')) {
        const field = cid.slice('setup_select_'.length);
        const meta = hasOwn(SETUP_CHANNEL_FIELDS, field) ? SETUP_CHANNEL_FIELDS[field] : null;
        if (!meta) return;
        updateSettings(guildId, { [field]: interaction.values[0] || null });
        return interaction.editReply(renderSetupChannelEditor(guildId, field));
    }

    if (interaction.isModalSubmit() && cid === 'setup_modal_embedColor') {
        const hex = interaction.fields.getTextInputValue('hex').trim();
        const match = hex.match(HEX_PATTERN);
        if (!match) {
            return interaction.editReply(setupErrorView('❌ Ungültiger Hex-Code. Beispiel: `#3498DB`.'));
        }
        updateSettings(guildId, { embedColor: parseInt(match[1], 16) });
        return interaction.editReply(renderSetupOverview(guildId));
    }

    if (interaction.isModalSubmit() && cid === 'setup_modal_activity') {
        const type = interaction.fields.getTextInputValue('activity_type').trim().toLowerCase();
        const text = interaction.fields.getTextInputValue('activity_text').trim();
        if (!ACTIVITY_TYPES.includes(type)) {
            return interaction.editReply(setupErrorView(`❌ Ungültiger Typ. Erlaubt: ${ACTIVITY_TYPES.join(', ')}.`));
        }
        const status = { ...(getBotStatus() || {}), type, text };
        setBotStatus(status);
        applyBotPresence(client, status);
        return interaction.editReply(renderSetupStatusEditor(guildId));
    }
}

const TV_SELECT_PROMPTS = {
    tv_transfer: 'Wem möchtest du den Kanal übergeben?',
    tv_kick: 'Wen möchtest du aus dem Kanal kicken?',
    tv_block: 'Wen möchtest du blockieren?',
    tv_unblock: 'Wen möchtest du entblocken?',
    tv_permit: 'Wen möchtest du in den Kanal lassen (auch wenn er gesperrt ist)?',
};

async function resolveGuildMember(guild, channel, userId) {
    return channel.members.get(userId)
        || guild.members.cache.get(userId)
        || await guild.members.fetch(userId).catch(() => null);
}

/** Besitzer, Bots und Moderation lassen sich über das Panel weder kicken noch blockieren. */
function protectedTempVoiceTarget(target, record, verb) {
    if (!target) return null;
    if (target.id === record.ownerId) return `❌ Der Besitzer kann nicht ${verb} werden.`;
    if (target.user?.bot) return `❌ Bots können nicht ${verb} werden.`;
    if (isTempVoiceModerator(target)) return `❌ Moderatoren und Admins können nicht ${verb} werden.`;
    return null;
}

async function handleTempVoice(interaction) {
    const cid = interaction.customId;
    const channel = interaction.channel;
    const record = channel ? getTempVoice(channel.id) : null;
    if (!record) return interaction.reply(E.error('❌ Das ist kein TempVoice-Kanal (mehr).', true));

    if (interaction.isButton() && cid === 'tv_claim') {
        if (channel.members.has(record.ownerId)) {
            return interaction.reply(E.error(`❌ Der Besitzer <@${record.ownerId}> ist noch im Kanal.`, true));
        }
        if (interaction.member.voice.channelId !== channel.id) {
            return interaction.reply(E.error('❌ Du musst im Kanal sein, um ihn zu beanspruchen.', true));
        }
        await interaction.deferReply();
        await changeTempVoiceOwner(channel, record, interaction.user.id, { keepPreviousOwner: false });
        return interaction.editReply(E.success(`🙋 <@${interaction.user.id}> ist nun der neue Besitzer dieses Kanals.`));
    }

    if (interaction.user.id !== record.ownerId && !isTempVoiceModerator(interaction.member)) {
        return interaction.reply(E.error('❌ Nur der Besitzer dieses Kanals (oder die Moderation) darf diese Einstellungen vornehmen!', true));
    }

    if (interaction.isButton() && cid === 'tv_lock') {
        await interaction.deferReply({ flags: [MessageFlags.Ephemeral] });
        await lockTempVoice(channel, record);
        return interaction.editReply(E.success(
            '🔒 Kanal ist gesperrt. Du, alle die gerade drin sind, Zugelassene und die Moderation kommen weiterhin rein.\n' +
            'Mit 🎟️ **Zulassen** lässt du weitere Personen rein, mit 🔓 **Entsperren** öffnest du ihn wieder.'
        ));
    }
    if (interaction.isButton() && cid === 'tv_unlock') {
        await interaction.deferReply({ flags: [MessageFlags.Ephemeral] });
        await unlockTempVoice(channel, record);
        return interaction.editReply(E.success('🔓 Kanal ist wieder für alle offen!'));
    }

    if (interaction.isButton() && cid === 'tv_limit') {
        const modal = new ModalBuilder().setCustomId('tv_limit_modal').setTitle('User-Limit setzen');
        modal.addComponents(new ActionRowBuilder().addComponents(
            new TextInputBuilder()
                .setCustomId('limit_input')
                .setLabel('Wie viele User dürfen rein? (0 = unend.)')
                .setStyle(TextInputStyle.Short)
                .setMaxLength(2)
                .setPlaceholder('Beispiel: 5')
        ));
        return interaction.showModal(modal);
    }
    if (interaction.isButton() && cid === 'tv_rename') {
        const modal = new ModalBuilder().setCustomId('tv_rename_modal').setTitle('Kanal umbenennen');
        modal.addComponents(new ActionRowBuilder().addComponents(
            new TextInputBuilder()
                .setCustomId('name_input')
                .setLabel('Neuer Kanalname')
                .setStyle(TextInputStyle.Short)
                .setMaxLength(100)
                .setRequired(true)
                .setPlaceholder('z. B. 🔊 Chill-Ecke')
        ));
        return interaction.showModal(modal);
    }

    if (interaction.isButton() && cid === 'tv_kick') {
        const kickable = [...channel.members.values()]
            .filter(m => m.id !== interaction.user.id && !protectedTempVoiceTarget(m, record, 'gekickt'));
        if (kickable.length === 0) {
            return interaction.reply(E.error('❌ Aktuell ist niemand im Kanal, den du kicken kannst.', true));
        }

        const select = new StringSelectMenuBuilder()
            .setCustomId('tv_kick_select')
            .setPlaceholder(TV_SELECT_PROMPTS.tv_kick)
            .setMinValues(1)
            .setMaxValues(1);
        kickable.slice(0, 25).forEach(m => {
            select.addOptions(new StringSelectMenuOptionBuilder().setLabel(m.displayName.slice(0, 100)).setValue(m.id).setDescription(m.user.tag.slice(0, 100)));
        });

        return interaction.reply({
            content: TV_SELECT_PROMPTS.tv_kick,
            components: [new ActionRowBuilder().addComponents(select)],
            flags: [MessageFlags.Ephemeral],
        });
    }

    if (interaction.isButton() && TV_SELECT_PROMPTS[cid]) {
        const select = new UserSelectMenuBuilder()
            .setCustomId(`${cid}_select`)
            .setPlaceholder(TV_SELECT_PROMPTS[cid])
            .setMinValues(1)
            .setMaxValues(1);
        return interaction.reply({
            content: TV_SELECT_PROMPTS[cid],
            components: [new ActionRowBuilder().addComponents(select)],
            flags: [MessageFlags.Ephemeral],
        });
    }

    if (interaction.isModalSubmit() && cid === 'tv_limit_modal') {
        const limitNum = parseInt(interaction.fields.getTextInputValue('limit_input'), 10);
        if (isNaN(limitNum) || limitNum < 0 || limitNum > 99) {
            return interaction.reply(E.error('❌ Bitte gib eine gültige Zahl zwischen 0 und 99 ein!', true));
        }
        await interaction.deferReply({ flags: [MessageFlags.Ephemeral] });
        await setTempVoiceUserLimit(channel, record, limitNum);
        return interaction.editReply(E.success(`👥 Das User-Limit wurde auf **${limitNum === 0 ? 'Unendlich' : limitNum}** gesetzt!`));
    }
    if (interaction.isModalSubmit() && cid === 'tv_rename_modal') {
        const newName = interaction.fields.getTextInputValue('name_input').trim().slice(0, 100);
        if (!newName) return interaction.reply(E.error('❌ Der Name darf nicht leer sein.', true));
        // Discord erlaubt nur ca. 2 Umbenennungen pro 10 Minuten – sofort Bescheid geben statt minutenlang zu hängen.
        const waitMs = renameGuard.waitMs(channel.id);
        if (waitMs > 0) {
            return interaction.reply(E.warn(`⏳ Discord erlaubt nur 2 Umbenennungen pro 10 Minuten. Nächste Umbenennung möglich <t:${Math.floor((Date.now() + waitMs) / 1000)}:R>.`, true));
        }
        await interaction.deferReply({ flags: [MessageFlags.Ephemeral] });
        await channel.setName(newName);
        renameGuard.record(channel.id);
        return interaction.editReply(E.success(`✏️ Kanal wurde in **${newName}** umbenannt!`));
    }

    if ((interaction.isUserSelectMenu() || interaction.isStringSelectMenu()) && cid.endsWith('_select')) {
        const action = cid.slice(0, -'_select'.length);
        const targetId = interaction.values[0];

        if (action === 'tv_transfer') {
            if (targetId === record.ownerId) {
                return interaction.reply(E.error('❌ Diese Person ist bereits der Besitzer.', true));
            }
            const target = channel.members.get(targetId);
            if (!target) {
                return interaction.reply(E.error('❌ Diese Person muss sich im Kanal befinden, um ihn zu übernehmen.', true));
            }
            if (target.user?.bot) {
                return interaction.reply(E.error('❌ Bots können keinen Kanal übernehmen.', true));
            }
            await interaction.deferReply();
            await changeTempVoiceOwner(channel, record, targetId, { keepPreviousOwner: true });
            return interaction.editReply(E.success(`👑 <@${targetId}> ist jetzt der Besitzer dieses Kanals.`));
        }

        if (action === 'tv_kick') {
            const targetMember = channel.members.get(targetId);
            if (!targetMember) {
                return interaction.reply(E.error('❌ Diese Person ist nicht (mehr) im Kanal.', true));
            }
            const denied = protectedTempVoiceTarget(targetMember, record, 'gekickt');
            if (denied) return interaction.reply(E.error(denied, true));
            await interaction.deferReply({ flags: [MessageFlags.Ephemeral] });
            await kickFromTempVoice(channel, targetMember);
            return interaction.editReply(E.success(`🥾 <@${targetId}> wurde aus dem Kanal gekickt.`));
        }

        if (action === 'tv_block') {
            if (targetId === interaction.user.id) {
                return interaction.reply(E.error('❌ Du kannst dich nicht selbst blockieren.', true));
            }
            const denied = protectedTempVoiceTarget(
                await resolveGuildMember(interaction.guild, channel, targetId) || { id: targetId, user: interaction.users?.get(targetId) },
                record, 'blockiert'
            );
            if (denied) return interaction.reply(E.error(denied, true));
            await interaction.deferReply({ flags: [MessageFlags.Ephemeral] });
            await blockFromTempVoice(channel, targetId);
            return interaction.editReply(E.success(`⛔ <@${targetId}> wurde blockiert und kann den Kanal nicht mehr sehen oder betreten.`));
        }

        if (action === 'tv_unblock') {
            if (targetId === record.ownerId || interaction.users?.get(targetId)?.bot) {
                return interaction.reply(E.error('❌ Diese Person kann nicht entblockt werden.', true));
            }
            await interaction.deferReply({ flags: [MessageFlags.Ephemeral] });
            await unblockFromTempVoice(channel, targetId);
            return interaction.editReply(E.success(`✅ <@${targetId}> wurde entblockt und sieht den Kanal wieder.`));
        }

        if (action === 'tv_permit') {
            if (targetId === record.ownerId) {
                return interaction.reply(E.error('❌ Diese Person ist der Besitzer und kommt sowieso rein.', true));
            }
            if (interaction.users?.get(targetId)?.bot) {
                return interaction.reply(E.error('❌ Bots müssen nicht zugelassen werden.', true));
            }
            await interaction.deferReply({ flags: [MessageFlags.Ephemeral] });
            await permitIntoTempVoice(channel, targetId);
            return interaction.editReply(E.success(`🎟️ <@${targetId}> darf jetzt in den Kanal – auch wenn er gesperrt ist.`));
        }
    }
}

/**
 * Zentrales Routing aller Interactions (Slash-Commands, Buttons, Select-Menüs, Modals).
 * Wird von der InteractionRuntime für Gateway- UND HTTP-Interactions aufgerufen.
 */
async function route(interaction, client) {
    if (interaction.isAutocomplete()) {
        const command = client.commands.get(interaction.commandName);
        if (!command?.autocomplete) return;
        try {
            await command.autocomplete(interaction);
        } catch (error) {
            console.error(`Autocomplete für /${interaction.commandName} fehlgeschlagen:`, error.message);
        }
        return;
    }

    if (interaction.isChatInputCommand()) {
        const command = client.commands.get(interaction.commandName);
        if (!command) return;
        try {
            await command.execute(interaction);
        } catch (error) {
            await reportInteractionError(interaction, error, `/${interaction.commandName}`);
        }
        return;
    }

    if (interaction.customId?.startsWith('pb_')) {
        try {
            await handlePanelBuilder(interaction);
        } catch (error) {
            await reportInteractionError(
                interaction, error, 'Panel-Builder',
                '❌ Dieser Schritt im Panel-Builder konnte wegen einer Verbindungsstörung nicht verarbeitet werden. Starte ggf. mit `/create-panel` neu.'
            );
        }
        return;
    }

    if (interaction.customId?.startsWith('pdel_')) {
        try {
            await handlePanelDelete(interaction);
        } catch (error) {
            await reportInteractionError(interaction, error, 'Panel löschen');
        }
        return;
    }

    if (interaction.customId?.startsWith('dept_')) {
        try {
            await handleDepartmentBuilder(interaction);
        } catch (error) {
            await reportInteractionError(
                interaction, error, 'Department-Builder',
                '❌ Dieser Schritt im Department-Builder konnte wegen einer Verbindungsstörung nicht verarbeitet werden. Starte ggf. mit `/department create` neu.'
            );
        }
        return;
    }

    if (interaction.customId?.startsWith('setup_')) {
        try {
            await handleSetupWizard(interaction, client);
        } catch (error) {
            await reportInteractionError(
                interaction, error, 'Setup-Wizard',
                '❌ Dieser Setup-Schritt konnte wegen einer Verbindungsstörung nicht verarbeitet werden. Führe `/setup` einfach erneut aus.'
            );
        }
        return;
    }

    const isTicketMenu = interaction.isStringSelectMenu() && interaction.customId.startsWith('application_category_select_');
    const isTicketButton = interaction.isButton() && interaction.customId.startsWith('applicationstart_');

    if (isTicketMenu || isTicketButton) {
        if (isTicketMenu) {
            const panelIdRaw = interaction.customId.slice('application_category_select_'.length);
            if (interaction.values[0] === `${panelIdRaw}_reset`) {
                return interaction.deferUpdate();
            }
        }

        let panelId;
        let categoryIndex = 0;
        if (isTicketButton) {
            panelId = interaction.customId.slice('applicationstart_'.length);
        } else {
            panelId = interaction.customId.slice('application_category_select_'.length);
            const value = interaction.values[0];
            categoryIndex = parseInt(value.slice(panelId.length + 1), 10) || 0;
        }

        const panel = getPanel(panelId);
        const category = panel?.categories?.[categoryIndex];

        if (!panel || !category) {
            await interaction.reply(E.error('❌ Dieses Panel ist veraltet oder wurde nicht gefunden. Bitte lasse es mit `/setup` oder `/create-panel` neu erstellen.', true));
            return;
        }

        if (category.questions?.length) {
            const modal = new ModalBuilder()
                .setCustomId(`ticket_openform_${panelId}_${categoryIndex}`)
                .setTitle(category.label.slice(0, 45));
            category.questions.slice(0, MAX_QUESTIONS).forEach((question, i) => {
                modal.addComponents(new ActionRowBuilder().addComponents(
                    new TextInputBuilder()
                        .setCustomId(`q${i}`)
                        .setLabel(question.slice(0, 45))
                        .setStyle(TextInputStyle.Paragraph)
                        .setRequired(false)
                        .setMaxLength(1000)
                ));
            });
            return interaction.showModal(modal);
        }

        try {
            await interaction.deferReply({ flags: [MessageFlags.Ephemeral] });
            await requestTicketCreation(interaction, { panelId, panel, category });
        } catch (error) {
            await reportInteractionError(
                interaction, error, 'Ticket-Erstellung',
                '❌ Fehler beim Erstellen des Tickets. Der Bot braucht das Recht, **Kanäle zu verwalten**.'
            );
        }
        return;
    }

    if (interaction.isModalSubmit() && interaction.customId.startsWith('ticket_openform_')) {
        const rest = interaction.customId.slice('ticket_openform_'.length);
        const lastUnderscore = rest.lastIndexOf('_');
        const panelId = rest.slice(0, lastUnderscore);
        const categoryIndex = parseInt(rest.slice(lastUnderscore + 1), 10) || 0;

        const panel = getPanel(panelId);
        const category = panel?.categories?.[categoryIndex];
        if (!panel || !category) {
            return interaction.reply(E.error('❌ Dieses Panel ist veraltet oder wurde nicht gefunden. Bitte lasse es mit `/setup` oder `/create-panel` neu erstellen.', true));
        }

        const answers = category.questions.slice(0, MAX_QUESTIONS).map((question, i) => ({
            question,
            answer: interaction.fields.getTextInputValue(`q${i}`),
        }));

        try {
            await interaction.deferReply({ flags: [MessageFlags.Ephemeral] });
            await requestTicketCreation(interaction, { panelId, panel, category, answers });
        } catch (error) {
            await reportInteractionError(
                interaction, error, 'Ticket-Erstellung',
                '❌ Fehler beim Erstellen des Tickets. Der Bot braucht das Recht, **Kanäle zu verwalten**.'
            );
        }
        return;
    }

    if (interaction.isButton() && interaction.customId === 'close_ticket') {
        const ticketToClose = getTicket(interaction.channel.id);
        if (!ticketToClose) {
            return interaction.reply(E.error('❌ Dieser Kanal ist kein aktives Ticket.', true));
        }
        if (busyMessage(ticketToClose)) {
            return interaction.reply(E.error(`❌ ${busyMessage(ticketToClose)}`, true));
        }
        if (ticketToClose.status === 'closed') {
            return interaction.reply(E.error('❌ Dieses Ticket ist bereits geschlossen.', true));
        }
        return interaction.reply(renderCloseConfirmation());
    }

    if (interaction.isButton() && interaction.customId === 'ticket_confirm_close') {
        try {
            await interaction.update({ embeds: [E.embed('🔒 Ticket wird geschlossen...', E.COLORS.warn)], components: [] });
            const result = await softCloseTicket(interaction.channel, interaction.user);
            if (!result.ok) {
                await interaction.followUp(E.error(`❌ ${result.message}`, true));
            }
        } catch (error) {
            await reportInteractionError(interaction, error, 'Ticket schließen');
        }
        return;
    }

    if (interaction.isButton() && interaction.customId === 'ticket_cancel_close') {
        return interaction.update({ embeds: [E.embed('❌ Schließen abgebrochen.', E.COLORS.default)], components: [] });
    }

    if (interaction.isButton() && interaction.customId === 'ticket_reopen') {
        const ticketToReopen = getTicket(interaction.channel.id);
        if (!ticketToReopen) {
            return interaction.reply(E.error('❌ Dieser Kanal ist kein aktives Ticket (mehr).', true));
        }
        try {
            await interaction.deferUpdate();
            const result = await reopenTicket(interaction.channel, interaction.user);
            if (!result.ok) {
                await interaction.followUp(E.error(`❌ ${result.message}`, true));
            } else {
                await interaction.message.delete().catch(() => {});
            }
        } catch (error) {
            await reportInteractionError(interaction, error, 'Ticket erneut öffnen');
        }
        return;
    }

    if (interaction.isButton() && interaction.customId === 'ticket_archive') {
        const ticketToArchive = getTicket(interaction.channel.id);
        if (!ticketToArchive) {
            return interaction.reply(E.error('❌ Dieser Kanal ist kein aktives Ticket.', true));
        }
        if (!canArchiveTicket(interaction.guild, interaction.member, ticketToArchive)) {
            return interaction.reply(E.error('❌ Nur die für dieses Ticket zuständige(n) Rolle(n) oder Administratoren dürfen archivieren.', true));
        }
        if (busyMessage(ticketToArchive)) {
            return interaction.reply(E.error(`❌ ${busyMessage(ticketToArchive)}`, true));
        }
        try {
            await interaction.reply(E.info('🗄️ Dieses Ticket wird archiviert...', interaction.guild.id));
            const result = await archiveTicket(interaction.channel, interaction.user);
            if (!result.ok) {
                await interaction.followUp(E.error(`❌ ${result.message}`, true));
            }
        } catch (error) {
            await reportInteractionError(interaction, error, 'Ticket archivieren');
        }
        return;
    }

    if (interaction.isButton() && interaction.customId === 'ticket_staffthread') {
        const ticketForThread = getTicket(interaction.channel.id);
        if (!ticketForThread) {
            return interaction.reply(E.error('❌ Dieser Kanal ist kein aktives Ticket.', true));
        }
        if (!canArchiveTicket(interaction.guild, interaction.member, ticketForThread)) {
            return interaction.reply(E.error('❌ Nur die für dieses Ticket zuständige(n) Rolle(n) oder Administratoren dürfen dem Team-Thread beitreten.', true));
        }
        try {
            await interaction.deferReply({ flags: [MessageFlags.Ephemeral] });
            const result = await getOrCreateStaffThread(interaction.channel, interaction.member);
            if (!result.ok) {
                await interaction.editReply(E.error(`❌ ${result.message}`));
            } else {
                await interaction.editReply(E.success(`🧵 Du bist jetzt im Team-Thread: ${result.thread.toString()}`));
            }
        } catch (error) {
            await reportInteractionError(interaction, error, 'Team-Thread beitreten');
        }
        return;
    }

    if (interaction.isStringSelectMenu() && interaction.customId === 'ticket_priority') {
        const ticketForPriority = getTicket(interaction.channel.id);
        if (!ticketForPriority) {
            return interaction.reply(E.error('❌ Priorität kann nur in einem Ticket-Kanal gesetzt werden.', true));
        }
        if (busyMessage(ticketForPriority)) {
            return interaction.reply(E.error(`❌ ${busyMessage(ticketForPriority)}`, true));
        }
        if (!isTeamMember(interaction.guild, interaction.member)) {
            return interaction.reply(E.error('❌ Nur das Team darf die Priorität eines Tickets ändern.', true));
        }

        const level = interaction.values[0];
        if (!hasOwn(PRIORITIES, level)) {
            return interaction.reply(E.error('❌ Ungültige Priorität.', true));
        }

        try {
            await respondToPriorityChange(interaction, level);
        } catch (error) {
            await reportInteractionError(interaction, error, 'Ticket-Priorität');
        }
        return;
    }

    if (interaction.customId?.startsWith('tv_')) {
        try {
            await handleTempVoice(interaction);
        } catch (error) {
            await reportInteractionError(interaction, error, 'TempVoice-System');
        }
    }
}

module.exports = {
    name: Events.InteractionCreate,
    route,

    /** Gateway-Eingang: läuft über die InteractionRuntime (Dedupe, Auto-Defer, Metriken). */
    async execute(interaction, client) {
        const runtime = services.get('interactions', { optional: true });
        if (runtime) return runtime.handleGateway(interaction);
        return route(interaction, client);
    },
};
