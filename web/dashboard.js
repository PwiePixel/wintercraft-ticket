const express = require('express');
const { requireAuth, isTeamMember } = require('./auth');
const {
    getTicketsByGuild,
    getTempVoicesByGuild,
    getTicketHistory,
    getModActions,
    countWarnings,
    getLookupHistory,
} = require('../utils/store');

const DAY_MS = 24 * 60 * 60 * 1000;

function escapeHtml(text = '') {
    return String(text)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function computeStats(guild) {
    const guildId = guild.id;
    const openTickets = getTicketsByGuild(guildId);
    const openTempVoices = getTempVoicesByGuild(guildId);
    const history = getTicketHistory(guildId);
    const modActions = getModActions(guildId);
    const lookupHistory = getLookupHistory(guildId);
    const now = Date.now();

    const modCounts = {};
    for (const a of modActions) modCounts[a.action] = (modCounts[a.action] || 0) + 1;

    const days = [];
    const lookupDays = [];
    for (let i = 6; i >= 0; i--) {
        const dayStart = new Date(now - i * DAY_MS);
        dayStart.setHours(0, 0, 0, 0);
        const dayEnd = dayStart.getTime() + DAY_MS;
        const count = history.filter(h => h.closedAt >= dayStart.getTime() && h.closedAt < dayEnd).length;
        days.push({ label: dayStart.toLocaleDateString('en-US', { weekday: 'short' }), count });

        const lookupCount = lookupHistory.filter(h => h.timestamp >= dayStart.getTime() && h.timestamp < dayEnd).length;
        lookupDays.push({ label: dayStart.toLocaleDateString('en-US', { weekday: 'short' }), count: lookupCount });
    }

    const lookupsFound = lookupHistory.filter(h => h.found).length;

    return {
        openTicketsCount: openTickets.length,
        openTempVoiceCount: openTempVoices.length,
        totalClosed: history.length,
        ticketsToday: history.filter(h => now - h.closedAt < DAY_MS).length,
        ticketsWeek: history.filter(h => now - h.closedAt < 7 * DAY_MS).length,
        warningsTotal: countWarnings(guildId),
        bans: modCounts.ban || 0,
        kicks: modCounts.kick || 0,
        timeouts: modCounts.timeout || 0,
        warns: modCounts.warn || 0,
        clears: modCounts.clear || 0,
        memberCount: guild.memberCount,
        recentTickets: history.slice(0, 10),
        recentModActions: modActions.slice(0, 10),
        days,
        lookupsTotal: lookupHistory.length,
        lookupsToday: lookupHistory.filter(h => now - h.timestamp < DAY_MS).length,
        lookupsWeek: lookupHistory.filter(h => now - h.timestamp < 7 * DAY_MS).length,
        lookupsFound,
        lookupsNotFound: lookupHistory.length - lookupsFound,
        recentLookups: lookupHistory.slice(0, 10),
        lookupDays,
    };
}

async function resolveNames(guild, ids) {
    const unique = [...new Set(ids.filter(Boolean))];
    const map = new Map();
    await Promise.all(unique.map(async (id) => {
        const cached = guild.members.cache.get(id);
        if (cached) return map.set(id, cached.user.username);
        const fetched = await guild.members.fetch(id).catch(() => null);
        map.set(id, fetched ? fetched.user.username : `Unknown (${id.slice(-4)})`);
    }));
    return map;
}

function statTile(emoji, label, value, accent = '#3498db') {
    return `<div class="bg-[#2b2d31] rounded-lg p-4 border-t-2" style="border-top-color:${accent}">
        <div class="text-2xl mb-1">${emoji}</div>
        <div class="text-2xl font-bold text-white">${value}</div>
        <div class="text-xs text-[#949ba4]">${label}</div>
    </div>`;
}

function barChart(days) {
    const max = Math.max(1, ...days.map(d => d.count));
    return `<div class="flex items-end gap-3 h-32 mt-2">
        ${days.map(d => `
            <div class="flex-1 flex flex-col items-center gap-1">
                <div class="text-xs text-[#949ba4]">${d.count}</div>
                <div class="w-full bg-[#5865f2] rounded-t" style="height:${Math.max(4, (d.count / max) * 80)}px"></div>
                <div class="text-[10px] text-[#72767d] uppercase">${escapeHtml(d.label)}</div>
            </div>`).join('')}
    </div>`;
}

const MOD_LABELS = {
    ban: '🔨 Banned', unban: '♻️ Unbanned', kick: '👢 Kicked', timeout: '⏳ Timed Out',
    untimeout: '✅ Timeout Removed', warn: '⚠️ Warning Issued', unwarn: '🧹 Warning Removed', clear: '🗑️ Messages Deleted',
};

const LOOKUP_TYPE_LABELS = {
    minecraft: '🎮 Minecraft Username', discord: '💬 Discord ID', email: '📧 Email', unknown: '❓ Unknown',
};

const LOOKUP_SOURCE_LABELS = {
    'lookup-command': '/lookup', 'ticket-add': '/ticket add',
};

function renderDashboardPage({ guild, user, stats, names }) {
    const ticketRows = stats.recentTickets.map(t => `
        <tr class="border-b border-black/20">
            <td class="py-2 px-3 text-sm">${escapeHtml(t.label || '—')}</td>
            <td class="py-2 px-3 text-sm text-[#949ba4]">${escapeHtml(names.get(t.openerId) || t.openerId)}</td>
            <td class="py-2 px-3 text-sm text-[#949ba4]">${escapeHtml(names.get(t.closedBy) || t.closedBy)}</td>
            <td class="py-2 px-3 text-sm text-[#949ba4]">${new Date(t.closedAt).toLocaleString('en-US')}</td>
            <td class="py-2 px-3 text-sm"><a href="/t/${t.id}" class="text-[#00a8fc] hover:underline">View</a></td>
        </tr>`).join('') || `<tr><td colspan="5" class="py-4 text-center text-sm text-[#949ba4]">No tickets have been closed yet.</td></tr>`;

    const modRows = stats.recentModActions.map(a => `
        <tr class="border-b border-black/20">
            <td class="py-2 px-3 text-sm">${MOD_LABELS[a.action] || escapeHtml(a.action)}</td>
            <td class="py-2 px-3 text-sm text-[#949ba4]">${escapeHtml(names.get(a.targetId) || a.targetId || '—')}</td>
            <td class="py-2 px-3 text-sm text-[#949ba4]">${escapeHtml(names.get(a.moderatorId) || a.moderatorId || '—')}</td>
            <td class="py-2 px-3 text-sm text-[#949ba4]">${new Date(a.timestamp).toLocaleString('en-US')}</td>
        </tr>`).join('') || `<tr><td colspan="4" class="py-4 text-center text-sm text-[#949ba4]">No moderation actions yet.</td></tr>`;

    const lookupRows = stats.recentLookups.map(l => `
        <tr class="border-b border-black/20">
            <td class="py-2 px-3 text-sm">${LOOKUP_TYPE_LABELS[l.type] || escapeHtml(l.type)}</td>
            <td class="py-2 px-3 text-sm">${l.found ? '✅ Found' : '❌ No Results'}</td>
            <td class="py-2 px-3 text-sm text-[#949ba4]">${l.status}</td>
            <td class="py-2 px-3 text-sm text-[#949ba4]">${LOOKUP_SOURCE_LABELS[l.triggeredBy] || escapeHtml(l.triggeredBy)}</td>
            <td class="py-2 px-3 text-sm text-[#949ba4]">${new Date(l.timestamp).toLocaleString('en-US')}</td>
        </tr>`).join('') || `<tr><td colspan="5" class="py-4 text-center text-sm text-[#949ba4]">No account lookups yet.</td></tr>`;

    return `<!DOCTYPE html>
<html lang="en" class="dark">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Dashboard – ${escapeHtml(guild.name)}</title>
<script src="https://cdn.tailwindcss.com"></script>
</head>
<body class="bg-[#1e1f22] text-[#dbdee1] min-h-screen">
  <div class="sticky top-0 z-10 bg-[#313338]/95 backdrop-blur border-b border-black/30 px-4 py-3 flex items-center justify-between shadow-md">
    <div class="flex items-center gap-2">
      <span class="text-xl">📊</span>
      <div class="font-semibold text-white">${escapeHtml(guild.name)} – Dashboard</div>
    </div>
    <div class="flex items-center gap-3">
      <img src="${user.avatar}" class="w-8 h-8 rounded-full">
      <span class="text-sm">${escapeHtml(user.username)}</span>
      <a href="/logout" class="text-sm text-[#949ba4] hover:text-white">Log Out</a>
    </div>
  </div>

  <div class="max-w-6xl mx-auto p-4 space-y-6">
    <div class="grid grid-cols-2 sm:grid-cols-4 gap-3">
      ${statTile('🎫', 'Open Tickets', stats.openTicketsCount, '#3498db')}
      ${statTile('✅', 'Closed (Total)', stats.totalClosed, '#57f287')}
      ${statTile('📅', 'Closed Today', stats.ticketsToday, '#faa61a')}
      ${statTile('📆', 'This Week', stats.ticketsWeek, '#faa61a')}
      ${statTile('🎙️', 'Active Temporary Voice Channels', stats.openTempVoiceCount, '#5865f2')}
      ${statTile('👥', 'Members', stats.memberCount, '#949ba4')}
      ${statTile('⚠️', 'Total Warnings', stats.warningsTotal, '#faa61a')}
      ${statTile('🔨', 'Bans / 👢 Kicks', `${stats.bans} / ${stats.kicks}`, '#ed4245')}
      ${statTile('🔎', 'Total Account Lookups', stats.lookupsTotal, '#5865f2')}
      ${statTile('📅', 'Lookups Today', stats.lookupsToday, '#5865f2')}
      ${statTile('✅', 'Successful Lookups', stats.lookupsFound, '#57f287')}
      ${statTile('❌', 'Unsuccessful Lookups', stats.lookupsNotFound, '#ed4245')}
    </div>

    <div class="bg-[#2b2d31] rounded-lg p-4">
      <div class="font-semibold text-white mb-1">🎫 Closed Tickets – Last 7 Days</div>
      ${barChart(stats.days)}
    </div>

    <div class="bg-[#2b2d31] rounded-lg p-4">
      <div class="font-semibold text-white mb-1">🔎 User Lookup Requests – Last 7 Days</div>
      ${barChart(stats.lookupDays)}
    </div>

    <div class="bg-[#2b2d31] rounded-lg overflow-hidden">
      <div class="font-semibold text-white px-4 pt-4 pb-2">🔎 Recent Account Lookups</div>
      <table class="w-full">
        <thead>
          <tr class="text-left text-xs text-[#949ba4] border-b border-black/30">
            <th class="py-2 px-3">Type</th><th class="py-2 px-3">Result</th><th class="py-2 px-3">Status</th><th class="py-2 px-3">Triggered By</th><th class="py-2 px-3">Timestamp</th>
          </tr>
        </thead>
        <tbody>${lookupRows}</tbody>
      </table>
    </div>

    <div class="bg-[#2b2d31] rounded-lg overflow-hidden">
      <div class="font-semibold text-white px-4 pt-4 pb-2">🎫 Recently Closed Tickets</div>
      <table class="w-full">
        <thead>
          <tr class="text-left text-xs text-[#949ba4] border-b border-black/30">
            <th class="py-2 px-3">Category</th><th class="py-2 px-3">Created By</th><th class="py-2 px-3">Closed By</th><th class="py-2 px-3">Timestamp</th><th class="py-2 px-3">Transcript</th>
          </tr>
        </thead>
        <tbody>${ticketRows}</tbody>
      </table>
    </div>

    <div class="bg-[#2b2d31] rounded-lg overflow-hidden">
      <div class="font-semibold text-white px-4 pt-4 pb-2">🛡️ Recent Moderation Actions</div>
      <table class="w-full">
        <thead>
          <tr class="text-left text-xs text-[#949ba4] border-b border-black/30">
            <th class="py-2 px-3">Action</th><th class="py-2 px-3">Target</th><th class="py-2 px-3">Moderator</th><th class="py-2 px-3">Timestamp</th>
          </tr>
        </thead>
        <tbody>${modRows}</tbody>
      </table>
    </div>
  </div>
</body>
</html>`;
}

function pickerPage(guilds) {
    const items = guilds.map(g => `<a href="/dashboard/${g.id}" class="block bg-[#2b2d31] hover:bg-[#35373c] rounded-lg p-4 mb-2">${escapeHtml(g.name)}</a>`).join('');
    return `<!DOCTYPE html>
<html lang="en" class="dark">
<head><meta charset="UTF-8"><title>Select a Server</title><script src="https://cdn.tailwindcss.com"></script></head>
<body class="bg-[#1e1f22] text-[#dbdee1] min-h-screen flex items-center justify-center">
  <div class="w-full max-w-md">
    <div class="text-lg font-semibold text-white mb-4 text-center">Which server would you like to access?</div>
    ${items}
  </div>
</body>
</html>`;
}

function forbiddenDashboardPage() {
    return `<!DOCTYPE html>
<html lang="en" class="dark">
<head><meta charset="UTF-8"><title>Access Denied</title><script src="https://cdn.tailwindcss.com"></script></head>
<body class="bg-[#1e1f22] text-[#dbdee1] h-screen flex items-center justify-center">
  <div class="text-center px-4">
    <div class="text-5xl mb-4">⛔</div>
    <div class="text-xl font-semibold text-white mb-2">Dashboard Access Denied</div>
    <div class="text-sm text-[#949ba4]">The dashboard is only accessible to team members.</div>
  </div>
</body>
</html>`;
}

function buildDashboardRouter(client) {
    const router = express.Router();

    router.get('/dashboard', requireAuth, async (req, res) => {
        const eligible = [];
        for (const guild of client.guilds.cache.values()) {
            const member = await guild.members.fetch(req.session.user.id).catch(() => null);
            if (isTeamMember(guild, member)) eligible.push(guild);
        }

        if (eligible.length === 0) return res.status(403).type('text/html').send(forbiddenDashboardPage());
        if (eligible.length === 1) return res.redirect(`/dashboard/${eligible[0].id}`);
        return res.type('text/html').send(pickerPage(eligible));
    });

    router.get('/dashboard/:guildId', requireAuth, async (req, res) => {
        const guild = client.guilds.cache.get(req.params.guildId);
        if (!guild) return res.status(404).type('text/plain').send('Server not found.');

        const member = await guild.members.fetch(req.session.user.id).catch(() => null);
        if (!isTeamMember(guild, member)) return res.status(403).type('text/html').send(forbiddenDashboardPage());

        const stats = computeStats(guild);
        const ids = [
            ...stats.recentTickets.flatMap(t => [t.openerId, t.closedBy]),
            ...stats.recentModActions.flatMap(a => [a.moderatorId, a.targetId]),
        ];
        const names = await resolveNames(guild, ids);

        res.type('text/html').send(renderDashboardPage({ guild, user: req.session.user, stats, names }));
    });

    return router;
}

module.exports = { buildDashboardRouter, computeStats };
