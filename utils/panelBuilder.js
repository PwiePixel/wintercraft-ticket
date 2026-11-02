const {
    EmbedBuilder,
    ActionRowBuilder,
    ButtonBuilder,
    ButtonStyle,
    ChannelSelectMenuBuilder,
    RoleSelectMenuBuilder,
    StringSelectMenuBuilder,
    StringSelectMenuOptionBuilder,
    ChannelType,
} = require('discord.js');
const { buildApplicationPanelContainer } = require('./v2-embeds');
const { getEmbedColor, savePanel, getPanel, getDepartmentsByGuild } = require('./store');
const { shortId } = require('./id');
const drafts = new Map();
const MAX_ROLES_PER_CATEGORY = 5;
const MAX_QUESTIONS = 5;
const MAX_CATEGORIES = 24;
// Gleiche Grenzen wie im Formular von /create-panel
const MAX_PANEL_TEXT = 3500;
const MAX_PANEL_NAME = 80;
const DRAFT_TTL = 30 * 60 * 1000;

function baseDraft({ id, guildId, text, name, channelId, ownerId }) {
    return {
        id,
        guildId,
        text,
        name: name || null,
        categories: [],
        channelId: channelId || null,
        ownerId,
        pendingRoleCategoryIndex: null,
        lastCategoryIndex: null,
        editingCategoryIndex: null,
        editingExistingPanel: false,
        originalChannelId: null,
        originalMessageId: null,
        createdAt: Date.now(),
    };
}

function createDraft({ guildId, text, name, channelId, ownerId }) {
    const id = shortId();
    drafts.set(id, baseDraft({ id, guildId, text, name, channelId, ownerId }));
    return id;
}

function loadPanelIntoDraft(panelId, panel, { ownerId }) {
    const draft = baseDraft({
        id: panelId,
        guildId: panel.guildId,
        text: panel.text || '',
        name: panel.name || null,
        channelId: panel.channelId || null,
        ownerId,
    });

    draft.categories = (panel.categories || []).map(c => ({
        id: c.id || shortId(),
        label: c.label,
        description: c.description,
        emoji: c.emoji || null,
        roleIds: c.roleIds || [],
        logChannelId: c.logChannelId || null,
        questions: c.questions || [],
    }));

    draft.editingExistingPanel = true;
    draft.originalChannelId = panel.channelId || null;
    draft.originalMessageId = panel.messageId || null;

    drafts.set(panelId, draft);
    return panelId;
}

function getDraft(id) {
    const draft = drafts.get(id);
    if (!draft) return null;
    if (Date.now() - draft.createdAt > DRAFT_TTL) {
        drafts.delete(id);
        return null;
    }
    return draft;
}

function deleteDraft(id) {
    drafts.delete(id);
}

/** Entfernt abgelaufene Entwürfe (verhindert langsames Anwachsen des Speichers). */
function pruneExpiredDrafts(now = Date.now()) {
    let removed = 0;
    for (const [id, draft] of drafts) {
        if (now - draft.createdAt > DRAFT_TTL) {
            drafts.delete(id);
            removed++;
        }
    }
    return removed;
}

/** Panel-Text und internen Namen ändern (Button „Panel-Text“ im Builder). Leerer Text wird abgelehnt. */
function updatePanelText(draft, { text, name }) {
    if (typeof text !== 'string' || !text.trim()) return false;
    draft.text = text;
    draft.name = name?.trim() ? name.trim().slice(0, MAX_PANEL_NAME) : null;
    return true;
}

function addCategory(draft, { name, description, emoji, questions = [] }) {
    draft.categories.push({
        id: shortId(),
        label: name.slice(0, 100),
        description: (description || 'Klicke hier für diesen Bereich').slice(0, 100),
        emoji: emoji || null,
        roleIds: [],
        logChannelId: null,
        questions: questions.map(q => q.trim().slice(0, 200)).filter(Boolean).slice(0, MAX_QUESTIONS),
    });
    draft.pendingRoleCategoryIndex = draft.categories.length - 1;
    draft.lastCategoryIndex = draft.categories.length - 1;
}

function removeLastCategory(draft) {
    draft.categories.pop();
    if (draft.pendingRoleCategoryIndex !== null && draft.pendingRoleCategoryIndex >= draft.categories.length) {
        draft.pendingRoleCategoryIndex = null;
    }
    if (draft.lastCategoryIndex !== null && draft.lastCategoryIndex >= draft.categories.length) {
        draft.lastCategoryIndex = null;
    }
    if (draft.editingCategoryIndex !== null && draft.editingCategoryIndex >= draft.categories.length) {
        draft.editingCategoryIndex = null;
    }
}

function assignPendingCategoryRoles(draft, roleIds) {
    const idx = draft.pendingRoleCategoryIndex;
    if (idx === null || !draft.categories[idx]) return false;
    draft.categories[idx].roleIds = roleIds.slice(0, MAX_ROLES_PER_CATEGORY);
    draft.pendingRoleCategoryIndex = null;
    return true;
}

function assignPendingCategoryLogChannel(draft, channelId) {
    const idx = draft.lastCategoryIndex;
    if (idx === null || !draft.categories[idx]) return false;
    draft.categories[idx].logChannelId = channelId;
    return true;
}

function startEditingCategory(draft, index) {
    if (draft.pendingRoleCategoryIndex !== null) return false;
    if (index < 0 || !draft.categories[index]) return false;
    draft.editingCategoryIndex = index;
    return true;
}

function stopEditingCategory(draft) {
    draft.editingCategoryIndex = null;
}

function updateEditingCategoryDetails(draft, { name, description, emoji }) {
    const idx = draft.editingCategoryIndex;
    if (idx === null || !draft.categories[idx]) return false;
    draft.categories[idx].label = name.slice(0, 100);
    draft.categories[idx].description = (description || 'Klicke hier für diesen Bereich').slice(0, 100);
    draft.categories[idx].emoji = emoji || null;
    return true;
}

function updateEditingCategoryRoles(draft, roleIds) {
    const idx = draft.editingCategoryIndex;
    if (idx === null || !draft.categories[idx]) return false;
    draft.categories[idx].roleIds = roleIds.slice(0, MAX_ROLES_PER_CATEGORY);
    return true;
}

function updateEditingCategoryLogChannel(draft, channelId) {
    const idx = draft.editingCategoryIndex;
    if (idx === null || !draft.categories[idx]) return false;
    draft.categories[idx].logChannelId = channelId;
    return true;
}

function updateEditingCategoryQuestions(draft, questions) {
    const idx = draft.editingCategoryIndex;
    if (idx === null || !draft.categories[idx]) return false;
    draft.categories[idx].questions = questions
        .filter(q => q && q.trim())
        .map(q => q.trim().slice(0, 200))
        .slice(0, MAX_QUESTIONS);
    return true;
}

function removeEditingCategory(draft) {
    const idx = draft.editingCategoryIndex;
    if (idx === null || !draft.categories[idx]) return false;

    draft.categories.splice(idx, 1);
    draft.editingCategoryIndex = null;

    if (draft.pendingRoleCategoryIndex !== null) {
        if (draft.pendingRoleCategoryIndex === idx) draft.pendingRoleCategoryIndex = null;
        else if (draft.pendingRoleCategoryIndex > idx) draft.pendingRoleCategoryIndex--;
    }
    if (draft.lastCategoryIndex !== null) {
        if (draft.lastCategoryIndex === idx) draft.lastCategoryIndex = null;
        else if (draft.lastCategoryIndex > idx) draft.lastCategoryIndex--;
    }

    return true;
}

function buildFinalPanel(draft) {
    const existing = getPanel(draft.id);
    savePanel(draft.id, {
        guildId: draft.guildId,
        text: draft.text,
        name: draft.name || null,
        channelId: existing?.channelId || null,
        messageId: existing?.messageId || null,
        categories: draft.categories.map(c => ({
            id: c.id,
            label: c.label,
            description: c.description,
            emoji: c.emoji,
            roleIds: c.roleIds,
            logChannelId: c.logChannelId || null,
            questions: c.questions || [],
        })),
    });

    const displayCategories = draft.categories.map(c => ({
        label: c.label,
        description: c.description,
        emoji: c.emoji,
    }));

    return buildApplicationPanelContainer(draft.guildId, draft.id, draft.text, displayCategories);
}

function recordPublishedMessage(panelId, channelId, messageId) {
    const panel = getPanel(panelId);
    if (!panel) return;
    savePanel(panelId, { ...panel, channelId, messageId });
}

function renderCategoryEditor(draft) {
    const idx = draft.editingCategoryIndex;
    const cat = draft.categories[idx];

    const embed = new EmbedBuilder()
        .setColor(getEmbedColor(draft.guildId))
        .setTitle(`✏️ Kategorie bearbeiten: ${cat.emoji || '📁'} ${cat.label}`)
        .setDescription(cat.description)
        .addFields(
            { name: '🎯 Team-Rolle(n)', value: cat.roleIds.length ? cat.roleIds.map(id => `<@&${id}>`).join(' ') : '⚠️ *keine zugewiesen*', inline: true },
            { name: '📄 Log-Kanal', value: cat.logChannelId ? `<#${cat.logChannelId}>` : '— globaler Standard —', inline: true },
            { name: '📝 Formular-Fragen', value: cat.questions?.length ? `${cat.questions.length} Frage(n) konfiguriert` : '— keine —', inline: true }
        );

    const departments = getDepartmentsByGuild(draft.guildId);
    const rows = [];

    if (departments.length > 0) {
        const deptSelect = new StringSelectMenuBuilder()
            .setCustomId(`pb_editdept_${draft.id}`)
            .setPlaceholder('🏢 Department übernehmen...');

        for (const dept of departments.slice(0, 25)) {
            const option = new StringSelectMenuOptionBuilder()
                .setLabel(dept.name)
                .setValue(dept.id)
                .setDescription(`${dept.roleIds.length} Rolle(n)`);
            if (dept.emoji) option.setEmoji(dept.emoji);
            deptSelect.addOptions(option);
        }

        rows.push(new ActionRowBuilder().addComponents(deptSelect));
    }

    rows.push(new ActionRowBuilder().addComponents(
        new RoleSelectMenuBuilder()
            .setCustomId(`pb_editrole_${draft.id}`)
            .setPlaceholder('...oder Team-Rolle(n) manuell ändern')
            .setMinValues(1)
            .setMaxValues(MAX_ROLES_PER_CATEGORY)
    ));

    rows.push(new ActionRowBuilder().addComponents(
        new ChannelSelectMenuBuilder()
            .setCustomId(`pb_editlog_${draft.id}`)
            .addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement)
            .setPlaceholder(cat.logChannelId ? '📄 Log-Kanal ändern...' : '📄 Log-Kanal setzen (optional)...')
            .setMinValues(1)
            .setMaxValues(1)
    ));

    rows.push(new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId(`pb_editdetails_${draft.id}`).setLabel('Name/Beschr./Emoji').setEmoji('✏️').setStyle(ButtonStyle.Secondary),
        new ButtonBuilder().setCustomId(`pb_editquestions_${draft.id}`).setLabel('Formular-Fragen').setEmoji('📝').setStyle(ButtonStyle.Secondary),
        new ButtonBuilder().setCustomId(`pb_editremove_${draft.id}`).setLabel('Kategorie löschen').setEmoji('🗑️').setStyle(ButtonStyle.Danger),
        new ButtonBuilder().setCustomId(`pb_editdone_${draft.id}`).setLabel('Fertig').setEmoji('✅').setStyle(ButtonStyle.Success)
    ));

    return { embeds: [embed], components: rows };
}

/** Anzeigename eines Panels: interner Name, sonst der Anfang des Panel-Texts. */
function panelLabel(panel) {
    const label = panel.name || panel.text?.replace(/[#*_`>]/g, '').replace(/\s+/g, ' ').trim().slice(0, 90);
    return (label || 'Unbenanntes Panel').slice(0, 100);
}

/** Auswahlmenü mit den Panels eines Servers (für /edit-panel und /delete-panel). */
function buildPanelSelect(panels, guild, { customId, placeholder }) {
    const select = new StringSelectMenuBuilder().setCustomId(customId).setPlaceholder(placeholder);
    for (const panel of panels.slice(0, 25)) {
        // Erwähnungen wie <#id> zeigt Discord in Auswahlmenüs nicht an – daher der Kanalname.
        const channelName = panel.channelId ? guild.channels.cache.get(panel.channelId)?.name : null;
        select.addOptions(
            new StringSelectMenuOptionBuilder()
                .setLabel(panelLabel(panel))
                .setValue(panel.id)
                .setDescription(`${panel.categories?.length || 0} Kategorie(n)${channelName ? ` · in #${channelName}` : ''}`.slice(0, 100))
        );
    }
    return select;
}

function renderBuilder(draft) {
    if (draft.editingCategoryIndex !== null) {
        return renderCategoryEditor(draft);
    }

    const catList = draft.categories.length
        ? draft.categories.map((c, i) => {
            const roles = c.roleIds.length
                ? c.roleIds.map(id => `<@&${id}>`).join(' ')
                : '⚠️ *keine Team-Rolle zugewiesen*';
            const logLine = c.logChannelId ? `\n　　📄 Log: <#${c.logChannelId}>` : '';
            const questionsLine = c.questions?.length ? `\n　　📝 ${c.questions.length} Formular-Frage(n)` : '';
            return `**${i + 1}.** ${c.emoji || '📁'} **${c.label}** — ${c.description}\n　　🎯 ${roles}${logLine}${questionsLine}`;
        }).join('\n')
        : '*Noch keine Kategorie – füge mindestens eine hinzu.*';

    const embed = new EmbedBuilder()
        .setColor(getEmbedColor(draft.guildId))
        .setTitle(draft.editingExistingPanel ? '🛠️ Ticket-Panel bearbeiten' : '🛠️ Ticket-Panel Builder')
        .setDescription(`**Panel-Text (Vorschau):**\n${draft.text.slice(0, 1500) || '*leer*'}`)
        .addFields(
            { name: `📂 Kategorien (${draft.categories.length}/${MAX_CATEGORIES})`, value: catList.slice(0, 1024) },
            { name: '📍 Zielkanal', value: draft.channelId ? `<#${draft.channelId}>` : '*Bitte auswählen*' }
        )
        .setFooter({ text: draft.editingExistingPanel ? 'Veröffentlichen aktualisiert die bestehende Panel-Nachricht' : 'Bei 1 Kategorie → Button · bei mehreren → Auswahlmenü' });

    const rows = [];

    if (draft.pendingRoleCategoryIndex !== null) {
        const pending = draft.categories[draft.pendingRoleCategoryIndex];
        const departments = getDepartmentsByGuild(draft.guildId);

        const hint = departments.length > 0
            ? `Wähle ein vorhandenes **Department** ODER manuell 1-${MAX_ROLES_PER_CATEGORY} Team-Rolle(n) für **${pending?.label}**.`
            : `Wähle 1-${MAX_ROLES_PER_CATEGORY} Team-Rolle(n) für **${pending?.label}**. Tipp: Mit \`/department create\` lassen sich Rollen-Gruppen für die Zukunft speichern.`;
        embed.addFields({ name: '🎯 Nächster Schritt', value: hint });

        if (departments.length > 0) {
            const deptSelect = new StringSelectMenuBuilder()
                .setCustomId(`pb_catdept_${draft.id}`)
                .setPlaceholder('🏢 Vorhandenes Department übernehmen...');

            for (const dept of departments.slice(0, 25)) {
                const option = new StringSelectMenuOptionBuilder()
                    .setLabel(dept.name)
                    .setValue(dept.id)
                    .setDescription(`${dept.roleIds.length} Rolle(n)`);
                if (dept.emoji) option.setEmoji(dept.emoji);
                deptSelect.addOptions(option);
            }

            rows.push(new ActionRowBuilder().addComponents(deptSelect));
        }

        rows.push(new ActionRowBuilder().addComponents(
            new RoleSelectMenuBuilder()
                .setCustomId(`pb_catrole_${draft.id}`)
                .setPlaceholder(`...oder Team-Rolle(n) manuell wählen`)
                .setMinValues(1)
                .setMaxValues(MAX_ROLES_PER_CATEGORY)
        ));
    }

    if (draft.lastCategoryIndex !== null) {
        const logTarget = draft.categories[draft.lastCategoryIndex];
        if (draft.pendingRoleCategoryIndex === null) {
            embed.addFields({
                name: '📄 Optional',
                value: `Eigenen Log-Kanal für **${logTarget?.label}** wählen (sonst gilt der globale Standard).`,
            });
        }

        rows.push(new ActionRowBuilder().addComponents(
            new ChannelSelectMenuBuilder()
                .setCustomId(`pb_catlog_${draft.id}`)
                .addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement)
                .setPlaceholder(logTarget?.logChannelId
                    ? `📄 Eigener Log-Kanal für "${logTarget.label}" ausgewählt (ändern)`
                    : `📄 Eigener Log-Kanal für "${logTarget?.label}" (optional)...`)
                .setMinValues(1)
                .setMaxValues(1)
        ));
    }

    if (draft.pendingRoleCategoryIndex === null && draft.categories.length > 0) {
        const editSelect = new StringSelectMenuBuilder()
            .setCustomId(`pb_editpick_${draft.id}`)
            .setPlaceholder('✏️ Kategorie zum Bearbeiten wählen...');

        draft.categories.slice(0, 25).forEach((c, i) => {
            const option = new StringSelectMenuOptionBuilder()
                .setLabel(c.label)
                .setValue(String(i))
                .setDescription(c.description.slice(0, 100));
            if (c.emoji) option.setEmoji(c.emoji);
            editSelect.addOptions(option);
        });

        rows.push(new ActionRowBuilder().addComponents(editSelect));
    }

    rows.push(new ActionRowBuilder().addComponents(
        new ChannelSelectMenuBuilder()
            .setCustomId(`pb_channel_${draft.id}`)
            .addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement)
            .setPlaceholder('Zielkanal für das Panel wählen...')
            .setMinValues(1)
            .setMaxValues(1)
    ));

    const missingRoles = draft.categories.some(c => c.roleIds.length === 0);
    const canPublish = draft.categories.length > 0 && draft.channelId && !missingRoles && draft.pendingRoleCategoryIndex === null;

    rows.push(new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId(`pb_addcat_${draft.id}`).setLabel('Kategorie hinzufügen').setEmoji('➕').setStyle(ButtonStyle.Primary).setDisabled(draft.categories.length >= MAX_CATEGORIES),
        new ButtonBuilder().setCustomId(`pb_delcat_${draft.id}`).setLabel('Letzte entfernen').setEmoji('➖').setStyle(ButtonStyle.Secondary).setDisabled(draft.categories.length === 0),
        new ButtonBuilder().setCustomId(`pb_edittext_${draft.id}`).setLabel('Panel-Text').setEmoji('✏️').setStyle(ButtonStyle.Secondary),
        new ButtonBuilder().setCustomId(`pb_publish_${draft.id}`).setLabel(draft.editingExistingPanel ? 'Aktualisieren' : 'Veröffentlichen').setEmoji('✅').setStyle(ButtonStyle.Success).setDisabled(!canPublish),
        new ButtonBuilder().setCustomId(`pb_cancel_${draft.id}`).setLabel('Abbrechen').setEmoji('❌').setStyle(ButtonStyle.Danger)
    ));

    return { embeds: [embed], components: rows };
}

module.exports = {
    MAX_ROLES_PER_CATEGORY,
    MAX_CATEGORIES,
    MAX_QUESTIONS,
    MAX_PANEL_TEXT,
    MAX_PANEL_NAME,
    createDraft,
    loadPanelIntoDraft,
    getDraft,
    deleteDraft,
    pruneExpiredDrafts,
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
    panelLabel,
    buildPanelSelect,
};
