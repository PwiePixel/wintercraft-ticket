const {
    ContainerBuilder,
    TextDisplayBuilder,
    SeparatorBuilder,
    ActionRowBuilder,
    ButtonBuilder,
    ButtonStyle,
    StringSelectMenuBuilder,
    StringSelectMenuOptionBuilder,
    EmbedBuilder,
} = require('discord.js');
const { PRIORITIES, ORDER } = require('./priority');
const { getEmbedColor } = require('./store');

function buildApplicationPanelContainer(guildId, panelId, panelText, categories = []) {
    const container = new ContainerBuilder()
        .setAccentColor(getEmbedColor(guildId))
        .addTextDisplayComponents(
            new TextDisplayBuilder().setContent(panelText)
        );

    const actionRow = new ActionRowBuilder();

    if (categories.length <= 1) {
        const singleButton = new ButtonBuilder()
            .setCustomId(`applicationstart_${panelId}`)
            .setLabel(categories.length === 1 ? categories[0].label : 'Ticket öffnen')
            .setStyle(ButtonStyle.Primary);

        if (categories.length === 1 && categories[0].emoji) {
            singleButton.setEmoji(categories[0].emoji);
        } else {
            singleButton.setEmoji('📩');
        }

        actionRow.addComponents(singleButton);
    } else {
        const selectMenu = new StringSelectMenuBuilder()
            .setCustomId(`application_category_select_${panelId}`)
            .setPlaceholder('Wähle eine Kategorie aus...');
        selectMenu.addOptions(
            new StringSelectMenuOptionBuilder()
                .setLabel('Kategorie auswählen...')
                .setDescription('Setzt die Auswahl zurück – erstellt kein Ticket')
                .setValue(`${panelId}_reset`)
                .setEmoji('📂')
        );

        categories.forEach((cat, index) => {
            const option = new StringSelectMenuOptionBuilder()
                .setLabel(cat.label)
                .setDescription(cat.description || 'Klicke hier für diesen Bereich')
                .setValue(`${panelId}_${index}`);

            if (cat.emoji) option.setEmoji(cat.emoji);
            selectMenu.addOptions(option);
        });

        actionRow.addComponents(selectMenu);
    }

    container.addActionRowComponents(actionRow);
    return container;
}

/**
 * Steuer-Panel im Chat eines TempVoice-Kanals. Zeigt den aktuellen Besitzer und Status
 * und wird bei Änderungen (Sperren, Limit, Besitzerwechsel) aktualisiert.
 */
function buildTempVoicePanel(guildId, { ownerId, locked = false, userLimit = 0 } = {}) {
    const status = locked
        ? '🔒 **Gesperrt** – rein kommen nur der Besitzer, Zugelassene, wer beim Sperren drin war, und die Moderation.'
        : '🔓 **Offen** – alle können beitreten.';
    const limit = userLimit > 0 ? `👥 **Limit:** ${userLimit} Personen` : '👥 **Limit:** keins';
    const container = new ContainerBuilder()
        .setAccentColor(getEmbedColor(guildId))
        .addTextDisplayComponents(
            new TextDisplayBuilder().setContent(
                `# 🎙️ Temp-Voice\n👑 **Besitzer:** <@${ownerId}>\n${status}\n${limit}\n\n` +
                '-# Der Besitzer verwaltet den Kanal mit den Knöpfen unten. Ist er nicht mehr im Kanal, kann ihn jemand mit 🙋 Beanspruchen übernehmen.'
            )
        );

    const row1 = new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId('tv_lock').setLabel('Sperren').setEmoji('🔒').setStyle(ButtonStyle.Danger),
        new ButtonBuilder().setCustomId('tv_unlock').setLabel('Entsperren').setEmoji('🔓').setStyle(ButtonStyle.Success),
        new ButtonBuilder().setCustomId('tv_permit').setLabel('Zulassen').setEmoji('🎟️').setStyle(ButtonStyle.Primary),
        new ButtonBuilder().setCustomId('tv_limit').setLabel('User-Limit').setEmoji('👥').setStyle(ButtonStyle.Secondary),
        new ButtonBuilder().setCustomId('tv_rename').setLabel('Umbenennen').setEmoji('✏️').setStyle(ButtonStyle.Secondary)
    );

    const row2 = new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId('tv_transfer').setLabel('Besitz übertragen').setEmoji('👑').setStyle(ButtonStyle.Primary),
        new ButtonBuilder().setCustomId('tv_kick').setLabel('Kicken').setEmoji('🥾').setStyle(ButtonStyle.Danger),
        new ButtonBuilder().setCustomId('tv_block').setLabel('Blockieren').setEmoji('⛔').setStyle(ButtonStyle.Danger),
        new ButtonBuilder().setCustomId('tv_unblock').setLabel('Entblocken').setEmoji('✅').setStyle(ButtonStyle.Success),
        new ButtonBuilder().setCustomId('tv_claim').setLabel('Beanspruchen').setEmoji('🙋').setStyle(ButtonStyle.Secondary)
    );

    container.addActionRowComponents(row1).addActionRowComponents(row2);
    return container;
}

function buildTicketWelcomeContainer(guildId, userId, categoryName, staffRoleIds = [], meta = {}) {
    const staffLine = staffRoleIds.length > 0
        ? `\nDas Team (${staffRoleIds.map(id => `<@&${id}>`).join(' ')}) wurde benachrichtigt und kümmert sich gleich um dich.`
        : `\nEin Teammitglied wird sich gleich um dein Anliegen kümmern.`;

    const numberLine = meta.ticketNumber
        ? `\n🔢 Ticket **#${meta.ticketNumber}**${meta.userTicketCount ? ` · dein **${meta.userTicketCount}.** Ticket in dieser Kategorie` : ''}`
        : '';

    const container = new ContainerBuilder()
        .setAccentColor(getEmbedColor(guildId))
        .addTextDisplayComponents(
            new TextDisplayBuilder().setContent(
                `# 🎫 Ticket eröffnet\n\nHallo <@${userId}>,\n\n` +
                `willkommen in deinem Ticket für den Bereich **${categoryName}**!${staffLine}${numberLine}\n\n` +
                `Bitte beschreibe dein Anliegen so genau wie möglich.`
            )
        );

    container.addSeparatorComponents(new SeparatorBuilder());

    const prioritySelect = new StringSelectMenuBuilder()
        .setCustomId('ticket_priority')
        .setPlaceholder('🚦 Priorität setzen (nur Team)');

    for (const level of ORDER) {
        const p = PRIORITIES[level];
        prioritySelect.addOptions(
            new StringSelectMenuOptionBuilder()
                .setLabel(p.name)
                .setValue(level)
                .setEmoji(p.emoji)
                .setDescription(`Priorität auf ${p.name} setzen`)
        );
    }

    container
        .addActionRowComponents(new ActionRowBuilder().addComponents(prioritySelect))
        .addActionRowComponents(
            new ActionRowBuilder().addComponents(
                new ButtonBuilder().setCustomId('close_ticket').setLabel('Ticket schließen').setStyle(ButtonStyle.Danger).setEmoji('🔒'),
                new ButtonBuilder().setCustomId('ticket_archive').setLabel('Archivieren').setStyle(ButtonStyle.Secondary).setEmoji('🗄️'),
                new ButtonBuilder().setCustomId('ticket_staffthread').setLabel('Team-Thread').setStyle(ButtonStyle.Secondary).setEmoji('🧵')
            )
        );

    return container;
}

function buildTicketAnswersEmbed(guildId, answers = []) {
    const description = answers
        .map(a => `**${a.question}**\n${a.answer?.trim() || '*(keine Antwort)*'}`)
        .join('\n\n')
        .slice(0, 4000);

    return new EmbedBuilder()
        .setColor(getEmbedColor(guildId))
        .setTitle('📝 Angaben beim Öffnen')
        .setDescription(description);
}

module.exports = {
    buildApplicationPanelContainer,
    buildTempVoicePanel,
    buildTicketWelcomeContainer,
    buildTicketAnswersEmbed,
};
