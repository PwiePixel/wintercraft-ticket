const {
    EmbedBuilder,
    ActionRowBuilder,
    ButtonBuilder,
    ButtonStyle,
    RoleSelectMenuBuilder,
} = require('discord.js');
const { getEmbedColor, saveDepartment } = require('./store');
const { shortId } = require('./id');
const { MAX_ROLES_PER_CATEGORY } = require('./panelBuilder');
const drafts = new Map();
const DRAFT_TTL = 10 * 60 * 1000;

function createDraft({ guildId, name, emoji }) {
    const id = shortId();
    drafts.set(id, {
        id,
        guildId,
        name: name.slice(0, 80),
        emoji: emoji || null,
        createdAt: Date.now(),
    });
    return id;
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

function renderRoleStep(draft) {
    const embed = new EmbedBuilder()
        .setColor(getEmbedColor(draft.guildId))
        .setTitle('🏢 Department erstellen')
        .setDescription(`**Vorschau:** ${draft.emoji || '🏢'} **${draft.name}**`)
        .addFields({ name: '🎯 Nächster Schritt', value: `Wähle 1-${MAX_ROLES_PER_CATEGORY} Team-Rolle(n) für dieses Department.` });

    const roleRow = new ActionRowBuilder().addComponents(
        new RoleSelectMenuBuilder()
            .setCustomId(`dept_role_${draft.id}`)
            .setPlaceholder(`Team-Rolle(n) für "${draft.name}" wählen...`)
            .setMinValues(1)
            .setMaxValues(MAX_ROLES_PER_CATEGORY)
    );

    const buttonRow = new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId(`dept_cancel_${draft.id}`).setLabel('Abbrechen').setEmoji('❌').setStyle(ButtonStyle.Danger)
    );

    return { embeds: [embed], components: [roleRow, buttonRow] };
}

function finalizeDepartment(draft, roleIds) {
    const data = {
        guildId: draft.guildId,
        name: draft.name,
        emoji: draft.emoji,
        roleIds: roleIds.slice(0, MAX_ROLES_PER_CATEGORY),
        createdAt: Date.now(),
    };
    saveDepartment(draft.id, data);
    return { id: draft.id, ...data };
}

module.exports = {
    createDraft,
    getDraft,
    deleteDraft,
    renderRoleStep,
    finalizeDepartment,
};
