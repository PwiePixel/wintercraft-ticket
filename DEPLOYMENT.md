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

## Installation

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
