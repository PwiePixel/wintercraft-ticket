const { SlashCommandBuilder, PermissionFlagsBits, EmbedBuilder, ChannelType, MessageFlags } = require('discord.js');
const { getSettings, updateSettings, MAX_STAFF_ROLES } = require('../../utils/store');
const { renderRoleEditor } = require('../../utils/setupWizard');
const { scheduleStaffRoleSync } = require('../../utils/ticket');
const E = require('../../utils/embeds');

const HEX_PATTERN = /^#?([0-9a-f]{6})$/i;

module.exports = {
    data: new SlashCommandBuilder()
        .setName('config')
        .setDescription('Konfiguriert den Bot für diesen Server.')
        .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
        .addSubcommand(s => s.setName('view').setDescription('Zeigt die aktuelle Konfiguration an.'))
        .addSubcommand(s => s.setName('team-roles').setDescription('Standard-Team-Rollen per Auswahlmenü festlegen (mehrere möglich, Zugriff auf alle Tickets).'))
        .addSubcommand(s => s.setName('ticket-staff-role').setDescription('Fügt eine Standard-Team-Rolle hinzu (Zugriff auf alle Tickets aller Kategorien).')
            .addRoleOption(o => o.setName('rolle').setDescription('Die Rolle').setRequired(true)))
        .addSubcommand(s => s.setName('ticket-log').setDescription('Kanal für Ticket-Transkripte.')
            .addChannelOption(o => o.setName('kanal').setDescription('Der Kanal').addChannelTypes(ChannelType.GuildText).setRequired(true)))
        .addSubcommand(s => s.setName('ticket-category').setDescription('Discord-Kategorie, unter der Ticket-Kanäle erstellt werden.')
            .addChannelOption(o => o.setName('kategorie').setDescription('Die Kanal-Kategorie').addChannelTypes(ChannelType.GuildCategory).setRequired(true)))
        .addSubcommand(s => s.setName('mod-log').setDescription('Kanal für Moderations-Logs.')
            .addChannelOption(o => o.setName('kanal').setDescription('Der Kanal').addChannelTypes(ChannelType.GuildText).setRequired(true)))
        .addSubcommand(s => s.setName('tempvoice-channel').setDescription('"Join to Create"-Sprachkanal für das TempVoice-System.')
            .addChannelOption(o => o.setName('kanal').setDescription('Der Sprachkanal').addChannelTypes(ChannelType.GuildVoice).setRequired(true)))
        .addSubcommand(s => s.setName('embed-color').setDescription('Setzt die Akzentfarbe für Panels & Embeds (Standard: #3498DB).')
            .addStringOption(o => o.setName('hex').setDescription('Hex-Farbcode, z. B. #3498DB').setRequired(true)))
        .addSubcommand(s => s.setName('auto-archive-hours').setDescription('Nach wie vielen Stunden ein weich geschlossenes Ticket automatisch archiviert wird (Standard: 48).')
            .addIntegerOption(o => o.setName('stunden').setDescription('Stunden ohne "Erneut öffnen"').setRequired(true).setMinValue(1).setMaxValue(720)))
        .addSubcommand(s => s.setName('ticket-limit').setDescription('Max. gleichzeitig offene Tickets pro Nutzer und Kategorie (Standard: 1, 0 = unbegrenzt).')
            .addIntegerOption(o => o.setName('anzahl').setDescription('0 = unbegrenzt').setRequired(true).setMinValue(0).setMaxValue(10)))
        .addSubcommand(s => s.setName('reset').setDescription('Setzt eine Einstellung zurück.')
            .addStringOption(o => o.setName('einstellung').setDescription('Welche Einstellung?').setRequired(true).addChoices(
                { name: 'Standard-Team-Rollen (alle entfernen)', value: 'ticketStaffRoleId' },
                { name: 'Ticket-Log-Kanal', value: 'ticketLogChannelId' },
                { name: 'Ticket-Kategorie', value: 'ticketCategoryId' },
                { name: 'Mod-Log-Kanal', value: 'modLogChannelId' },
                { name: 'TempVoice-Kanal', value: 'tempvoiceChannelId' },
                { name: 'Embed-Farbe', value: 'embedColor' },
                { name: 'Auto-Archivierung (Stunden)', value: 'autoArchiveHours' },
                { name: 'Ticket-Limit pro Kategorie', value: 'openTicketLimitPerCategory' },
            ))),

    async execute(interaction) {
        const sub = interaction.options.getSubcommand();
        const guildId = interaction.guild.id;

        if (sub === 'view') {
            const s = getSettings(guildId);
            const ch = (id) => (id ? `<#${id}>` : '— nicht gesetzt —');
            const colorHex = typeof s.embedColor === 'number'
                ? `#${s.embedColor.toString(16).padStart(6, '0').toUpperCase()}`
                : '#3498DB (Standard)';

            const embed = new EmbedBuilder()
                .setColor(E.accentColor(guildId))
                .setTitle('⚙️ Bot-Konfiguration')
                .addFields(
                    { name: '🎨 Embed-Farbe', value: colorHex, inline: true },
                    { name: '🎫 Standard-Team-Rollen', value: s.ticketStaffRoleIds.length ? s.ticketStaffRoleIds.map(id => `<@&${id}>`).join(' ') : '— nicht gesetzt —', inline: true },
                    { name: '📄 Ticket-Log', value: ch(s.ticketLogChannelId), inline: true },
                    { name: '📁 Ticket-Kategorie', value: ch(s.ticketCategoryId), inline: true },
                    { name: '🛡️ Mod-Log', value: ch(s.modLogChannelId), inline: true },
                    { name: '🎙️ TempVoice-Kanal', value: ch(s.tempvoiceChannelId), inline: true },
                    { name: '🗄️ Auto-Archivierung', value: `${s.autoArchiveHours || 48}h nach dem Schließen`, inline: true },
                    { name: '🎫 Ticket-Limit', value: s.openTicketLimitPerCategory > 0 ? `${s.openTicketLimitPerCategory} offene(s) pro Nutzer & Kategorie` : 'unbegrenzt', inline: true },
                );

            return interaction.reply({ embeds: [embed], flags: [MessageFlags.Ephemeral] });
        }

        if (sub === 'team-roles') {
            // Gleiches Auswahlmenü wie in /setup (mehrere Rollen, aktuelle Auswahl vorbelegt).
            return interaction.reply({ ...renderRoleEditor(guildId, 'ticketStaffRoleIds'), flags: [MessageFlags.Ephemeral] });
        }

        let patch = {};
        let confirmation = '';

        switch (sub) {
            case 'ticket-staff-role': {
                const role = interaction.options.getRole('rolle');
                if (role.id === guildId || role.managed) {
                    return interaction.reply(E.error(`❌ Die Rolle **${role.name}** kann nicht als Team-Rolle genutzt werden.`, true));
                }
                const current = getSettings(guildId).ticketStaffRoleIds;
                if (current.includes(role.id)) {
                    return interaction.reply(E.info(`ℹ️ <@&${role.id}> ist bereits eine Standard-Team-Rolle.`, guildId, true));
                }
                if (current.length >= MAX_STAFF_ROLES) {
                    return interaction.reply(E.error(`❌ Es sind höchstens ${MAX_STAFF_ROLES} Standard-Team-Rollen möglich. Entferne zuerst eine Rolle über \`/config team-roles\`.`, true));
                }
                patch = { ticketStaffRoleIds: [...current, role.id] };
                confirmation = `✅ <@&${role.id}> ist jetzt Standard-Team-Rolle (Zugriff auf alle Tickets).\n` +
                    `**Alle Standard-Team-Rollen:** ${patch.ticketStaffRoleIds.map(id => `<@&${id}>`).join(' ')}\n` +
                    '-# Bestehende Tickets werden im Hintergrund angepasst.';
                break;
            }
            case 'ticket-log':
                patch = { ticketLogChannelId: interaction.options.getChannel('kanal').id };
                confirmation = `✅ Ticket-Log-Kanal auf <#${patch.ticketLogChannelId}> gesetzt.`;
                break;
            case 'ticket-category':
                patch = { ticketCategoryId: interaction.options.getChannel('kategorie').id };
                confirmation = `✅ Ticket-Kanäle werden ab jetzt unter <#${patch.ticketCategoryId}> erstellt.`;
                break;
            case 'mod-log':
                patch = { modLogChannelId: interaction.options.getChannel('kanal').id };
                confirmation = `✅ Mod-Log-Kanal auf <#${patch.modLogChannelId}> gesetzt.`;
                break;
            case 'tempvoice-channel':
                patch = { tempvoiceChannelId: interaction.options.getChannel('kanal').id };
                confirmation = `✅ TempVoice-Join-Kanal auf <#${patch.tempvoiceChannelId}> gesetzt. Wer diesen Kanal betritt, bekommt einen eigenen Sprachkanal.`;
                break;
            case 'embed-color': {
                const hex = interaction.options.getString('hex').trim();
                const match = hex.match(HEX_PATTERN);
                if (!match) {
                    return interaction.reply(E.error('❌ Ungültiger Hex-Code. Beispiel: `#3498DB` oder `3498DB`.', true));
                }
                patch = { embedColor: parseInt(match[1], 16) };
                confirmation = `✅ Embed-Farbe auf \`#${match[1].toUpperCase()}\` gesetzt.`;
                break;
            }
            case 'auto-archive-hours':
                patch = { autoArchiveHours: interaction.options.getInteger('stunden') };
                confirmation = `✅ Weich geschlossene Tickets werden ab jetzt nach **${patch.autoArchiveHours}h** ohne "Erneut öffnen" automatisch archiviert.`;
                break;
            case 'ticket-limit': {
                const limit = interaction.options.getInteger('anzahl');
                patch = { openTicketLimitPerCategory: limit };
                confirmation = limit > 0
                    ? `✅ Pro Nutzer und Kategorie sind ab jetzt höchstens **${limit}** offene(s) Ticket(s) möglich (Schutz vor Doppel-Tickets).`
                    : '✅ Das Ticket-Limit ist deaktiviert (unbegrenzt). Mehrfachklicks werden weiterhin abgefangen.';
                break;
            }
            case 'reset': {
                const key = interaction.options.getString('einstellung');
                // Zurücksetzen = Standardwert (Default-Einstellungen gelten wieder).
                patch = { [key]: key === 'openTicketLimitPerCategory' ? 1 : key === 'autoArchiveHours' ? 48 : null };
                confirmation = '✅ Einstellung wurde zurückgesetzt.';
                break;
            }
        }

        updateSettings(guildId, patch);
        if ('ticketStaffRoleIds' in patch || 'ticketStaffRoleId' in patch) {
            await scheduleStaffRoleSync(guildId).catch(error => console.error('Abgleich der Standard-Team-Rollen fehlgeschlagen:', error.message));
        }
        return interaction.reply(E.success(confirmation, true));
    },
};
