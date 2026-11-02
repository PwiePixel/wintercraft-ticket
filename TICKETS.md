# Ticket-System

Funktionen und Bedienung sind unverändert (siehe README.md). Neu ist die technische Umsetzung: idempotent,
nebenläufigkeitssicher und nach Abstürzen wiederaufnehmbar.

## Zustände

```
Erstellung:  pending ──► creating ──► created
                 │            │
                 └──► (Rollback, Fehler) ──► failed

Ticket:      open ⇄ closed (weich, mit Frist) ──► archiving ──► archived ──► (Kanal gelöscht, Datensatz entfernt)
```

## Ticket-Erstellung

1. **Bestätigung** (`deferReply`, ephemeral) – sofort, vor jeder weiteren Arbeit (3-Sekunden-Frist).
2. **Duplikatprüfungen** (synchron, im Prozess atomar):
   - dieselbe Interaction wurde schon verarbeitet (Redelivery/Replay) → keine Aktion,
   - für Nutzer + Kategorie läuft bereits eine Erstellung (Mehrfachklick) → „wird gerade erstellt“,
   - Nutzer hat bereits ein offenes Ticket in der Kategorie → Link auf das bestehende Ticket.
     Limit einstellbar mit **`/config ticket-limit <anzahl>`** (Standard 1, `0` = unbegrenzt).
3. **Reservierung:** Ticketnummer + Nutzer-Zähler reservieren, Erstellungsdatensatz `pending` anlegen.
4. **Write-Ahead:** `flush()` – erst wenn der Datensatz auf der Platte liegt, entstehen Discord-Ressourcen.
   Ist die Datenbank nicht beschreibbar, wird sauber abgebrochen und die Nummer zurückgegeben.
5. **Job `ticket.create`** (Schlüssel = Erstellungs-ID → nie doppelt; Gruppe = Nutzer → geordnet):
   - Kanal anlegen – oder einen bereits angelegten Kanal über einen eindeutigen Marker im Kanal-Topic
     (`(<Nutzer-ID>) — <Kategorie> — Ticket #<Nummer>`) wiederfinden, falls der Prozess zwischen Erstellung und
     Speicherung abstürzte,
   - Setup-Schritte einzeln quittiert: Willkommensnachricht → Formular-Antworten → Rollen-Ping (wird wieder
     gelöscht) → Link an den Nutzer → Account-Karte,
   - Interaction-Token wird danach aus der Datenbank gelöscht,
   - wurde ein bereits angelegter Kanal zwischenzeitlich gelöscht (z. B. vom Team), legt der Job **keinen**
     Ersatzkanal an, sondern schließt die Erstellung ab.
   - Das Einreihen hat ein Zeitlimit (5 s): Hängt die Queue (z. B. Redis), bekommt der Nutzer eine Meldung,
     und die Reservierung wird zurückgenommen.
6. **Kategorie voll?** Discord erlaubt max. 50 Kanäle pro Kategorie. Ist die Ticket-Kategorie voll, legt der Bot
   automatisch eine Überlauf-Kategorie mit denselben Berechtigungen an (`Tickets (2)`, …) und nutzt sie weiter.
   Parallele Erstellungen **reservieren** ihren Platz pro Server unter einer Sperre, sodass sie die 50 nicht
   gemeinsam überschreiten. Meldet Discord eine Kategorie trotzdem als voll (400 / 50035 mit Feldfehler an
   `parent_id`, z. B. weil der Cache nicht alle Kanäle kennt), wird sie 60 s übersprungen und die nächste
   Kategorie verwendet – das Ticket entsteht trotzdem.

## Szenarien (alle automatisiert getestet, `test/tickets.scenarios.test.js`)

| Szenario | Verhalten |
|---|---|
| A: viele Nutzer gleichzeitig | Parallele Verarbeitung (`TICKET_CREATE_CONCURRENCY`, Standard 4); eindeutige, lückenlose Nummern (Test: 50 parallel → #1–#50) |
| B: Mehrfachklick | genau ein Ticket; weitere Klicks erhalten „wird gerade erstellt“ bzw. den Link zum bestehenden Ticket |
| C: verspätete/erneute Zustellung | Replay → HTTP 409 / verworfen; zu alte Signatur → 401; abgelaufene Interaction (10062) → kein Ticket |
| D: Datenbank kurz nicht erreichbar | Schreibversuche mit Backoff; bis 3 s Ausfall wird überbrückt, danach sauberer Abbruch mit Hinweis + Nummer-Rollback |
| E: HTTP 429 | discord.js wartet und wiederholt; lange Wartezeiten → Job wird zeitversetzt neu eingeplant, Nutzer erhält Zwischenmeldung |
| F: Neustart während der Erstellung | unterbrochene Jobs laufen nach dem Start weiter; bereits angelegte Kanäle werden wiedergefunden (kein Duplikat); erledigte Setup-Schritte werden nicht wiederholt; gelöschte Kanäle werden nicht neu angelegt; > 24 h alte, hängende Erstellungen werden sauber beendet |
| Kategorie-Limit | 48 belegte Plätze + 4 gleichzeitige Tickets → 2 in der Hauptkategorie, 2 in der Überlauf-Kategorie, keine Ablehnung durch Discord |

## Schließen, Wiedereröffnen, Team-Thread, Verschieben

- Alle Zustandsübergänge laufen unter einer **Sperre pro Ticket** (`tickets/locks.js`): Doppelklicks erzeugen keine
  doppelten Nachrichten/Threads.
- Der Zustand wird zuerst gesetzt, dann folgen die Discord-Aufrufe.
- Während `archiving`/`archived` sind Schließen, Priorität, Team-Thread und `/ticket` gesperrt
  („Dieses Ticket wird gerade archiviert.“).

## Standard-Team-Rollen und Verschieben

- **Standard-Team-Rollen** (`ticketStaffRoleIds`, bis zu 10; `/setup` → 🎭 Team-Rollen oder `/config team-roles`)
  haben Zugriff auf **alle Tickets aller Kategorien** und dürfen alle Team-Aktionen ausführen: schließen,
  archivieren, Priorität, Nutzer hinzufügen/entfernen, Team-Thread, verschieben, Transkripte ansehen.
- Neue Ticket-Kanäle erhalten die Kategorie-Rolle(n) **und** die Standard-Team-Rollen. Benachrichtigt (Ping) wird
  die Kategorie-Rolle; hat die Kategorie keine eigene Rolle, die Standard-Team-Rollen.
- Ändert sich die Auswahl, gleicht der Job `ticket.syncStaffRoles` alle offenen und geschlossenen Tickets ab
  (ein Job pro Kanal, gedrosselt über die Queue, dedupliziert; läuft auch beim Start für noch nicht angepasste
  Tickets). Entfernt werden nur Rollen, die der Bot selbst als Standard-Team-Rolle eingetragen hat – nie die
  zuständige Rolle der Kategorie. Maßgeblich ist dafür der Datensatz `staffRoleIdsApplied`, nicht der Kanal-Cache
  von discord.js (der Rechte erst mit einem späteren Gateway-Event aktualisiert).
- Gelöschte Rollen werden beim Anlegen eines Kanals übersprungen, statt die Ticket-Erstellung scheitern zu lassen.
- **`/ticket move kategorie:<Kategorie>`** (Vorschlagsliste aller Panel-Kategorien) setzt Zuständigkeit,
  Kategorie, Bezeichnung und Log-Kanal der Ziel-Kategorie; `/ticket move rolle:<Rolle>` funktioniert wie bisher.
  Standard-Team-Rollen behalten dabei immer ihren Zugriff. Ein Verschieben, nach dem niemand aus dem Team das
  Ticket mehr sehen könnte (Kategorie ohne Rolle und keine Standard-Team-Rollen), wird abgelehnt.

## Archivieren (Job `ticket.archive`)

Ausgelöst per Button, `/archivieren` oder Auto-Sweep – dedupliziert über den Schlüssel `ticket-archive:<Kanal>`.
Jeder Schritt wird im Ticket-Datensatz quittiert und bei einer Wiederholung übersprungen:

1. Transkript (HTML + TXT) erstellen – bei Fehlern bis zu 3 Versuche; Fetch-Fehler werden nicht mehr verschluckt
   (kein stilles, unvollständiges Transkript). Scheitert es endgültig: wie bisher **Kanal sperren statt löschen**.
2. Log-Post mit beiden Dateien und Link-Buttons (Kategorie- oder globaler Log-Kanal).
3. Eintrag in der Ticket-Historie (Dashboard).
4. Hinweis im Ticket-Kanal.
5. Löschen des Kanals als **persistenter, verzögerter Job** (`TICKET_DELETE_DELAY_MS`, Standard 5 s) – übersteht
   Neustarts; danach wird der Datensatz entfernt.

Schlägt die Archivierung endgültig fehl, wird das Ticket wieder freigegeben (erneut archivierbar). War es
geschlossen, verschiebt sich die automatische Archivierung um 1 Stunde (statt alle 5 Minuten erneut zu scheitern);
nach 3 Fehlschlägen wird sie ausgesetzt und ein Fehler geloggt – dann bitte manuell archivieren. Erneutes
Schließen setzt den Zähler zurück.

Der Auto-Sweep prüft die Fälligkeit **unter der Ticket-Sperre** erneut: Wird ein Ticket während des Sweeps wieder
geöffnet, wird es nicht archiviert.

## Priorität

Die Priorität wird sofort in der Datenbank gespeichert (maßgeblich für Log-Embed und Transkript-Badge). Das Emoji
im Kanalnamen setzt ein Job unter Beachtung von Discords Umbenennungslimit; ändert jemand die Priorität, während
die Umbenennung läuft, wird genau einmal nachgezogen (kein „verlorenes Update“). Ob umbenannt werden muss,
entscheidet allein das Prioritäts-Präfix – Discord normalisiert Kanalnamen (Leerzeichen → `-`), ein reiner
Textvergleich würde sonst bei jedem Lauf das knappe Umbenennungslimit verbrauchen.

Im Ticket wird nur die Änderung selbst angekündigt. Den Hinweis, dass der Kanalname wegen des Limits erst später
angepasst wird, bekommt nur das Teammitglied, das die Priorität gesetzt hat (ephemere Folgenachricht). Vergleich
und Speichern der Stufe laufen synchron vor der ersten Antwort: Wählen zwei Teammitglieder gleichzeitig dieselbe
Stufe, wird sie nur einmal angekündigt, die zweite Person erhält eine private Info („bereits gesetzt“). Bei Tickets
aus dem Altbestand ohne gespeicherte Priorität gilt das Emoji im Kanalnamen als aktuelle Stufe.

## Datenbank

`data/db.json` (Schema-Version 2):

| Collection | Inhalt |
|---|---|
| `panels` | Ticket-Panels; `deletedAt` = mit `/delete-panel` gelöscht, wird nur noch für laufende Tickets aufbewahrt und mit dem letzten davon entfernt |
| `tickets` | Tickets (neu: `priority`, `setup`, `archive`, `creationId`) |
| `ticketCreations` | Write-Ahead-Datensätze der Erstellung (24 h aufbewahrt) |
| `jobs` | lokale Queue (erledigt 1 h, fehlgeschlagen 7 Tage) |
| `commandSync` | Hashes der registrierten Commands |
| `stats.daily` | Tageszähler (erstellt, fehlgeschlagen, archiviert), 90 Tage |

Schreiben: gebündelt (25 ms), atomar (tmp → fsync → rename → fsync Verzeichnis). Backups: `db.json.bak` (stündlich),
`data/backups/db-YYYY-MM-DD.json` (14 Tage), vor jeder Schema-Migration `db-pre-v2-*.json`. Eine beschädigte
`db.json` wird nie überschrieben, sondern als `db.json.corrupt-*` gesichert und aus dem Backup geladen. Fehlt
`db.json` oder ist sie leer, obwohl Backups existieren, wird ebenfalls aus dem neuesten Backup geladen und sofort
gespeichert (für einen bewussten Neuanfang auch `db.json.bak` und `data/backups` entfernen).

## Metriken

| Metrik | Bedeutung |
|---|---|
| `tickets_creation_requests_total` / `tickets_created_total` | angeforderte / erstellte Tickets |
| `tickets_creation_failed_total{reason}` | fehlgeschlagene Erstellungen (Grund) |
| `tickets_duplicate_attempts_total{reason}` | verhinderte Duplikate (interaction_replay, in_flight, open_ticket_limit) |
| `tickets_creating` | gleichzeitig laufende Erstellungen |
| `tickets_creation_duration_ms` | Dauer bis zum fertigen Kanal |
| `tickets_closed_total`, `tickets_reopened_total`, `tickets_archived_total{result}` | Lebenszyklus |
| `queue_length{type}`, `queue_delayed{type}`, `queue_active{type}`, `queue_failed_current{type}` | Warteschlangen |
| `queue_job_wait_ms{type}`, `queue_job_duration_ms{type}` | Queue-Latenz und Laufzeit |
| `queue_jobs_failed_total{type}`, `queue_jobs_retried_total{type,reason}`, `queue_jobs_recovered_total` | Fehler, Retries, Wiederaufnahmen |
| `queue_job_timeouts_total{type}` | Jobs über ihrem Zeitlimit (Abbruch angefordert; entschieden wird erst, wenn der Job wirklich endet) |

`/status` enthält zusätzlich „Tickets heute“, offene Tickets und die letzten 7 Tage.
