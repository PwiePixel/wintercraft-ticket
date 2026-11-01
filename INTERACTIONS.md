# Interactions (Gateway + HTTPS-Endpoint)

## Zwei Zustellwege – eine Pipeline

Discord stellt Interactions **entweder** über das Gateway **oder** – sobald im Developer Portal eine
„Interactions Endpoint URL“ eingetragen ist – per HTTPS-POST zu. Beide Wege laufen durch dieselbe
`InteractionRuntime` und denselben Router (`events/interactionCreate.js`):

```
Gateway INTERACTION_CREATE ─┐
                            ├─► InteractionRuntime ─► Router ─► Commands / Buttons / Menüs / Modals
POST /interactions ─────────┘     (Dedupe, Erstantwort, Auto-Defer, Metriken)
```

Unterstützt: Slash-Commands, Buttons, String-/User-/Role-/Channel-/Mentionable-Select-Menüs, Modals
(sowie Kontextmenü- und Autocomplete-Interactions, falls später genutzt).

HTTP-Interactions ersetzen das Gateway **nicht**: Events wie Voice-States, Nachrichten (Prefix-Befehle),
Mitglieder-Updates und Kanal-Events kommen weiterhin über das Gateway.

## HTTPS-Endpoint

`POST <PUBLIC_URL>/interactions` (Pfad über `INTERACTIONS_PATH` änderbar), Teil des bestehenden Web-Servers.

Ablauf pro Anfrage (`interactions/httpEndpoint.js`):

1. Rohen Body lesen (Limit `INTERACTIONS_BODY_LIMIT`, Standard 1 MB).
2. **Ed25519-Signatur** prüfen: `X-Signature-Ed25519` über `X-Signature-Timestamp + Body` mit
   `DISCORD_PUBLIC_KEY` (node:crypto, keine Zusatzbibliothek). Ungültig → **HTTP 401** (das verlangt Discord bei
   der Validierung der Endpoint-URL).
3. **Replay-Schutz:** signierter Zeitstempel älter/neuer als `INTERACTIONS_MAX_AGE_SECONDS` (300 s) → 401.
   Zusätzlich wird jede Interaction-ID nur einmal verarbeitet (Duplikat → HTTP 409).
4. **PING (Typ 1) → PONG** `{"type":1}`.
5. Alle anderen Typen → Runtime.

Signaturen, Tokens und Interaction-Inhalte werden nie geloggt.

## Erstantwort und 3-Sekunden-Frist

- Discord verlangt eine Erstantwort innerhalb von **3 Sekunden**.
- Bei HTTP-Interactions muss die Erstantwort laut Discord-Dokumentation **im HTTP-Response-Body** erfolgen. Die
  Runtime fängt den Callback-Aufruf von discord.js (`reply`, `deferReply`, `deferUpdate`, `update`, `showModal`) ab
  und schreibt ihn in die HTTP-Antwort. Folgeaktionen (`editReply`, `followUp`) laufen unverändert über die
  Webhook-Endpunkte. Die bestehenden Handler mussten dafür nicht umgeschrieben werden.
- Antworten mit Dateianhängen: Bestätigung im HTTP-Body, Inhalt + Dateien danach per Webhook.
- **Auto-Defer-Sicherheitsnetz** (`INTERACTION_AUTODEFER_MS`, Standard 2000 ms): Hat ein Handler bis dahin
  nicht geantwortet, bestätigt die Runtime automatisch (Komponenten: `deferUpdate`, sonst ephemeres
  `deferReply`). Spätere `reply()`/`update()`-Aufrufe werden in `editReply`/`followUp` übersetzt; ein Modal ist
  danach nicht mehr möglich (Fehlercode `INTERACTION_AUTO_DEFERRED`, wird sauber gemeldet). Alle Handler mit
  längerer Arbeit (Ticket-Erstellung, Archivieren, Moderation, TempVoice-Aktionen) bestätigen ohnehin sofort.
- **Komponenten nach unsichtbarem Auto-Defer:** Nach `deferUpdate` (Typ 6) ist `@original` die Nachricht *mit*
  der Komponente (z. B. das Ticket-Panel). Ruft der Handler danach `deferReply()`/`reply()` auf, legt die Runtime
  eine eigene Antwortnachricht an (Follow-up) und leitet `editReply()`, `fetchReply()` und `deleteReply()` auf
  diese um – die Panel-Nachricht wird nie überschrieben. Die Ticket-Erstellung speichert das Ziel mit, damit auch
  der Erstellungs-Job (ggf. nach einem Neustart) die richtige Nachricht bearbeitet.
- Beim Bearbeiten einer Antwort wird das Ephemeral-Flag entfernt (die Sichtbarkeit steht mit der Erstantwort fest).
- Antwortet ein Handler gar nicht, schließt die Runtime die Interaction ab (statt „Die Anwendung reagiert nicht“).
  Hat sie bereits automatisch mit „denkt nach …“ (Typ 5) bestätigt, wird dieser Platzhalter mit einem Hinweis
  aufgelöst, statt bis zum Ablauf des Tokens stehen zu bleiben.
- **Verbindungsabbruch:** Schließt Discord oder der Reverse-Proxy die HTTP-Verbindung vor der Antwort, kehrt die
  Antwortfunktion trotzdem sofort zurück (spätestens nach 5 s) und meldet „nicht zugestellt“. Der Handler erhält
  dann einen kontrollierten Fehler (`INTERACTION_HTTP_CLOSED`), die Interaction zählt als abgelaufen
  (`interactions_expired_total`), und es bleibt kein hängender Request-Handler zurück.

## Doppelte Verarbeitung verhindern

- `interactions/dedupe.js`: Jede Interaction-ID wird genau einmal beansprucht (TTL 15 min = Token-Gültigkeit;
  mit Redis zusätzlich prozessübergreifend per `SET NX PX`). Das gilt für Gateway und HTTP gemeinsam – kommt
  dieselbe Interaction (z. B. bei Fehlkonfiguration oder beim Session-Resume) doppelt an, wird sie verworfen.
- Die Redis-Abfrage hat ein Zeitlimit von 300 ms: Ein hängendes Redis darf die 3-Sekunden-Frist nicht aufbrauchen.
  Bei Zeitüberschreitung oder Fehler gilt der lokale Cache (im Einzelprozess vollständig ausreichend).
- Für die Ticket-Erstellung gibt es zusätzlich eine **persistente** Prüfung (überlebt Neustarts), siehe TICKETS.md.

## Einrichtung im Discord Developer Portal

1. Bot mit gesetztem `DISCORD_PUBLIC_KEY` starten (General Information → Public Key). Der Endpoint ist dann aktiv
   (`INTERACTIONS_HTTP_ENABLED=auto`).
2. Erreichbarkeit über HTTPS sicherstellen (Reverse-Proxy, siehe DEPLOYMENT.md).
3. Developer Portal → General Information → **Interactions Endpoint URL** = `https://<deine-domain>/interactions`
   → Speichern. Discord sendet dabei einen PING und testet ungültige Signaturen; beides beantwortet der Bot korrekt.
4. Ab jetzt kommen Interactions per HTTP. Im Log erscheint eine Warnung, falls trotzdem Interactions über das
   Gateway eintreffen (Hinweis auf Fehlkonfiguration).

**Rückweg:** URL im Portal leeren → Interactions kommen wieder über das Gateway. Der Bot verarbeitet beide Wege
jederzeit, ein Umschalten ist ohne Neustart möglich.

## Metriken

| Metrik | Bedeutung |
|---|---|
| `interactions_received_total{source,kind}` | empfangene Interactions (gateway/http; command/component/modal/autocomplete) |
| `interactions_ack_ms{source}` | Zeit bis zur Erstantwort (Frist 3000 ms) |
| `interactions_autodeferred_total{source,kind}` | automatisch bestätigt (Handler zu langsam) |
| `interactions_duplicates_total{source}` | verworfene Duplikate |
| `interactions_expired_total{source}` | zu spät (Discord-Fehler 10062) |
| `interactions_unanswered_total{source,kind}` | von der Runtime abgeschlossene, unbeantwortete Interactions |
| `interactions_handler_errors_total{kind}`, `interactions_handler_duration_ms{kind}` | Fehler/Laufzeit der Handler |
| `interactions_http_requests_total{result}` | Endpoint-Ergebnisse (accepted, ping, bad_signature, stale_timestamp, malformed, client_gone …) |
