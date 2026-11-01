'use strict';

/**
 * Minimaler Service-Container: verbindet die Schichten (Gateway-Worker,
 * Interaction-API, Queue, REST-Manager, Ticket-System) ohne zirkuläre
 * require()-Abhängigkeiten. Wird in main.js befüllt; Tests setzen eigene
 * Implementierungen (z. B. eine Queue mit In-Memory-Store).
 */

const services = new Map();

function set(name, value) {
    services.set(name, value);
    return value;
}

function get(name, { optional = false } = {}) {
    if (!services.has(name)) {
        if (optional) return null;
        throw new Error(`Service "${name}" ist nicht registriert.`);
    }
    return services.get(name);
}

function has(name) {
    return services.has(name);
}

function clear() {
    services.clear();
}

module.exports = { set, get, has, clear };
