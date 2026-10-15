const { Events } = require('discord.js');
const TECHTEAM_ALLOWED_ROLE_IDS = [
    '1505631521137233937',
    '1505631521137233938',
    '1505631521149812736',
    '1551280879299596328'
];

const TECHTEAM_PING_ROLE_ID = '1505631521137233938';
const SUMMON_GIF_URL = 'https://klipy.com/gifs/bop-bop-bop-shoebody-bop';
const JAHAW_ALLOWED_USER_IDS = [
    '1089551132659027988',
    '1048900200497954868'
];

const JAHAW_TARGET_USER_ID = '148244373509898240';
const JAHAW_GIF_URL = 'https://klipy.com/gifs/infokomposter-eggs';


module.exports = {
    name: Events.MessageCreate,

    async execute(message) {
        if (message.author.bot || !message.guild) return;

        const content = message.content.trim().toLowerCase();

        if (content === '!summon techteam') {
            const hasRole = TECHTEAM_ALLOWED_ROLE_IDS.some(
                id => message.member?.roles.cache.has(id)
            );

            if (!hasRole) return;

            await message.channel.send({
                content: `[Summon](${SUMMON_GIF_URL}) <@&${TECHTEAM_PING_ROLE_ID}>`,
                allowedMentions: {
                    roles: [TECHTEAM_PING_ROLE_ID]
                }
            }).catch(err => {
                console.error(
                    '"!summon techteam" konnte nicht gesendet werden:',
                    err.message
                );
            });

            return;
        }

        if (content === '!jahaw') {
            if (!JAHAW_ALLOWED_USER_IDS.includes(message.author.id)) return;

            await message.channel.send({
                content: `<@${JAHAW_TARGET_USER_ID}> Leck [EIER](${JAHAW_GIF_URL})`,
                allowedMentions: {
                    users: [JAHAW_TARGET_USER_ID]
                }
            }).catch(err => {
                console.error(
                    '"!jahaw" konnte nicht gesendet werden:',
                    err.message
                );
            });

            return;
        }
    },
};
