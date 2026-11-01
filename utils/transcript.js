const { AttachmentBuilder } = require('discord.js');
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const crypto = require('crypto');
const { getPriorityFromName, stripPriorityPrefix, PRIORITIES } = require('./priority');
const { getViewUrl, getDownloadUrl, getDownloadTextUrl } = require('./publicUrl');
const { saveTranscriptMeta, DATA_DIR } = require('./store');

const TRANSCRIPTS_DIR = path.join(DATA_DIR, 'transcripts');
if (!fs.existsSync(TRANSCRIPTS_DIR)) fs.mkdirSync(TRANSCRIPTS_DIR, { recursive: true });

/** Priorität bevorzugt aus der Datenbank (Kanalname kann wegen Discords Umbenennungslimit verzögert sein). */
function resolvePriority(channel, priorityLevel) {
    if (priorityLevel && PRIORITIES[priorityLevel]) return { level: priorityLevel, ...PRIORITIES[priorityLevel] };
    return getPriorityFromName(channel.name);
}

const IMAGE_EXT = /\.(png|jpe?g|gif|webp)$/i;

const GROUP_WINDOW_MS = 7 * 60 * 1000;

function escapeHtml(text = '') {
    return String(text)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function humanSize(bytes) {
    if (bytes < 1024) return `${bytes} B`;
    const units = ['KB', 'MB', 'GB'];
    let value = bytes;
    let i = -1;
    do {
        value /= 1024;
        i++;
    } while (value >= 1024 && i < units.length - 1);
    return `${value.toFixed(1)} ${units[i]}`;
}

function renderMarkdown(escapedText) {
    const blocks = [];

    let text = escapedText.replace(/```(?:\w+\n)?([\s\S]*?)```/g, (_, code) => {
        blocks.push(`<pre class="discord-codeblock"><code>${code}</code></pre>`);
        return `@@B${blocks.length - 1}@@`;
    });
    text = text.replace(/`([^`\n]+)`/g, (_, code) => {
        blocks.push(`<code class="discord-inline-code">${code}</code>`);
        return `@@B${blocks.length - 1}@@`;
    });

    text = text
        .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
        .replace(/__([^_]+)__/g, '<u>$1</u>')
        .replace(/~~([^~]+)~~/g, '<s>$1</s>')
        .replace(/\*([^*]+)\*/g, '<em>$1</em>')
        .replace(/^&gt;\s?(.*)$/gm, '<div class="discord-quote">$1</div>')
        .replace(/(https?:\/\/[^\s<]+)/g, '<a href="$1" class="discord-link" target="_blank" rel="noopener noreferrer">$1</a>');

    text = text.replace(/@@B(\d+)@@/g, (_, i) => blocks[Number(i)]);
    return text.replace(/\n/g, '<br>');
}

function renderMessageContent(msg) {
    let text = escapeHtml(msg.content || '');

    text = text
        .replace(/&lt;@!?(\d+)&gt;/g, (_, id) => `<span class="discord-mention">@${escapeHtml(msg.mentions.users.get(id)?.username || 'unbekannt')}</span>`)
        .replace(/&lt;@&amp;(\d+)&gt;/g, (_, id) => `<span class="discord-mention">@${escapeHtml(msg.mentions.roles.get(id)?.name || 'unbekannt')}</span>`)
        .replace(/&lt;#(\d+)&gt;/g, (_, id) => `<span class="discord-mention">#${escapeHtml(msg.mentions.channels.get(id)?.name || 'unbekannt')}</span>`)
        .replace(/@(everyone|here)/g, '<span class="discord-mention">@$1</span>');

    return renderMarkdown(text);
}

function renderEmbed(embed) {
    const colorHex = typeof embed.color === 'number' ? `#${embed.color.toString(16).padStart(6, '0')}` : '#4e5058';
    const parts = [];

    if (embed.author?.name) {
        parts.push(`<div class="flex items-center gap-2 mb-1.5 text-sm font-medium text-[#f2f3f5]">${embed.author.iconURL ? `<img src="${embed.author.iconURL}" class="w-5 h-5 rounded-full">` : ''}<span>${escapeHtml(embed.author.name)}</span></div>`);
    }
    if (embed.title) {
        const titleHtml = escapeHtml(embed.title);
        parts.push(embed.url
            ? `<a href="${embed.url}" target="_blank" rel="noopener noreferrer" class="block font-semibold text-[#00a8fc] hover:underline mb-1">${titleHtml}</a>`
            : `<div class="font-semibold text-[#f2f3f5] mb-1">${titleHtml}</div>`);
    }
    if (embed.description) {
        parts.push(`<div class="text-sm text-[#dbdee1] mb-2 whitespace-pre-wrap">${renderMarkdown(escapeHtml(embed.description))}</div>`);
    }
    if (embed.fields?.length) {
        parts.push(`<div class="grid grid-cols-2 gap-2 mb-2">${embed.fields.map(f => `
            <div class="${f.inline ? '' : 'col-span-2'}">
                <div class="text-xs font-semibold text-[#f2f3f5] mb-0.5">${escapeHtml(f.name)}</div>
                <div class="text-xs text-[#dbdee1] whitespace-pre-wrap">${renderMarkdown(escapeHtml(f.value))}</div>
            </div>`).join('')}</div>`);
    }
    if (embed.thumbnail?.url) {
        parts.push(`<img src="${embed.thumbnail.url}" class="float-right w-16 h-16 object-cover rounded ml-3 mb-2">`);
    }
    if (embed.image?.url) {
        parts.push(`<img src="${embed.image.url}" class="rounded mt-1 mb-1 max-w-full max-h-80 object-contain">`);
    }
    if (embed.footer?.text) {
        parts.push(`<div class="flex items-center gap-2 mt-2 text-xs text-[#949ba4]">${embed.footer.iconURL ? `<img src="${embed.footer.iconURL}" class="w-4 h-4 rounded-full">` : ''}<span>${escapeHtml(embed.footer.text)}</span></div>`);
    }

    return `<div class="mt-1.5 max-w-xl rounded bg-[#2b2d31] border-l-4 p-3 clear-both" style="border-left-color:${colorHex}">${parts.join('')}</div>`;
}

function renderAttachment(att) {
    if (IMAGE_EXT.test(att.name || '') || (att.contentType || '').startsWith('image/')) {
        return `<a href="${att.url}" target="_blank" rel="noopener noreferrer" class="block mt-1.5"><img src="${att.url}" class="rounded max-w-sm max-h-80 object-contain border border-black/20"></a>`;
    }
    return `<a href="${att.url}" target="_blank" rel="noopener noreferrer" class="mt-1.5 flex items-center gap-2 bg-[#2b2d31] hover:bg-[#35373c] rounded px-3 py-2 max-w-sm">
        <span class="text-xl">📎</span>
        <div class="min-w-0">
            <div class="text-sm text-[#00a8fc] truncate">${escapeHtml(att.name)}</div>
            <div class="text-xs text-[#949ba4]">${humanSize(att.size)}</div>
        </div>
    </a>`;
}

function renderReactions(msg) {
    if (!msg.reactions.cache.size) return '';
    const chips = [...msg.reactions.cache.values()].map(r => {
        const emoji = r.emoji.id
            ? `<img src="https://cdn.discordapp.com/emojis/${r.emoji.id}.${r.emoji.animated ? 'gif' : 'png'}" class="w-4 h-4 inline">`
            : escapeHtml(r.emoji.name || '');
        return `<div class="flex items-center gap-1 bg-[#2b2d31] rounded px-1.5 py-0.5 text-xs">${emoji}<span class="text-[#949ba4]">${r.count}</span></div>`;
    }).join('');
    return `<div class="flex flex-wrap gap-1 mt-1.5">${chips}</div>`;
}

async function fetchAllMessages(channel, max = 1000) {
    const messages = [];
    let lastId = null;

    while (messages.length < max) {
        // cache: false – Transkript-Nachrichten sollen den Nachrichten-Cache nicht aufblähen.
        const options = { limit: 100, cache: false };
        if (lastId) options.before = lastId;

        // Fehler werden bewusst weitergereicht: Ein unvollständiges Transkript darf nicht
        // stillschweigend als vollständig gelten (der Archiv-Job wiederholt den Schritt).
        const batch = await channel.messages.fetch(options);
        if (!batch || batch.size === 0) break;

        messages.push(...batch.values());
        lastId = batch.last().id;
        if (batch.size < 100) break;
    }

    return messages.sort((a, b) => a.createdTimestamp - b.createdTimestamp);
}

/** Rollenfarbe defensiv ermitteln: unvollständige Rollendaten dürfen nie das ganze Transkript verhindern. */
function safeRoleColor(msg) {
    try {
        const hex = msg.member?.displayHexColor;
        return hex && hex !== '#000000' && /^#[0-9a-f]{6}$/i.test(hex) ? hex : '#f2f3f5';
    } catch {
        return '#f2f3f5';
    }
}

/** Rendert eine Nachricht; schlägt das fehl, erscheint ein Platzhalter statt eines Totalausfalls. */
function renderMessageRowSafe(msg, prevMsg, byId) {
    try {
        return renderMessageRow(msg, prevMsg, byId);
    } catch (error) {
        console.error('Transkript-Zeile konnte nicht gerendert werden:', error.message);
        return `<div class="px-4 py-1 text-xs text-[#949ba4]">[Nachricht ${escapeHtml(msg.id)} von ${escapeHtml(msg.author?.username || 'unbekannt')} konnte nicht dargestellt werden – Inhalt: ${escapeHtml((msg.content || '').slice(0, 2000))}]</div>`;
    }
}

function renderMessageRow(msg, prevMsg, byId) {
    const isNewGroup = !prevMsg
        || prevMsg.author.id !== msg.author.id
        || msg.createdTimestamp - prevMsg.createdTimestamp > GROUP_WINDOW_MS
        || !!msg.reference;

    const time = new Date(msg.createdTimestamp);
    const fullTime = time.toLocaleString('de-DE');
    const shortTime = time.toLocaleTimeString('de-DE', { hour: '2-digit', minute: '2-digit' });

    let replyHtml = '';
    if (msg.reference?.messageId) {
        const ref = byId.get(msg.reference.messageId);
        replyHtml = ref
            ? `<div class="flex items-center gap-1.5 text-xs text-[#949ba4] mb-0.5 ml-[52px]">
                 <span>↩</span>
                 <img src="${ref.author.displayAvatarURL({ size: 16 })}" class="w-4 h-4 rounded-full">
                 <span class="font-medium text-[#dbdee1]">${escapeHtml(ref.author.username)}</span>
                 <span class="truncate max-w-xs">${escapeHtml((ref.content || '(kein Text)').slice(0, 80))}</span>
               </div>`
            : `<div class="flex items-center gap-1.5 text-xs text-[#949ba4] mb-0.5 ml-[52px]"><span>↩</span><span>Antwort auf eine ältere Nachricht</span></div>`;
    }

    const roleColor = safeRoleColor(msg);

    const content = msg.content
        ? `<div class="text-sm leading-relaxed break-words">${renderMessageContent(msg)}${msg.editedTimestamp ? '<span class="text-[10px] text-[#949ba4] ml-1">(bearbeitet)</span>' : ''}</div>`
        : '';
    const attachments = [...msg.attachments.values()].map(renderAttachment).join('');
    const embeds = msg.embeds.map(renderEmbed).join('');
    const reactions = renderReactions(msg);

    return `
    <div class="group flex gap-3 px-4 py-0.5 hover:bg-white/[0.02] ${isNewGroup ? 'mt-3' : ''}">
      <div class="w-10 shrink-0 flex justify-center">
        ${isNewGroup
            ? `<img src="${msg.author.displayAvatarURL({ size: 64 })}" class="w-10 h-10 rounded-full mt-0.5">`
            : `<span class="hidden group-hover:inline text-[10px] text-[#949ba4] mt-1.5">${shortTime}</span>`}
      </div>
      <div class="min-w-0 flex-1">
        ${isNewGroup ? `
        <div class="flex items-baseline gap-2">
          <span class="font-medium" style="color:${roleColor}">${escapeHtml(msg.author.username)}</span>
          ${msg.author.bot ? '<span class="bg-[#5865f2] text-white text-[10px] font-semibold px-1 rounded">BOT</span>' : ''}
          <span class="text-xs text-[#949ba4]">${fullTime}</span>
        </div>` : ''}
        ${replyHtml}
        ${content}
        ${attachments}
        ${embeds}
        ${reactions}
      </div>
    </div>`;
}

function renderTranscriptHtml({ channel, messages, id, priorityLevel }) {
    const priority = resolvePriority(channel, priorityLevel);
    const displayName = stripPriorityPrefix(channel.name);
    const byId = new Map(messages.map(m => [m.id, m]));

    const rows = messages.map((m, i) => renderMessageRowSafe(m, messages[i - 1], byId)).join('\n');

    const priorityBadge = priority
        ? `<span class="ml-2 inline-flex items-center gap-1 text-xs font-semibold px-2 py-0.5 rounded-full" style="color:#${priority.color.toString(16).padStart(6, '0')};background:#${priority.color.toString(16).padStart(6, '0')}22;border:1px solid #${priority.color.toString(16).padStart(6, '0')}">${priority.emoji} ${escapeHtml(priority.name)}</span>`
        : '';

    return `<!DOCTYPE html>
<html lang="de" class="dark">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Transkript – #${escapeHtml(displayName)}</title>
<script src="https://cdn.tailwindcss.com"></script>
<style>
  body { font-family: "gg sans", "Noto Sans", "Helvetica Neue", Helvetica, Arial, sans-serif; }
  .discord-mention { background: rgba(88,101,242,.3); color:#c9cdfb; padding:0 2px; border-radius:3px; font-weight:500; }
  .discord-link { color:#00a8fc; text-decoration:none; }
  .discord-link:hover { text-decoration:underline; }
  .discord-inline-code { background:#1e1f22; padding:0 4px; border-radius:4px; font-family: Consolas, Monaco, monospace; font-size:.85em; }
  .discord-codeblock { background:#1e1f22; padding:8px 10px; border-radius:6px; font-family: Consolas, Monaco, monospace; font-size:.85em; overflow-x:auto; margin:4px 0; }
  .discord-quote { border-left:3px solid #4e5058; padding-left:8px; color:#b5bac1; margin:2px 0; }
</style>
</head>
<body class="bg-[#313338] text-[#dbdee1] m-0">
  <div class="sticky top-0 z-10 bg-[#313338]/95 backdrop-blur border-b border-black/30 px-4 py-3 flex items-center justify-between shadow-md">
    <div class="flex items-center gap-2 min-w-0">
      <span class="text-2xl text-[#80848e] font-light">#</span>
      <div class="min-w-0">
        <div class="font-semibold text-white truncate flex items-center">${escapeHtml(displayName)}${priorityBadge}</div>
        <div class="text-xs text-[#949ba4]">${messages.length} Nachrichten${channel.topic ? ` · ${escapeHtml(channel.topic)}` : ''}</div>
      </div>
    </div>
    <div class="shrink-0 flex items-center gap-2">
      <a href="/t/${id}/txt/download" class="bg-[#2b2d31] hover:bg-[#35373c] text-[#dbdee1] text-sm font-medium px-3 py-1.5 rounded flex items-center gap-1.5 transition-colors">📄 TXT</a>
      <a href="/t/${id}/download" class="bg-[#5865f2] hover:bg-[#4752c4] text-white text-sm font-medium px-3 py-1.5 rounded flex items-center gap-1.5 transition-colors">⬇️ HTML</a>
    </div>
  </div>
  <div class="max-w-5xl mx-auto py-4 pb-10">
    ${rows || '<p class="text-center text-[#949ba4] py-10">Keine Nachrichten vorhanden.</p>'}
  </div>
  <div class="text-center text-xs text-[#4e5058] pb-8">Erstellt am ${new Date().toLocaleString('de-DE')} · Wintercraft Ticket-System</div>
</body>
</html>`;
}

function renderPlainContent(msg) {
    return (msg.content || '')
        .replace(/<@!?(\d+)>/g, (_, id) => `@${msg.mentions.users.get(id)?.username || 'unbekannt'}`)
        .replace(/<@&(\d+)>/g, (_, id) => `@${msg.mentions.roles.get(id)?.name || 'unbekannt'}`)
        .replace(/<#(\d+)>/g, (_, id) => `#${msg.mentions.channels.get(id)?.name || 'unbekannt'}`);
}

function renderEmbedPlain(embed, indent = '    ') {
    const lines = [];
    if (embed.author?.name) lines.push(`${indent}Autor: ${embed.author.name}`);
    if (embed.title) lines.push(`${indent}Titel: ${embed.title}`);
    if (embed.description) lines.push(`${indent}Beschreibung: ${embed.description.replace(/\n/g, `\n${indent}  `)}`);
    for (const f of embed.fields || []) {
        lines.push(`${indent}${f.name}: ${(f.value || '').replace(/\n/g, `\n${indent}  `)}`);
    }
    if (embed.footer?.text) lines.push(`${indent}Fußzeile: ${embed.footer.text}`);
    if (embed.url) lines.push(`${indent}Link: ${embed.url}`);
    return lines.length ? `[Embed]\n${lines.join('\n')}` : '';
}

function renderReactionsPlain(msg) {
    if (!msg.reactions.cache.size) return '';
    const chips = [...msg.reactions.cache.values()]
        .map(r => `${r.emoji.name || `:${r.emoji.id}:`} x${r.count}`)
        .join(', ');
    return `Reaktionen: ${chips}`;
}

function renderMessagePlain(msg, byId) {
    const time = new Date(msg.createdTimestamp).toLocaleString('de-DE');
    const botTag = msg.author.bot ? ' [BOT]' : '';
    const editedTag = msg.editedTimestamp ? ' (bearbeitet)' : '';
    const lines = [`[${time}] ${msg.author.username}${botTag}${editedTag}`];

    if (msg.reference?.messageId) {
        const ref = byId.get(msg.reference.messageId);
        lines.push(ref
            ? `↩ Antwort auf ${ref.author.username}: "${(ref.content || '(kein Text)').slice(0, 80)}"`
            : '↩ Antwort auf eine ältere Nachricht');
    }

    const content = renderPlainContent(msg);
    if (content) lines.push(content);

    for (const att of msg.attachments.values()) {
        lines.push(`📎 ${att.name} (${humanSize(att.size)}) — ${att.url}`);
    }

    for (const embed of msg.embeds) {
        const rendered = renderEmbedPlain(embed);
        if (rendered) lines.push(rendered);
    }

    const reactions = renderReactionsPlain(msg);
    if (reactions) lines.push(reactions);

    return lines.join('\n');
}

function renderTranscriptText({ channel, messages, priorityLevel }) {
    const priority = resolvePriority(channel, priorityLevel);
    const displayName = stripPriorityPrefix(channel.name);
    const byId = new Map(messages.map(m => [m.id, m]));

    const header = [
        `Transkript – #${displayName}`,
        priority ? `Priorität: ${priority.emoji} ${priority.name}` : null,
        channel.topic ? `Thema: ${channel.topic}` : null,
        `Nachrichten: ${messages.length}`,
        `Erstellt am: ${new Date().toLocaleString('de-DE')}`,
        '='.repeat(60),
    ].filter(Boolean).join('\n');

    const body = messages.map(m => renderMessagePlain(m, byId)).join('\n\n');

    return `${header}\n\n${body || '(keine Nachrichten vorhanden)'}\n`;
}

async function saveTranscriptFiles(id, html, text) {
    await fsp.writeFile(path.join(TRANSCRIPTS_DIR, `${id}.html`), html, 'utf8');
    await fsp.writeFile(path.join(TRANSCRIPTS_DIR, `${id}.txt`), text, 'utf8');
}

function transcriptFileBase(channel, ticketNumber) {
    const safeName = stripPriorityPrefix(channel.name).replace(/[^a-z0-9_-]/gi, '_');
    return ticketNumber
        ? `${safeName}-transcript-${String(ticketNumber).padStart(4, '0')}`
        : `transkript-${safeName}`;
}

function buildTranscriptResult(id, messageCount, fileBase, html, text) {
    return {
        id,
        messageCount,
        fileBase,
        viewUrl: getViewUrl(id),
        downloadUrl: getDownloadUrl(id),
        downloadTextUrl: getDownloadTextUrl(id),
        attachment: new AttachmentBuilder(Buffer.from(html, 'utf8'), { name: `${fileBase}.html` }),
        textAttachment: new AttachmentBuilder(Buffer.from(text, 'utf8'), { name: `${fileBase}.txt` }),
    };
}

async function generateTranscript(channel, access = {}) {
    const messages = await fetchAllMessages(channel);
    const id = crypto.randomBytes(16).toString('hex');
    const html = renderTranscriptHtml({ channel, messages, id, priorityLevel: access.priorityLevel });
    const text = renderTranscriptText({ channel, messages, priorityLevel: access.priorityLevel });

    await saveTranscriptFiles(id, html, text);
    saveTranscriptMeta(id, {
        guildId: access.guildId || channel.guild?.id || null,
        openerId: access.openerId || null,
        roleIds: access.roleIds || [],
        createdAt: Date.now(),
    });

    return buildTranscriptResult(id, messages.length, transcriptFileBase(channel, access.ticketNumber), html, text);
}

/** Lädt ein bereits gespeichertes Transkript erneut (z. B. nach Neustart mitten in der Archivierung). */
async function loadTranscript(id, fileBase) {
    const [html, text] = await Promise.all([
        fsp.readFile(path.join(TRANSCRIPTS_DIR, `${id}.html`), 'utf8'),
        fsp.readFile(path.join(TRANSCRIPTS_DIR, `${id}.txt`), 'utf8'),
    ]);
    return buildTranscriptResult(id, null, fileBase, html, text);
}

module.exports = { generateTranscript, loadTranscript, transcriptFileBase, TRANSCRIPTS_DIR };
