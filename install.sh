#!/usr/bin/env bash
# Deutsche Anführungszeichen („…“) in Meldungen sind beabsichtigt:
# shellcheck disable=SC1111
# =============================================================================
# Wintercraft Ticket-Bot – automatische Installation und Aktualisierung
#
# Installation (Linux-Server mit systemd, z. B. Ubuntu/Debian) – siehe DEPLOYMENT.md:
#   sudo bash install.sh
# Das Repository ist privat: Der Installer richtet dafür einen Deploy-Key ein
# (SSH-Schlüssel nur für dieses Repository, nur Lesezugriff).
#
# Aktualisieren:   sudo bash /opt/wintercraft-ticket/install.sh --update
# Hilfe:           bash install.sh --help
#
# Fragt nur das Nötigste ab (Bot-Token, optional Domain, Client-Secret und alte
# Daten). Alles andere richtet das Script selbst ein: Node.js, Programmcode,
# Abhängigkeiten, Dienstbenutzer, .env mit zufälligen Secrets, HTTPS (Cloudflare
# Tunnel oder Caddy), Autostart (systemd) und Übernahme der alten Datenbank.
# Tokens und Secrets werden nie angezeigt oder in Logs geschrieben.
# =============================================================================
set -Eeuo pipefail
export GIT_TERMINAL_PROMPT=0   # git soll nie interaktiv nach Zugangsdaten fragen

REPO_SLUG="PwiePixel/wintercraft-ticket"
REPO_URL="${WCT_REPO:-}"        # leer = automatisch: HTTPS (öffentlich) oder SSH mit Deploy-Key (privat)
REPO_HTTPS="${WCT_REPO_HTTPS:-https://github.com/$REPO_SLUG.git}"
REPO_SSH="${WCT_REPO_SSH:-git@github.com:$REPO_SLUG.git}"
DEPLOY_KEY="${WCT_DEPLOY_KEY:-/root/.ssh/wintercraft_deploy}"
KNOWN_HOSTS="${WCT_KNOWN_HOSTS:-/root/.ssh/wintercraft_known_hosts}"
SSH_HOSTKEY_OPT="-o StrictHostKeyChecking=yes"
GITHUB_META_URL="${WCT_GITHUB_META:-https://api.github.com/meta}"
CF_ETC="${WCT_CF_ETC:-/etc/cloudflared}"
CF_CERT="${WCT_CF_CERT:-/root/.cloudflared/cert.pem}"
TUNNEL_UNIT="wintercraft-tunnel"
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
HTTPS_MODE="none"       # none | caddy | tunnel
TUNNEL_NAME=""
TUNNEL_CHANGED=0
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
  WCT_TOKEN, WCT_DOMAIN, WCT_PUBLIC_URL, WCT_HTTPS=cloudflare|caddy|none, WCT_CLIENT_SECRET,
  WCT_LOOKUP_URL, WCT_LOOKUP_KEY, WCT_HTTP_INTERACTIONS=1, WCT_IMPORT, WCT_IMPORT_OVERWRITE=1,
  WCT_STOP_OLD=1, WCT_CF_OVERWRITE_DNS=1, WCT_TUNNEL_NAME, WCT_DIR, WCT_BRANCH, WCT_REPO
  (Cloudflare Tunnel ohne Rückfragen: die einmalige Anmeldung /root/.cloudflared/cert.pem muss vorhanden sein)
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

# --- Zugriff auf das (private) Repository -------------------------------------
git_ssh_command() {
    printf 'ssh -i %s -o IdentitiesOnly=yes -o ConnectTimeout=15 -o UserKnownHostsFile=%s %s' "$DEPLOY_KEY" "$KNOWN_HOSTS" "$SSH_HOSTKEY_OPT"
}

ensure_ssh_client() {
    command -v ssh >/dev/null 2>&1 && command -v ssh-keygen >/dev/null 2>&1 && return 0
    [ "$PKG" = apt ] || die "Bitte zuerst den SSH-Client installieren (Paket openssh-client)."
    run apt-get update -qq
    run env DEBIAN_FRONTEND=noninteractive apt-get install -y -qq openssh-client
}

# GitHubs Server-Schlüssel aus der offiziellen API (über HTTPS geprüft) – schützt vor gefälschten Servern.
ensure_known_hosts() {
    if [ -s "$KNOWN_HOSTS" ]; then SSH_HOSTKEY_OPT="-o StrictHostKeyChecking=yes"; return 0; fi
    local keys
    keys=$(curl -fsSL --max-time 20 "$GITHUB_META_URL" 2>/dev/null | node -e '
        let raw = ""; process.stdin.on("data", d => { raw += d; }).on("end", () => {
            try { for (const key of JSON.parse(raw).ssh_keys || []) console.log("github.com " + key); } catch { /* leer = Fallback */ }
        });' 2>/dev/null || true)
    if [ -n "$keys" ]; then
        if [ "$DRY_RUN" != 1 ]; then
            install -d -m 0700 "$(dirname "$KNOWN_HOSTS")"
            printf '%s\n' "$keys" > "$KNOWN_HOSTS"
            chmod 644 "$KNOWN_HOSTS"
        fi
        SSH_HOSTKEY_OPT="-o StrictHostKeyChecking=yes"
    else
        warn "GitHub-Serverschlüssel konnten nicht abgerufen werden – er wird beim ersten Verbinden gespeichert."
        SSH_HOSTKEY_OPT="-o StrictHostKeyChecking=accept-new"
    fi
}

show_deploy_key_help() {
    info ""
    info "${B}Das Repository ist privat. Dieser Server braucht einmalig einen Lese-Schlüssel (Deploy-Key):${N}"
    info "  1. Öffnen:  https://github.com/$REPO_SLUG/settings/keys/new"
    info "  2. Title:   $(hostname -s 2>/dev/null || echo server)"
    info "     Key:     die folgende Zeile komplett kopieren und einfügen"
    info "  3. „Allow write access“ NICHT anhaken → „Add key“"
    info ""
    printf '%s\n\n' "$(cat "$DEPLOY_KEY.pub")"
}

# Legt fest, wie der Code geholt wird: öffentlich per HTTPS, sonst SSH mit Deploy-Key.
ensure_repo_access() {
    if [ -n "$REPO_URL" ]; then return 0; fi
    if git ls-remote --heads "$REPO_HTTPS" >/dev/null 2>&1; then
        REPO_URL=$REPO_HTTPS
        return 0
    fi
    REPO_URL=$REPO_SSH
    ensure_ssh_client
    ensure_known_hosts
    if [ ! -f "$DEPLOY_KEY" ]; then
        run install -d -m 0700 "$(dirname "$DEPLOY_KEY")"
        run ssh-keygen -q -t ed25519 -N "" -C "wintercraft-ticket@$(hostname -s 2>/dev/null || echo server)" -f "$DEPLOY_KEY"
    fi
    if [ "$DRY_RUN" = 1 ]; then
        info "[Probelauf] Zugriff über Deploy-Key $DEPLOY_KEY auf $REPO_SSH"
        return 0
    fi
    export GIT_SSH_COMMAND
    GIT_SSH_COMMAND=$(git_ssh_command)
    local tries=0
    until git ls-remote --heads "$REPO_SSH" >/dev/null 2>&1; do
        show_deploy_key_help
        [ "$INTERACTIVE" = 1 ] || die "Kein Zugriff auf das private Repository – Deploy-Key wie oben beschrieben eintragen und erneut starten."
        [ "$tries" -gt 0 ] && warn "Noch kein Zugriff – ist der Schlüssel gespeichert (ohne Schreibrecht ist richtig)?"
        tries=$((tries + 1))
        [ "$tries" -le 10 ] || die "Kein Zugriff auf das Repository."
        pause "Schlüssel eingetragen? Dann Enter drücken … "
    done
    ok "Zugriff auf das private Repository eingerichtet (Deploy-Key, nur Lesen)"
}

# Bestehende Kopie: Deploy-Key für Updates hinterlegen (z. B. nach manuellem "git clone").
configure_checkout_access() {
    local origin
    origin=$(git_in remote get-url origin 2>/dev/null || true)
    case "$origin" in
        git@github.com:*|ssh://git@github.com/*)
            if [ -f "$DEPLOY_KEY" ] && [ -z "$(git_in config --get core.sshCommand 2>/dev/null || true)" ]; then
                ensure_known_hosts
                run git_in config core.sshCommand "$(git_ssh_command)"
            fi ;;
    esac
}

clone_fresh() {
    ensure_repo_access
    info "Lade den Programmcode (Branch $BRANCH) …"
    run install -d -m 0755 "$(dirname "$INSTALL_DIR")"
    if ! run git clone --quiet --branch "$BRANCH" "$REPO_URL" "$INSTALL_DIR"; then
        die "Herunterladen fehlgeschlagen. Gibt es den Branch '$BRANCH'?"
    fi
    [ "$DRY_RUN" = 1 ] && die "Probelauf beendet: Für die weiteren Schritte wird der Programmcode benötigt."
    if [ "$REPO_URL" = "$REPO_SSH" ]; then git_in config core.sshCommand "$(git_ssh_command)"; fi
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
    configure_checkout_access
    if ! run git_in fetch --quiet origin "$BRANCH"; then
        # HTTPS ohne Anmeldung reicht bei einem privaten Repository nicht → auf Deploy-Key umstellen.
        if [[ "$(git_in remote get-url origin 2>/dev/null)" == https://github.com/* ]]; then
            warn "Kein Zugriff ohne Anmeldung – das Repository ist privat. Richte den Deploy-Key ein."
            REPO_URL=""
            ensure_repo_access
            run git_in remote set-url origin "$REPO_URL"
            if [ "$REPO_URL" = "$REPO_SSH" ]; then run git_in config core.sshCommand "$(git_ssh_command)"; fi
            run git_in fetch --quiet origin "$BRANCH" || die "Aktualisierung konnte nicht geladen werden."
        else
            die "Aktualisierung konnte nicht geladen werden (Netzwerk? Deploy-Key? Branch '$BRANCH'?)."
        fi
    fi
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
            configure_checkout_access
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
        die "Der Stand im Branch '$BRANCH' enthält den Installer noch nicht. Erst den Pull Request mergen oder --branch <name> angeben."
}

# --- Schritt: Abhängigkeiten und Benutzer -----------------------------------
install_deps() {
    if [ "${WCT_SKIP_NPM:-0}" = 1 ]; then warn "Abhängigkeiten übersprungen (WCT_SKIP_NPM=1)"; return 0; fi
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
    local current current_domain ip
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
            info "(mit Cloudflare Tunnel setzt der Installer den DNS-Eintrag selbst – Enter = ohne Domain, Zugriff über die IP-Adresse)"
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

    choose_https_mode
}

detect_existing_https() { # bisherige HTTPS-Einrichtung (für Updates)
    if [ -f "/etc/systemd/system/$TUNNEL_UNIT.service" ] || [ -f "$CF_ETC/$SERVICE_NAME.yml" ]; then
        printf 'tunnel'
    elif [ -n "$DOMAIN" ] && [ -f /etc/caddy/Caddyfile ] && grep -qE "^${DOMAIN//./\\.}[[:space:]]*\{" /etc/caddy/Caddyfile; then
        printf 'caddy'
    else
        printf 'none'
    fi
}

choose_https_mode() {
    local choice default=1 existing
    case "${WCT_HTTPS:-}" in
        cloudflare|tunnel) HTTPS_MODE=tunnel; return ;;
        caddy) HTTPS_MODE=caddy; return ;;
        none) HTTPS_MODE=none; return ;;
    esac
    if [ -z "$DOMAIN" ] || [[ "$PUBLIC_URL" != https://* ]]; then HTTPS_MODE=none; return; fi
    existing=$(detect_existing_https)
    if [ "$MODE" = update ] || [ "$INTERACTIVE" != 1 ]; then HTTPS_MODE=$existing; return; fi
    case "$existing" in caddy) default=2 ;; esac
    info "Wie soll https://$DOMAIN erreichbar werden?"
    info "  1) Cloudflare Tunnel – Domain liegt bei Cloudflare, keine offenen Ports nötig (empfohlen)"
    info "  2) Caddy – eigenes Let's-Encrypt-Zertifikat; Domain zeigt auf diesen Server, Ports 80/443 offen"
    info "  3) selbst einrichten bzw. später"
    ask choice "Auswahl" "$default"
    case "$choice" in
        1) HTTPS_MODE=tunnel ;;
        2) HTTPS_MODE=caddy ;;
        *) HTTPS_MODE=none ;;
    esac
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
    if [ -z "$HTTP_INTERACTIONS" ] && [ "$INTERACTIVE" = 1 ] && [ "$HTTPS_MODE" != none ] && [ "${HAVE[DISCORD_PUBLIC_KEY]:-empty}" != set ] \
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
        if [ "$HTTPS_MODE" = caddy ] || [ "$HTTPS_MODE" = tunnel ]; then
            # Nur über Caddy bzw. den Tunnel erreichbar – kein offener Port nötig.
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
    case "$HTTPS_MODE" in
        tunnel) setup_tunnel ;;
        caddy) setup_caddy ;;
        *)
            if [ -z "$DOMAIN" ]; then
                info "Ohne Domain: Transkript-Links laufen über $PUBLIC_URL (ohne HTTPS)."
            else
                info "HTTPS wird nicht automatisch eingerichtet – Ziel für deinen Proxy: http://127.0.0.1:$PORT (Vorlagen in $INSTALL_DIR/deploy)."
            fi ;;
    esac
}

setup_caddy() {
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

# --- Cloudflare Tunnel ----------------------------------------------------------
cf() { TUNNEL_ORIGIN_CERT="$CF_CERT" cloudflared "$@"; }

tunnel_name() { # wintercraft-ticket-<rechnername>
    local host
    host=$(hostname -s 2>/dev/null | tr '[:upper:]' '[:lower:]' | tr -c 'a-z0-9\n-' '-' | sed 's/^-*//; s/-*$//')
    printf 'wintercraft-ticket-%s' "${host:-server}"
}

ensure_cloudflared() {
    command -v cloudflared >/dev/null 2>&1 && return 0
    [ "$PKG" = apt ] || die "cloudflared bitte selbst installieren: https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/"
    info "Installiere cloudflared (offizielles Cloudflare-Paketarchiv) …"
    run install -d -m 0755 /usr/share/keyrings
    run_sh "curl -fsSL https://pkg.cloudflare.com/cloudflare-main.gpg -o /usr/share/keyrings/cloudflare-main.gpg"
    run_sh "echo 'deb [signed-by=/usr/share/keyrings/cloudflare-main.gpg] https://pkg.cloudflare.com/cloudflared any main' > /etc/apt/sources.list.d/cloudflared.list"
    if ! { run apt-get update -qq && run env DEBIAN_FRONTEND=noninteractive apt-get install -y -qq cloudflared; }; then
        # Fallback: offizielles Paket aus den GitHub-Releases von Cloudflare
        warn "Paketarchiv nicht nutzbar – lade das offizielle cloudflared-Paket von GitHub …"
        run rm -f /etc/apt/sources.list.d/cloudflared.list
        local arch tmp
        arch=$(dpkg --print-architecture)
        tmp=$(mktemp -d)
        run curl -fsSL -o "$tmp/cloudflared.deb" "https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-$arch.deb"
        run dpkg -i "$tmp/cloudflared.deb"
        rm -rf "$tmp"
    fi
    [ "$DRY_RUN" = 1 ] || command -v cloudflared >/dev/null 2>&1 || die "cloudflared konnte nicht installiert werden."
}

ensure_cloudflare_login() {
    [ -s "$CF_CERT" ] && return 0
    if [ "$DRY_RUN" = 1 ]; then info "[Probelauf] cloudflared tunnel login (Domain im Browser bestätigen)"; return 0; fi
    [ "$INTERACTIVE" = 1 ] || die "Für den Cloudflare Tunnel fehlt die Anmeldung bei Cloudflare ($CF_CERT) – einmal interaktiv ausführen."
    info ""
    info "${B}Einmalige Anmeldung bei Cloudflare:${N}"
    info "  1. Den Link, der gleich erscheint, im Browser öffnen (auch am PC oder Handy)"
    info "  2. Bei Cloudflare anmelden und die Domain wählen, zu der $DOMAIN gehört → „Authorize“"
    info "  Danach geht es hier automatisch weiter."
    install -d -m 0700 "$(dirname "$CF_CERT")"
    HOME="$(dirname "$(dirname "$CF_CERT")")" cloudflared tunnel login || die "Cloudflare-Anmeldung fehlgeschlagen oder abgebrochen."
    [ -s "$CF_CERT" ] || die "Keine Cloudflare-Anmeldung gefunden ($CF_CERT)."
    chmod 600 "$CF_CERT"
    ok "Bei Cloudflare angemeldet"
}

write_tunnel_config() { # <datei> <tunnel-id> <zugangsdaten>
    local tmp
    tmp=$(mktemp)
    cat > "$tmp" <<CONFIG
# Cloudflare Tunnel für den Wintercraft Ticket-Bot (eingerichtet von install.sh)
tunnel: $2
credentials-file: $3
ingress:
  # Interne Endpunkte nicht über den Tunnel ausliefern
  - hostname: $DOMAIN
    path: "^/(metrics|status)(/.*)?\$"
    service: http_status:404
  - hostname: $DOMAIN
    service: http://127.0.0.1:$PORT
  - service: http_status:404
CONFIG
    if [ -f "$1" ] && cmp -s "$tmp" "$1"; then
        rm -f "$tmp"
        return 0
    fi
    install -m 0644 "$tmp" "$1"
    rm -f "$tmp"
    TUNNEL_CHANGED=1
}

route_tunnel_dns() {
    local out rc=0
    out=$(cf tunnel route dns "$TUNNEL_NAME" "$DOMAIN" 2>&1) || rc=$?
    if [ "$rc" -eq 0 ]; then
        ok "DNS: $DOMAIN → Tunnel $TUNNEL_NAME"
        return 0
    fi
    if printf '%s' "$out" | grep -qi 'already exists'; then
        warn "Für $DOMAIN gibt es schon einen DNS-Eintrag (z. B. eine IP-Adresse oder einen anderen Tunnel)."
        # Ohne Rückfragen nur mit ausdrücklicher Erlaubnis – ein bestehender Eintrag wird ersetzt.
        if [ "${WCT_CF_OVERWRITE_DNS:-0}" = 1 ] || { [ "$INTERACTIVE" = 1 ] && confirm "DNS-Eintrag für $DOMAIN auf den neuen Tunnel umstellen?" j; }; then
            out=$(cf tunnel route dns --overwrite-dns "$TUNNEL_NAME" "$DOMAIN" 2>&1) || die "DNS-Eintrag konnte nicht umgestellt werden: $out"
            ok "DNS: $DOMAIN → Tunnel $TUNNEL_NAME (bisherigen Eintrag ersetzt)"
        else
            warn "DNS nicht geändert – $DOMAIN zeigt noch nicht auf den Tunnel (ohne Rückfragen: WCT_CF_OVERWRITE_DNS=1)."
        fi
        return 0
    fi
    die "DNS-Eintrag für $DOMAIN konnte nicht gesetzt werden – gehört die Domain zum angemeldeten Cloudflare-Konto? ($out)"
}

write_tunnel_unit() { # <config>
    local unit="/etc/systemd/system/$TUNNEL_UNIT.service" bin tmp
    if [ "$USE_SERVICE" != 1 ]; then
        warn "Kein systemd – Tunnel manuell starten: cloudflared --no-autoupdate --config $1 tunnel run"
        return 0
    fi
    bin=$(command -v cloudflared)
    tmp=$(mktemp)
    cat > "$tmp" <<UNIT
# Cloudflare Tunnel für den Wintercraft Ticket-Bot (eingerichtet von install.sh)
[Unit]
Description=Cloudflare Tunnel für den Wintercraft Ticket-Bot
After=network-online.target
Wants=network-online.target

[Service]
Type=notify
TimeoutStartSec=0
ExecStart=$bin --no-autoupdate --config $1 tunnel run
Restart=on-failure
RestartSec=5s

[Install]
WantedBy=multi-user.target
UNIT
    if ! { [ -f "$unit" ] && cmp -s "$tmp" "$unit"; }; then
        install -m 0644 "$tmp" "$unit"
        systemctl daemon-reload
        TUNNEL_CHANGED=1
    fi
    rm -f "$tmp"
    systemctl enable --quiet "$TUNNEL_UNIT"
    if [ "$TUNNEL_CHANGED" = 1 ] || ! systemctl is-active --quiet "$TUNNEL_UNIT"; then systemctl restart "$TUNNEL_UNIT"; fi
    ok "Tunnel-Dienst läuft: $TUNNEL_UNIT (startet nach einem Server-Neustart automatisch)"
}

cleanup_old_tunnels() { # <tunnel-liste als JSON>
    local old=() name
    mapfile -t old < <(printf '%s' "$1" | helper old-tunnels "$TUNNEL_NAME")
    [ ${#old[@]} -gt 0 ] || return 0
    warn "Ältere, nicht verbundene Tunnel dieses Bots: ${old[*]}"
    confirm "Diese alten Tunnel bei Cloudflare löschen?" n || return 0
    for name in "${old[@]}"; do
        if cf tunnel delete "$name" >/dev/null 2>&1; then ok "Tunnel $name gelöscht"; else warn "Tunnel $name konnte nicht gelöscht werden"; fi
    done
}

setup_tunnel() {
    local config="$CF_ETC/$SERVICE_NAME.yml" creds="$CF_ETC/$SERVICE_NAME.json" list id
    TUNNEL_NAME=${WCT_TUNNEL_NAME:-$(tunnel_name)}
    TUNNEL_CHANGED=0
    ensure_cloudflared
    ensure_cloudflare_login
    if [ "$DRY_RUN" = 1 ]; then
        info "[Probelauf] Tunnel '$TUNNEL_NAME': $DOMAIN → http://127.0.0.1:$PORT, DNS-Eintrag, Dienst $TUNNEL_UNIT"
        return 0
    fi
    install -d -m 0755 "$CF_ETC"
    list=$(cf tunnel list -o json 2>/dev/null) || die "Tunnel-Liste konnte nicht abgerufen werden (Cloudflare-Anmeldung gültig?)."
    id=$(printf '%s' "$list" | helper tunnel-id "$TUNNEL_NAME")
    if [ -z "$id" ]; then
        if [ -f "$creds" ]; then mv -f "$creds" "$creds.alt-$(date +%Y%m%d-%H%M%S)"; fi
        cf tunnel create --credentials-file "$creds" "$TUNNEL_NAME" >/dev/null 2>&1 || die "Tunnel '$TUNNEL_NAME' konnte nicht angelegt werden."
        id=$(cf tunnel list -o json 2>/dev/null | helper tunnel-id "$TUNNEL_NAME")
        [ -n "$id" ] || die "Der neue Tunnel wurde nicht gefunden."
        TUNNEL_CHANGED=1
        ok "Cloudflare Tunnel angelegt: $TUNNEL_NAME"
    else
        if [ ! -s "$creds" ] || ! grep -q "$id" "$creds"; then
            cf tunnel token --cred-file "$creds" "$TUNNEL_NAME" >/dev/null 2>&1 || die "Zugangsdaten für Tunnel '$TUNNEL_NAME' konnten nicht geladen werden."
            TUNNEL_CHANGED=1
        fi
        ok "Cloudflare Tunnel vorhanden: $TUNNEL_NAME"
    fi
    chmod 600 "$creds"
    write_tunnel_config "$config" "$id" "$creds"
    cf tunnel --config "$config" ingress validate >/dev/null 2>&1 || die "Tunnel-Konfiguration ungültig: $config"
    route_tunnel_dns
    write_tunnel_unit "$config"
    cleanup_old_tunnels "$list"
}

check_public_url() { # nach dem Start: von außen erreichbar?
    [ "$HTTPS_MODE" = tunnel ] || [ "$HTTPS_MODE" = caddy ] || return 0
    [ "$DRY_RUN" = 1 ] && return 0
    local i
    for i in $(seq 1 15); do
        if curl -fsS -o /dev/null --max-time 5 "$PUBLIC_URL/healthz" 2>/dev/null; then
            ok "Von außen erreichbar: $PUBLIC_URL"
            return 0
        fi
        sleep 2
    done
    warn "$PUBLIC_URL ist (noch) nicht erreichbar – neue DNS-Einträge können ein paar Minuten brauchen."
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
    if wait_ready; then check_public_url; else STARTED_WITH_PROBLEMS=1; fi
}

# --- Abschluss -----------------------------------------------------------------
summary() {
    local app=${DISCORD[applicationId]:-} redirect="$PUBLIC_URL/auth/callback"
    step "Fertig"
    [ "$DRY_RUN" = 1 ] && { info "Probelauf beendet – es wurde nichts verändert."; return; }
    info "Bot:             ${DISCORD[bot]:-?}"
    info "Ordner:          $INSTALL_DIR  (Daten: $INSTALL_DIR/data, Einstellungen: $INSTALL_DIR/.env)"
    info "Web/Transkripte: $PUBLIC_URL"
    case "$HTTPS_MODE" in
        tunnel) info "HTTPS:           Cloudflare Tunnel '$TUNNEL_NAME' – keine offenen Ports nötig" ;;
        caddy) info "HTTPS:           Caddy mit Let's-Encrypt-Zertifikat" ;;
    esac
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
        if [ "$HTTPS_MODE" = tunnel ]; then info "  Tunnel-Logs:   journalctl -u $TUNNEL_UNIT -f"; fi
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
