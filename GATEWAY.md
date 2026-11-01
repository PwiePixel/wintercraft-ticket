# Gateway

## Intents

| Intent | Status | Begründung |
|---|---|---|
| `Guilds` | aktiv | Kanäle, Rollen, Threads im Cache; Kontext für Interactions |
| `GuildMembers` (privilegiert) | aktiv | Rollen-Cache bleibt durch `GUILD_MEMBER_UPDATE` aktuell → Transkript- und Dashboard-Rechte werden „live“ aus dem Cache geprüft, ohne REST |
| `GuildVoiceStates` | aktiv | TempVoice-System |
| `GuildMessages` | aktiv | Prefix-Befehle `!summon techteam`, `!jahaw` |
| `MessageContent` (privilegiert) | aktiv | Inhalt der Prefix-Befehle und der Transkripte (auch per REST nur mit Intent lesbar) |
| `GuildModeration` | aktiv | Moderation der Community-Moderatoren (`/ban`, `/unban`, …): Ban-Events halten den Ban-Cache von discord.js aktuell – ohne sie könnte `/unban` nach einer Entbannung einen veralteten Eintrag finden. Eingehende Events zählen nicht zum Gateway-Limit. |

Partials: nur noch `Partials.Channel` (Interactions in nicht gecachten Kanälen).

Hinweis: Würden die beiden Prefix-Befehle in Slash-Commands umgewandelt, könnte zusätzlich `GuildMessages`
entfallen (größte Quelle eingehender Events). Das wurde bewusst **nicht** umgesetzt, um keine bestehende
Funktion zu verändern.

## Ausgehende Gateway-Events und das 120/60-s-Limit

Discord erlaubt pro Verbindung 120 ausgehende Gateway-Events je 60 s. Ausgehend sind nur:
Heartbeat (1), Identify (2), Presence Update (3), Voice State Update (4), Resume (6),
Request Guild Members (8), Request Soundboard Sounds (31).

- @discordjs/ws drosselt Nicht-Heartbeat/Identify/Resume-Payloads selbst auf 115 pro 60 s.
- Der Bot sendet im Normalbetrieb nur Heartbeats (~1,5/min) und gelegentlich Presence-Updates (Start, Setup-Wizard).
- **Kein** Codepfad fordert die Mitgliederliste per Opcode 8 an. Einzelne Mitglieder werden per REST geladen
  (`rest/memberLookup.js`) – mit Cache, Negativ-Cache und In-Flight-Deduplizierung.

## Reconnect und Session-Resume

Übernimmt @discordjs/ws (geprüft per Test gegen ein Mock-Gateway, `test/gateway.test.js`):

| Ereignis | Verhalten |
|---|---|
| Verbindungsabbruch mit fortsetzbarem Code (z. B. 4000, 4009, 1006) | Resume mit Session-ID + Sequenz, verpasste Events werden nachgespielt |
| Opcode 7 (Reconnect) | Resume |
| Opcode 9 (Invalid Session) `true` / `false` | Resume / neues IDENTIFY (mit Identify-Drosselung) |
| Zombie-Verbindung (kein Heartbeat-ACK) | Verbindung schließen, Resume |
| Fatale Codes 4004, 4010–4014 | Kein Reconnect. Der Bot beendet sich mit **Exit-Code 78** → systemd/PM2 starten **nicht** in einer Schleife neu |

### Startschutz (gegen IDENTIFY-Verschwendung)

`gateway/startupGuard.js`:

1. Startchronik in `data/runtime-state.json`. Mehr als `STARTUP_MAX_RESTARTS` (Standard 5) Starts in
   `STARTUP_RESTART_WINDOW_MS` (10 min) → exponentielles Warten vor dem Login (30 s … 15 min).
2. Vor dem Login `GET /gateway/bot`: Bei `session_start_limit.remaining ≤ MIN_IDENTIFY_REMAINING` (Standard 5)
   wartet der Bot bis zum Reset statt einen Token-Reset durch Discord zu riskieren.

## Monitoring

Metriken (Prometheus, `/metrics`) und strukturierte Logs:

| Metrik | Bedeutung |
|---|---|
| `discord_gateway_connected`, `discord_gateway_shard_status{shard}` | Verbindungsstatus |
| `discord_gateway_ping_ms{shard}` | Heartbeat-Latenz |
| `discord_gateway_ready_total` | neue Sessions (IDENTIFY erfolgreich) |
| `discord_gateway_resumes_total`, `discord_gateway_replayed_events_total` | erfolgreiche Resumes, nachgespielte Events |
| `discord_gateway_reconnects_total` | Reconnect-Versuche |
| `discord_gateway_close_codes_total{code}` | Disconnect-Codes (Bedeutung steht im Log) |
| `discord_gateway_fatal_disconnects_total{code}` | nicht behebbare Abbrüche |
| `discord_gateway_dispatch_total{event}`, `…_dispatch_last_minute` | eingehende Events pro Typ / pro Minute |
| `discord_gateway_outgoing_total{op}`, `…_outgoing_last_minute` | ausgehende Opcodes (Identify, Resume, Heartbeat, PresenceUpdate, RequestGuildMembers …) |
| `discord_gateway_incoming_ops_total{op}` | Reconnect, InvalidSession, HeartbeatAck |
| `discord_gateway_member_requests_total`, `…_member_chunks_total` | Opcode-8-Anfragen / Antwort-Chunks |
| `discord_gateway_rate_limited_total{op}` | `RATE_LIMITED`-Dispatches von Discord |
| `discord_gateway_send_throttled_total` | Client musste wegen 120/60 s drosseln |
| `discord_gateway_session_starts_remaining` | verbleibendes IDENTIFY-Kontingent |
| `discord_event_handler_errors_total{event}`, `discord_event_handler_duration_ms` | fehlerhafte/langsame Event-Handler |
| `discord_client_listeners{event}` | Anzahl Listener (Leck-Erkennung) |

Warnungen im Log:
- > `GATEWAY_OUTGOING_WARN_PER_MINUTE` (90) ausgehende Events/Minute,
- ≥ `GATEWAY_MEMBER_REQUEST_WARN_PER_MINUTE` (5) Opcode-8-Anfragen/Minute **inklusive Stacktrace des Aufrufers**
  (zeigt genau, welche Codestelle die Mitgliederliste anfordert),
- jedes `RATE_LIMITED`, jede Zombie-Verbindung, jeder fatale Close-Code.

Die Erfassung ausgehender Payloads hängt sich an die zentrale Sendestelle von @discordjs/ws
(`client.ws._ws.send`) und verändert weder Inhalt noch Reihenfolge. Heartbeat/Identify/Resume werden über die
Debug-Meldungen von @discordjs/ws gezählt.

## Caches und Speicher

- Nachrichten-Cache: max. 50 pro Kanal, Sweeper entfernt Nachrichten älter als 30 min (der Bot liest Nachrichten
  nie aus dem Cache; Transkripte holen per REST mit `cache: false`).
- Abgelaufene Panel-/Department-Entwürfe werden alle 10 min entfernt.
- Erledigte Ticket-Erstellungsdatensätze werden nach 24 h, erledigte Jobs nach 1 h entfernt (fehlgeschlagene nach 7 Tagen).

## Event-Handler

- `gateway/loader.js` registriert jede Event-Datei genau einmal und kapselt jeden Handler: Fehler werden
  geloggt/gezählt statt als unbehandelte Rejection zu enden, Laufzeiten werden gemessen.
- Neu: `guildCreate` (Commands für neue Server sofort registrieren), `channelDelete` (Datensätze manuell
  gelöschter Ticket-/TempVoice-Kanäle bereinigen).
- `voiceStateUpdate` reagiert nur noch auf echte Kanalwechsel (Mute/Deafen/Stream lösen nichts mehr aus).
