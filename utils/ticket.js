const { EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle, PermissionFlagsBits, ChannelType } = require('discord.js');
const { getSettings, getTicket, saveTicket, deleteTicket, addTicketHistory, getAllTicketsFlat } = require('./store');
const { generateTranscript } = require('./transcript');
const { getPriorityFromName, stripPriorityPrefix } = require('./priority');
const DELETE_DELAY_MS = 5000;
const SWEEP_INTERVAL_MS = 5 * 60 * 1000;
const OPENER_PERMS = [
    PermissionFlagsBits.ViewChannel,
    PermissionFlagsBits.SendMessages,
    PermissionFlagsBits.ReadMessageHistory,
    PermissionFlagsBits.AttachFiles,
    PermissionFlagsBits.EmbedLinks,
];

const STAFF_PERMS = [...OPENER_PERMS, PermissionFlagsBits.ManageMessages];

function buildTranscriptLinkRow(transcript) {
    return new ActionRowBuilder().addComponents(
        new ButtonBuilder().setStyle(ButtonStyle.Link).setURL(transcript.viewUrl).setLabel('Online ansehen').setEmoji('🔗'),
        new ButtonBuilder().setStyle(ButtonStyle.Link).setURL(transcript.downloadUrl).setLabel('HTML herunterladen').setEmoji('⬇️'),
        new ButtonBuilder().setStyle(ButtonStyle.Link).setURL(transcript.downloadTextUrl).setLabel('TXT herunterladen').setEmoji('📄')
    );
}

async function archiveTicket(channel, closer) {
    const ticket = getTicket(channel?.id);
    if (!channel || !ticket) {
        return { ok: false, message: 'Dieser Kanal ist kein aktives Ticket.' };
    }

    const settings = getSettings(channel.guild.id);
    const priority = getPriorityFromName(channel.name);
    const displayName = stripPriorityPrefix(channel.name);

    let transcript = null;
    try {
        transcript = await generateTranscript(channel, {
            guildId: channel.guild.id,
            openerId: ticket.openerId,
            roleIds: ticket.roleIds || [],
            ticketNumber: ticket.ticketNumber || null,
        });
    } catch (error) {
        console.error('Transkript konnte nicht erstellt werden:', error.message);
    }

    const linkRow = transcript ? buildTranscriptLinkRow(transcript) : null;
    const targetLogChannelId = ticket.logChannelId || settings.ticketLogChannelId;
    if (targetLogChannelId && transcript) {
        const logChannel = channel.guild.channels.cache.get(targetLogChannelId)
            || await channel.guild.channels.fetch(targetLogChannelId).catch(() => null);

        if (logChannel) {
            const embed = new EmbedBuilder()
                .setColor(priority ? priority.color : 0x3498db)
                .setTitle('🎫 Ticket archiviert')
                .addFields(
                    { name: 'Ticket', value: ticket.ticketNumber ? `#${displayName} (#${String(ticket.ticketNumber).padStart(4, '0')})` : `#${displayName}`, inline: true },
                    { name: 'Ersteller', value: `<@${ticket.openerId}>`, inline: true },
                    { name: 'Archiviert von', value: `<@${closer.id}>`, inline: true },
                    { name: 'Team-Rolle(n)', value: ticket.roleIds?.length ? ticket.roleIds.map(id => `<@&${id}>`).join(' ') : '— keine —', inline: true },
                    { name: 'Priorität', value: priority ? `${priority.emoji} ${priority.name}` : '— nicht gesetzt —', inline: true }
                )
                .setTimestamp();

            await logChannel.send({
                embeds: [embed],
                files: [transcript.attachment, transcript.textAttachment],
                components: [linkRow],
            }).catch(err => console.error('Log-Kanal Fehler:', err.message));
        }
    }

    deleteTicket(channel.id);

    if (transcript) {
        addTicketHistory({
            id: transcript.id,
            guildId: channel.guild.id,
            openerId: ticket.openerId,
            label: ticket.label || displayName,
            ticketNumber: ticket.ticketNumber || null,
            priority: priority ? priority.level : null,
            closedBy: closer.id,
            closedAt: Date.now(),
        });

        await channel.send({
            embeds: [new EmbedBuilder().setColor(0xed4245).setDescription(
                '🗄️ Dieses Ticket wurde archiviert und wird in Kürze gelöscht.\nDas Transkript ist dauerhaft gespeichert und für das Team online abrufbar.'
            )],
            components: [linkRow],
        }).catch(() => {});

        setTimeout(() => {
            channel.delete('Ticket archiviert').catch(err =>
                console.error('Ticket-Kanal konnte nicht gelöscht werden:', err.message)
            );
        }, DELETE_DELAY_MS);

        return { ok: true, deleted: true, transcriptUrl: transcript.viewUrl };
    }

    try {
        if (ticket.openerId) {
            await channel.permissionOverwrites.delete(ticket.openerId).catch(() => {});
        }
        const closedName = `closed-${displayName}`.slice(0, 100);
        await channel.setName(closedName).catch(() => {});

        await channel.send({
            embeds: [new EmbedBuilder().setColor(0xed4245).setDescription(
                `🗄️ Ticket archiviert von <@${closer.id}>. Das Transkript konnte nicht gespeichert werden – ` +
                `der Kanal wurde daher nur gesperrt, nicht gelöscht.`
            )],
        }).catch(() => {});
    } catch (error) {
        console.error('Fehler beim Sperren des Ticket-Kanals:', error.message);
        return { ok: false, message: 'Das Ticket konnte nicht archiviert werden.' };
    }

    return { ok: true, deleted: false };
}

async function softCloseTicket(channel, closer) {
    const ticket = getTicket(channel?.id);
    if (!channel || !ticket) {
        return { ok: false, message: 'Dieser Kanal ist kein aktives Ticket.' };
    }
    if (ticket.status === 'closed') {
        return { ok: false, message: 'Dieses Ticket ist bereits geschlossen.' };
    }

    const settings = getSettings(channel.guild.id);
    const hours = settings.autoArchiveHours || 48;
    const closedAt = Date.now();
    const autoArchiveAt = closedAt + hours * 60 * 60 * 1000;

    if (ticket.openerId) {
        await channel.permissionOverwrites.edit(ticket.openerId, { SendMessages: false }).catch(() => {});
    }

    saveTicket(channel.id, { ...ticket, status: 'closed', closedAt, closedBy: closer.id, autoArchiveAt });

    const embed = new EmbedBuilder()
        .setColor(0xed4245)
        .setDescription(
            `🔒 Ticket geschlossen von <@${closer.id}>.\n` +
            `Falls niemand bis <t:${Math.floor(autoArchiveAt / 1000)}:R> auf **🔓 Erneut öffnen** klickt, wird es automatisch archiviert (Transkript + Löschung).`
        );
    const row = new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId('ticket_reopen').setLabel('Erneut öffnen').setEmoji('🔓').setStyle(ButtonStyle.Success)
    );

    await channel.send({ embeds: [embed], components: [row] }).catch(() => {});

    return { ok: true, autoArchiveAt };
}

async function reopenTicket(channel, reopener) {
    const ticket = getTicket(channel?.id);
    if (!channel || !ticket) {
        return { ok: false, message: 'Dieser Kanal ist kein aktives Ticket.' };
    }
    if (ticket.status !== 'closed') {
        return { ok: false, message: 'Dieses Ticket ist nicht geschlossen.' };
    }

    if (ticket.openerId) {
        await channel.permissionOverwrites.edit(ticket.openerId, { SendMessages: true }).catch(() => {});
    }

    saveTicket(channel.id, { ...ticket, status: 'open', closedAt: null, closedBy: null, autoArchiveAt: null });

    await channel.send({
        embeds: [new EmbedBuilder().setColor(0x57f287).setDescription(`🔓 Ticket wurde von <@${reopener.id}> erneut geöffnet.`)],
    }).catch(() => {});

    return { ok: true };
}

async function sweepAutoArchive(client) {
    const now = Date.now();
    const due = getAllTicketsFlat().filter(t => t.status === 'closed' && t.autoArchiveAt && t.autoArchiveAt <= now);

    for (const t of due) {
        const guild = client.guilds.cache.get(t.guildId);
        if (!guild) continue;

        const channel = guild.channels.cache.get(t.channelId) || await guild.channels.fetch(t.channelId).catch(() => null);
        if (!channel) {
            deleteTicket(t.channelId);
            continue;
        }

        await archiveTicket(channel, client.user).catch(err =>
            console.error('Automatische Archivierung fehlgeschlagen:', err.message)
        );
    }
}

async function getOrCreateStaffThread(channel, member) {
    const ticket = getTicket(channel?.id);
    if (!channel || !ticket) {
        return { ok: false, message: 'Dieser Kanal ist kein aktives Ticket.' };
    }

    let thread = ticket.staffThreadId
        ? channel.threads?.cache.get(ticket.staffThreadId) || await channel.threads?.fetch(ticket.staffThreadId).catch(() => null)
        : null;

    const isNew = !thread;

    if (!thread) {
        thread = await channel.threads.create({
            name: `team-${stripPriorityPrefix(channel.name)}`.slice(0, 100),
            type: ChannelType.PrivateThread,
            invitable: false,
            reason: `Interner Team-Thread, angefordert von ${member.user?.tag || member.id}`,
        }).catch(err => {
            console.error('Team-Thread konnte nicht erstellt werden:', err.message);
            return null;
        });

        if (!thread) {
            return { ok: false, message: 'Der Team-Thread konnte nicht erstellt werden (fehlt dem Bot das Recht "Private Threads erstellen"?).' };
        }

        saveTicket(channel.id, { ...ticket, staffThreadId: thread.id });

        const settings = getSettings(channel.guild.id);
        const logChannelId = ticket.logChannelId || settings.ticketLogChannelId;
        if (logChannelId) {
            const logChannel = channel.guild.channels.cache.get(logChannelId) || await channel.guild.channels.fetch(logChannelId).catch(() => null);
            if (logChannel) {
                await logChannel.send({
                    embeds: [new EmbedBuilder().setColor(0x5865f2).setDescription(
                        `🧵 Interner Team-Thread für <#${channel.id}> wurde erstellt: ${thread.toString()}\n` +
                        `Team-Mitglieder treten per \`/staff-thread\` (im Ticket-Kanal ausführen) oder dem 🧵-Button dort bei – ` +
                        `niemand wird automatisch hinzugefügt.`
                    )],
                }).catch(() => {});
            }
        }
    }

    await thread.members.add(member.id).catch(() => {});

    return { ok: true, thread, created: isNew };
}

module.exports = {
    archiveTicket,
    softCloseTicket,
    reopenTicket,
    sweepAutoArchive,
    getOrCreateStaffThread,
    buildTranscriptLinkRow,
    OPENER_PERMS,
    STAFF_PERMS,
    SWEEP_INTERVAL_MS,
};
