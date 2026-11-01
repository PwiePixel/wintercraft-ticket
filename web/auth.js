const crypto = require('crypto');
const express = require('express');
const { PermissionFlagsBits } = require('discord.js');
const { BASE_URL, getAuthCallbackUrl } = require('../utils/publicUrl');
const { isTeamMember, isDefaultTeamMember } = require('../utils/teamAccess');
const { getMember } = require('../rest/memberLookup');
const DISCORD_API = 'https://discord.com/api/v10';

/**
 * Nur relative Pfade dieser Anwendung als Weiterleitungsziel zulassen.
 * Blockiert u. a. "//evil", "/\\evil" (Browser werten "\" wie "/"), Schemata und Steuerzeichen.
 */
function sanitizeNext(next) {
    if (typeof next !== 'string'
        || !next.startsWith('/')
        || next.startsWith('//')
        || next.includes('\\')
        || next.includes('://')
        || /[\u0000-\u001f\u007f]/.test(next)
        || next.length > 2048) {
        return '/dashboard';
    }
    return next;
}

async function canAccessTranscript(guild, userId, meta) {
    if (!guild || !meta) return false;
    if (userId === meta.openerId) return true;

    // Cache zuerst (dank GuildMembers-Intent stets aktuell), sonst REST mit Negativ-Cache.
    const member = await getMember(guild, userId);
    if (!member) return false;

    if (member.permissions.has(PermissionFlagsBits.Administrator) || member.permissions.has(PermissionFlagsBits.ManageGuild)) {
        return true;
    }
    // Standard-Team-Rollen sehen die Transkripte aller Kategorien.
    if (isDefaultTeamMember(guild, member)) return true;
    return (meta.roleIds || []).some(roleId => member.roles.cache.has(roleId));
}

function requireAuth(req, res, next) {
    if (req.session?.user) return next();
    const target = `/login?next=${encodeURIComponent(req.originalUrl)}`;
    res.redirect(target);
}

function buildAuthRouter() {
    const router = express.Router();
    const clientId = process.env.DISCORD_CLIENT_ID;
    const clientSecret = process.env.DISCORD_CLIENT_SECRET;

    router.get('/login', (req, res) => {
        if (!clientId || !clientSecret) {
            return res.status(500).type('text/plain').send(
                'Discord login is not configured. Set DISCORD_CLIENT_ID and DISCORD_CLIENT_SECRET in your .env file.'
            );
        }

        const next = sanitizeNext(req.query.next);
        const state = crypto.randomBytes(16).toString('hex');

        // A short-lived, signed cookie stores state+next until the callback
        res.cookie('oauth_state', JSON.stringify({ state, next }), {
            httpOnly: true,
            maxAge: 5 * 60 * 1000,
            signed: true,
            sameSite: 'lax',
            secure: BASE_URL.startsWith('https://'),
        });

        const authorizeUrl = new URL('https://discord.com/oauth2/authorize');
        authorizeUrl.searchParams.set('client_id', clientId);
        authorizeUrl.searchParams.set('redirect_uri', getAuthCallbackUrl());
        authorizeUrl.searchParams.set('response_type', 'code');
        authorizeUrl.searchParams.set('scope', 'identify');
        authorizeUrl.searchParams.set('state', state);

        res.redirect(authorizeUrl.toString());
    });

    router.get('/auth/callback', async (req, res) => {
        try {
            const saved = req.signedCookies?.oauth_state ? JSON.parse(req.signedCookies.oauth_state) : null;
            res.clearCookie('oauth_state');

            if (!saved || !req.query.state || saved.state !== req.query.state) {
                return res.status(400).type('text/plain').send('Invalid or expired login request. Please try again.');
            }
            if (!req.query.code) {
                return res.status(400).type('text/plain').send('Login was cancelled.');
            }

            const tokenResponse = await fetch(`${DISCORD_API}/oauth2/token`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
                body: new URLSearchParams({
                    client_id: clientId,
                    client_secret: clientSecret,
                    grant_type: 'authorization_code',
                    code: req.query.code,
                    redirect_uri: getAuthCallbackUrl(),
                }),
            });

            if (!tokenResponse.ok) {
                // Antworttext nicht loggen (kann Fehlerdetails zu Client-Credentials enthalten).
                console.error('Discord OAuth token exchange failed with status', tokenResponse.status);
                return res.status(502).type('text/plain').send('Discord login failed. Please try again.');
            }

            const tokenData = await tokenResponse.json();

            const userResponse = await fetch(`${DISCORD_API}/users/@me`, {
                headers: { Authorization: `Bearer ${tokenData.access_token}` },
            });
            // Das OAuth-Token wird nur für diese eine Abfrage benötigt und nirgends gespeichert.
            if (!userResponse.ok) {
                console.error('Discord user lookup failed:', await userResponse.text());
                return res.status(502).type('text/plain').send('Could not retrieve user data from Discord.');
            }

            const discordUser = await userResponse.json();

            req.session.user = {
                id: discordUser.id,
                username: discordUser.global_name || discordUser.username,
                avatar: discordUser.avatar
                    ? `https://cdn.discordapp.com/avatars/${discordUser.id}/${discordUser.avatar}.png`
                    : `https://cdn.discordapp.com/embed/avatars/${Number(discordUser.discriminator || 0) % 5}.png`,
            };

            res.redirect(sanitizeNext(saved.next));
        } catch (error) {
            console.error('Error during OAuth callback:', error);
            res.status(500).type('text/plain').send('An error occurred during login.');
        }
    });

    router.get('/logout', (req, res) => {
        req.session = null;
        res.redirect('/');
    });

    return router;
}

module.exports = { buildAuthRouter, requireAuth, isTeamMember, canAccessTranscript, sanitizeNext };
