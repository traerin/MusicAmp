#!/usr/bin/env bash
# =============================================================================
# MusicAmp — automatic install (new installation)
#
#   ./installer.sh            asks a few questions (slskd already running? site port, music library folder), writes the docker-compose.yml
#                             in this folder, starts MusicAmp (and slskd, unless you already have one), then shows the address and the installation code.
#   ./installer.sh --existing-slskd   use the slskd you already run: MusicAmp is installed alone
#   ./installer.sh --force    replaces an existing docker-compose.yml / slskd.yml (the old one is kept as a dated copy)
#
# Everything else (site account, Soulseek account, Plex / Jellyfin / Emby / Navidrome, Telegram…) is set up afterwards in the browser.
# Touches nothing outside this folder: a "main" docker-compose elsewhere (e.g. /opt/docker) is never read or changed.
# =============================================================================
set -euo pipefail

cd "$(dirname "$0")"
PROJECT_DIR="$(pwd)"

FORCE=0
OWN_SLSKD="" # 1: slskd already runs elsewhere, only MusicAmp is installed
for arg in "$@"; do
  case "$arg" in
    --force) FORCE=1 ;;
    --existing-slskd) OWN_SLSKD=1 ;;
    -h|--help) sed -n '2,13p' "$0"; exit 0 ;;
    *) echo "Unknown option: $arg (see ./installer.sh --help)"; exit 1 ;;
  esac
done

APP_CONTAINER="musicamp"
SLSKD_CONTAINER="musicamp-slskd"

say()  { printf '%s\n' "$*"; }
ok()   { printf '  ✓ %s\n' "$*"; }
die()  { printf '\n❌ %s\n' "$*" >&2; exit 1; }
ask()  { local prompt="$1" default="${2:-}" answer; if [ -n "$default" ]; then read -r -p "$prompt [$default]: " answer || true; else read -r -p "$prompt: " answer || true; fi; printf '%s' "${answer:-$default}"; }
random_hex() { head -c "$1" /dev/urandom | od -An -tx1 | tr -d ' \n'; }

# Port already in use on this server? (ss, otherwise netstat; without either we can't tell, so we assume it's free)
port_busy() {
  local p="$1"
  if command -v ss >/dev/null 2>&1 && ss -ltnH 2>/dev/null | awk '{print $4}' | grep -Eq "[:.]${p}$"; then return 0; fi
  if command -v netstat >/dev/null 2>&1 && netstat -ltn 2>/dev/null | awk '{print $4}' | grep -Eq "[:.]${p}$"; then return 0; fi
  # Last resort (no ss or netstat): does anything answer on this port?
  (exec 3<>"/dev/tcp/127.0.0.1/$p") 2>/dev/null && return 0
  return 1
}

say ""
say "🎵  MusicAmp — installation"
say "    Folder: $PROJECT_DIR"
say ""

# --- 1. Requirements -----------------------------------------------------------
command -v docker >/dev/null 2>&1 || die "Docker is not installed (https://docs.docker.com/engine/install/)."
docker compose version >/dev/null 2>&1 || die "\"docker compose\" not found: Docker Compose v2 is required (the \"docker compose\" plugin)."
docker info >/dev/null 2>&1 || die "Can't talk to Docker: run this script with sudo, or add your user to the \"docker\" group."
[ -f Dockerfile ] && [ -f package.json ] || die "Run this script from the MusicAmp project folder (no Dockerfile or package.json here)."
ok "Docker and Docker Compose available"

# --- 2. Already running slskd? -----------------------------------------------------
if [ -z "$OWN_SLSKD" ]; then
  FOUND="$(docker ps --format '{{.Names}} {{.Image}}' | awk '$2 ~ /slskd/ {print $1; exit}')"
  say ""
  if [ -n "$FOUND" ] && [ "$FOUND" != "$SLSKD_CONTAINER" ]; then
    say "  slskd is already running here (container \"$FOUND\")."
    ANSWER="$(ask "  Use it with MusicAmp? (y/n, n: install a second, separate one)" y)"
  else
    ANSWER="$(ask "Do you already have slskd running, here or on another machine? (y/n)" n)"
  fi
  case "$ANSWER" in o|O|oui|y|Y|yes) OWN_SLSKD=1 ;; *) OWN_SLSKD=0 ;; esac
fi

# --- 3. Never overwrite anything ---------------------------------------------------
EXISTING="$(docker ps -a --format '{{.Names}}')"
MINE=("$APP_CONTAINER"); FILES=(docker-compose.yml)
if [ "$OWN_SLSKD" != 1 ]; then MINE+=("$SLSKD_CONTAINER"); FILES+=(slskd/slskd.yml); fi
for c in "${MINE[@]}"; do
  if printf '%s\n' "$EXISTING" | grep -qx "$c"; then
    die "A container named \"$c\" already exists on this server: nothing was changed.
   If it comes from an earlier run of this script: docker rm -f $c   then run ./installer.sh --force"
  fi
done
# Install from before 2.0 ("music-app" containers): don't create a second one next to it (same port, two slskd)
for c in music-app music-app-slskd; do
  if printf '%s\n' "$EXISTING" | grep -qx "$c"; then
    die "An install from before 2.0 already exists on this server (container \"$c\"): nothing was changed.
   To update it, no need to run this script: in its folder, run docker compose up -d --build
   (it keeps its \"music-app\" names and works the same)."
  fi
done
STAMP="$(date +%Y%m%d-%H%M%S)"
for f in "${FILES[@]}"; do
  if [ -e "$f" ]; then
    if [ "$FORCE" = 1 ]; then
      cp -p "$f" "$f.bak-$STAMP"; ok "existing $f kept as a copy: $f.bak-$STAMP"
    else
      die "$f already exists in this folder: nothing was changed.
   If MusicAmp is already installed here, just run: docker compose up -d
   To start over and keep a copy of the old file: ./installer.sh --force"
    fi
  fi
done

ok "No existing file or container is affected"

# --- 4. Questions ---------------------------------------------------------------------
say ""
while :; do
  PORT="$(ask "Site port (address http://server:PORT)" 3000)"
  if ! [[ "$PORT" =~ ^[0-9]+$ ]] || [ "$PORT" -lt 1 ] || [ "$PORT" -gt 65535 ]; then say "  → a number between 1 and 65535."; continue; fi
  if port_busy "$PORT"; then say "  → port $PORT is already in use on this server, pick another one."; continue; fi
  break
done

while :; do
  MUSIC="$(ask "Your music library folder on this server (e.g. /NAS/Music)")"
  MUSIC="${MUSIC%/}"
  if [ -z "$MUSIC" ] || [ "${MUSIC#/}" = "$MUSIC" ]; then say "  → a full path is expected, starting with / (e.g. /NAS/Music)."; continue; fi
  case "$MUSIC" in *:*|*\"*|*\'*|*'$'*|*'`'*) say "  → this path contains an unsupported character (: \" ' \$ \`)."; continue ;; esac
  if [ ! -d "$MUSIC" ]; then
    CREATE="$(ask "  \"$MUSIC\" doesn't exist. Create it? (y/n)" n)"
    case "$CREATE" in o|O|oui|y|Y) mkdir -p "$MUSIC" || { say "  → could not create it."; continue; } ;; *) continue ;; esac
  fi
  [ -w "$MUSIC" ] || say "  ⚠️  \"$MUSIC\" is not writable by the current user: check permissions if imports fail."
  break
done

if [ "$OWN_SLSKD" = 1 ]; then
  while :; do
    DL="$(ask "The folder where your slskd saves its downloads, on this server (e.g. /NAS/downloads)")"
    DL="${DL%/}"
    if [ -z "$DL" ] || [ "${DL#/}" = "$DL" ]; then say "  → a full path is expected, starting with /: the folder on the server, not the one inside the slskd container."; continue; fi
    case "$DL" in *:*|*\"*|*\'*|*'$'*|*'`'*) say "  → this path contains an unsupported character (: \" ' \$ \`)."; continue ;; esac
    if [ ! -d "$DL" ]; then say "  → \"$DL\" doesn't exist on this server."; continue; fi
    if [ "$DL" = "$MUSIC" ]; then say "  → it can't be the same folder as your library."; continue; fi
    break
  done
  HOST_IP="$(hostname -I 2>/dev/null | awk '{print $1}')" || true
  SLSKD_ADDRESS="$(ask "Address of slskd, as you open it in a browser" "http://${HOST_IP:-192.168.x.x}:5030")"
  SLSKD_ADDRESS="${SLSKD_ADDRESS%/}"
  case "$SLSKD_ADDRESS" in
    *localhost*|*127.0.0.1*)
      SLSKD_ADDRESS="http://${HOST_IP:-172.17.0.1}:5030"
      say "  → seen from the MusicAmp container, \"localhost\" is the container itself: using $SLSKD_ADDRESS (you can change it in the wizard)." ;;
  esac
fi

# Soulseek port (incoming connections from other users): 50300, or the next free one
SLSK_PORT=50300
while port_busy "$SLSK_PORT" && [ "$SLSK_PORT" -lt 50320 ]; do SLSK_PORT=$((SLSK_PORT + 1)); done

# Time zone and folder owner (slskd runs as this user)
TZ_VALUE="$(cat /etc/timezone 2>/dev/null || timedatectl show -p Timezone --value 2>/dev/null || echo Europe/Paris)"
OWNER_UID="$(stat -c %u "$PROJECT_DIR")"
OWNER_GID="$(stat -c %g "$PROJECT_DIR")"

# --- 5. Files ---------------------------------------------------------------------------
say ""
if [ "$OWN_SLSKD" = 1 ]; then

mkdir -p data themes
cat > docker-compose.yml <<EOF
# Generated by installer.sh on $(date '+%Y-%m-%d at %H:%M'). MusicAmp alone: it uses the slskd you already run, which is not changed.
# To change the port or a folder: edit the lines marked ◀, then run "docker compose up -d".
name: musicamp

services:
  musicamp:
    build: .
    container_name: $APP_CONTAINER
    restart: unless-stopped
    cap_drop:                              # only the rights MusicAmp uses (SECURITY.md, section 14)
      - ALL
    cap_add:
      - DAC_OVERRIDE
      - FOWNER
    security_opt:
      - no-new-privileges:true
    ports:
      - "$PORT:3000"                       # ◀ site port
    environment:
      - PORT=3000
      - TZ=$TZ_VALUE
      - SLSKD_URL=$SLSKD_ADDRESS           # your slskd (its API key is asked in the setup wizard)
      - DOWNLOADS_DIR=/downloads
      - MUSIC_DIR=/music
      - BEETS_CONFIG=/app/data/beets-config.yaml
      - AUTH_REQUIRED=true                 # ◀ false: no login, only for a home network nobody else can reach
      - TRUST_PROXY=                       # ◀ 1 behind a reverse proxy (HTTPS), empty otherwise
    volumes:
      - ./data:/app/data
      - ./themes:/app/themes               # interface themes (Settings > Appearance)
      - "$DL:/downloads"                   # ◀ the folder where your slskd saves its downloads
      - "$MUSIC:/music"                    # ◀ library folder on the server
EOF
chown -R "$OWNER_UID:$OWNER_GID" data 2>/dev/null || true
ok "docker-compose.yml created (your slskd is not touched)"

else

mkdir -p data downloads slskd
API_KEY="$(random_hex 32)"
WEB_PASS="$(random_hex 12)"

cat > slskd/slskd.yml <<EOF
# Generated by installer.sh. The Soulseek account is added by the MusicAmp setup wizard.
web:
  authentication:
    username: slskd
    password: "$WEB_PASS"
    api_keys:
      musicamp:
        key: "$API_KEY"
        role: administrator
directories:
  downloads: "/downloads"
soulseek:
  listen_port: $SLSK_PORT
EOF
chmod 600 slskd/slskd.yml

mkdir -p themes # interface themes (the _exemple.css template is already there if it came with the project)
# Default theme (Nuit violette, colour #E6B6FF): shipped in themes/nuit-violette
[ -f themes/nuit-violette/theme.css ] || say "  ⚠️  Default theme missing (themes/nuit-violette/theme.css): the interface will use the Apple style. Copy the project's themes/ folder to get it."
cat > docker-compose.yml <<EOF
# Generated by installer.sh on $(date '+%Y-%m-%d at %H:%M'). Separate Docker project ("musicamp"): doesn't interfere with any other compose.
# To change the port or the library folder: edit the lines marked ◀, then run "docker compose up -d".
name: musicamp

services:
  musicamp:
    build: .
    container_name: $APP_CONTAINER
    restart: unless-stopped
    cap_drop:                              # only the rights MusicAmp uses (SECURITY.md, section 14)
      - ALL
    cap_add:
      - DAC_OVERRIDE
      - FOWNER
    security_opt:
      - no-new-privileges:true
    ports:
      - "$PORT:3000"                       # ◀ site port
    environment:
      - PORT=3000
      - TZ=$TZ_VALUE
      - MUSICAMP_MANAGED=1
      - MUSIC_HOST_PATH=$MUSIC             # ◀ (display only) library folder on the server
      - SLSKD_URL=http://slskd:5030
      - SLSKD_API_KEY=$API_KEY
      - SLSKD_CONFIG_FILE=/slskd/slskd.yml
      - SLSKD_LISTEN_PORT=$SLSK_PORT
      - DOWNLOADS_DIR=/downloads
      - MUSIC_DIR=/music
      - BEETS_CONFIG=/app/data/beets-config.yaml
      - AUTH_REQUIRED=true                 # ◀ false: no login, only for a home network nobody else can reach
      - TRUST_PROXY=                       # ◀ 1 behind a reverse proxy (HTTPS), empty otherwise
    volumes:
      - ./data:/app/data
      - ./slskd:/slskd
      - ./downloads:/downloads
      - ./themes:/app/themes               # interface themes (Settings > Appearance): added without rebuilding the image
      - "$MUSIC:/music"                    # ◀ library folder on the server
    depends_on:
      - slskd

  slskd:
    image: slskd/slskd:latest
    container_name: $SLSKD_CONTAINER
    restart: unless-stopped
    environment:
      - PUID=$OWNER_UID
      - PGID=$OWNER_GID
      - TZ=$TZ_VALUE
    ports:
      - "$SLSK_PORT:$SLSK_PORT"             # incoming Soulseek connections (open it on your router for better results)
    volumes:
      - ./slskd:/app
      - ./downloads:/downloads
EOF
chown -R "$OWNER_UID:$OWNER_GID" slskd downloads data 2>/dev/null || true
ok "docker-compose.yml and slskd/slskd.yml created"

fi

# --- 6. Start ---------------------------------------------------------------------------
say ""
say "⏳ Building and starting (the first time can take a few minutes)…"
docker compose up -d --build

CODE=""
for _ in $(seq 1 60); do
  # The log line follows the install language: "Installation code: X" or "Code d'installation : X"
  CODE="$(docker logs "$APP_CONTAINER" 2>&1 | grep -oE "(Installation code|Code d'installation) ?: [A-Z0-9-]+" | tail -1 | awk '{print $NF}')" || true
  [ -n "$CODE" ] && break
  sleep 2
done

IP="$(hostname -I 2>/dev/null | awk '{print $1}')"
say ""
say "============================================================"
say "✅ MusicAmp is running."
say ""
say "   Open:  http://${IP:-SERVER-IP}:$PORT"
if [ -n "$CODE" ]; then
  say "   Installation code:  $CODE"
else
  say "   Installation code: not shown yet. Get it with:"
  say "      docker logs $APP_CONTAINER | grep -i \"installation code\\|code d'installation\""
fi
say ""
if [ "$OWN_SLSKD" = 1 ]; then
  say "   Library: $MUSIC   ·   Downloads: $DL   ·   slskd: $SLSKD_ADDRESS"
  say "   The wizard asks for an API key of your slskd (slskd.yml: web > authentication > api_keys)."
else
  say "   Library: $MUSIC   ·   Soulseek port: $SLSK_PORT"
fi
say "   (the code changes at every restart until setup is finished)"
say "============================================================"
