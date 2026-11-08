# Wintercraft Discord Ticket Bot

Gebaut mit [discord.js v14](https://discord.js.org/) und **Components V2**.

## Installation auf dem Server (automatisch)

Auf einem Linux-Server mit systemd (z. B. Ubuntu oder Debian). Das Repository ist privat – der Server bekommt
einmalig einen Lese-Schlüssel (Deploy-Key, gilt nur für dieses Repository, nur Lesen):

1. Schlüssel erzeugen und anzeigen:
   ```bash
   sudo mkdir -p -m 700 /root/.ssh && sudo ssh-keygen -q -t ed25519 -N "" -C wintercraft-server -f /root/.ssh/wintercraft_deploy && sudo cat /root/.ssh/wintercraft_deploy.pub
   ```
2. Die angezeigte Zeile auf GitHub eintragen: <https://github.com/PwiePixel/wintercraft-ticket/settings/keys/new>
   (Title z. B. der Servername; „Allow write access“ **nicht** anhaken).
3. Code holen und Installer starten (falls `git` fehlt: `sudo apt-get install -y git`):
   ```bash
   sudo env GIT_SSH_COMMAND="ssh -i /root/.ssh/wintercraft_deploy -o IdentitiesOnly=yes -o StrictHostKeyChecking=accept-new" git clone git@github.com:PwiePixel/wintercraft-ticket.git /opt/wintercraft-ticket
   ```
   ```bash
   sudo bash /opt/wintercraft-ticket/install.sh
   ```

Alternativ `install.sh` auf GitHub öffnen → „Download raw file“, auf den Server laden und `sudo bash install.sh`
starten – dann übernimmt das Script die Schritte 1–3 selbst.

Das Script installiert Node.js, den Bot, den Autostart und auf Wunsch HTTPS. Es fragt nur nach:

1. **alten Daten** (optional): Ordner der alten Installation oder die alte `db.json` – oder `s`, um den Server danach
   durchsuchen zu lassen. Liegt die Datei auf deinem PC, lade sie vorher hoch (siehe [MIGRATION.md](MIGRATION.md)).
2. **Bot-Token** (wird bei Discord geprüft; aus einer alten `.env` automatisch übernommen),
3. **Domain** (optional, für Transkript-Links und Login – ohne Domain läuft alles über die IP-Adresse) und wie sie
   per HTTPS erreichbar wird: **Cloudflare Tunnel** (Domain bei Cloudflare; der Installer legt Tunnel und DNS-Eintrag
   selbst an, keine offenen Ports nötig – einmal einen Link im Browser öffnen und die Domain bestätigen) oder **Caddy**,
4. **Client-Secret** (optional, für den Login zu Transkripten und Dashboard).

Alles andere (Secrets, Dienstbenutzer, Rechte, Backups) richtet das Script selbst ein. Aktualisieren:
`sudo bash /opt/wintercraft-ticket/install.sh --update`. Details: [DEPLOYMENT.md](DEPLOYMENT.md).

## Betrieb & Architektur

| Dokument | Inhalt |
|---|---|
| [ARCHITECTURE.md](ARCHITECTURE.md) | Schichten (Gateway-Worker, Interaction-API, Queue, REST-Manager, Ticket-System/DB), Entscheidungen zu Redis und Sharding, Skalierungspfad |
| [BESTANDSAUFNAHME.md](BESTANDSAUFNAHME.md) | Analyse des Ausgangszustands inkl. Ursachen der Rate-Limits |
| [GATEWAY.md](GATEWAY.md) | Intents, Reconnect/Resume, Startschutz, Gateway-Monitoring |
| [INTERACTIONS.md](INTERACTIONS.md) | HTTPS-Interactions-Endpoint, Ed25519, 3-Sekunden-Frist, Deduplizierung |
| [RATE-LIMITS.md](RATE-LIMITS.md) | REST-Optimierungen, 429-Behandlung, Monitoring |
| [TICKETS.md](TICKETS.md) | Idempotente Ticket-Erstellung, Zustände, Szenarien A–F, Archiv-Jobs |
| [DEPLOYMENT.md](DEPLOYMENT.md) | Installation, Developer-Portal, HTTPS, Autostart (systemd/PM2), Redis, Überwachung |
| [MIGRATION.md](MIGRATION.md) | Update-Schritte, neue Einstellungen, Rollback, Backups |
| [LOADTEST-RESULTS.md](LOADTEST-RESULTS.md) | Messergebnisse 10/25/50 gleichzeitige Ticket-Anfragen |

```bash
npm ci                 # Abhängigkeiten (reproduzierbar über package-lock.json)
npm start              # Bot starten
npm test               # automatisierte Tests (ohne Discord)
npm run loadtest       # Lasttest gegen eine simulierte Discord-API
npm run commands:sync  # Slash-Commands manuell synchronisieren (--force für Neu-Registrierung)
npm run db:backup      # Datenbank-Backup
```

## Features

### Ticket-System
Tickets sind **private Kanäle** (keine Threads) – nur der Ersteller und die
für die jeweilige Kategorie festgelegte(n) Team-Rolle(n) können sie sehen.
Für **@everyone** ist der Kanal unsichtbar.

- `/setup` – der **Setup-Wizard** richtet die Grundkonfiguration ein (Rollen,
  Kanäle, Farbe, Bot-Status) – siehe [Setup-Wizard](#-setup-wizard-setup).
  Ticket-**Panels** selbst werden über `/create-panel` gebaut (beliebig viele).
- `/create-panel` – öffnet einen **interaktiven Panel-Builder (Formular)**, mit
  dem ihr **beliebig viele eigene Panels** mit **eigenen Departments** baut:
  1. Formular ausfüllen (Panel-Text, optionaler interner Name). Beides lässt
     sich im Builder jederzeit über den Button **✏️ Panel-Text** ändern – das
     Formular ist dann mit dem aktuellen Text vorausgefüllt.
  2. Mit **Kategorie hinzufügen** einen Ticket-Typ anlegen: Name,
     Beschreibung, Emoji – und optional direkt im selben Formular bis zu
     **5 Formular-Fragen** (eine pro Zeile), die beim Öffnen eines Tickets
     dieser Kategorie abgefragt werden sollen.
  3. Direkt danach: **Team-Rolle(n) für diese Kategorie festlegen** – entweder
     per Klick ein vorhandenes **Department** übernehmen (siehe unten) oder
     manuell 1–5 Rollen auswählen. Nur diese Rollen bekommen Zugriff auf
     Tickets dieser Kategorie.
  3b. Optional (in beliebiger Reihenfolge zu Schritt 3): **eigener
     Transkript-Log-Kanal nur für diese Kategorie**. Ohne Auswahl gilt der
     globale Standard aus `/config ticket-log` bzw. `/setup`. So lassen sich
     z. B. Technik-Ticket-Transkripte in einen anderen Kanal loggen als
     Discord-Ticket-Transkripte.
  4. Beliebig viele weitere Kategorien mit jeweils eigenen Rollen (und
     optional eigenem Log-Kanal) hinzufügen (max. 24 – ein Slot im
     Auswahlmenü ist für die Reset-Option reserviert, siehe unten).
  4b. Formular-Fragen lassen sich jederzeit nachträglich ändern – über
     „Kategorie zum Bearbeiten wählen...“ → „Formular-Fragen“ (siehe
     Schritt 6 unten). Wer ein Ticket einer Kategorie MIT Formular-Fragen
     öffnet, bekommt vor der Kanal-Erstellung ein Modal mit genau diesen
     Fragen gezeigt; die Antworten landen danach als **eigenes Embed**
     direkt im Ticket (separat von der Willkommens-Nachricht, gleich
     danach gepostet).
  5. **Zielkanal** wählen und mit **Veröffentlichen** senden.
  (1 Kategorie → Button · mehrere → Auswahlmenü.)
  Solange keine neue Kategorie gerade auf ihre erste Rollenzuweisung wartet,
  steht zusätzlich ein Auswahlmenü **„Kategorie zum Bearbeiten wählen...“**
  bereit – damit lässt sich **jede** bereits angelegte Kategorie (nicht nur
  die zuletzt hinzugefügte) nachträglich ändern: Name/Beschreibung/Emoji per
  Formular, Team-Rolle(n), Log-Kanal, Formular-Fragen, oder komplett
  **löschen** – unabhängig von ihrer Position in der Liste.
  Hat ein Panel **mehrere** Kategorien, steht im Auswahlmenü immer zusätzlich
  eine feste Option **„Kategorie auswählen...“** ganz oben. Sie erstellt
  bewusst **kein** Ticket – sie sorgt nur dafür, dass die Dropdown-Anzeige nach
  dem Erstellen eines Tickets nicht auf der zuletzt gewählten Kategorie
  "hängen bleibt" und man sie nicht versehentlich für ein neues Ticket hält.
- **`/edit-panel`** – bearbeitet ein **bereits veröffentlichtes** Panel: eine
  Auswahlliste zeigt alle Panels dieses Servers, danach öffnet sich derselbe
  Builder wie bei `/create-panel` (inkl. **Panel-Text** über **✏️ Panel-Text**,
  Kategorien, Rollen, Log-Kanälen, Formular-Fragen). Änderungen am Text werden
  erst mit **Aktualisieren** übernommen; **Abbrechen** verwirft sie. Beim
  erneuten „Veröffentlichen" wird – sofern derselbe
  Zielkanal gewählt bleibt – die **bestehende Panel-Nachricht in-place
  aktualisiert** statt eine neue gesendet, damit sich an Position/Historie im
  Kanal nichts ändert.
- **`/delete-panel`** – löscht ein Panel: Panel auswählen → Rückfrage →
  **Endgültig löschen**. Die Panel-Nachricht im Kanal wird entfernt, das Panel
  erscheint nicht mehr in `/edit-panel`, und über eine alte Panel-Nachricht
  lassen sich keine Tickets mehr öffnen. **Laufende Tickets** aus dem Panel
  bleiben bestehen und funktionieren normal weiter (inkl. der Rechte ihres
  Teams); erst wenn das letzte davon archiviert ist, verschwindet das Panel
  auch aus der Datenbank.
- Beim Öffnen wird ein privater Kanal unter der konfigurierten Ticket-Kategorie
  erstellt (`/config ticket-category`), die zuständige(n) Rolle(n) werden
  automatisch berechtigt und kurz angepingt. Jedes Ticket bekommt eine
  **fortlaufende Ticket-ID** (beginnt bei `#0001`, **pro Ticket-Kategorie
  eigenständig gezählt**) sowie einen Zähler, das wievielte Ticket diese
  Person in dieser Kategorie bereits eröffnet hat – beides steht in der
  **Kanal-Beschreibung** (zusammen mit Nutzername/-ID) und in der
  Willkommens-Nachricht.
  Mehrfachklicks erzeugen kein zweites Ticket (siehe `/config ticket-limit`),
  und ist die Ticket-Kategorie voll (Discord-Limit: 50 Kanäle), legt der Bot
  automatisch eine **Überlauf-Kategorie** mit denselben Berechtigungen an.
- **`/ticket move kategorie:<Kategorie>`** – „Ticket in eine andere Kategorie
  verschieben“: Die Kategorie wird aus einer Vorschlagsliste aller
  Panel-Kategorien gewählt. Danach sind die Team-Rolle(n) **dieser** Kategorie
  zuständig, Kategorie-Name und Transkript-Log-Kanal folgen ebenfalls. Praktisch,
  wenn sich z. B. ein Community-Ticket als Technik-Thema herausstellt.
- **`/ticket move rolle:<Rolle> [zusätzlich]`** – wie bisher: Ändert im
  Nachhinein, welche Team-Rolle für das Ticket zuständig ist. Standardmäßig
  **ersetzt** die neue Rolle die alte(n); mit `zusätzlich: true` wird sie
  stattdessen **ergänzt**, sodass beide Teams Zugriff behalten. Entspricht die
  neue Rollen-Zusammensetzung exakt einer bekannten Panel-Kategorie, **folgt
  der Transkript-Log-Kanal automatisch** dieser Kategorie.
  In beiden Fällen behalten die **Standard-Team-Rollen** immer ihren Zugriff.
- **Standard-Team-Rollen** (`/setup` → 🎭 Team-Rollen oder `/config team-roles`):
  Mehrere Rollen, die **alle Tickets aller Kategorien** sehen und bearbeiten
  dürfen – schließen, archivieren, Priorität setzen, Nutzer hinzufügen,
  Team-Thread und Tickets in eine andere Kategorie verschieben. Sie werden in
  jedem neuen Ticket-Kanal eingetragen; bei einer Änderung passt der Bot
  bereits bestehende Tickets automatisch im Hintergrund an. Hat eine Kategorie
  keine eigene Team-Rolle, werden die Standard-Team-Rollen bei neuen Tickets
  benachrichtigt. (Ersetzt die frühere einzelne „Fallback-Team-Rolle“; eine
  bereits gesetzte Rolle wird automatisch übernommen.)
- `/ticket add` / `/ticket remove` – einzelne Nutzer zusätzlich zum Ticket hinzufügen/entfernen.
- **Prioritäten-System**: Team-Mitglieder setzen im Ticket per Auswahlmenü oder
  mit `/priority` die Dringlichkeit – 🟢 Niedrig, 🟡 Mittel, 🟠 Hoch, 🔴 Dringend.
  Die Priorität erscheint als Emoji-Präfix im Kanalnamen (bleibt nach Neustart
  erhalten) und wird im Ticket als farbiges Embed angekündigt. Muss das
  Umbenennen wegen Discords Limit (2 Umbenennungen pro 10 Minuten) warten, sieht
  den Hinweis darauf nur das Teammitglied, das die Priorität gesetzt hat – im
  Ticket steht nur die Änderung selbst. Wird eine Stufe gewählt, die schon
  gesetzt ist (z. B. zwei gleichzeitige Klicks), gibt es ebenfalls nur eine
  private Info statt einer weiteren Nachricht im Ticket. Beim Archivieren
  taucht sie sowohl im **Ticket-Log-Embed** als eigenes Feld als auch als
  **farbiger Badge im HTML-Transkript** auf.

#### Schließen vs. Archivieren
Das Ticket-Ende ist zweistufig – **weiches Schließen** (reversibel, für alle)
und **endgültiges Archivieren** (Transkript + Löschen, nur Team):

- **Schließen** (`/close` oder der **🔒-Button**) darf **jede Person im
  Ticket auslösen, inkl. des Erstellers selbst** – es zeigt zuerst eine
  **Bestätigung** ("Ja, schließen" / "Abbrechen"), damit nichts versehentlich
  passiert. Nach Bestätigung wird der Kanal für den Ersteller nur noch
  **lesbar, nicht mehr beschreibbar**; ein **🔓 Erneut öffnen**-Button hebt das
  jederzeit wieder auf. Es wird **noch kein Transkript erstellt und nichts
  gelöscht**.
- Wird ein geschlossenes Ticket **nicht innerhalb der konfigurierten Frist**
  (Standard **48 Stunden**, einstellbar über `/config auto-archive-hours`)
  wieder geöffnet, **archiviert ein periodischer Hintergrund-Sweep es
  automatisch** (Transkript + Löschung) – übersteht auch einen Bot-Neustart,
  da die Frist in `data/db.json` gespeichert ist statt in einem flüchtigen Timer.
- **Archivieren** (`/archivieren` oder der **🗄️-Button**) ist **nur dem
  Team vorbehalten**: Administratoren, die für dieses Ticket zuständige(n)
  Rolle(n) (Kategorie-Rolle bzw. per `/ticket move` aktualisiert), oder die
  **Standard-Team-Rollen** (`/setup` → 🎭 Team-Rollen) – siehe
  `canArchiveTicket()` weiter unten. Weder der Ticket-Ersteller noch
  Team-Mitglieder anderer Departments dürfen ein fremdes Ticket archivieren.
  Erzeugt **zwei vollständige Transkripte**, beide mit demselben Anspruch:
  **zu 100% den kompletten Chat nachvollziehen können** (Inhalt, Mentions,
  Antworten/Reply-Bezug, Anhänge inkl. Größe, Embeds, Reaktionen,
  "bearbeitet"-Markierung, Bot-Kennzeichnung):
  - **HTML** – **Discord-artiges** Dark-Theme-Layout (Avatare, Rollenfarben,
    Markdown, Embeds als echte Karten, Bild-Vorschauen – gebaut mit Tailwind
    CSS).
  - **TXT** – dieselben Informationen als reiner, durchsuchbarer Klartext
    (z. B. zum Archivieren, Grep’en oder Weiterverarbeiten).

  Beide Dateien heißen `<kanalname>-transcript-<ticket-id>` (z. B.
  `technik-alice-transcript-0007`) und werden **dauerhaft über den
  bot-eigenen Web-Server gehostet**. Die Archivierungs-Nachricht (und der
  Ticket-Log-Kanal) bekommt drei Link-Buttons:
  - **🔗 Online ansehen** – öffnet das HTML-Transkript direkt im Browser, für
    das ganze Team einsehbar, ganz ohne Discord-Zugriff auf den (bereits
    gelöschten) Ticket-Kanal.
  - **HTML herunterladen** / **TXT herunterladen** – lädt das jeweilige
    Format als eigenständige Datei herunter. Die HTML-Ansicht selbst hat oben
    zusätzlich einen direkten TXT-Link.

  **Welcher Kanal die Kopie bekommt, ist konfigurierbar:** Hat eine
  Ticket-Kategorie in `/create-panel` einen eigenen Log-Kanal, wird dieser
  verwendet – sonst der globale Standard aus `/config ticket-log` bzw.
  `/setup`. So können z. B. verschiedene Ticket-Kategorien in unterschiedliche
  Log-Kanäle bzw. sogar unterschiedliche Team-Bereiche geloggt werden. Der
  Log-Post bekommt **beide** Dateien (HTML + TXT) als Anhang.

  Der Ticket-Kanal selbst wird danach automatisch **gelöscht**, sobald die
  Transkripte erfolgreich gespeichert wurden (unabhängig davon, ob ein
  Log-Kanal konfiguriert ist – die Transkripte sind ja ohnehin dauerhaft
  gehostet). Nur falls das Speichern tatsächlich fehlschlägt, wird der Kanal
  sicherheitshalber nur **gesperrt** statt gelöscht, damit nichts verloren geht.
  **Zum Online-Ansehen ist ein Discord-Login erforderlich** – siehe [Login &
  Zugriffsrechte](#-login--zugriffsrechte).

#### Privater Team-Thread
Zu jedem Ticket lässt sich ein **unsichtbarer, privater Thread** anlegen, in
dem sich das Team ohne den Ticket-Ersteller abstimmen kann – niemand wird
automatisch hinzugefügt, auch nicht die zuständige(n) Team-Rolle(n):

- **Team-Thread** (Button in der Willkommens-Nachricht) oder **`/staff-thread`**
  – Letzteres funktioniert **ausschließlich, wenn der Befehl direkt im
  Ticket-Kanal ausgeführt wird**. Der erste Klick/Befehl **erstellt** den
  privaten Thread, jeder weitere lässt die aufrufende Person **beitreten**.
  Berechtigt ist dieselbe Gruppe wie beim Archivieren (`canArchiveTicket()`).
- Beim allerersten Erstellen postet der Bot einen **Link-Hinweis in den
  Ticket-Log-Kanal** (Kategorie- oder globaler Standard), damit auch später
  hinzukommende Team-Mitglieder den Thread finden.

### Departments
Statt bei jeder neuen Ticket-Kategorie erneut Rollen einzeln zusammenzuklicken,
lassen sich **wiederverwendbare Rollen-Gruppen** einmal anlegen und danach per
Klick in `/create-panel` übernehmen – genau wie beim Panel-Builder per
Formular + Auswahlmenü:

- `/department create` – öffnet ein **Formular** (Name + optionales Emoji),
  danach direkt ein **Rollen-Auswahlmenü** (1–5 Team-Rollen) – zwei Klicks,
  fertig.
- `/department list` – zeigt alle Departments mit ihren Rollen.
- `/department delete` – löscht ein Department über ein Auswahlmenü. Bereits
  veröffentlichte Ticket-Panels behalten ihre zugewiesenen Rollen weiterhin
  (ein Department ist nur eine Vorlage für neue Kategorien, keine Live-Referenz).

Im `/create-panel`-Builder erscheint beim Anlegen einer neuen Kategorie – falls
Departments existieren – zusätzlich zum manuellen Rollen-Auswahlmenü ein
**Department-Auswahlmenü**; ein Klick übernimmt die gespeicherten Rollen 1:1.

### Setup-Wizard (`/setup`)
Ein einziger Befehl, um den Bot komplett per Embed einzurichten – Button
klicken, Rolle/Kanal auswählen, fertig. Alle Rollen-Auswahlmenüs erlauben
**direkt mehrere Rollen auf einmal** (kein wiederholtes "➕ hinzufügen" nötig).

| Button | Stellt ein |
|--------|------------|
| 🎭 Team-Rollen | **Standard-Team-Rollen** (bis zu 10): Zugriff auf alle Tickets aller Kategorien, inkl. Verschieben (`ticketStaffRoleIds`) |
| 🔎 Lookup-Voll-Rolle(n) | Wer bei `/lookup` die **volle** Ansicht sieht (bis zu 5 Rollen) |
| 📁 Ticket-Kategorie | Discord-Kategorie für neue Ticket-Kanäle |
| 📄 Ticket-Log | Kanal für Ticket-Transkript-Kopien |
| 🛡️ Mod-Log | Kanal für Moderations-Logs |
| 🎙️ TempVoice-Kanal | „Join to Create“-Sprachkanal |
| 🎨 Embed-Farbe | Akzentfarbe für alle Panels & Embeds (Formular mit Hex-Code) |
| 🖥️ Bot-Status | Online-Status (🟢/🌙/⛔/⚪) + Aktivität (z. B. „Schaut über den Server“) |

Jede Rollen-/Kanal-Ansicht hat einen **🗑️ Zurücksetzen**-Button, um die
Einstellung wieder zu leeren, sowie **🔙 Zurück** zur Übersicht. Alles ist
sofort wirksam, sobald eine Rolle/ein Kanal gewählt wird – kein separates
Speichern nötig. Alternativ funktionieren alle Einstellungen weiterhin
einzeln über `/config`.

**🖥️ Bot-Status** ist die einzige Einstellung, die **global** für den
gesamten Bot gilt (nicht pro Server) – Discord kennt keine Pro-Server-Präsenz.
Er bleibt nach einem Neustart erhalten und wird beim Hochfahren automatisch
wieder gesetzt.

#### Wer sieht welchen Befehl?
Die Team-Befehle **`/lookup`**, **`/priority`**, **`/close`**, **`/archivieren`**,
**`/staff-thread`** und **`/ticket`** sind für **jeden sichtbar**, prüfen aber
selbst beim Ausführen, ob die aufrufende Person berechtigt ist
(`utils/teamAccess.js`). Das ist **bewusst keine feste Discord-Berechtigung**
wie *Nachrichten verwalten* – eure Team-Rolle(n) müssen dafür **keine**
zusätzliche Discord-Berechtigung haben. Nicht-berechtigte Mitglieder sehen den
Befehl zwar in der Liste, bekommen beim Ausführen aber eine klare
Ablehnungsmeldung. Zwei getrennte Prüfungen:

- **`isTeamMember()`** – für `/lookup`, `/priority` (Ansicht) und `/ticket`:
  gilt, wer Administrator/*Server verwalten* ist, eine Standard-Team-Rolle
  (`/setup` → 🎭 Team-Rollen) hat, eine Lookup-Vollzugriff-Rolle hat, oder
  Inhaber einer Rolle ist, die **irgendeiner** Ticket-Panel-Kategorie
  zugewiesen wurde.
- **`canArchiveTicket()`** – **enger**, nur für **Ticket archivieren**
  (`/archivieren`, der 🗄️-Button) und den **Team-Thread** (`/staff-thread`,
  der 🧵-Button): gilt ausschließlich für **Administratoren**, Inhaber der
  Rolle(n), die **konkret für dieses eine Ticket** zuständig sind
  (Kategorie-Rolle bzw. per `/ticket move` aktualisiert), oder eine der
  Standard-Team-Rollen. Weder der Ticket-Ersteller noch Team-Mitglieder
  anderer Departments dürfen ein fremdes Ticket archivieren, selbst wenn sie
  anderswo als Team zählen. Das reine **Schließen** (`/close`, 🔒-Button) ist
  davon bewusst **unabhängig** und für jeden im Ticket nutzbar, inkl. des
  Erstellers – siehe [🔒 Schließen vs. 🗄️ Archivieren](#-schließen-vs-️-archivieren).

`/config`, `/setup`, `/create-panel`, `/edit-panel`, `/delete-panel` und `/department` bleiben
bewusst **Administrator**-only, da sie die Server-Konfiguration ändern –
dafür muss eure Team-Rolle also weiterhin die echte Discord-Berechtigung
*Administrator* haben (oder ihr richtet das selbst als Admin ein).

### Account-Lookup (Wintercraft-API)
Bindet die interne **User-Lookup-API** des Wintercraft-Backends an, um zu
einem Minecraft-Namen, einer Discord-ID oder E-Mail-Adresse den verknüpften
Account (Ingame-Name, Discord-Identität, Verifizierungs-Status, Streamer-/
Spieler-Zuordnung) abzufragen.

- **`/lookup <suchbegriff>`** – erkennt automatisch, ob es sich um einen
  Minecraft-Namen, eine Discord-ID oder eine E-Mail-Adresse handelt. Antwort
  ist **immer ephemeral – nur die suchende Person sieht sie**. Es gibt dabei
  **zwei unterschiedliche Ansichten**, abhängig davon, wer den Befehl nutzt:
  - **Volle Ansicht** (inkl. E-Mail, Zuordnung/Streamer, alle Details) – nur
    für **Server-Administratoren** sowie Mitglieder einer der
    **Lookup-Vollzugriff-Rolle(n)** (bis zu 5, einstellbar per `/setup` →
    🔎 Lookup-Voll-Rolle(n)).
  - **Basis-Ansicht** (nur Discord-Name, Minecraft-Name, Art und Status –
    **ohne** E-Mail und **ohne** Zuordnung) – für **alle übrigen
    Team-Mitglieder**, die den Befehl trotzdem nutzen dürfen, aber keine
    sensiblen Daten sehen sollen.
- **Beim Öffnen eines Tickets** postet der Bot automatisch **sichtbar im
  neuen Ticket-Kanal** eine Karte mit Discord-Name, Ingame-Name, zugewiesenem
  **Streamer** (falls vorhanden) und Status des Ticket-Erstellers – das Team
  sieht so sofort, wer da ist, ohne selbst nachzuschauen.
- **`/ticket add`** postet nach dem Hinzufügen zusätzlich **sichtbar im
  Ticket** eine kompakte Karte mit Ingame-Name, Discord-Name und
  Verifizierungs-Status der hinzugefügten Person – **ohne** E-Mail, da hier
  alle Ticket-Beteiligten mitlesen.
  Beide automatischen Karten (Ticket-Öffnen & `/ticket add`) zeigen: Ist kein
  Wintercraft-Account verknüpft, erscheint stattdessen ein kurzer Hinweis. Bei
  technischen Problemen (API nicht erreichbar, Rate-Limit) bleiben sie
  bewusst still, um Tickets nicht mit Fehlermeldungen vollzuspammen.
- **Status-Anzeige:** 🟢 Freigegeben, 🔵 Registriert, 🟡 Ausstehende
  Verifizierung, 🔴 Abgelehnt, ⛔ **Gesperrt** (klar rot hervorgehoben).
- **Logging:** Jede Abfrage wird in der Konsole protokolliert – sowohl der
  Versand (Identifier-Typ + Quelle, bei E-Mails maskiert wie `sp***@example.com`)
  als auch die Antwort (Status-Code, gefunden/nicht gefunden). Die vollen
  Nutzerdaten (inkl. E-Mail) tauchen dabei **nie** im Log auf. Zusätzlich wird
  jede Abfrage anonymisiert in der Datenbank vermerkt (Typ, Status, Treffer,
  Auslöser) und fließt als Statistik/Diagramm ins [Team-Dashboard](#-team-dashboard)
  ein.

### TempVoice-System
Wer den konfigurierten „Join to Create“-Sprachkanal betritt (`/config
tempvoice-channel`), bekommt automatisch einen eigenen Sprachkanal in
derselben Kategorie – inklusive Steuerungspanel im Text-Chat des Kanals.
Das Panel zeigt den **aktuellen Besitzer**, ob der Kanal **gesperrt** ist und
das **User-Limit** und wird bei jeder Änderung aktualisiert. Ist der Kanal
leer, wird er automatisch wieder gelöscht.

Neue TempVoice-Kanäle sind standardmäßig **für den ganzen Server sichtbar**
(`@everyone` bekommt `ViewChannel` explizit erlaubt) – erst **⛔ Blockieren**
entzieht einer bestimmten Person gezielt die Sicht auf genau diesen einen
Kanal, bis sie wieder **✅ Entblockt** wird.

Der Besitzer steuert seinen Kanal komplett per Buttons:

| Button | Wirkung |
|--------|---------|
| 🔒 Sperren | Neue Leute kommen nicht mehr rein. **Weiter rein kommen:** der Besitzer, alle, die beim Sperren im Kanal waren, Zugelassene und die Moderation. |
| 🔓 Entsperren | Öffnet den Kanal wieder für alle. |
| 🎟️ Zulassen | Lässt eine bestimmte Person rein, auch wenn der Kanal gesperrt ist (hebt eine Blockierung auf). |
| 👥 User-Limit | Setzt ein Nutzerlimit (0 = unbegrenzt) über ein Formular. |
| ✏️ Umbenennen | Setzt einen neuen Kanalnamen über ein Formular. |
| 👑 Besitz übertragen | Übergibt die Kanal-Kontrolle an ein anderes Mitglied im Kanal. Der bisherige Besitzer bleibt zugelassen. Postet öffentlich im Kanal, wer der neue Besitzer ist. |
| 🥾 Kicken | Entfernt eine Person aus dem Kanal. Ist der Kanal gesperrt, kommt sie nicht wieder rein. Die Auswahl zeigt **nur, wer gerade tatsächlich im Kanal ist** – nicht den ganzen Server. |
| ⛔ Blockieren | Entfernt jemanden **und** verwehrt ihm/ihr sowohl den erneuten Zutritt (`Connect`) als auch die **Sicht auf den Kanal** (`ViewChannel`). |
| ✅ Entblocken | Hebt eine Blockierung wieder vollständig auf – der Kanal ist wieder normal sichtbar. |
| 🙋 Beanspruchen | Übernimmt einen **verwaisten** Kanal (Besitzer nicht mehr da, du bist drin). Der abwesende Besitzer verliert seine Rechte. Postet öffentlich (nicht ephemeral) im Kanal, wer der neue Besitzer ist. |

**Rechte, damit sich niemand aussperrt:** Besitzer und Bot haben im Kanal
ausdrücklich „Kanal ansehen“ und „Verbinden“. Ohne „Verbinden“ verliert man
in einem Sprachkanal laut Discord auch „Kanal verwalten“ und den Zugriff auf
den Kanal-Chat mit dem Panel – früher konnte sich ein Besitzer so selbst
aussperren und den Kanal nicht mehr entsperren. Kanäle aus älteren Versionen
werden beim Start des Bots (und beim Sperren) automatisch ergänzt.

**Moderation:** Rollen mit „Kanäle verwalten“, „Mitglieder verschieben“ oder
„Mitglieder moderieren“ (Timeout) dürfen auch gesperrte TempVoice-Kanäle sehen
und betreten. Moderatoren und Admins können jeden TempVoice-Kanal über das
Panel steuern und lassen sich dort weder kicken noch blockieren – ebenso
wenig der Besitzer und Bots.

Alle Aktionen außer „Beanspruchen“ sind dem aktuellen Besitzer und der
Moderation vorbehalten. Jede Aktion, die vorher noch Discord-API-Aufrufe
braucht (Berechtigungen ändern, jemanden aus dem Voice werfen, …), bestätigt
die Interaktion zuerst (`deferReply()`) und antwortet erst danach – dieselbe
Technik wie beim [Setup-Wizard](#-setup-wizard-setup) – damit bei spürbarer
Verbindungsverzögerung nicht ständig „Diese Interaktion ist fehlgeschlagen“
in Discord erscheint.

### Moderation
| Befehl | Beschreibung |
|--------|--------------|
| `/ban` | Bannt einen Nutzer (optional Nachrichten der letzten X Tage löschen). |
| `/unban` | Entbannt einen Nutzer per ID. |
| `/kick` | Kickt einen Nutzer. |
| `/timeout` | Versetzt einen Nutzer in einen Timeout (60s – 1 Woche). |
| `/untimeout` | Hebt einen Timeout auf. |
| `/clear` | Löscht 1–100 Nachrichten (optional nur von einem Nutzer). |
| `/warn` | Verwarnt einen Nutzer (wird gespeichert + DM). |
| `/warnings` | Zeigt alle Verwarnungen eines Nutzers. |
| `/unwarn` | Entfernt eine einzelne oder alle Verwarnungen. |

Alle Aktionen werden **immer** in der Datenbank festgehalten (für das
[Team-Dashboard](#-team-dashboard)) und – sofern gesetzt – zusätzlich im
**Mod-Log-Kanal** gepostet (`/config mod-log`).

Die Befehle sind für Community-Moderatoren gedacht: Sichtbar und nutzbar sind
sie für alle, die die passende Discord-Berechtigung haben (*Mitglieder bannen*,
*Mitglieder kicken*, *Mitglieder im Timeout*, *Nachrichten verwalten*) –
**Administrator ist nicht nötig**. Moderatoren können niemanden mit gleicher
oder höherer Rolle bannen. Feinjustierung pro Rolle ist in Discord unter
*Servereinstellungen → Integrationen → Bot* möglich.

### Login & Zugriffsrechte
Der Bot startet beim Hochfahren automatisch einen eigenen Web-Server
(Express) mit **Discord-OAuth2-Login** – um ein Transkript zu sehen, muss
man sich mit seinem Discord-Account anmelden **und** tatsächlich mit dem
Ticket zu tun gehabt haben:

- **Zugriff auf ein Transkript** haben: der **Ticket-Ersteller**, jede Person
  mit einer der **Team-Rollen, die zum Schließ-Zeitpunkt für das Ticket
  zuständig waren**, die **Standard-Team-Rollen** (alle Kategorien) sowie
  Server-**Administratoren**/Mitglieder mit *Server verwalten*. Alle anderen bekommen eine „Kein Zugriff“-Seite (403).
- Die Berechtigung wird bei **jedem Aufruf live** anhand der aktuellen
  Discord-Rollen geprüft – Rollenänderungen wirken sich sofort aus, ganz
  ohne Neu-Login.
- Die Login-Session ist ein signierter Cookie (7 Tage gültig); `/logout`
  beendet sie.

| Route | Zweck |
|-------|-------|
| `GET /t/:id` | HTML-Transkript im Browser ansehen (Login + Zugriffsrecht nötig). |
| `GET /t/:id/download` | Dieselbe Seite als `.html`-Datei herunterladen. |
| `GET /t/:id/txt` | Reines Text-Transkript ansehen (gleicher Zugriffsschutz). |
| `GET /t/:id/txt/download` | Das Text-Transkript als `.txt`-Datei herunterladen. |
| `GET /login`, `/auth/callback`, `/logout` | Discord-OAuth2-Login-Flow. |
| `GET /dashboard` | Team-Dashboard (siehe unten). |

**Einrichtung des Discord-Logins** (einmalig):
1. Im [Discord Developer Portal](https://discord.com/developers/applications)
   die App des Bots öffnen → **OAuth2** → unter *Redirects* eintragen:
   `<PUBLIC_URL>/auth/callback` (z. B. `https://tickets.deine-domain.de/auth/callback`).
2. **Client ID** und **Client Secret** von derselben Seite in die `.env`
   übernehmen (`DISCORD_CLIENT_ID`, `DISCORD_CLIENT_SECRET`).
3. Einen zufälligen `SESSION_SECRET` setzen (Beispiel-Befehl steht in
   `.env.example`).

Dateien liegen unter `data/transcripts/<id>.html` und `<id>.txt` und werden
**nie** automatisch gelöscht – für dauerhafte Aufbewahrung selbst regelmäßig
aufräumen, falls gewünscht.

## Konfiguration (`/config`)

Alle Einstellungen werden **pro Server** in `data/db.json` gespeichert.

| Subcommand | Zweck |
|------------|-------|
| `/config view` | Zeigt die aktuelle Konfiguration. |
| `/config team-roles` | **Standard-Team-Rollen** per Auswahlmenü festlegen (mehrere, aktuelle Auswahl vorbelegt): Zugriff auf alle Tickets aller Kategorien inkl. Verschieben. Bestehende Tickets werden automatisch angepasst. |
| `/config ticket-staff-role` | Fügt **eine** weitere Standard-Team-Rolle hinzu (bestehende bleiben erhalten). |
| `/config ticket-log` | **Globaler Standard-Kanal** für Ticket-Transkripte (steuert auch, ob Tickets beim Schließen gelöscht werden). Einzelne Ticket-Kategorien können in `/create-panel` einen eigenen, abweichenden Log-Kanal bekommen, der diesen Standard dann überschreibt. |
| `/config ticket-category` | Discord-Kategorie, unter der neue Ticket-Kanäle erstellt werden. |
| `/config mod-log` | Kanal für Moderations-Logs. |
| `/config tempvoice-channel` | „Join to Create“-Sprachkanal für das TempVoice-System. |
| `/config embed-color` | Akzentfarbe für alle Panels & Embeds, z. B. `#3498DB` (Standard). |
| `/config auto-archive-hours` | Stunden, nach denen ein **weich geschlossenes** Ticket ohne "Erneut öffnen" automatisch **archiviert** (Transkript + Löschen) wird. Standard: **48**. Gilt global für den ganzen Server (nicht pro Kategorie), siehe [🔒 Schließen vs. 🗄️ Archivieren](#-schließen-vs-️-archivieren). |
| `/config ticket-limit` | Maximale Anzahl gleichzeitig **offener** Tickets pro Nutzer und Kategorie (Standard **1**, `0` = unbegrenzt). Schützt zusammen mit der Mehrfachklick-Sperre vor doppelten Tickets; wer schon ein offenes Ticket hat, bekommt den Link dazu. |
| `/config reset` | Setzt eine Einstellung zurück. |

Die Lookup-Vollzugriff-Rolle(n) und der Bot-Status haben **kein** eigenes
`/config`-Subcommand – die werden ausschließlich über den
[Setup-Wizard](#-setup-wizard-setup) eingestellt (Rollen-Mehrfachauswahl
bzw. Online-Status/Aktivität lassen sich dort einfacher per Klick setzen).
