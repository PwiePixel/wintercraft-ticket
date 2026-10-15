const {
    EmbedBuilder,
    ActionRowBuilder,
    ButtonBuilder,
    ButtonStyle,
    RoleSelectMenuBuilder,
    ChannelSelectMenuBuilder,
    ChannelType,
    ModalBuilder,
    TextInputBuilder,
    TextInputStyle,
} = require('discord.js');
const { getSettings, getBotStatus } = require('./store');
const E = require('./embeds');
const MAX_ROLES = 5;
const ROLE_FIELDS = {
    ticketStaffRoleId: {
        label: 'Fallback-Team-Rolle', emoji: '🎭', multi: false,
        hint: 'Wird als Rückfall-Team-Rolle genutzt (z. B. Pings), falls eine Ticket-Kategorie keine eigene Rolle hat.',
    },
    lookupFullAccessRoleIds: {
        label: 'Lookup-Vollzugriff-Rolle(n)', emoji: '🔎', multi: true,
        hint: 'Wer eine dieser Rollen hat (oder Administrator ist), sieht bei `/lookup` **alle** Daten inkl. E-Mail. ' +
            'Alle anderen Team-Mitglieder sehen nur die Basis-Ansicht (Discord-Name, Minecraft-Name, Art, Status).',
    },
};

const CHANNEL_FIELDS = {
    ticketCategoryId: {
        label: 'Ticket-Kategorie', emoji: '📁', types: [ChannelType.GuildCategory],
        hint: 'Discord-Kategorie, unter der neue Ticket-Kanäle erstellt werden.',
    },
    ticketLogChannelId: {
        label: 'Ticket-Log-Kanal', emoji: '📄', types: [ChannelType.GuildText],
        hint: 'Kanal, in den geschlossene Ticket-Transkripte zusätzlich gepostet werden.',
    },
    modLogChannelId: {
        label: 'Mod-Log-Kanal', emoji: '🛡️', types: [ChannelType.GuildText],
        hint: 'Kanal für alle Moderations-Aktionen (Ban/Kick/Timeout/Warn/...).',
    },
    tempvoiceChannelId: {
        label: 'TempVoice-Kanal', emoji: '🎙️', types: [ChannelType.GuildVoice],
        hint: '"Join to Create"-Sprachkanal für das TempVoice-System.',
    },
};

const ACTIVITY_TYPES = ['playing', 'watching', 'listening', 'competing'];
const ACTIVITY_LABELS = { playing: 'Spielt', watching: 'Schaut', listening: 'Hört', competing: 'Wetteifert in' };
const PRESENCE_LABELS = { online: '🟢 Online', idle: '🌙 Abwesend', dnd: '⛔ Nicht stören', invisible: '⚪ Unsichtbar' };

function ch(id) { return id ? `<#${id}>` : '— nicht gesetzt —'; }
function rl(id) { return id ? `<@&${id}>` : '— nicht gesetzt —'; }
function rlList(ids) { return ids?.length ? ids.map(id => `<@&${id}>`).join(' ') : '— nicht gesetzt —'; }

function describeStatus(status) {
    const presence = PRESENCE_LABELS[status?.presence] || PRESENCE_LABELS.online;
    if (!status?.text) return `${presence} · keine Aktivität gesetzt`;
    return `${presence} · ${ACTIVITY_LABELS[status.type] || 'Spielt'} **${status.text}**`;
}

function renderOverview(guildId) {
    const s = getSettings(guildId);
    const status = getBotStatus();
    const colorHex = typeof s.embedColor === 'number'
        ? `#${s.embedColor.toString(16).padStart(6, '0').toUpperCase()}`
        : '#3498DB (Standard)';

    const embed = new EmbedBuilder()
        .setColor(E.accentColor(guildId))
        .setTitle('🧭 Wintercraft-Bot Setup')
        .setDescription(
            'Richte hier alle wichtigen Einstellungen ein – Button klicken, Rolle/Kanal wählen, fertig.\n' +
            '-# Alternativ geht das auch einzeln über `/config`. Ticket-Panels & Departments: `/create-panel`, `/department`.'
        )
        .addFields(
            { name: '🎭 Fallback-Team-Rolle', value: rl(s.ticketStaffRoleId), inline: true },
            { name: '🔎 Lookup-Vollzugriff', value: rlList(s.lookupFullAccessRoleIds), inline: true },
            { name: '📁 Ticket-Kategorie', value: ch(s.ticketCategoryId), inline: true },
            { name: '📄 Ticket-Log-Kanal', value: ch(s.ticketLogChannelId), inline: true },
            { name: '🛡️ Mod-Log-Kanal', value: ch(s.modLogChannelId), inline: true },
            { name: '🎙️ TempVoice-Kanal', value: ch(s.tempvoiceChannelId), inline: true },
            { name: '🎨 Embed-Farbe', value: colorHex, inline: true },
            { name: '🖥️ Bot-Status', value: describeStatus(status), inline: true },
        );

    const rows = [
        new ActionRowBuilder().addComponents(
            new ButtonBuilder().setCustomId('setup_edit_ticketStaffRoleId').setLabel('Team-Rolle').setEmoji('🎭').setStyle(ButtonStyle.Secondary),
            new ButtonBuilder().setCustomId('setup_edit_lookupFullAccessRoleIds').setLabel('Lookup-Voll-Rolle(n)').setEmoji('🔎').setStyle(ButtonStyle.Secondary),
            new ButtonBuilder().setCustomId('setup_edit_ticketCategoryId').setLabel('Ticket-Kategorie').setEmoji('📁').setStyle(ButtonStyle.Secondary),
            new ButtonBuilder().setCustomId('setup_edit_ticketLogChannelId').setLabel('Ticket-Log').setEmoji('📄').setStyle(ButtonStyle.Secondary),
        ),
        new ActionRowBuilder().addComponents(
            new ButtonBuilder().setCustomId('setup_edit_modLogChannelId').setLabel('Mod-Log').setEmoji('🛡️').setStyle(ButtonStyle.Secondary),
            new ButtonBuilder().setCustomId('setup_edit_tempvoiceChannelId').setLabel('TempVoice-Kanal').setEmoji('🎙️').setStyle(ButtonStyle.Secondary),
            new ButtonBuilder().setCustomId('setup_edit_embedColor').setLabel('Embed-Farbe').setEmoji('🎨').setStyle(ButtonStyle.Secondary),
            new ButtonBuilder().setCustomId('setup_edit_botStatus').setLabel('Bot-Status').setEmoji('🖥️').setStyle(ButtonStyle.Secondary),
        ),
        new ActionRowBuilder().addComponents(
            new ButtonBuilder().setCustomId('setup_refresh').setLabel('Aktualisieren').setEmoji('🔄').setStyle(ButtonStyle.Primary),
            new ButtonBuilder().setCustomId('setup_done').setLabel('Fertig').setEmoji('✅').setStyle(ButtonStyle.Success),
        ),
    ];

    return { embeds: [embed], components: rows };
}

function renderRoleEditor(guildId, field) {
    const meta = ROLE_FIELDS[field];
    const current = getSettings(guildId)[field];

    const embed = new EmbedBuilder()
        .setColor(E.accentColor(guildId))
        .setTitle(`${meta.emoji} ${meta.label}`)
        .setDescription(`${meta.hint}\n\n**Aktuell:** ${meta.multi ? rlList(current) : rl(current)}`);

    const select = new RoleSelectMenuBuilder()
        .setCustomId(`setup_select_${field}`)
        .setPlaceholder(`${meta.label} wählen...`)
        .setMinValues(meta.multi ? 0 : 1)
        .setMaxValues(meta.multi ? MAX_ROLES : 1);

    const rows = [
        new ActionRowBuilder().addComponents(select),
        new ActionRowBuilder().addComponents(
            new ButtonBuilder().setCustomId(`setup_reset_${field}`).setLabel('Zurücksetzen').setEmoji('🗑️').setStyle(ButtonStyle.Danger),
            new ButtonBuilder().setCustomId('setup_back').setLabel('Zurück').setEmoji('🔙').setStyle(ButtonStyle.Secondary),
        ),
    ];

    return { embeds: [embed], components: rows };
}

function renderChannelEditor(guildId, field) {
    const meta = CHANNEL_FIELDS[field];
    const current = getSettings(guildId)[field];

    const embed = new EmbedBuilder()
        .setColor(E.accentColor(guildId))
        .setTitle(`${meta.emoji} ${meta.label}`)
        .setDescription(`${meta.hint}\n\n**Aktuell:** ${ch(current)}`);

    const select = new ChannelSelectMenuBuilder()
        .setCustomId(`setup_select_${field}`)
        .addChannelTypes(...meta.types)
        .setPlaceholder(`${meta.label} wählen...`)
        .setMinValues(1)
        .setMaxValues(1);

    const rows = [
        new ActionRowBuilder().addComponents(select),
        new ActionRowBuilder().addComponents(
            new ButtonBuilder().setCustomId(`setup_reset_${field}`).setLabel('Zurücksetzen').setEmoji('🗑️').setStyle(ButtonStyle.Danger),
            new ButtonBuilder().setCustomId('setup_back').setLabel('Zurück').setEmoji('🔙').setStyle(ButtonStyle.Secondary),
        ),
    ];

    return { embeds: [embed], components: rows };
}

function renderColorModal() {
    const modal = new ModalBuilder().setCustomId('setup_modal_embedColor').setTitle('Embed-Farbe setzen');
    modal.addComponents(new ActionRowBuilder().addComponents(
        new TextInputBuilder()
            .setCustomId('hex')
            .setLabel('Hex-Farbcode')
            .setStyle(TextInputStyle.Short)
            .setRequired(true)
            .setMaxLength(7)
            .setPlaceholder('#3498DB')
    ));
    return modal;
}

function renderStatusEditor(guildId) {
    const status = getBotStatus();

    const embed = new EmbedBuilder()
        .setColor(E.accentColor(guildId))
        .setTitle('🖥️ Bot-Status')
        .setDescription(
            'Wähle den Online-Status oder setze eine Aktivität (z. B. "Schaut über den Server").\n' +
            '-# Der Bot-Status gilt **global** für den gesamten Bot, nicht nur diesen Server.\n\n' +
            `**Aktuell:** ${describeStatus(status)}`
        );

    const rows = [
        new ActionRowBuilder().addComponents(
            new ButtonBuilder().setCustomId('setup_presence_online').setLabel('Online').setEmoji('🟢').setStyle(ButtonStyle.Secondary),
            new ButtonBuilder().setCustomId('setup_presence_idle').setLabel('Abwesend').setEmoji('🌙').setStyle(ButtonStyle.Secondary),
            new ButtonBuilder().setCustomId('setup_presence_dnd').setLabel('Nicht stören').setEmoji('⛔').setStyle(ButtonStyle.Secondary),
            new ButtonBuilder().setCustomId('setup_presence_invisible').setLabel('Unsichtbar').setEmoji('⚪').setStyle(ButtonStyle.Secondary),
        ),
        new ActionRowBuilder().addComponents(
            new ButtonBuilder().setCustomId('setup_edit_activity').setLabel('Aktivität setzen').setEmoji('✏️').setStyle(ButtonStyle.Primary),
            new ButtonBuilder().setCustomId('setup_reset_botStatus').setLabel('Zurücksetzen').setEmoji('🗑️').setStyle(ButtonStyle.Danger),
            new ButtonBuilder().setCustomId('setup_back').setLabel('Zurück').setEmoji('🔙').setStyle(ButtonStyle.Secondary),
        ),
    ];

    return { embeds: [embed], components: rows };
}

function renderActivityModal() {
    const modal = new ModalBuilder().setCustomId('setup_modal_activity').setTitle('Bot-Aktivität setzen');
    modal.addComponents(
        new ActionRowBuilder().addComponents(
            new TextInputBuilder()
                .setCustomId('activity_type')
                .setLabel(`Typ (${ACTIVITY_TYPES.join('/')})`)
                .setStyle(TextInputStyle.Short)
                .setRequired(true)
                .setMaxLength(20)
                .setPlaceholder('watching')
        ),
        new ActionRowBuilder().addComponents(
            new TextInputBuilder()
                .setCustomId('activity_text')
                .setLabel('Text')
                .setStyle(TextInputStyle.Short)
                .setRequired(true)
                .setMaxLength(100)
                .setPlaceholder('über den Server 🛡️')
        ),
    );
    return modal;
}

function renderFinal() {
    return {
        embeds: [E.embed('✅ Setup abgeschlossen! Führe jederzeit erneut `/setup` aus, um Einstellungen zu ändern.', E.COLORS.success)],
        components: [],
    };
}

module.exports = {
    MAX_ROLES,
    ROLE_FIELDS,
    CHANNEL_FIELDS,
    ACTIVITY_TYPES,
    describeStatus,
    renderOverview,
    renderRoleEditor,
    renderChannelEditor,
    renderColorModal,
    renderStatusEditor,
    renderActivityModal,
    renderFinal,
};
