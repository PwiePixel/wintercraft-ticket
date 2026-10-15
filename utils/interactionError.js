const E = require('./embeds');
const UNKNOWN_INTERACTION = 10062;

async function reportInteractionError(interaction, error, label, customMessage) {
    console.error(`Fehler bei ${label}:`, error);

    const alreadyExpired = error?.code === UNKNOWN_INTERACTION;
    const data = E.error(customMessage || 'Es gab einen Fehler bei der Verarbeitung. Bitte versuche es erneut.', true);

    if (!alreadyExpired) {
        try {
            if (interaction.replied || interaction.deferred) {
                await interaction.followUp(data);
            } else if (!interaction.isModalSubmit() || interaction.isFromMessage?.()) {
                await interaction.reply(data);
            }
            return;
        } catch (replyError) {
        }
    }

    if (interaction.channel?.isTextBased?.()) {
        const fallbackMessage = customMessage
            || 'Deine Aktion konnte wegen einer Verbindungsstörung nicht verarbeitet werden. Bitte versuche es erneut.';
        await interaction.channel.send({
            content: `<@${interaction.user.id}> ${fallbackMessage}`,
        }).catch(() => {});
    }
}

module.exports = { reportInteractionError };
