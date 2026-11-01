'use strict';

/**
 * Erzeugt aus einem rohen Interaction-Payload (HTTP-Endpoint) dasselbe
 * discord.js-Interaction-Objekt, das discord.js für ein Gateway-
 * INTERACTION_CREATE erzeugen würde (Abbild von discord.js 14
 * InteractionCreateAction – durch Tests abgesichert).
 *
 * Dadurch laufen Gateway- und HTTP-Interactions durch exakt dieselben
 * bestehenden Handler (Slash-Commands, Buttons, Select-Menüs, Modals).
 */

const {
    InteractionType,
    ApplicationCommandType,
    ComponentType,
    ChatInputCommandInteraction,
    UserContextMenuCommandInteraction,
    MessageContextMenuCommandInteraction,
    PrimaryEntryPointCommandInteraction,
    AutocompleteInteraction,
    ButtonInteraction,
    StringSelectMenuInteraction,
    UserSelectMenuInteraction,
    RoleSelectMenuInteraction,
    MentionableSelectMenuInteraction,
    ChannelSelectMenuInteraction,
    ModalSubmitInteraction,
} = require('discord.js');

const COMMAND_CLASSES = {
    [ApplicationCommandType.ChatInput]: ChatInputCommandInteraction,
    [ApplicationCommandType.User]: UserContextMenuCommandInteraction,
    [ApplicationCommandType.Message]: MessageContextMenuCommandInteraction,
    [ApplicationCommandType.PrimaryEntryPoint]: PrimaryEntryPointCommandInteraction,
};

const COMPONENT_CLASSES = {
    [ComponentType.Button]: ButtonInteraction,
    [ComponentType.StringSelect]: StringSelectMenuInteraction,
    [ComponentType.UserSelect]: UserSelectMenuInteraction,
    [ComponentType.RoleSelect]: RoleSelectMenuInteraction,
    [ComponentType.MentionableSelect]: MentionableSelectMenuInteraction,
    [ComponentType.ChannelSelect]: ChannelSelectMenuInteraction,
};

class UnsupportedInteractionError extends Error {
    constructor(message) {
        super(message);
        this.name = 'UnsupportedInteractionError';
    }
}

function resolveChannel(client, data) {
    if (!data.channel) return null;
    const cached = client.channels.cache.get(data.channel.id);
    if (cached) return cached;
    // Wie discord.js mit Partials.Channel: Kanal als (partielle) Struktur aufnehmen,
    // damit interaction.channel auch für (noch) nicht gecachte Kanäle funktioniert.
    const action = client.actions?.InteractionCreate;
    if (typeof action?.getChannel === 'function') {
        return action.getChannel({ ...data.channel, ...('recipients' in data.channel ? { user: data.user } : undefined) });
    }
    return null;
}

/**
 * @param {import('discord.js').Client} client
 * @param {object} data Roher Interaction-Payload (APIInteraction)
 */
function createInteraction(client, data) {
    const channel = resolveChannel(client, data);
    let InteractionClass;

    switch (data.type) {
        case InteractionType.ApplicationCommand:
            if (data.data?.type === ApplicationCommandType.Message && channel && !channel.isTextBased()) {
                throw new UnsupportedInteractionError('Message-Command in nicht-textbasiertem Kanal');
            }
            InteractionClass = COMMAND_CLASSES[data.data?.type];
            break;
        case InteractionType.MessageComponent:
            if (channel && !channel.isTextBased()) {
                throw new UnsupportedInteractionError('Komponente in nicht-textbasiertem Kanal');
            }
            InteractionClass = COMPONENT_CLASSES[data.data?.component_type];
            break;
        case InteractionType.ApplicationCommandAutocomplete:
            InteractionClass = AutocompleteInteraction;
            break;
        case InteractionType.ModalSubmit:
            InteractionClass = ModalSubmitInteraction;
            break;
        default:
            InteractionClass = null;
    }

    if (!InteractionClass) {
        throw new UnsupportedInteractionError(`Nicht unterstützter Interaction-Typ ${data.type}/${data.data?.type ?? data.data?.component_type}`);
    }
    return new InteractionClass(client, data);
}

module.exports = { createInteraction, UnsupportedInteractionError };
