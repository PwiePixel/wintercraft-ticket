# Technische Bestandsaufnahme (Ausgangszustand)

Analysierter Stand: Commit `d17ad95` („Everything has been updated and republished on GitHub.").
Zeilenangaben beziehen sich auf diesen Stand. **Belegt** heißt: im Code nachgewiesen bzw. per
Test reproduziert. **Vermutung** heißt: plausibel, aber ohne Produktionslogs nicht beweisbar.

## 1. Plattform

| Punkt | Befund |
|---|---|
| Node.js | `engines: >=18` (Node 18 ist seit April 2025 ohne Support). Getestet wurde mit Node 22 LTS. |
| discord.js | `^14.27.0` → aufgelöst 14.28.0 (@discordjs/ws 1.2.3, @discordjs/rest 2.6.3). |
| Lockfile | Keines vorhanden → nicht reproduzierbare Installationen. |
| `.gitignore` | Keine vorhanden → `node_modules/`, `.env` und `data/` (Nutzerdaten, Transkripte) konnten versehentlich committet werden. |
| Datenbank | JSON-Datei `data/db.json`, ein Prozess, kompletter Rewrite bei jeder Änderung. |

## 2. Kritische Befunde (belegt)

1. **Bot startet in diesem Stand nicht.** `events/interactionCreate.js:920` enthält ein einzelnes `-`
   (Artefakt aus einer Diff-Ansicht). `node --check` meldet `SyntaxError: Unexpected token 'if'`;
   `main.js` lädt die Datei beim Start → Absturz vor dem Login. Läuft in Produktion ein anderer
   (älterer) Stand, weicht dieser vom Repository ab.
2. **Doppelte Tickets bei Mehrfachklick** (`events/interactionCreate.js:853–854`, `882–883`): Jeder Klick ist eine
   eigene Interaction; es gab weder Sperre noch Prüfung auf eine laufende Erstellung → 3 Klicks = 3 Kanäle.
3. **Ticketnummer vor der Kanalerstellung verbraucht** (`:114–117`): Schlägt `guild.channels.create` fehl,
   bleibt die Nummer verbraucht; ein Neustart mitten in der Erstellung hinterlässt Kanäle ohne Datensatz
   oder Datensätze ohne Kanal.
4. **Datenverlust bei beschädigter `db.json`** (`utils/store.js:31–33`): Bei einem Lesefehler startete der Bot
   mit leerer DB und **überschrieb** die (evtl. reparierbare) Datei bei der nächsten Änderung.
5. **Bekanntes Default-Secret** (`web/server.js:47`): Ohne `SESSION_SECRET` wurde
   `wintercraft-dev-secret-please-change-in-production` verwendet → Session-Cookies (inkl. Nutzer-ID)
   fälschbar → Zugriff auf alle Transkripte und das Dashboard möglich.
6. **Verlorene Kanal-Löschung** (`utils/ticket.js:74`, `:95`): Ticket-Datensatz wurde vor dem Löschen entfernt, gelöscht
   wurde per `setTimeout` – ein Neustart in diesen 5 s ließ den Kanal dauerhaft stehen.
7. **Doppelte Archivierung** (`utils/ticket.js:37`): Button + `/archivieren` + Auto-Sweep konnten parallel laufen →
   mehrere Transkripte und Log-Posts.
8. **Race beim Schließen** (`utils/ticket.js:140–143`): Status wurde erst nach dem REST-Aufruf gesetzt → Doppelklick
   erzeugte doppelte Schließen-Nachrichten.
9. **TempVoice-Kanalspam** (`events/voiceStateUpdate.js:10`): Bedingung prüfte nur `newState.channelId === joinKanal`.
   Stummschalten/Taubschalten/Streamen im Join-Kanal erzeugt ebenfalls `VOICE_STATE_UPDATE` → jeweils ein neuer Kanal,
   sobald das Verschieben nicht sofort gelang. Zudem wurde der Datensatz erst **nach** `setChannel` gespeichert
   (`:24–26`) → schlug das Verschieben fehl, blieb ein verwaister Kanal für immer bestehen.
10. **Blockierende Umbenennungen** (`utils/priority.js:36`, `events/interactionCreate.js:699`): Discord erlaubt nur ca. 2
    Namensänderungen pro 10 Minuten und Kanal. Die dritte Prioritätsänderung wartete still bis zu 10 Minuten.
11. **Ticket-Kategorie-Limit**: Discord erlaubt max. 50 Kanäle pro Kategorie. Bei 50–100 Tickets/Tag und 48 h
    Auto-Archivierung kann die Kategorie voll laufen → Ticket-Erstellung schlägt dann vollständig fehl.

## 3. Gateway

| Punkt | Befund |
|---|---|
| Intents (`main.js:9–14`) | Guilds, GuildMessages, MessageContent, GuildMembers, GuildVoiceStates, **GuildModeration**. Für Letzteres gibt es keinen eigenen Handler; discord.js hält damit aber den Ban-Cache aktuell, den `/unban` nutzt (`guild.bans.fetch`). **Korrektur gegenüber der ersten Analyse:** bleibt deshalb aktiv. Eingehende Events zählen nicht zum Gateway-Limit. |
| Partials (`main.js:16`) | Message, Channel, ThreadMember, GuildMember – nur `Channel` wird für Interactions in nicht gecachten Kanälen gebraucht. |
| Ausgehende Gateway-Events | Im Code nur Presence-Updates (`setPresence` beim Start und im Setup-Wizard). **Kein** `guild.members.fetch()` ohne Argument (Opcode 8). Einzelabfragen `members.fetch(id)` laufen über REST. |
| Send-Limit | @discordjs/ws 1.2.3 drosselt ausgehende Nicht-Heartbeat/Identify/Resume-Payloads selbst auf 115/60 s (`dist/index.js:815`) – das 120/60-s-Limit kann vom Bot-Code praktisch nicht überschritten werden. |
| Reconnect/Resume | Wird von @discordjs/ws korrekt behandelt (Resume bei 4000/4009/Opcode 7, Re-Identify bei Opcode 9 `false`). Im Bot gab es **kein Monitoring** davon. |
| Event-Listener | Einmalige Registrierung je Datei, `ready` mit `once`. Kein Listener-Leak gefunden. Fehler in Handlern landeten als unbehandelte Rejection im Log. |
| Fehlende Handler | Kein `uncaughtException`-Handler, kein `client.destroy()` beim Herunterfahren. |
| Command-Registrierung (`events/ready.js:49–53`) | Bei **jedem** Start Bulk-PUT pro Guild + Leeren der globalen Commands. Bei Crash-Schleifen vervielfacht. |
| Neue Server | Commands erst nach dem nächsten Neustart registriert (kein `guildCreate`-Handler). |

## 4. REST

| Stelle | Befund |
|---|---|
| `web/dashboard.js:79–82` | Bis zu 40 **parallele** `guild.members.fetch(id)` pro Seitenaufruf; ehemalige Mitglieder (404) bei jedem Aufruf erneut → REST-Bursts/429. |
| `web/auth.js:19` | Rechteprüfung je Transkript-Aufruf; ohne Negativ-Cache. |
| `commands/moderation/*.js:23` | `members.fetch(user.id)` obwohl Discord die Mitgliedsdaten bereits im Interaction-Payload liefert. |
| Ticket-Erstellung | 5–6 REST-Aufrufe pro Ticket (Kanal, Willkommen, Antworten, Ping + Löschen, Account-Karte, Link) – sequenziell, unkritisch. |
| 429-Handling | discord.js handhabt Buckets/429 korrekt; es gab aber **keine Sichtbarkeit** (keine Metriken, keine Warnungen). |
| Transkripte (`utils/transcript.js:141`, `:338`) | Fetch-Fehler wurden verschluckt (`.catch(() => null)`) → potenziell **unvollständige Transkripte ohne Hinweis** vor dem Löschen; synchrones Schreiben. |

## 5. Speicher & Hintergrundprozesse

- `utils/panelBuilder.js:15` / `departmentBuilder.js`: Entwürfe verfallen nur beim Zugriff → abgebrochene Entwürfe bleiben im Speicher (langsames Wachstum).
- Nachrichten-Cache: Standard 200 Nachrichten pro Kanal, obwohl der Bot nie aus dem Cache liest.
- Hintergrundprozesse: Auto-Archiv-Sweep alle 5 min (`events/ready.js:35`), TempVoice-Aufräumen nur ereignisgesteuert (kein Aufräumen nach Downtime).

## 6. Ursachen der beobachteten „Gateway-Rate-Limits“

**Belegt:** Der Code im Repository kann das ausgehende Gateway-Limit (120/60 s) nicht erreichen
(siehe Abschnitt 3). Es gibt keinen Codepfad, der dauerhaft Opcode 8 oder Presence-Updates sendet.

**Vermutungen (ohne Produktionslogs nicht beweisbar), nach Wahrscheinlichkeit:**

1. **Verwechslung mit REST-429:** Die wahrscheinlichsten 429-Quellen im Code sind die Dashboard-Bursts
   (Abschnitt 4), Kanal-Umbenennungen (Prioritäten, TempVoice; Limit 2/10 min) und TempVoice-Kanalspam (Befund 9).
2. **Neustart-/Crash-Schleifen:** Jeder Start = neues IDENTIFY + Command-PUTs. Ein Prozessmanager ohne Backoff
   (oder der Syntaxfehler aus Befund 1 in Kombination mit Auto-Restart) erzeugt viele IDENTIFYs; bei 1000/24 h
   setzt Discord das Token zurück.
3. **Mehrere Instanzen mit demselben Token** (z. B. PM2-Cluster-Modus oder ein zweiter Rechner): doppelte
   Sessions, doppelte Event-Verarbeitung, doppelte TempVoice-Kanäle.
4. **Ein produktiv laufender, abweichender Codestand**, der z. B. `guild.members.fetch()` ohne Argument nutzt
   (Opcode 8 – Discord drosselt diesen seit 2025 zusätzlich per `RATE_LIMITED`-Event).

Das neue Monitoring (GATEWAY.md, RATE-LIMITS.md) macht jede dieser Ursachen im Betrieb **messbar**:
ausgehende Opcodes pro Minute inkl. Aufrufer-Stacktrace bei Opcode 8, `RATE_LIMITED`-Events, IDENTIFY-Zähler,
verbleibendes Session-Start-Kontingent, Neustart-Chronik, REST-429 pro Route.
