# Migration auf die neue Architektur

## Was sich ändert

| Bereich | Änderung | Handlungsbedarf |
|---|---|---|
| Datenbank | `data/db.json` Schema v1 → v2 (neue Collections, bestehende Daten unverändert) | keiner – automatisch beim ersten Start, inkl. Backup `data/backups/db-pre-v2-*.json` |
| Intents | `GuildModeration` entfernt | keiner |
| Node.js | mindestens 20 (empfohlen 22 LTS) | ggf. Node aktualisieren |
| Abhängigkeiten | `package-lock.json` neu; optional `bullmq`/`ioredis`; Tests: `ws` | `npm ci` statt `npm install` |
| Neue Einstellungen | `.env.example` erweitert (alle optional, sinnvolle Standardwerte) | `.env` ergänzen: mindestens `SESSION_SECRET`, `NODE_ENV=production` |
| Neuer Befehl | `/config ticket-limit` (Standard: 1 offenes Ticket pro Nutzer & Kategorie) | optional anpassen; `0` = altes Verhalten (unbegrenzt) |
| Commands | werden nur noch bei Änderungen registriert | keiner (einmalige Registrierung beim ersten Start wegen neuem Subcommand) |
| Web | Sicherheits-Header/CSP, sichere Cookies bei HTTPS, `/healthz`, `/readyz`, `/metrics`, `/status`, `/interactions` | Proxy-Konfiguration prüfen (DEPLOYMENT.md) |
| Sessions | ohne `SESSION_SECRET` jetzt zufällig pro Start (vorher öffentlich bekanntes Default-Secret) | `SESSION_SECRET` setzen, sonst Login nach jedem Neustart erneut nötig |

## Schritt für Schritt

1. **Backup**
   ```bash
   sudo systemctl stop wintercraft-ticket          # bzw. pm2 stop wintercraft-ticket
   cd /opt/wintercraft-ticket
   npm run db:backup                               # data/backups/manual-<zeit>.json
   tar czf ~/wintercraft-data-$(date +%F).tgz data .env
   git rev-parse HEAD > ~/wintercraft-previous-commit.txt
   ```
2. **Code aktualisieren**
   ```bash
   git fetch origin && git checkout <neuer-stand>
   npm ci --omit=dev
   npm run check
   ```
3. **`.env` ergänzen** (siehe `.env.example`): `SESSION_SECRET`, `NODE_ENV=production`, `LOG_FORMAT=json`,
   optional `DISCORD_PUBLIC_KEY`, `METRICS_TOKEN`.
4. **Starten** (`systemctl start wintercraft-ticket`) und Log prüfen:
   „Datenbank-Schema aktualisiert schemaVersion=2“, „Bot ist online“, „Command-Synchronisation abgeschlossen“.
5. **Funktionstest:** Ticket öffnen, schließen, wieder öffnen, archivieren; `/status` prüfen.
6. **Optional:** HTTP-Interactions aktivieren (INTERACTIONS.md), Redis aktivieren (DEPLOYMENT.md).

## Rollback

Die neue Version liest alte Daten; die alte Version ignoriert die neuen Felder in `db.json` (zusätzliche Schlüssel
werden beim Laden übernommen und beim Speichern mitgeschrieben). Ein Rollback ist daher ohne Datenkonvertierung
möglich:

```bash
sudo systemctl stop wintercraft-ticket
git checkout "$(cat ~/wintercraft-previous-commit.txt)"
npm ci --omit=dev
# Nur falls die Daten selbst zurückgesetzt werden sollen (Änderungen seit dem Update gehen dann verloren):
# cp data/backups/manual-<zeit>.json data/db.json
sudo systemctl start wintercraft-ticket
```

Hinweise:
- Ist im Developer Portal eine Interactions Endpoint URL gesetzt, vor einem Rollback **leeren** (die alte Version
  hat keinen Endpoint).
- Offene Jobs aus `data/db.json` (Collection `jobs`) werden von der alten Version ignoriert; nach einem erneuten
  Update werden sie fortgesetzt.
- Beim Rollback auf den Stand `d17ad95` beachten: Dieser Stand enthält den Syntaxfehler in
  `events/interactionCreate.js:920` und startet nicht.

## Wiederherstellung aus Backups

| Datei | Inhalt |
|---|---|
| `data/db.json.bak` | rollierend, höchstens 1 h alt |
| `data/backups/db-YYYY-MM-DD.json` | Tages-Snapshots, 14 Tage |
| `data/backups/db-pre-v2-*.json` | Stand vor der Schema-Migration |
| `data/backups/manual-*.json` | manuelle Backups (`npm run db:backup`) |
| `data/db.json.corrupt-*` | automatisch beiseitegelegte, beschädigte Dateien |

Wiederherstellen: Bot stoppen → gewünschte Datei nach `data/db.json` kopieren → Bot starten.

Automatisch: Ist `data/db.json` beschädigt, leer oder fehlt sie, obwohl Backups existieren, lädt der Bot beim Start
das neueste lesbare Backup (`db.json.bak`, dann Tages-Snapshots), speichert es sofort als `db.json` und meldet das
im Log. Für einen bewussten Neuanfang daher auch `db.json.bak` und `data/backups/` entfernen.
