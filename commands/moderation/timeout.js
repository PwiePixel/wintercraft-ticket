const { SlashCommandBuilder, PermissionFlagsBits } = require('discord.js');
const { sendModLog } = require('../../utils/modlog');
const E = require('../../utils/embeds');
const { resolveOptionMember } = require('../../rest/memberLookup');
const DURATIONS = [
    { name: '60 Sekunden', value: 60_000 },
    { name: '5 Minuten', value: 5 * 60_000 },
    { name: '10 Minuten', value: 10 * 60_000 },
    { name: '1 Stunde', value: 60 * 60_000 },
    { name: '1 Tag', value: 24 * 60 * 60_000 },
    { name: '1 Woche', value: 7 * 24 * 60 * 60_000 },
];

module.exports = {
    data: new SlashCommandBuilder()
        .setName('timeout')
        .setDescription('Versetzt einen Nutzer in einen Timeout (Stummschaltung).')
        .setDefaultMemberPermissions(PermissionFlagsBits.ModerateMembers)
        .addUserOption(o => o.setName('user').setDescription('Der Nutzer').setRequired(true))
        .addIntegerOption(o => {
            o.setName('dauer').setDescription('Dauer des Timeouts').setRequired(true);
            DURATIONS.forEach(d => o.addChoices({ name: d.name, value: d.value }));
            return o;
        })
        .addStringOption(o => o.setName('grund').setDescription('Grund für den Timeout').setRequired(false)),

    async execute(interaction) {
        const user = interaction.options.getUser('user');
        const duration = interaction.options.getInteger('dauer');
        const reason = interaction.options.getString('grund') || 'Kein Grund angegeben';
        await interaction.deferReply();

        const member = await resolveOptionMember(interaction, 'user');
        if (!member) {
            return interaction.editReply(E.error('❌ Dieser Nutzer ist nicht auf dem Server.'));
        }
        if (!member.moderatable) {
            return interaction.editReply(E.error('❌ Ich kann diesen Nutzer nicht in Timeout setzen (fehlende Rechte oder höhere Rolle).'));
        }
        if (member.id === interaction.user.id) {
            return interaction.editReply(E.error('❌ Du kannst dich nicht selbst timeouten.'));
        }

        try {
            await member.timeout(duration, `${reason} — von ${interaction.user.tag}`);
        } catch (error) {
            console.error('Timeout-Fehler:', error.message);
            return interaction.editReply(E.error('❌ Der Timeout konnte nicht gesetzt werden.'));
        }

        const label = DURATIONS.find(d => d.value === duration)?.name || `${duration} ms`;
        await user.send(E.warn(`⏳ Du wurdest auf **${interaction.guild.name}** für **${label}** stummgeschaltet.\n**Grund:** ${reason}`)).catch(() => {});

        await interaction.editReply(E.warn(`⏳ **${user.tag}** wurde für **${label}** in Timeout gesetzt.\n**Grund:** ${reason}`));

        await sendModLog(interaction.guild, {
            action: 'timeout', title: 'Timeout gesetzt', target: user, moderator: interaction.user, reason,
            extra: [{ name: 'Dauer', value: label, inline: true }],
        });
    },
};
