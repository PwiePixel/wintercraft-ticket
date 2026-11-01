# Deployment

## Voraussetzungen

- Linux-Server, **Node.js 22 LTS** (mindestens 20), npm
- Öffentliche Domain mit HTTPS (Reverse-Proxy: Caddy oder nginx) – für Transkript-Links, Login und den
  Interactions-Endpoint
- Optional: Redis ≥ 6.2 (nur bei `QUEUE_DRIVER=redis`)
- Systemzeit per NTP synchron (wichtig für den Replay-Schutz der Interactions)

## Discord Developer Portal

| Bereich | Einstellung |
|---|---|
| Bot → Privileged Gateway Intents | **Server Members Intent** und **Message Content Intent** aktiv (Presence Intent wird nicht benötigt) |
| Bot → Token | in `.env` als `DISCORD_TOKEN` |
| General Information → Public Key | in `.env` als `DISCORD_PUBLIC_KEY` (für HTTP-Interactions) |
| OAuth2 → Redirects | `<PUBLIC_URL>/auth/callback` (Login für Transkripte/Dashboard) |
| OAuth2 → Client ID/Secret | `DISCORD_CLIENT_ID`, `DISCORD_CLIENT_SECRET` |
| General Information → Interactions Endpoint URL | optional `https://<domain>/interactions` (siehe INTERACTIONS.md) |
| Bot-Berechtigungen im Server | Kanäle verwalten, Rollen verwalten (für Overwrites), Nachrichten verwalten, Nachrichten senden, Einbettungen, Dateien anhängen, Nachrichtenverlauf lesen, private Threads erstellen, Mitglieder verschieben, Mitglieder bannen/kicken/timeouten (Moderation) |

## Automatische Installation (empfohlen)

Das Repository ist privat. Der Server holt den Code über einen **Deploy-Key**: ein SSH-Schlüssel, der nur für
dieses Repository gilt, nur lesen darf und nicht abläuft.

```bash
sudo mkdir -p -m 700 /root/.ssh && sudo ssh-keygen -q -t ed25519 -N "" -C wintercraft-server -f /root/.ssh/wintercraft_deploy && sudo cat /root/.ssh/wintercraft_deploy.pub
```

Die ausgegebene Zeile unter <https://github.com/PwiePixel/wintercraft-ticket/settings/keys/new> eintragen
(„Allow write access“ nicht anhaken), dann:

```bash
sudo env GIT_SSH_COMMAND="ssh -i /root/.ssh/wintercraft_deploy -o IdentitiesOnly=yes -o StrictHostKeyChecking=accept-new" git clone git@github.com:PwiePixel/wintercraft-ticket.git /opt/wintercraft-ticket
```

```bash
sudo bash /opt/wintercraft-ticket/install.sh
```

Alternativ nur `install.sh` auf den Server laden (GitHub → Datei → „Download raw file“) und `sudo bash install.sh`
starten: Ist das Repository nicht öffentlich erreichbar, erzeugt der Installer den Deploy-Key selbst, zeigt ihn mit
Anleitung an und wartet, bis er eingetragen ist. GitHubs SSH-Serverschlüssel holt er über die offizielle API
(<https://api.github.com/meta>, per HTTPS geprüft) – Verbindungen zu einem falschen Server werden abgelehnt.
Bestehende Installationen werden für Updates automatisch auf den Deploy-Key umgestellt.

Ablauf (`install.sh`, sieben Schritte, jederzeit gefahrlos wiederholbar):

| Schritt | Was passiert |
|---|---|
| 1 Systempakete | git, curl und Node.js 22 LTS (offizielles NodeSource-Paketarchiv) – nur, was fehlt |
| 2 Programmcode | `git clone` nach `/opt/wintercraft-ticket` bzw. Aktualisierung (nur Fast-Forward; von Hand geänderte Dateien werden vorher per `git stash` gesichert). Eine alte Installation ohne git wird nach `/opt/wintercraft-ticket.alt-<datum>` verschoben und übernommen. |
| 3 Abhängigkeiten | `npm ci --omit=dev`, Syntaxprüfung, Dienstbenutzer `wintercraft` ohne Login |
| 4 Alte Daten | alte Installation, data-Ordner oder `db.json` übernehmen (Suche auf dem Server mit `s`); eine vorhandene Datenbank wird nur nach Rückfrage ersetzt und vorher gesichert |
| 5 Einstellungen | `.env` aus `.env.example`: Bot-Token (bei Discord geprüft, inkl. Hinweis auf fehlende Intents), Application-ID, Domain bzw. IP, Client-Secret; `SESSION_SECRET`/`METRICS_TOKEN` werden zufällig erzeugt; Werte einer alten `.env` werden übernommen; Rechte 600 |
| 6 HTTPS | wahlweise **Cloudflare Tunnel** (siehe unten) oder **Caddy** mit automatischen Let's-Encrypt-Zertifikaten (belegte Ports 80/443, z. B. durch nginx, werden erkannt); der Bot lauscht dann nur noch lokal (`WEB_HOST=127.0.0.1`) |
| 7 Autostart | systemd-Dienst (Vorlage `deploy/systemd`), andere laufende Kopien des Bots werden erkannt und auf Wunsch beendet (PM2, systemd, Einzelprozess), Start und Bereitschaftsprüfung (`/readyz`) |

Am Ende zeigt das Script, was im Discord Developer Portal noch einzutragen ist (OAuth2-Redirect, ggf.
Interactions Endpoint URL) und einen Einladungslink mit genau den benötigten Rechten (ohne Administrator).
Tokens und Secrets werden nie angezeigt (Eingaben bleiben unsichtbar, Werte nie als Programmargument).

| Befehl | Zweck |
|---|---|
| `sudo bash /opt/wintercraft-ticket/install.sh --update` | aktualisieren (Backup der Datenbank, Code, Abhängigkeiten, Neustart) – ohne Fragen |
| `sudo bash /opt/wintercraft-ticket/install.sh --reconfigure` | Token, Domain usw. neu abfragen |
| `sudo bash install.sh --dry-run` | Probelauf: zeigt nur, was passieren würde |
| `sudo bash install.sh --import /pfad/zur/alten/installation` | Altdaten direkt angeben |
| `bash install.sh --help` | alle Optionen |

Ohne Rückfragen (z. B. für Automatisierung): `--non-interactive` mit `WCT_TOKEN`, `WCT_DOMAIN`,
`WCT_HTTPS=cloudflare|caddy|none`, `WCT_CLIENT_SECRET`, `WCT_IMPORT`, `WCT_IMPORT_OVERWRITE=1`, `WCT_STOP_OLD=1`,
`WCT_CF_OVERWRITE_DNS=1` (siehe `--help`).

### Cloudflare Tunnel

Liegt die Domain bei Cloudflare, ist der Tunnel der einfachste und sicherste Weg: Der Server braucht **keinen offenen
Port**, Cloudflare liefert HTTPS, und der Bot ist nur lokal erreichbar. Der Installer (Auswahl „1“ bzw.
`WCT_HTTPS=cloudflare`) erledigt alles mit dem offiziellen Werkzeug `cloudflared`:

| Schritt | Was passiert |
|---|---|
| Installation | `cloudflared` aus dem offiziellen Cloudflare-Paketarchiv (Ausweichweg: offizielles Paket aus den GitHub-Releases) |
| Anmeldung | einmalig `cloudflared tunnel login`: Link im Browser öffnen (auch am PC/Handy), Domain wählen, „Authorize“ – gespeichert in `/root/.cloudflared/cert.pem` |
| Tunnel | `wintercraft-ticket-<servername>` wird angelegt bzw. wiederverwendet; fehlende Zugangsdaten werden nachgeladen (`/etc/cloudflared/wintercraft-ticket.json`, Rechte 600) |
| Weiterleitung | `/etc/cloudflared/wintercraft-ticket.yml`: Domain → `http://127.0.0.1:<port>`; `/metrics` und `/status` liefert der Tunnel nicht aus (404) |
| DNS | `cloudflared tunnel route dns`: CNAME der Domain auf den Tunnel. Gibt es schon einen Eintrag (z. B. eine IP-Adresse), wird er nur nach Rückfrage ersetzt (ohne Rückfragen nur mit `WCT_CF_OVERWRITE_DNS=1`) |
| Dienst | eigener systemd-Dienst `wintercraft-tunnel` (startet nach Neustarts automatisch); eine vorhandene eigene cloudflared-Einrichtung (`/etc/cloudflared/config.yml`, Dienst `cloudflared`) bleibt unberührt |
| Aufräumen | ältere, nicht verbundene Tunnel dieses Bots werden angezeigt und nur nach Rückfrage gelöscht |

Am Ende prüft der Installer, ob `https://<domain>/healthz` von außen erreichbar ist. Logs: `journalctl -u wintercraft-tunnel -f`.

## Manuelle Installation

```bash
sudo useradd --system --home /opt/wintercraft-ticket --shell /usr/sbin/nologin wintercraft
sudo git clone https://github.com/PwiePixel/wintercraft-ticket /opt/wintercraft-ticket
cd /opt/wintercraft-ticket
sudo -u wintercraft npm ci --omit=dev          # nutzt package-lock.json (reproduzierbar)
sudo -u wintercraft cp .env.example .env       # danach .env ausfüllen
sudo chmod 600 .env
sudo -u wintercraft npm run check               # Syntaxprüfung
sudo -u wintercraft npm test                    # optional: komplette Testsuite (braucht devDependencies: npm ci)
```

Ohne Redis kann `--omit=optional` ergänzt werden (BullMQ/ioredis werden dann nicht installiert).

## HTTPS

**Caddy (empfohlen, automatische Zertifikate):** `deploy/caddy/Caddyfile` anpassen (Domain) und nach
`/etc/caddy/Caddyfile` kopieren → `systemctl reload caddy`.

**nginx:** `deploy/nginx/wintercraft-ticket.conf` + `certbot --nginx -d <domain>`.

**Direkt im Bot (ohne Proxy):** `WEB_TLS_CERT_FILE` und `WEB_TLS_KEY_FILE` setzen; der Web-Server spricht dann
HTTPS auf `TRANSCRIPT_PORT`.

Danach `PUBLIC_URL=https://<domain>` in der `.env`.

Die Endpunkte `/metrics` und `/status` werden in den Proxy-Beispielen nicht ausgeliefert. Lokal:
`curl -s http://127.0.0.1:3000/status` (oder mit `METRICS_TOKEN`: `curl -H "Authorization: Bearer <token>" …`).

## Autostart nach Server-Neustart

### systemd (empfohlen)

```bash
sudo cp deploy/systemd/wintercraft-ticket.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now wintercraft-ticket
journalctl -u wintercraft-ticket -f
```

Eigenschaften der Unit: Neustart bei Absturz mit wachsendem Abstand, **kein** Neustart bei Konfigurationsfehlern
(Exit-Code 78, z. B. ungültiges Token oder nicht freigeschaltete Intents), Startlimit 10/10 min, geordnetes
Herunterfahren (SIGTERM, 40 s), Härtung (nur `data/` beschreibbar).
`RestartSteps`/`RestartMaxDelaySec` benötigen systemd ≥ 254; ältere Versionen ignorieren diese Zeilen mit einer Warnung.

### PM2 (Alternative)

```bash
pm2 start deploy/pm2/ecosystem.config.cjs
pm2 save
pm2 startup     # ausgegebenen Befehl ausführen
```

**Nie** im Cluster-Modus und nie mit mehr als einer Instanz starten (doppelte Gateway-Sessions, doppelte Events,
konkurrierende Schreibzugriffe auf `db.json`).

## Start, Neustart, Stopp

| Aktion | Befehl | Verhalten |
|---|---|---|
| Start | `systemctl start wintercraft-ticket` | Startschutz → Kontingentprüfung → Login → Commands nur bei Änderung → unterbrochene Jobs/Erstellungen werden fortgesetzt |
| Neustart | `systemctl restart wintercraft-ticket` | Web-Server schließen → laufende Jobs bis 8 s abschließen → DB flushen → Gateway trennen |
| Stopp | `systemctl stop wintercraft-ticket` | wie oben |
| Update | `git pull && npm ci --omit=dev && npm run check && systemctl restart wintercraft-ticket` | siehe MIGRATION.md (vorher `npm run db:backup`) |

## Redis (optional)

```bash
sudo apt install redis-server
# /etc/redis/redis.conf: bind 127.0.0.1, appendonly yes (Persistenz der Queue)
sudo systemctl enable --now redis-server
```

`.env`: `QUEUE_DRIVER=redis`, `REDIS_URL=redis://127.0.0.1:6379`. In der systemd-Unit die Redis-Zeilen
(`After=`/`Wants=`) einkommentieren. Bei Redis-Ausfall lehnt der Bot neue Ticket-Erstellungen mit einem Hinweis ab
(nichts geht verloren); nach Wiederverbindung läuft alles weiter.

## Überwachung im Betrieb

- `GET /healthz` – lebt der Prozess? · `GET /readyz` – Gateway verbunden und DB beschreibbar? (für Uptime-Monitore)
- `GET /metrics` – Prometheus (z. B. Grafana-Dashboard), `GET /status` – JSON-Gesamtstatus
- Log-Zeile „Health-Zusammenfassung“ jede Minute (Gateway, REST, Interactions, Queue, Tickets, System)
- Wichtige Warnungen: `Discord antwortete mit HTTP 429`, `Discord meldet Gateway-Rate-Limit`,
  `Auffällig viele Member-Anfragen`, `Viele Neustarts in kurzer Zeit`, `Job endgültig fehlgeschlagen`,
  `db.json konnte nicht gespeichert werden`

## Lasttest (ohne Discord)

```bash
npm ci && npm run loadtest      # schreibt LOADTEST-RESULTS.md
```
