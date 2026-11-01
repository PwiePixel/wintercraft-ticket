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
- Antwortet ein Handler gar nicht, schließt die Runtime die Interaction ab (statt „Die Anwendung reagiert nicht“).

## Doppelte Verarbeitung verhindern

- `interactions/dedupe.js`: Jede Interaction-ID wird genau einmal beansprucht (TTL 15 min = Token-Gültigkeit;
  mit Redis zusätzlich prozessübergreifend per `SET NX PX`). Das gilt für Gateway und HTTP gemeinsam – kommt
  dieselbe Interaction (z. B. bei Fehlkonfiguration oder beim Session-Resume) doppelt an, wird sie verworfen.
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
| `interactions_http_requests_total{result}` | Endpoint-Ergebnisse (accepted, ping, bad_signature, stale_timestamp, malformed …) |
