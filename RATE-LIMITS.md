# REST- und Rate-Limits

## Grundsätze

- **Eine** REST-Instanz für alles (`client.rest`, @discordjs/rest). Sie kennt die Buckets aus den
  `X-RateLimit-*`-Headern, wartet vorausschauend, behandelt HTTP 429 (inkl. globalem Limit und Sub-Limits) und
  wiederholt 5xx-/Netzwerkfehler (`REST_RETRIES`, Standard 3) mit Timeout (`REST_TIMEOUT_MS`, 15 s).
- **Keine Umgehungen:** keine zusätzlichen Tokens, keine künstliche Parallelisierung, keine Shards zur Lastverteilung.
- Discord veröffentlicht keine festen Limits pro Route – maßgeblich sind immer die Antwort-Header.

## Was optimiert wurde

| Stelle | Vorher | Jetzt |
|---|---|---|
| Command-Registrierung | Bulk-PUT pro Guild + globales Leeren bei **jedem** Start | Nur bei Änderung (SHA-256 der Definitionen), globales Leeren einmalig; `npm run commands:sync -- --force` für manuelle Synchronisation |
| Dashboard-Namen | bis zu 40 parallele Member-Fetches pro Aufruf, 404 nie gecacht | Mitglieder-Cache → Nutzer-Cache → max. 3 parallele `GET /users/{id}`, Negativ-Cache 10 min |
| Transkript-Zugriff | Member-Fetch pro Aufruf | Cache zuerst (dank GuildMembers-Intent aktuell), Negativ-Cache 60 s, In-Flight-Deduplizierung |
| Moderation (`/ban`, `/kick`, `/timeout`, `/untimeout`) | Member-Fetch pro Befehl | Mitgliedsdaten aus dem Interaction-Payload (`resolved`), Fetch nur als Rückfall |
| Prioritäts-/TempVoice-Umbenennung | dritte Änderung blockierte bis zu 10 min | Umbenennungs-Budget (`rest/renameGuard.js`): sofortige Rückmeldung bzw. zeitversetzter Job; mehrere schnelle Änderungen → nur die letzte wird umgesetzt |
| TempVoice | Mute/Deafen im Join-Kanal erzeugte neue Kanäle | nur echte Kanalwechsel lösen aus |
| Ticket-Kanalerstellung bei langem Rate-Limit | Worker blockiert | `rejectOnRateLimit` für `POST /guilds/{id}/channels` und `PATCH /channels/{id}` ab > `REST_MAX_RATE_LIMIT_WAIT_MS` (30 s) → Job wird mit exakt `retry_after` neu eingeplant, Nutzer bekommt eine Zwischenmeldung |
| Transkripte | Nachrichten wurden in den Cache geladen | `cache: false` |

## Umbenennungs-Budget

Discord behandelt Name-/Topic-Änderungen an Kanälen mit einem engen Sub-Limit (in der Praxis 2 pro 10 Minuten
und Kanal; @discordjs/rest führt dafür eine eigene Sublimit-Queue). Der Bot zählt eigene Umbenennungen pro Kanal
(`CHANNEL_RENAME_LIMIT`, `CHANNEL_RENAME_WINDOW_SECONDS`) und

- antwortet bei TempVoice sofort mit „nächste Umbenennung möglich in …“,
- setzt bei Ticket-Prioritäten den Wert **sofort in der Datenbank** (Log-Embed und Transkript nutzen ihn) und
  holt das Emoji im Kanalnamen per Job nach (den Hinweis auf die Verzögerung sieht nur, wer die Priorität setzt),
- benennt nur um, wenn sich das Prioritäts-Präfix tatsächlich ändert. Discord normalisiert Kanalnamen
  (Leerzeichen → `-`); ein reiner Textvergleich hätte sonst bei jedem Lauf eine der zwei Umbenennungen verbraucht.

## Wiederholungen (Retry mit Backoff)

| Ebene | Mechanismus |
|---|---|
| REST (@discordjs/rest) | 429: Warten auf `retry_after` + erneuter Versuch; 5xx/ECONNRESET/Timeout: bis zu `REST_RETRIES` Versuche |
| Jobs (Queue) | Exponentieller Backoff mit Jitter (z. B. Ticket-Erstellung 1,5 s … 30 s, max. 5 Versuche); `retry_after` von Rate-Limits wird exakt eingehalten; 4xx-Fehler (fehlende Rechte, unbekannter Kanal) werden **nicht** wiederholt. Zeitlimit je Job (z. B. `TICKET_CREATE_TIMEOUT_MS`): Abbruch wird angefordert, über Erfolg/Retry entscheidet aber erst das tatsächliche Ende des Jobs – nie laufen zwei Versuche desselben Jobs parallel |
| Verschieben (Defer) | z. B. Umbenennungs-Budget: Job wird zeitversetzt neu eingeplant, zählt nicht als Fehlversuch |

## Monitoring

| Metrik | Bedeutung |
|---|---|
| `discord_rest_requests_total{method,route,status}` | Anfragen nach Route (IDs/Tokens entfernt) und HTTP-Status |
| `discord_rest_requests_last_minute` | Anfragen der letzten 60 s |
| `discord_rest_429_total{route,scope,global}`, `discord_rest_429_last_10min` | HTTP-429-Antworten (Scope `user`/`shared`/`global`) |
| `discord_rest_ratelimit_waits_total{route,global}`, `discord_rest_ratelimit_wait_ms` | vorausschauende Wartevorgänge und Wartezeiten |
| `discord_rest_errors_total{route,status}` | Fehlerantworten (4xx/5xx ohne 429) |
| `discord_rest_network_errors_total{method,reason}` | Anfragen ohne Antwort (Timeout, Netzwerk) |
| `discord_rest_request_duration_ms{method}` | Latenz einzelner Anfragen |
| `discord_rest_invalid_requests_window` | Warnstufe vor Discords Sperre (10 000 ungültige Anfragen / 10 min) |
| `member_lookups_total{result}` | cache / negative_cache / rest / not_found / error |

Jede 429-Antwort und jede Wartezeit ≥ 1 s erscheint als Warnung im Log (Route, Scope, Wartezeit).

## Gateway-Limits

Siehe GATEWAY.md (120 ausgehende Events/60 s pro Verbindung, IDENTIFY-Kontingent 1000/24 h).
