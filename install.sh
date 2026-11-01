#!/usr/bin/env bash
# Deutsche Anführungszeichen („…“) in Meldungen sind beabsichtigt:
# shellcheck disable=SC1111
# =============================================================================
# Wintercraft Ticket-Bot – automatische Installation und Aktualisierung
#
# Installation (Linux-Server mit systemd, z. B. Ubuntu/Debian):
#   curl -fsSL https://raw.githubusercontent.com/PwiePixel/wintercraft-ticket/main/install.sh -o install.sh
#   sudo bash install.sh
#
# Aktualisieren:   sudo bash /opt/wintercraft-ticket/install.sh --update
# Hilfe:           bash install.sh --help
#
# Fragt nur das Nötigste ab (Bot-Token, optional Domain, Client-Secret und alte
# Daten). Alles andere richtet das Script selbst ein: Node.js, Programmcode,
# Abhängigkeiten, Dienstbenutzer, .env mit zufälligen Secrets, HTTPS (Caddy),
# Autostart (systemd) und Übernahme der alten Datenbank.
# Tokens und Secrets werden nie angezeigt oder in Logs geschrieben.
# =============================================================================
set -Eeuo pipefail
export GIT_TERMINAL_PROMPT=0   # git soll nie nach Zugangsdaten fragen (öffentliches Repository)

REPO_URL="${WCT_REPO:-https://github.com/PwiePixel/wintercraft-ticket.git}"
DEFAULT_DIR="/opt/wintercraft-ticket"
SERVICE_NAME="wintercraft-ticket"
SERVICE_USER="wintercraft"
NODE_MIN_MAJOR=20
NODE_INSTALL_MAJOR=22

MODE="install"          # install | update
INTERACTIVE=1
DRY_RUN=0
RECONFIGURE=0
USE_SERVICE=1
SKIP_PACKAGES=0
INSTALL_DIR="${WCT_DIR:-}"
BRANCH="${WCT_BRANCH:-}"
IMPORT_PATH="${WCT_IMPORT:-}"
TTY=/dev/tty
DRY=()                  # "--dry-run" für das Hilfsprogramm im Probelauf

# Zustand
SCRIPT_DIR=""
HOME_CHECKOUT=""
OLD_INSTALL_DIR=""
OLD_ENV=""
PREVIOUS_COMMIT=""
NEW_TOKEN=""
PUBLIC_URL=""
DOMAIN=""
USE_CADDY=0
PORT=3000
declare -A DISCORD=()
declare -A HAVE=()

# --- Ausgabe ---------------------------------------------------------------
if [ -t 1 ]; then
    B=$'\033[1m'; G=$'\033[32m'; Y=$'\033[33m'; R=$'\033[31m'; C=$'\033[36m'; D=$'\033[2m'; N=$'\033[0m'
else
    B=''; G=''; Y=''; R=''; C=''; D=''; N=''
fi
info() { printf '%s\n' "$*"; }
ok()   { printf '%s✔%s %s\n' "$G" "$N" "$*"; }
warn() { printf '%s!%s %s\n' "$Y" "$N" "$*" >&2; }
die()  { printf '%s✖ %s%s\n' "$R" "$*" "$N" >&2; exit 1; }
step() { printf '\n%s%s== %s ==%s\n' "$B" "$C" "$*" "$N"; }

on_error() {
    printf '%s✖ Unerwarteter Fehler (Zeile %s, Code %s). Es wurde nichts gelöscht.%s\n' "$R" "$2" "$1" "$N" >&2
    printf '  Das Script kann gefahrlos erneut gestartet werden.\n' >&2
}
trap 'on_error $? $LINENO' ERR

# --- Eingaben: immer vom Terminal (funktioniert auch bei "curl … | sudo bash") ---
ask() { # ask VAR "Frage" ["Vorgabe"]
    local __var=$1 __question=$2 __default=${3:-} __answer=''
    if [ "$INTERACTIVE" = 1 ]; then
        if [ -n "$__default" ]; then printf '%s [%s]: ' "$__question" "$__default" > "$TTY"; else printf '%s: ' "$__question" > "$TTY"; fi
        IFS= read -r __answer < "$TTY" || __answer=''
    fi
    [ -z "$__answer" ] && __answer=$__default
    printf -v "$__var" '%s' "$__answer"
}
ask_secret() { # ask_secret VAR "Frage" – Eingabe bleibt unsichtbar
    local __var=$1 __question=$2 __answer=''
    if [ "$INTERACTIVE" = 1 ]; then
        printf '%s: ' "$__question" > "$TTY"
        IFS= read -rs __answer < "$TTY" || __answer=''
        printf '\n' > "$TTY"
    fi
    printf -v "$__var" '%s' "$__answer"
}
confirm() { # confirm "Frage" j|n → 0 = ja
    local question=$1 default=${2:-n} answer='' hint='[j/N]'
    if [ "$INTERACTIVE" != 1 ]; then [ "$default" = j ]; return; fi
    [ "$default" = j ] && hint='[J/n]'
    printf '%s %s: ' "$question" "$hint" > "$TTY"
    IFS= read -r answer < "$TTY" || answer=''
    case "${answer:-$default}" in j|J|ja|Ja|JA|y|Y|yes) return 0 ;; *) return 1 ;; esac
}
pause() { [ "$INTERACTIVE" = 1 ] && { printf '%s' "${1:-Weiter mit Enter …}" > "$TTY"; IFS= read -r _ < "$TTY" || true; }; return 0; }

run() { # führt aus – im Probelauf nur anzeigen
    if [ "$DRY_RUN" = 1 ]; then printf '%s[Probelauf]%s %s\n' "$D" "$N" "$*"; return 0; fi
    "$@"
}
run_sh() {
    if [ "$DRY_RUN" = 1 ]; then printf '%s[Probelauf]%s %s\n' "$D" "$N" "$1"; return 0; fi
    bash -c "$1"
}
helper() { node "$INSTALL_DIR/scripts/install-helper.js" "$@"; }
git_in() { git -c safe.directory="$INSTALL_DIR" -C "$INSTALL_DIR" "$@"; }

usage() {
    cat <<'EOF'
Wintercraft Ticket-Bot – Installation und Aktualisierung

  sudo bash install.sh                 Installieren bzw. bestehende Installation verwalten
  sudo bash install.sh --update        Nur aktualisieren (Code, Abhängigkeiten, Neustart) – ohne Fragen
  sudo bash install.sh --reconfigure   Einstellungen (Token, Domain, …) neu abfragen

Optionen:
  --dir PFAD           Installationsordner (Standard: /opt/wintercraft-ticket)
  --branch NAME        Git-Branch (Standard: main bzw. der Branch dieser Kopie)
  --import PFAD        Alte Daten übernehmen: alte Installation, data-Ordner oder db.json
  --no-service         Keinen systemd-Dienst einrichten (z. B. in Containern)
  --skip-packages      Keine Systempakete installieren (git, curl, Node.js müssen vorhanden sein)
  --dry-run            Probelauf: nur anzeigen, was passieren würde
  --non-interactive    Ohne Rückfragen (Werte über Umgebungsvariablen, siehe DEPLOYMENT.md)
  -h, --help           Diese Hilfe

Umgebungsvariablen für --non-interactive:
  WCT_TOKEN, WCT_DOMAIN, WCT_PUBLIC_URL, WCT_HTTPS=caddy|none, WCT_CLIENT_SECRET,
  WCT_LOOKUP_URL, WCT_LOOKUP_KEY, WCT_HTTP_INTERACTIONS=1, WCT_IMPORT, WCT_IMPORT_OVERWRITE=1,
  WCT_STOP_OLD=1, WCT_DIR, WCT_BRANCH, WCT_REPO
EOF
}

parse_args() {
    while [ $# -gt 0 ]; do
        case "$1" in
            --update) MODE=update ;;
            --reconfigure) RECONFIGURE=1 ;;
            --dir) INSTALL_DIR=${2:?--dir braucht einen Pfad}; shift ;;
            --branch) BRANCH=${2:?--branch braucht einen Namen}; shift ;;
            --import) IMPORT_PATH=${2:?--import braucht einen Pfad}; shift ;;
            --no-service) USE_SERVICE=0 ;;
            --skip-packages) SKIP_PACKAGES=1 ;;
            --dry-run) DRY_RUN=1; DRY=(--dry-run) ;;
            --non-interactive|-y) INTERACTIVE=0 ;;
            -h|--help) usage; exit 0 ;;
            *) die "Unbekannte Option: $1 (siehe --help)" ;;
        esac
        shift
    done
    # Ohne Terminal (z. B. CI) keine Rückfragen möglich.
    if [ "$INTERACTIVE" = 1 ] && ! { : < "$TTY"; } 2>/dev/null; then INTERACTIVE=0; fi
}

# --- Umgebung ----------------------------------------------------------------
is_checkout() { [ -f "$1/main.js" ] && [ -f "$1/package.json" ] && grep -q '"name": *"wintercraft-ticket' "$1/package.json"; }
in_home() { case "$1" in /root|/root/*|/home|/home/*) return 0 ;; *) return 1 ;; esac; }
has_bot_data() { [ -f "$1/data/db.json" ] || [ -f "$1/db.json" ] || [ -f "$1/.env" ]; }

detect_platform() {
    [ "$(id -u)" -eq 0 ] || [ "$DRY_RUN" = 1 ] || die "Bitte mit Administratorrechten starten: sudo bash install.sh"
    [ "$(uname -s)" = Linux ] || die "Dieses Script ist für Linux-Server gedacht."
    PKG=none
    command -v apt-get >/dev/null 2>&1 && PKG=apt
    if [ "$USE_SERVICE" = 1 ] && { [ ! -d /run/systemd/system ] || ! command -v systemctl >/dev/null 2>&1; }; then
        warn "systemd ist auf diesem System nicht aktiv – der Autostart-Dienst wird übersprungen."
        USE_SERVICE=0
    fi
}

resolve_install_dir() {
    if [ -n "${BASH_SOURCE[0]:-}" ] && [ -f "${BASH_SOURCE[0]}" ]; then
        SCRIPT_DIR=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
    fi
    if [ -n "$SCRIPT_DIR" ] && is_checkout "$SCRIPT_DIR"; then
        if [ -z "$BRANCH" ]; then
            BRANCH=$(git -c safe.directory="$SCRIPT_DIR" -C "$SCRIPT_DIR" rev-parse --abbrev-ref HEAD 2>/dev/null || true)
        fi
        if in_home "$SCRIPT_DIR"; then
            HOME_CHECKOUT=$SCRIPT_DIR      # wird nach /opt installiert; Daten von hier können übernommen werden
        elif [ -z "$INSTALL_DIR" ]; then
            INSTALL_DIR=$SCRIPT_DIR        # direkt hier installieren
        fi
    fi
    [ -z "$INSTALL_DIR" ] && INSTALL_DIR=$DEFAULT_DIR
    { [ -z "$BRANCH" ] || [ "$BRANCH" = HEAD ]; } && BRANCH=main
    INSTALL_DIR=$(realpath -m -- "$INSTALL_DIR")
    case "$INSTALL_DIR" in *[!A-Za-z0-9._/-]*) die "Ungültiger Installationsordner: $INSTALL_DIR (nur Buchstaben, Ziffern, . _ - /)" ;; esac
    if in_home "$INSTALL_DIR"; then
        die "Bitte nicht unter /root oder /home installieren – der Dienstbenutzer hat dort keinen Zugriff. Standard: $DEFAULT_DIR"
    fi
}

# --- Schritt: Systempakete ---------------------------------------------------
node_major() { node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0; }

ensure_packages() {
    local missing=() node_ok=0
    for cmd in git curl; do command -v "$cmd" >/dev/null 2>&1 || missing+=("$cmd"); done
    if command -v node >/dev/null 2>&1 && [ "$(node_major)" -ge "$NODE_MIN_MAJOR" ]; then node_ok=1; fi
    if [ ${#missing[@]} -eq 0 ] && [ "$node_ok" = 1 ]; then
        ok "git, curl und Node.js $(node -v) sind vorhanden"
        return
    fi
    [ "$node_ok" = 1 ] || missing+=("Node.js >= $NODE_MIN_MAJOR")
    if [ "$SKIP_PACKAGES" = 1 ] || [ "$PKG" != apt ]; then
        die "Bitte zuerst installieren: ${missing[*]} (Node.js: https://nodejs.org) – danach das Script erneut starten."
    fi
    info "Installiere: ${missing[*]} …"
    run apt-get update -qq
    run env DEBIAN_FRONTEND=noninteractive apt-get install -y -qq git curl ca-certificates gnupg
    if [ "$node_ok" != 1 ]; then
        # Offizielles NodeSource-Paketarchiv (Node.js LTS)
        run install -d -m 0755 /etc/apt/keyrings
        run_sh "curl -fsSL https://deb.nodesource.com/gpgkey/nodesource-repo.gpg.key | gpg --dearmor --yes -o /etc/apt/keyrings/nodesource.gpg"
        run_sh "echo 'deb [signed-by=/etc/apt/keyrings/nodesource.gpg] https://deb.nodesource.com/node_${NODE_INSTALL_MAJOR}.x nodistro main' > /etc/apt/sources.list.d/nodesource.list"
        run apt-get update -qq
        run env DEBIAN_FRONTEND=noninteractive apt-get install -y -qq nodejs
    fi
    [ "$DRY_RUN" = 1 ] || ok "Pakete installiert (Node.js $(node -v))"
}

# --- Schritt: Programmcode ---------------------------------------------------
service_active() { [ "$USE_SERVICE" = 1 ] && systemctl is-active --quiet "$SERVICE_NAME" 2>/dev/null; }

stop_service_if_running() {
    if service_active; then
        info "Stoppe den laufenden Bot-Dienst …"
        run systemctl stop "$SERVICE_NAME"
    fi
}

clone_fresh() {
    info "Lade den Programmcode (Branch $BRANCH) …"
    run install -d -m 0755 "$(dirname "$INSTALL_DIR")"
    if ! run git clone --quiet --branch "$BRANCH" "$REPO_URL" "$INSTALL_DIR"; then
        die "Herunterladen fehlgeschlagen. Ist das Repository öffentlich und gibt es den Branch '$BRANCH'?"
    fi
    [ "$DRY_RUN" = 1 ] && die "Probelauf beendet: Für die weiteren Schritte wird der Programmcode benötigt."
    ok "Programmcode geladen: $INSTALL_DIR"
}

move_aside_and_clone() {
    local aside
    aside="${INSTALL_DIR}.alt-$(date +%Y%m%d-%H%M%S)"
    warn "In $INSTALL_DIR liegt eine ältere Installation ohne git."
    confirm "Nach $aside verschieben, neu installieren und Daten + Einstellungen übernehmen?" j || die "Abgebrochen – es wurde nichts verändert."
    stop_service_if_running
    run mv -- "$INSTALL_DIR" "$aside"
    OLD_INSTALL_DIR=$aside
    clone_fresh
}

update_checkout() {
    if [ -n "$(git_in status --porcelain --untracked-files=no)" ]; then
        warn "Im Programmordner wurden Dateien von Hand geändert:"
        git_in status --short --untracked-files=no | head -20 >&2
        if confirm "Diese Änderungen sichern (git stash) und aktualisieren?" j; then
            run git_in stash push --quiet -m "install.sh $(date +%F_%T)"
            ok "Änderungen gesichert (wiederherstellbar mit: git -C $INSTALL_DIR stash pop)"
        else
            die "Aktualisierung abgebrochen – es wurde nichts verändert."
        fi
    fi
    PREVIOUS_COMMIT=$(git_in rev-parse HEAD)
    run git_in fetch --quiet origin "$BRANCH" || die "Aktualisierung konnte nicht geladen werden (Netzwerk? Branch '$BRANCH'?)."
    # Vor jeder Änderung prüfen, ob der Ziel-Stand diesen Installer enthält – sonst nichts anfassen.
    if [ "$DRY_RUN" != 1 ] && ! git_in cat-file -e "origin/$BRANCH:scripts/install-helper.js" 2>/dev/null; then
        die "Der Stand im Branch '$BRANCH' enthält den Installer noch nicht – es wurde nichts verändert. Erst den Pull Request mergen oder --branch <name> angeben."
    fi
    if [ "$(git_in rev-parse --abbrev-ref HEAD)" != "$BRANCH" ]; then
        run git_in checkout --quiet "$BRANCH" 2>/dev/null || run git_in checkout --quiet -b "$BRANCH" "origin/$BRANCH"
    fi
    run git_in merge --ff-only --quiet "origin/$BRANCH" || die "Aktualisierung nicht möglich (eigene Commits im Programmordner?)."
    if [ "$DRY_RUN" != 1 ] && [ "$(git_in rev-parse HEAD)" = "$PREVIOUS_COMMIT" ]; then
        ok "Programmcode ist aktuell ($(git_in log -1 --format=%h))"
    else
        ok "Programmcode aktualisiert: ${PREVIOUS_COMMIT:0:7} → $(git_in log -1 --format=%h)"
    fi
}

ensure_code() {
    if is_checkout "$INSTALL_DIR" && [ -d "$INSTALL_DIR/.git" ]; then
        if [ "$MODE" = update ]; then
            update_checkout
        else
            git_in fetch --quiet origin "$BRANCH" 2>/dev/null || true
            if [ -n "$(git_in rev-list "HEAD..origin/$BRANCH" 2>/dev/null)" ] && confirm "Es gibt eine neuere Version – jetzt aktualisieren?" j; then
                update_checkout
            else
                ok "Programmcode vorhanden: $INSTALL_DIR ($(git_in log -1 --format=%h))"
            fi
        fi
    elif is_checkout "$INSTALL_DIR"; then
        move_aside_and_clone
    elif [ -d "$INSTALL_DIR" ] && [ -n "$(ls -A -- "$INSTALL_DIR" 2>/dev/null)" ]; then
        die "$INSTALL_DIR ist nicht leer und enthält keinen Wintercraft-Bot. Bitte mit --dir einen anderen Ordner wählen."
    else
        clone_fresh
    fi
    [ -f "$INSTALL_DIR/scripts/install-helper.js" ] || \
        die "Der Stand im Branch '$BRANCH' enthält den Installer noch nicht. Erst den Pull Request mergen oder --branch feature/bot-modernisierung angeben."
}

# --- Schritt: Abhängigkeiten und Benutzer -----------------------------------
install_deps() {
    info "Installiere Abhängigkeiten (npm ci) – das dauert etwa eine Minute …"
    if [ "$DRY_RUN" = 1 ]; then
        run npm ci --omit=dev --no-audit --no-fund
        return
    fi
    (cd "$INSTALL_DIR" && npm ci --omit=dev --no-audit --no-fund --loglevel=error >/dev/null) || die "npm ci ist fehlgeschlagen (Ausgabe oben)."
    (cd "$INSTALL_DIR" && node scripts/check-syntax.js >/dev/null) || die "Syntaxprüfung fehlgeschlagen."
    ok "Abhängigkeiten installiert, Syntaxprüfung bestanden"
}

ensure_user() {
    if id -u "$SERVICE_USER" >/dev/null 2>&1; then
        ok "Dienstbenutzer '$SERVICE_USER' vorhanden"
        return
    fi
    local nologin
    nologin=$(command -v nologin || echo /usr/sbin/nologin)
    run useradd --system --user-group --no-create-home --home-dir "$INSTALL_DIR" --shell "$nologin" "$SERVICE_USER"
    ok "Dienstbenutzer '$SERVICE_USER' angelegt (ohne Login)"
}

fix_permissions() {
    run install -d -m 0750 "$INSTALL_DIR/data"
    run chown -R "$SERVICE_USER:$SERVICE_USER" "$INSTALL_DIR/data"
    if [ -f "$INSTALL_DIR/.env" ] || [ "$DRY_RUN" = 1 ]; then
        run chown "$SERVICE_USER:$SERVICE_USER" "$INSTALL_DIR/.env"
        run chmod 600 "$INSTALL_DIR/.env"
    fi
}

backup_db() { # backup_db <anlass>
    [ -f "$INSTALL_DIR/data/db.json" ] || return 0
    local target
    target="$INSTALL_DIR/data/backups/$1-$(date +%Y%m%d-%H%M%S).json"
    run install -d -m 0750 "$INSTALL_DIR/data/backups"
    run cp -p "$INSTALL_DIR/data/db.json" "$target"
    ok "Datenbank gesichert: $target"
}

# --- Schritt: Altdaten -------------------------------------------------------
normalize_source() { # db.json in einer alten Installation → ganze Installation (inkl. Transkripte und .env)
    local p=$1 d
    p=${p/#\~/$HOME}
    p=$(realpath -m -- "$p")
    if [ -f "$p" ] && [ "$(basename "$p")" = db.json ]; then
        d=$(dirname "$p")
        if [ "$(basename "$d")" = data ] && [ -f "$(dirname "$d")/main.js" ]; then
            p=$(dirname "$d")
        elif [ -d "$d/transcripts" ]; then
            p=$d
        fi
    fi
    printf '%s' "$p"
}

search_old_db() {
    printf 'Suche nach alten Datenbanken auf diesem Server …\n' > "$TTY"
    local rows=() row path when tickets open panels i=1 choice
    mapfile -t rows < <(helper find-db --exclude "$INSTALL_DIR")
    if [ ${#rows[@]} -eq 0 ]; then
        printf 'Keine alte db.json gefunden. Liegt sie noch auf deinem PC? Dann zuerst hochladen (siehe Anleitung).\n' > "$TTY"
        return 1
    fi
    for row in "${rows[@]}"; do
        IFS=$'\t' read -r path when tickets open panels <<< "$row"
        printf '  %d) %s\n     geändert %s · %s Tickets (%s offen) · %s Panels\n' "$i" "$path" "$when" "$tickets" "$open" "$panels" > "$TTY"
        i=$((i + 1))
    done
    ask choice "Nummer wählen (Enter = keine)" ""
    if [[ "$choice" =~ ^[0-9]+$ ]] && [ "$choice" -ge 1 ] && [ "$choice" -le ${#rows[@]} ]; then
        IFS=$'\t' read -r path _ <<< "${rows[$((choice - 1))]}"
        printf '%s\n' "$path"
        return 0
    fi
    return 1
}

import_old_data() {
    local source=$IMPORT_PATH
    if [ -z "$source" ] && [ -n "$OLD_INSTALL_DIR" ]; then source=$OLD_INSTALL_DIR; fi
    if [ -z "$source" ] && [ -n "$HOME_CHECKOUT" ] && has_bot_data "$HOME_CHECKOUT"; then
        confirm "In $HOME_CHECKOUT liegen Daten einer bisherigen Installation – übernehmen?" j && source=$HOME_CHECKOUT
    fi
    if [ -z "$source" ] && [ "$MODE" = install ] && [ "$INTERACTIVE" = 1 ]; then
        if [ -f "$INSTALL_DIR/data/db.json" ] && [ "$RECONFIGURE" != 1 ]; then
            ok "Datenbank vorhanden: $INSTALL_DIR/data/db.json"
            return 0
        fi
        info "Hast du Daten der bisherigen Version? Möglich sind:"
        info "  · der Ordner der alten Installation (dann kommen auch Transkripte und Einstellungen mit)"
        info "  · der alte data-Ordner oder nur die Datei db.json"
        info "Pfad eingeben · s = auf diesem Server suchen · Enter = keine (Start mit leerer Datenbank)"
        ask source "Pfad" ""
        case "$source" in
            s|S) source=$(search_old_db) || source="" ;;
        esac
    fi
    if [ -z "$source" ]; then
        [ -f "$INSTALL_DIR/data/db.json" ] || info "Keine Altdaten – der Bot startet mit einer leeren Datenbank."
        return 0
    fi
    source=$(normalize_source "$source")
    [ -e "$source" ] || die "Nicht gefunden: $source"

    stop_service_if_running   # der Bot darf während der Übernahme nicht schreiben
    local out rc=0 line
    out=$(helper import-data "$source" "$INSTALL_DIR/data" "${DRY[@]}" 2>&1) || rc=$?
    if [ "$rc" -eq 5 ]; then
        printf '%s\n' "$out" >&2
        if [ "${WCT_IMPORT_OVERWRITE:-0}" = 1 ] || confirm "Vorhandene Datenbank durch die alte ersetzen? (die vorhandene wird gesichert)" n; then
            rc=0
            out=$(helper import-data "$source" "$INSTALL_DIR/data" --overwrite "${DRY[@]}" 2>&1) || rc=$?
        else
            info "Altdaten nicht übernommen – die vorhandene Datenbank bleibt."
            return 0
        fi
    fi
    [ "$rc" -eq 0 ] || die "Übernahme fehlgeschlagen: $out"
    while IFS= read -r line; do
        case "$line" in
            OLD_ENV$'\t'*) OLD_ENV=${line#OLD_ENV$'\t'} ;;
            '') ;;
            *) info "$line" ;;
        esac
    done <<< "$out"
    [ -n "$OLD_ENV" ] && ok "Einstellungen der alten Installation werden übernommen ($OLD_ENV)"
    return 0
}

# --- Schritt: Einstellungen (.env) ------------------------------------------
load_env_status() {
    HAVE=()
    local key value files=("$INSTALL_DIR/.env")
    [ -n "$OLD_ENV" ] && files+=("$OLD_ENV")
    while IFS=$'\t' read -r key value; do HAVE[$key]=$value; done < <(helper env-status "${files[@]}")
}

env_get() { # nicht geheime Werte aus .env bzw. alter .env
    local value
    value=$(helper env-get "$INSTALL_DIR/.env" "$1" 2>/dev/null || true)
    if [ -z "$value" ] && [ -n "$OLD_ENV" ]; then value=$(helper env-get "$OLD_ENV" "$1" 2>/dev/null || true); fi
    printf '%s' "$value"
}

validate_token() { # validate_token [token] – ohne Argument: Token aus .env bzw. alter .env
    local rows rc=0 key value args=(--env "$INSTALL_DIR/.env")
    [ -n "$OLD_ENV" ] && args+=(--env "$OLD_ENV")
    rows=$(DISCORD_TOKEN="${1:-}" helper check-token "${args[@]}") || rc=$?
    DISCORD=()
    while IFS=$'\t' read -r key value; do [ -n "$key" ] && DISCORD[$key]=$value; done <<< "$rows"
    return "$rc"
}

ensure_token() {
    local token=${WCT_TOKEN:-}
    if [ -n "$token" ]; then
        validate_token "$token" || die "Discord lehnt WCT_TOKEN ab (${DISCORD[reason]:-unbekannt})."
        NEW_TOKEN=$token
    elif [ "${HAVE[DISCORD_TOKEN]:-empty}" = set ] && [ "$RECONFIGURE" != 1 ] && validate_token ""; then
        :
    else
        [ "${HAVE[DISCORD_TOKEN]:-empty}" = set ] && [ "$RECONFIGURE" != 1 ] && warn "Das gespeicherte Bot-Token wird nicht akzeptiert (${DISCORD[reason]:-unbekannt})."
        [ "$INTERACTIVE" = 1 ] || die "Kein gültiges Bot-Token vorhanden (WCT_TOKEN setzen)."
        info "Bot-Token: https://discord.com/developers/applications → deine Anwendung → Bot → „Reset Token“ → kopieren."
        while true; do
            ask_secret token "Bot-Token einfügen (bleibt unsichtbar)"
            [ -z "$token" ] && continue
            if validate_token "$token"; then
                NEW_TOKEN=$token
                break
            fi
            case "${DISCORD[reason]:-}" in
                invalid) warn "Discord lehnt dieses Token ab – bitte ohne Anführungszeichen und Leerzeichen einfügen." ;;
                network) warn "Discord ist nicht erreichbar (${DISCORD[detail]:-}). Internetverbindung prüfen." ;;
                *) warn "Prüfung fehlgeschlagen (${DISCORD[reason]:-unbekannt})." ;;
            esac
        done
    fi
    ok "Bot-Token gültig – angemeldet als ${DISCORD[bot]:-?}"

    if [ "${DISCORD[intentMembers]:-}" = false ] || [ "${DISCORD[intentMessageContent]:-}" = false ]; then
        warn "Im Developer Portal fehlen Rechte, ohne die der Bot nicht starten kann:"
        info "  https://discord.com/developers/applications/${DISCORD[applicationId]}/bot → „Privileged Gateway Intents“:"
        info "  ✔ SERVER MEMBERS INTENT   ✔ MESSAGE CONTENT INTENT   → „Save Changes“"
        if [ "$INTERACTIVE" = 1 ]; then
            local tries=0
            while [ $tries -lt 5 ]; do
                pause "Aktivieren und speichern, dann hier Enter drücken … "
                validate_token "$NEW_TOKEN" || true
                if [ "${DISCORD[intentMembers]:-}" = true ] && [ "${DISCORD[intentMessageContent]:-}" = true ]; then
                    ok "Intents aktiv"
                    break
                fi
                warn "Noch nicht aktiv."
                tries=$((tries + 1))
            done
        fi
    fi
}

domain_from_url() { # https://tickets.example.de → tickets.example.de (IP-Adressen → leer)
    local host=${1#*://}
    host=${host%%/*}
    host=${host%%:*}
    if [[ "$host" =~ ^[0-9.]+$ ]] || [ "$host" = localhost ] || [ -z "$host" ]; then return 0; fi
    printf '%s' "$host"
}

choose_public_url() {
    local current current_domain ip https_mode=${WCT_HTTPS:-}
    PORT=$(env_get TRANSCRIPT_PORT); PORT=${PORT:-3000}
    current=$(env_get PUBLIC_URL)
    current_domain=$(domain_from_url "$current")

    if [ -n "${WCT_PUBLIC_URL:-}" ]; then
        PUBLIC_URL=${WCT_PUBLIC_URL%/}
        DOMAIN=$(domain_from_url "$PUBLIC_URL")
    else
        DOMAIN=${WCT_DOMAIN:-}
        if [ -z "$DOMAIN" ] && [ "$INTERACTIVE" = 1 ] && { [ -z "$current" ] || [ "$RECONFIGURE" = 1 ]; }; then
            info "Domain für Transkript-Links und Login, z. B. tickets.deine-domain.de"
            info "(muss per DNS auf diesen Server zeigen – Enter = ohne Domain, Zugriff über die IP-Adresse)"
            while true; do
                ask DOMAIN "Domain" "$current_domain"
                DOMAIN=${DOMAIN#http://}; DOMAIN=${DOMAIN#https://}; DOMAIN=${DOMAIN%%/*}
                if [ -z "$DOMAIN" ] || [[ "$DOMAIN" =~ ^[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?(\.[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?)+$ ]]; then break; fi
                warn "Das sieht nicht nach einer Domain aus (Beispiel: tickets.deine-domain.de)."
            done
        elif [ -z "$DOMAIN" ] && [ -n "$current" ] && [ "$RECONFIGURE" != 1 ]; then
            PUBLIC_URL=$current
            DOMAIN=$current_domain
        fi
        if [ -z "$PUBLIC_URL" ]; then
            if [ -n "$DOMAIN" ]; then
                PUBLIC_URL="https://$DOMAIN"
            else
                ip=$(hostname -I 2>/dev/null | awk '{print $1}')
                ask ip "Öffentliche IP-Adresse dieses Servers" "${ip:-127.0.0.1}"
                PUBLIC_URL="http://$ip:$PORT"
            fi
        fi
    fi

    if [ -n "$DOMAIN" ] && [[ "$PUBLIC_URL" == https://* ]]; then
        case "$https_mode" in
            caddy) USE_CADDY=1 ;;
            none) USE_CADDY=0 ;;
            *) if [ "$MODE" = update ] && [ -z "$https_mode" ]; then
                   USE_CADDY=0   # bei Updates HTTPS-Einrichtung nicht anfassen
               elif confirm "HTTPS für $DOMAIN automatisch einrichten (Caddy, kostenlose Let's-Encrypt-Zertifikate)?" j; then
                   USE_CADDY=1
               fi ;;
        esac
    fi
}

ask_optional_settings() {
    CLIENT_SECRET=${WCT_CLIENT_SECRET:-}
    if [ -z "$CLIENT_SECRET" ] && [ "$INTERACTIVE" = 1 ] && { [ "${HAVE[DISCORD_CLIENT_SECRET]:-empty}" != set ] || [ "$RECONFIGURE" = 1 ]; }; then
        info "Login für Transkripte und Dashboard: Client-Secret aus dem Developer Portal → OAuth2 → „Reset Secret“."
        ask_secret CLIENT_SECRET "Client-Secret (bleibt unsichtbar, Enter = später einrichten)"
    fi
    LOOKUP_URL=${WCT_LOOKUP_URL:-}
    LOOKUP_KEY=${WCT_LOOKUP_KEY:-}
    if [ -z "$LOOKUP_URL" ] && [ "$INTERACTIVE" = 1 ] && [ "${HAVE[USER_LOOKUP_API_BASE_URL]:-empty}" != set ] \
        && confirm "Wintercraft-API für /lookup einrichten?" n; then
        ask LOOKUP_URL "Adresse der API (z. B. https://api.example.de)" ""
        ask_secret LOOKUP_KEY "API-Key (bleibt unsichtbar)"
    fi
    HTTP_INTERACTIONS=${WCT_HTTP_INTERACTIONS:-}
    if [ -z "$HTTP_INTERACTIONS" ] && [ "$INTERACTIVE" = 1 ] && [ "$USE_CADDY" = 1 ] && [ "${HAVE[DISCORD_PUBLIC_KEY]:-empty}" != set ] \
        && confirm "HTTP-Interactions aktivieren? (optional; danach URL im Developer Portal eintragen, siehe INTERACTIONS.md)" n; then
        HTTP_INTERACTIONS=1
    fi
}

write_env() {
    local env_file="$INSTALL_DIR/.env" from=() stamp
    [ -n "$OLD_ENV" ] && from=(--from "$OLD_ENV")
    if [ -f "$env_file" ] && [ "$DRY_RUN" != 1 ]; then
        stamp=$(date +%Y%m%d-%H%M%S)
        cp -p "$env_file" "$env_file.bak-$stamp"
        chmod 600 "$env_file.bak-$stamp"
    fi
    (
        # Werte nur über Umgebungsvariablen übergeben – nie als Programmargument (sonst in "ps" sichtbar).
        [ -n "$NEW_TOKEN" ] && export WCT_ENV_DISCORD_TOKEN="$NEW_TOKEN"
        [ -n "${DISCORD[applicationId]:-}" ] && export WCT_ENV_DISCORD_CLIENT_ID="${DISCORD[applicationId]}"
        [ -n "$PUBLIC_URL" ] && export WCT_ENV_PUBLIC_URL="$PUBLIC_URL"
        [ -n "${CLIENT_SECRET:-}" ] && export WCT_ENV_DISCORD_CLIENT_SECRET="$CLIENT_SECRET"
        [ -n "${LOOKUP_URL:-}" ] && export WCT_ENV_USER_LOOKUP_API_BASE_URL="$LOOKUP_URL"
        [ -n "${LOOKUP_KEY:-}" ] && export WCT_ENV_USER_LOOKUP_API_KEY="$LOOKUP_KEY"
        if [ "${HTTP_INTERACTIONS:-}" = 1 ] && [ -n "${DISCORD[verifyKey]:-}" ]; then export WCT_ENV_DISCORD_PUBLIC_KEY="${DISCORD[verifyKey]}"; fi
        if [ "$USE_CADDY" = 1 ]; then
            export WCT_ENV_WEB_HOST=127.0.0.1 WCT_ENV_WEB_TRUST_PROXY_HOPS=1
        elif [ "$MODE" = install ] && [ -z "$DOMAIN" ]; then
            export WCT_ENV_WEB_HOST='' WCT_ENV_WEB_TRUST_PROXY_HOPS=0
        fi
        export WCT_ENV_NODE_ENV=production
        helper write-env "$env_file" --template "$INSTALL_DIR/.env.example" "${from[@]}" "${DRY[@]}"
    )
}

configure_env() {
    load_env_status
    ensure_token
    choose_public_url
    if [ "$MODE" = install ]; then ask_optional_settings; fi
    write_env
}

# --- Schritt: HTTPS ------------------------------------------------------------
port_owner() { # Prozessname, der auf dem Port lauscht (leer = frei oder nicht feststellbar)
    command -v ss >/dev/null 2>&1 || return 0
    { ss -ltnpH "( sport = :$1 )" 2>/dev/null || true; } | sed -n 's/.*users:(("\([^"]*\)".*/\1/p' | head -1
}

setup_https() {
    [ "$USE_CADDY" = 1 ] || { [ -n "$DOMAIN" ] || info "Ohne Domain: Transkript-Links laufen über $PUBLIC_URL (ohne HTTPS)."; return 0; }
    local owner80 owner443 caddyfile=/etc/caddy/Caddyfile block
    owner80=$(port_owner 80); owner443=$(port_owner 443)
    if { [ -n "$owner80" ] && [ "$owner80" != caddy ]; } || { [ -n "$owner443" ] && [ "$owner443" != caddy ]; }; then
        warn "Port 80/443 wird bereits von '${owner80:-$owner443}' genutzt – HTTPS bitte dort einrichten:"
        info "  Vorlage: $INSTALL_DIR/deploy/nginx/wintercraft-ticket.conf (Ziel: http://127.0.0.1:$PORT)"
        return 0
    fi
    if ! command -v caddy >/dev/null 2>&1; then
        [ "$PKG" = apt ] || { warn "Caddy bitte selbst installieren: https://caddyserver.com/docs/install"; return 0; }
        info "Installiere Caddy (offizielles Paketarchiv) …"
        run env DEBIAN_FRONTEND=noninteractive apt-get install -y -qq debian-keyring debian-archive-keyring apt-transport-https gnupg
        run_sh "curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' | gpg --dearmor --yes -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg"
        run_sh "curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' > /etc/apt/sources.list.d/caddy-stable.list"
        run apt-get update -qq
        run env DEBIAN_FRONTEND=noninteractive apt-get install -y -qq caddy
    fi
    block=$(printf '%s\n' \
        "# wintercraft-ticket (eingerichtet von install.sh)" \
        "$DOMAIN {" \
        "	encode gzip" \
        "	@internal path /metrics /status" \
        "	respond @internal 404" \
        "	reverse_proxy 127.0.0.1:$PORT {" \
        "		header_up X-Forwarded-Proto {scheme}" \
        "	}" \
        "}")
    if [ "$DRY_RUN" = 1 ]; then
        info "[Probelauf] $caddyfile: Eintrag für $DOMAIN → 127.0.0.1:$PORT"
    elif [ -f "$caddyfile" ] && grep -qE "^${DOMAIN//./\\.}[[:space:]]*\{" "$caddyfile"; then
        ok "Caddy ist für $DOMAIN bereits eingerichtet"
    else
        [ -f "$caddyfile" ] && cp -p "$caddyfile" "$caddyfile.bak-$(date +%Y%m%d-%H%M%S)"
        if [ ! -f "$caddyfile" ] || grep -q '^:80' "$caddyfile"; then
            printf '%s\n' "$block" > "$caddyfile"       # Standard-Datei der Paketinstallation ersetzen
        else
            printf '\n%s\n' "$block" >> "$caddyfile"     # eigene Konfiguration behalten, Eintrag ergänzen
        fi
        if ! caddy validate --adapter caddyfile --config "$caddyfile" >/dev/null 2>&1; then
            warn "Caddy-Konfiguration ungültig – vorherige Datei bleibt erhalten (Sicherung: $caddyfile.bak-*)."
            return 0
        fi
    fi
    if [ "$USE_SERVICE" = 1 ]; then
        run systemctl enable --quiet --now caddy
        run systemctl reload caddy
    fi
    if command -v ufw >/dev/null 2>&1 && ufw status 2>/dev/null | grep -q 'Status: active'; then
        confirm "Firewall (ufw) für HTTP/HTTPS (Ports 80, 443) öffnen?" j && run ufw allow 80,443/tcp
    fi
    if getent hosts "$DOMAIN" >/dev/null 2>&1; then
        ok "HTTPS über Caddy: https://$DOMAIN (zeigt auf $(getent hosts "$DOMAIN" | awk '{print $1}' | head -1); Zertifikat wird automatisch geholt)"
    else
        warn "$DOMAIN ist im DNS (noch) nicht eingetragen – Caddy holt das Zertifikat, sobald die Domain auf diesen Server zeigt."
    fi
}

# --- Schritt: Dienst -----------------------------------------------------------
find_old_bots() { # PID<TAB>Ordner<TAB>systemd-Unit – andere laufende Kopien dieses Bots
    local d pid exe cwd own unit
    own=$(systemctl show -p MainPID --value "$SERVICE_NAME" 2>/dev/null || echo 0)
    for d in /proc/[0-9]*; do
        pid=${d#/proc/}
        [ "$pid" = "$own" ] && continue
        exe=$(readlink "$d/exe" 2>/dev/null) || continue
        case "$exe" in */node|*/nodejs|*/node\ *|*/nodejs\ *) ;; *) continue ;; esac
        cwd=$(readlink "$d/cwd" 2>/dev/null) || continue
        grep -qs '"name": *"wintercraft-ticket' "$cwd/package.json" || continue
        grep -qs "/$SERVICE_NAME.service" "$d/cgroup" && continue
        unit=$(sed -n 's#.*/\([^/]*\.service\)$#\1#p' "$d/cgroup" 2>/dev/null | head -1)
        printf '%s\t%s\t%s\n' "$pid" "$cwd" "$unit"
    done
}

stop_old_bots() {
    local rows=() row pid cwd unit owner pm_id pm2_used=0
    mapfile -t rows < <(find_old_bots)
    [ ${#rows[@]} -eq 0 ] && return 0
    warn "Auf diesem Server läuft noch ein anderer Wintercraft-Bot:"
    for row in "${rows[@]}"; do
        IFS=$'\t' read -r pid cwd unit <<< "$row"
        info "  PID $pid in $cwd${unit:+ (Dienst $unit)}"
    done
    warn "Zwei Bots mit demselben Token führen jede Aktion doppelt aus und verursachen Rate-Limits."
    if [ "${WCT_STOP_OLD:-0}" != 1 ] && ! confirm "Alten Bot jetzt beenden (und nach einem Neustart nicht wieder starten)?" j; then
        warn "Der alte Bot läuft weiter – bitte selbst beenden, bevor der neue startet."
        return 0
    fi
    for row in "${rows[@]}"; do
        IFS=$'\t' read -r pid cwd unit <<< "$row"
        owner=$(stat -c %U "/proc/$pid" 2>/dev/null || echo root)
        pm_id=$(tr '\0' '\n' < "/proc/$pid/environ" 2>/dev/null | sed -n 's/^pm_id=//p' | head -1)
        if [ -n "$pm_id" ] && command -v pm2 >/dev/null 2>&1; then
            run runuser -u "$owner" -- pm2 delete "$pm_id" >/dev/null && pm2_used=1
            [ "$pm2_used" = 1 ] && run runuser -u "$owner" -- pm2 save --force >/dev/null
            ok "PM2-Prozess $pm_id ($owner) entfernt"
        elif [ -n "$unit" ] && [[ "$unit" != pm2-* ]] && [[ "$unit" != user@* ]]; then
            run systemctl disable --now "$unit" >/dev/null 2>&1 || run systemctl stop "$unit"
            ok "Dienst $unit gestoppt und deaktiviert"
        else
            run kill -TERM "$pid" 2>/dev/null || true
            ok "Prozess $pid beendet"
        fi
    done
    [ "$DRY_RUN" = 1 ] || sleep 3
}

write_unit() {
    local unit_file="/etc/systemd/system/$SERVICE_NAME.service" node_bin tmp
    node_bin=$(command -v node)
    tmp=$(mktemp)
    sed -e "s#/opt/wintercraft-ticket#$INSTALL_DIR#g" \
        -e "s#^User=.*#User=$SERVICE_USER#" -e "s#^Group=.*#Group=$SERVICE_USER#" \
        -e "s#^ExecStart=/usr/bin/node #ExecStart=$node_bin #" \
        "$INSTALL_DIR/deploy/systemd/wintercraft-ticket.service" > "$tmp"
    if [ -f "$unit_file" ] && cmp -s "$tmp" "$unit_file"; then
        rm -f "$tmp"
        return 0
    fi
    if [ "$DRY_RUN" = 1 ]; then
        info "[Probelauf] $unit_file schreiben (Autostart, Neustart bei Absturz, Härtung)"
        rm -f "$tmp"
        return 0
    fi
    install -m 0644 "$tmp" "$unit_file"
    rm -f "$tmp"
    systemctl daemon-reload
    ok "Autostart eingerichtet: $unit_file"
}

wait_ready() {
    local i=0
    info "Warte, bis der Bot mit Discord verbunden ist …"
    while [ $i -lt 45 ]; do
        if curl -fsS -o /dev/null "http://127.0.0.1:$PORT/readyz" 2>/dev/null; then
            ok "Bot läuft und ist mit Discord verbunden"
            return 0
        fi
        systemctl is-active --quiet "$SERVICE_NAME" || [ $i -lt 3 ] || break
        sleep 2
        i=$((i + 1))
    done
    warn "Der Bot ist (noch) nicht bereit. Letzte Log-Einträge:"
    journalctl -u "$SERVICE_NAME" -n 30 --no-pager 2>/dev/null || true
    if [ -n "$PREVIOUS_COMMIT" ]; then
        info "Zurück zur vorherigen Version: sudo git -C $INSTALL_DIR checkout ${PREVIOUS_COMMIT:0:7} && sudo bash $INSTALL_DIR/install.sh --update"
    fi
    return 1
}

setup_service() {
    if [ "$USE_SERVICE" != 1 ]; then
        warn "Kein Autostart eingerichtet. Starten mit:  cd $INSTALL_DIR && sudo -u $SERVICE_USER node main.js"
        return 0
    fi
    stop_old_bots
    write_unit
    run systemctl enable --quiet "$SERVICE_NAME"
    run systemctl restart "$SERVICE_NAME"
    [ "$DRY_RUN" = 1 ] && return 0
    wait_ready || STARTED_WITH_PROBLEMS=1
}

# --- Abschluss -----------------------------------------------------------------
summary() {
    local app=${DISCORD[applicationId]:-} redirect="$PUBLIC_URL/auth/callback"
    step "Fertig"
    [ "$DRY_RUN" = 1 ] && { info "Probelauf beendet – es wurde nichts verändert."; return; }
    info "Bot:             ${DISCORD[bot]:-?}"
    info "Ordner:          $INSTALL_DIR  (Daten: $INSTALL_DIR/data, Einstellungen: $INSTALL_DIR/.env)"
    info "Web/Transkripte: $PUBLIC_URL"
    if [ -n "$app" ]; then
        info ""
        info "${B}Noch im Discord Developer Portal erledigen${N} (https://discord.com/developers/applications/$app):"
        if [[ " ${DISCORD[redirectUris]:-} " != *" $redirect "* ]]; then
            info "  · OAuth2 → Redirects → hinzufügen: $redirect   (für den Login zu Transkripten)"
        else
            info "  · OAuth2-Redirect ist bereits eingetragen ✔"
        fi
        if grep -qE '^DISCORD_PUBLIC_KEY=.+' "$INSTALL_DIR/.env" 2>/dev/null; then
            info "  · General Information → Interactions Endpoint URL: $PUBLIC_URL/interactions"
        fi
        info "  · Bot noch nicht auf deinem Server? Einladen: $(helper invite-url "$app")"
    fi
    info ""
    info "Nützliche Befehle:"
    if [ "$USE_SERVICE" = 1 ]; then
        info "  Status:        systemctl status $SERVICE_NAME"
        info "  Live-Logs:     journalctl -u $SERVICE_NAME -f"
        info "  Neustart:      systemctl restart $SERVICE_NAME"
    fi
    info "  Aktualisieren: sudo bash $INSTALL_DIR/install.sh --update"
    info "  Backup:        cd $INSTALL_DIR && sudo -u $SERVICE_USER npm run db:backup"
    [ "${STARTED_WITH_PROBLEMS:-0}" = 1 ] && warn "Der Start hatte Probleme – siehe Log-Einträge oben."
    return 0
}

main() {
    parse_args "$@"
    printf '%s%sWintercraft Ticket-Bot – %s%s\n' "$B" "$C" "$([ "$MODE" = update ] && echo Aktualisierung || echo Installation)" "$N"
    [ "$DRY_RUN" = 1 ] && warn "Probelauf: Es wird nichts verändert."
    detect_platform
    resolve_install_dir

    if [ "$MODE" = install ] && [ -f "$INSTALL_DIR/.env" ] && [ "$RECONFIGURE" != 1 ] && [ "$INTERACTIVE" = 1 ]; then
        info "Bestehende Installation gefunden: $INSTALL_DIR"
        if confirm "Nur aktualisieren? (Nein = Einstellungen neu abfragen)" j; then MODE=update; else RECONFIGURE=1; fi
    fi

    step "1/7 Systempakete"
    ensure_packages
    step "2/7 Programmcode"
    if [ "$MODE" = update ]; then backup_db pre-update; fi
    ensure_code
    step "3/7 Abhängigkeiten"
    install_deps
    ensure_user
    step "4/7 Alte Daten"
    import_old_data
    step "5/7 Einstellungen"
    configure_env
    fix_permissions
    step "6/7 HTTPS"
    setup_https
    step "7/7 Autostart und Start"
    setup_service
    summary
}

main "$@"
