# Architektur

## Überblick

Die Architektur folgt fünf Schichten. Jede Schicht ist ein eigenes Modul mit klarer Schnittstelle:

```
                         ┌──────────────────────────────┐
                         │         Discord API          │
                         │   Gateway + HTTP-Interactions │
                         └──────────────┬───────────────┘
                 ┌──────────────────────┴───────────────────────┐
     ┌───────────▼───────────┐                      ┌───────────▼───────────┐
     │    Gateway-Worker     │                      │    Interaction-API    │
     │  gateway/  events/    │                      │    interactions/      │
     │ Events, Mitglieder,   │                      │ Slash-Commands,       │
     │ Nachrichten, Voice    │                      │ Buttons, Menüs, Modals│
     └───────────┬───────────┘                      └───────────┬───────────┘
                 └──────────────────────┬───────────────────────┘
                         ┌──────────────▼───────────────┐
                         │   Queue (lokal | Redis)      │  queue/
                         │ Aufgaben, Warteschlangen,    │
                         │ Deduplizierung, Retry        │
                         └──────────────┬───────────────┘
                         ┌──────────────▼───────────────┐
                         │   Zentraler REST-Manager     │  rest/  (+ client.rest)
                         │ Rate-Limits, Retry, Backoff, │
                         │ Monitoring, Umbenennungs-    │
                         │ Budget, Member-Cache         │
                         └──────────────┬───────────────┘
                         ┌──────────────▼───────────────┐
                         │  Ticket-System / Datenbank   │  tickets/  utils/  data/db.json
                         │ Tickets, Berechtigungen,     │
                         │ Protokolle, Transkripte      │
                         └──────────────────────────────┘

   Querschnitt: core/ (Konfiguration, Logger mit Redaction, Metriken, System-Monitor, Lebenszyklus)
                web/  (Transkripte, Login, Dashboard, /healthz, /readyz, /metrics, /status)
```

**Prozessmodell:** Alle Schichten laufen in **einem** Node.js-Prozess (`main.js`). Begründung siehe
„Entscheidungen“ unten. Die Schichten sind so geschnitten, dass sie später ohne Umbau der Handler auf mehrere
Prozesse verteilt werden können (siehe „Skalierungspfad“).

## Verzeichnisse

| Pfad | Schicht | Inhalt |
|---|---|---|
| `main.js` | – | Bootstrap: Konfiguration → Logger → Store → Client → Monitore → Queue → Runtime → Web → Login |
| `core/` | Querschnitt | `config.js` (validierte Env-Konfiguration), `logger.js` (strukturiert, Redaction, Console-Bridge), `metrics.js` (Counter/Gauge/Histogram, Prometheus), `systemMonitor.js`, `lifecycle.js` (Shutdown, Fehler-Handler), `async.js`, `errors.js`, `services.js` |
| `gateway/` | Gateway-Worker | `clientOptions.js` (Intents, Partials, Cache, Sweeper, REST-Optionen), `monitor.js` (Gateway-Monitoring), `startupGuard.js` (Neustart-/IDENTIFY-Schutz), `commandRegistry.js` (Commands nur bei Änderung), `loader.js` (Commands/Events mit Duplikatschutz) |
| `events/` | Gateway-Worker | `interactionCreate.js` (Router aller Interactions), `ready.js`, `voiceStateUpdate.js`, `messageCreate.js`, `guildCreate.js`, `channelDelete.js` |
| `interactions/` | Interaction-API | `httpEndpoint.js` (POST /interactions), `verify.js` (Ed25519), `runtime.js` (Dedupe, Erstantwort, Auto-Defer), `factory.js` (Payload → discord.js-Objekt), `dedupe.js` |
| `queue/` | Queue | `localQueue.js` (persistent in db.json, Standard), `redisQueue.js` (BullMQ, optional), `index.js` (Fabrik) |
| `rest/` | REST-Manager | `monitor.js` (Statuscodes, 429, Wartezeiten, Latenz), `renameGuard.js`, `memberLookup.js` |
| `tickets/` | Ticket-System | `creation.js` (idempotente Erstellung + Recovery), `locks.js`, `permissions.js` |
| `utils/` | Ticket-System/DB | `store.js` (Datenbank), `ticket.js` (Lebenszyklus + Archiv-Jobs), `transcript.js`, `tempvoice.js`, Builder, Embeds … |
| `web/` | Web | `server.js`, `auth.js`, `dashboard.js`, `health.js` |
| `deploy/` | Betrieb | systemd-Unit, PM2-Konfiguration, Caddy/nginx-Beispiele |
| `scripts/` | Betrieb | Lasttest, Command-Sync, DB-Backup, Syntaxprüfung |
| `test/` | Qualität | 100+ automatisierte Tests inkl. Mock-Discord-API und Mock-Gateway |

## Datenfluss: Ticket öffnen

```
Nutzer klickt "Ticket öffnen"
  → Discord → (HTTP POST /interactions | Gateway INTERACTION_CREATE)
  → InteractionRuntime: Signatur ok? · Interaction-ID schon gesehen? → nein
  → Router (events/interactionCreate.js) → deferReply (ephemeral)       ← Bestätigung < 3 s
  → tickets/creation.requestTicketCreation:
       Duplikatprüfungen (Replay, laufende Erstellung, offenes Ticket)
       Ticketnummer reservieren + Erstellungs-Datensatz "pending"
       flush() → Datensatz sicher auf der Platte (Write-Ahead)
       Job "ticket.create" einreihen (Schlüssel = Erstellungs-ID, Gruppe = Nutzer)
  → Queue → Job: Kanal anlegen (oder nach Absturz wiederfinden) → Setup-Schritte
       → Link per Interaction-Webhook an den Nutzer
```

## Entscheidungen

### Ein Prozess statt getrennter Worker (vorerst)

- 1 Server ⇒ 1 Shard ⇒ ohnehin nur **eine** Gateway-Verbindung.
- Die bestehenden Handler arbeiten mit dem discord.js-Cache (Kanäle, Rollen, Mitglieder). Ein separater
  Interaction-Prozess ohne Gateway bräuchte für jede Aktion zusätzliche REST-Abrufe oder einen geteilten
  Cache – mehr Last statt weniger.
- `data/db.json` verträgt keinen parallelen Schreiber aus mehreren Prozessen.

Die Schichtung ist trotzdem vollständig umgesetzt: Interactions laufen über die Runtime, Arbeit über die Queue,
alle Discord-Aufrufe über die eine REST-Instanz, Zustand über `store.js`.

### Redis + BullMQ: optional

| Kriterium | Lokale Queue (Standard) | Redis/BullMQ |
|---|---|---|
| Zusätzliche Infrastruktur | keine | Redis-Server (Betrieb, Updates, Backups, Monitoring) |
| Persistenz/Wiederaufnahme | ja (db.json) | ja (Redis, Stalled-Checker) |
| Deduplizierung, Retry, Backoff, Dead-Letter | ja | ja |
| Weiches Zeitlimit (Abbruch anfordern, Ende abwarten) | ja | ja |
| Mehrere Prozesse/Server | nein | ja |
| Neue Abhängigkeiten | keine | `bullmq`, `ioredis` (optional) |

**Bewertung:** Für 1 Server mit 50–100 Tickets/Tag bringt Redis keinen messbaren Vorteil (siehe
LOADTEST-RESULTS.md: identische Werte), aber zusätzliche Betriebsrisiken. Deshalb ist die lokale Queue Standard.
Der BullMQ-Treiber ist vollständig implementiert und getestet (gleicher Vertragstest wie die lokale Queue) und wird
mit `QUEUE_DRIVER=redis` + `REDIS_URL` aktiviert. Die Interaction-Deduplizierung nutzt dann zusätzlich Redis
(`SET NX PX`, Zeitlimit 300 ms, danach lokaler Cache), damit sie auch über Prozessgrenzen hinweg greift.

**Umschalten sinnvoll, sobald** mehrere Bot-Prozesse/Shards laufen, Transkripte in einen eigenen Worker
ausgelagert werden sollen oder der Interactions-Endpoint horizontal skaliert wird.

### Sharding: nicht aktivieren

- Sharding verteilt **Guilds** auf Verbindungen; ein Server liegt immer komplett auf einer Shard.
- Discord verlangt Sharding erst ab 2 500 Servern; mehr Shards lösen keine REST-Limits (die gelten pro Bot-Token).
- Für einen Server gibt es daher **keinen** technischen Nutzen – nur zusätzliche IDENTIFYs und Komplexität.

Vorbereitet: `DISCORD_SHARD_COUNT=auto|<n>` aktiviert internes Sharding in einem Prozess (Daten-/Queue-Schicht
funktionieren unverändert). Für Sharding über mehrere **Prozesse** sind zuerst die Schritte im Skalierungspfad nötig.

## Skalierungspfad

| Stufe | Auslöser | Maßnahme |
|---|---|---|
| 1 (heute) | 1 Server, ≤ einige hundert Tickets/Tag | Ein Prozess, lokale Queue, db.json |
| 2 | mehrere Server, viele Interactions | `QUEUE_DRIVER=redis`; HTTP-Interactions aktiv (Interactions laufen auch bei Gateway-Reconnects weiter) |
| 3 | > 2 500 Server oder Hochverfügbarkeit | Datenbank auf SQLite (WAL) oder PostgreSQL migrieren (`utils/store.js` ist die einzige Persistenzschicht), dann `DISCORD_SHARD_COUNT=auto` bzw. ShardingManager; REST über einen gemeinsamen Proxy (z. B. `@discordjs/proxy`), damit globale Limits prozessübergreifend gelten |
| 4 | sehr hohe Last | Transkripte/Logs als eigene Worker-Prozesse an derselben Redis-Queue |

## Monitoring (Kurzfassung)

- Strukturierte Logs (JSON) mit automatischer Redaction von Tokens, Signaturen und E-Mails.
- Alle 60 s eine Health-Zusammenfassung im Log (Gateway, REST, Interactions, Queue, Tickets, System).
- `/metrics` (Prometheus) und `/status` (JSON) – geschützt per `METRICS_TOKEN` bzw. nur lokal.
- `/healthz` (Liveness) und `/readyz` (Gateway verbunden + DB beschreibbar).

Details: GATEWAY.md, RATE-LIMITS.md, TICKETS.md, DEPLOYMENT.md.
