#!/usr/bin/env bash
# =============================================================================
# MusicAmp — installation automatique (nouvelle installation)
#
#   ./installer.sh            pose 2 questions (port du site, dossier de la bibliothèque), crée le docker-compose.yml
#                             de ce dossier, lance MusicAmp + slskd, puis affiche l'adresse et le code d'installation.
#   ./installer.sh --force    remplace un docker-compose.yml / slskd.yml existant (l'ancien est gardé en copie datée)
#
# Le reste (compte du site, compte Soulseek, serveur multimédia Plex / Jellyfin / Navidrome, Telegram…) se règle ensuite dans le navigateur.
# Ne touche à rien en dehors de ce dossier : un docker-compose « principal » ailleurs (ex. /opt/docker) n'est jamais lu ni modifié.
# =============================================================================
set -euo pipefail

cd "$(dirname "$0")"
PROJECT_DIR="$(pwd)"

FORCE=0
for arg in "$@"; do
  case "$arg" in
    --force) FORCE=1 ;;
    -h|--help) sed -n '2,12p' "$0"; exit 0 ;;
    *) echo "Option inconnue : $arg (voir ./installer.sh --help)"; exit 1 ;;
  esac
done

APP_CONTAINER="musicamp"
SLSKD_CONTAINER="musicamp-slskd"

say()  { printf '%s\n' "$*"; }
ok()   { printf '  ✓ %s\n' "$*"; }
die()  { printf '\n❌ %s\n' "$*" >&2; exit 1; }
ask()  { local prompt="$1" default="${2:-}" answer; if [ -n "$default" ]; then read -r -p "$prompt [$default] : " answer || true; else read -r -p "$prompt : " answer || true; fi; printf '%s' "${answer:-$default}"; }
random_hex() { head -c "$1" /dev/urandom | od -An -tx1 | tr -d ' \n'; }

# Port déjà utilisé sur ce serveur ? (ss, sinon netstat ; sans ces outils, on ne peut pas vérifier : on considère libre)
port_busy() {
  local p="$1"
  if command -v ss >/dev/null 2>&1 && ss -ltnH 2>/dev/null | awk '{print $4}' | grep -Eq "[:.]${p}$"; then return 0; fi
  if command -v netstat >/dev/null 2>&1 && netstat -ltn 2>/dev/null | awk '{print $4}' | grep -Eq "[:.]${p}$"; then return 0; fi
  # Dernier recours (sans ss ni netstat) : un service répond-il sur ce port ?
  (exec 3<>"/dev/tcp/127.0.0.1/$p") 2>/dev/null && return 0
  return 1
}

say ""
say "🎵  MusicAmp — installation"
say "    Dossier : $PROJECT_DIR"
say ""

# --- 1. Prérequis -------------------------------------------------------------
command -v docker >/dev/null 2>&1 || die "Docker n'est pas installé (https://docs.docker.com/engine/install/)."
docker compose version >/dev/null 2>&1 || die "« docker compose » est introuvable : il faut Docker Compose v2 (plugin « docker compose »)."
docker info >/dev/null 2>&1 || die "Impossible de parler à Docker : lance ce script avec sudo, ou ajoute ton utilisateur au groupe « docker »."
[ -f Dockerfile ] && [ -f package.json ] || die "Lance ce script depuis le dossier du projet MusicAmp (Dockerfile et package.json introuvables ici)."
ok "Docker et Docker Compose disponibles"

# --- 2. Ne rien écraser -----------------------------------------------------------
EXISTING="$(docker ps -a --format '{{.Names}}')"
for c in "$APP_CONTAINER" "$SLSKD_CONTAINER"; do
  if printf '%s\n' "$EXISTING" | grep -qx "$c"; then
    die "Un conteneur « $c » existe déjà sur ce serveur : rien n'a été modifié.
   S'il s'agit d'une ancienne installation de ce script : docker rm -f $c   puis relance ./installer.sh --force"
  fi
done
# Installation faite avant la 2.0 (conteneurs « music-app ») : ne pas en créer une deuxième à côté (même port, deux slskd)
for c in music-app music-app-slskd; do
  if printf '%s\n' "$EXISTING" | grep -qx "$c"; then
    die "Une installation d'avant la 2.0 existe déjà sur ce serveur (conteneur « $c ») : rien n'a été modifié.
   Pour la mettre à jour, inutile de relancer ce script : dans son dossier, docker compose up -d --build
   (elle garde ses noms « music-app », tout fonctionne pareil)."
  fi
done
STAMP="$(date +%Y%m%d-%H%M%S)"
for f in docker-compose.yml slskd/slskd.yml; do
  if [ -e "$f" ]; then
    if [ "$FORCE" = 1 ]; then
      cp -p "$f" "$f.bak-$STAMP"; ok "$f existant gardé en copie : $f.bak-$STAMP"
    else
      die "$f existe déjà dans ce dossier : rien n'a été modifié.
   Si MusicAmp est déjà installé ici, il suffit de faire : docker compose up -d
   Pour repartir de zéro en gardant une copie de l'ancien fichier : ./installer.sh --force"
    fi
  fi
done

ok "Aucun fichier ni conteneur existant n'est concerné"

# --- 3. Questions ---------------------------------------------------------------------
say ""
while :; do
  PORT="$(ask "Port du site (adresse http://serveur:PORT)" 3000)"
  if ! [[ "$PORT" =~ ^[0-9]+$ ]] || [ "$PORT" -lt 1 ] || [ "$PORT" -gt 65535 ]; then say "  → un nombre entre 1 et 65535."; continue; fi
  if port_busy "$PORT"; then say "  → le port $PORT est déjà utilisé sur ce serveur, choisis-en un autre."; continue; fi
  break
done

while :; do
  MUSIC="$(ask "Dossier de ta bibliothèque musicale sur ce serveur (ex. /NAS/Musique)")"
  MUSIC="${MUSIC%/}"
  if [ -z "$MUSIC" ] || [ "${MUSIC#/}" = "$MUSIC" ]; then say "  → chemin complet attendu, commençant par / (ex. /NAS/Musique)."; continue; fi
  case "$MUSIC" in *:*|*\"*|*\'*|*'$'*|*'`'*) say "  → ce chemin contient un caractère non pris en charge (: \" ' \$ \`)."; continue ;; esac
  if [ ! -d "$MUSIC" ]; then
    CREATE="$(ask "  « $MUSIC » n'existe pas. Le créer ? (o/n)" n)"
    case "$CREATE" in o|O|oui|y|Y) mkdir -p "$MUSIC" || { say "  → création impossible."; continue; } ;; *) continue ;; esac
  fi
  [ -w "$MUSIC" ] || say "  ⚠️  « $MUSIC » n'est pas inscriptible par l'utilisateur actuel : vérifie les droits si l'import échoue."
  break
done

# Port Soulseek (connexions entrantes des autres utilisateurs) : 50300, ou le suivant de libre
SLSK_PORT=50300
while port_busy "$SLSK_PORT" && [ "$SLSK_PORT" -lt 50320 ]; do SLSK_PORT=$((SLSK_PORT + 1)); done

# Fuseau horaire et propriétaire des dossiers (slskd tourne sous cet utilisateur)
TZ_VALUE="$(cat /etc/timezone 2>/dev/null || timedatectl show -p Timezone --value 2>/dev/null || echo Europe/Paris)"
OWNER_UID="$(stat -c %u "$PROJECT_DIR")"
OWNER_GID="$(stat -c %g "$PROJECT_DIR")"

# --- 4. Fichiers ------------------------------------------------------------------------
say ""
mkdir -p data downloads slskd
API_KEY="$(random_hex 32)"
WEB_PASS="$(random_hex 12)"

cat > slskd/slskd.yml <<EOF
# Généré par installer.sh. Le compte Soulseek est ajouté par l'assistant d'installation de MusicAmp.
web:
  authentication:
    username: slskd
    password: "$WEB_PASS"
    api_keys:
      musicamp:
        key: "$API_KEY"
directories:
  downloads: "/downloads"
soulseek:
  listen_port: $SLSK_PORT
EOF
chmod 600 slskd/slskd.yml

mkdir -p themes # thèmes de l'interface (le modèle _exemple.css y est déjà s'il vient du projet)
# Thème par défaut de l'application (Nuit violette, couleur #E6B6FF) : fourni dans themes/nuit-violette
[ -f themes/nuit-violette/theme.css ] || say "  ⚠️  Thème par défaut absent (themes/nuit-violette/theme.css) : l'interface utilisera le style Apple. Copie le dossier themes/ du projet pour l'avoir."
cat > docker-compose.yml <<EOF
# Généré par installer.sh le $(date '+%d/%m/%Y à %H:%M'). Projet Docker séparé (« musicamp ») : n'interfère avec aucun autre compose.
# Pour changer le port ou le dossier de la bibliothèque : modifie les lignes marquées ◀, puis « docker compose up -d ».
name: musicamp

services:
  musicamp:
    build: .
    container_name: $APP_CONTAINER
    restart: unless-stopped
    ports:
      - "$PORT:3000"                       # ◀ port du site
    environment:
      - PORT=3000
      - TZ=$TZ_VALUE
      - MUSICAMP_MANAGED=1
      - MUSIC_HOST_PATH=$MUSIC             # ◀ (affichage) dossier de la bibliothèque sur le serveur
      - SLSKD_URL=http://slskd:5030
      - SLSKD_API_KEY=$API_KEY
      - SLSKD_CONFIG_FILE=/slskd/slskd.yml
      - SLSKD_LISTEN_PORT=$SLSK_PORT
      - DOWNLOADS_DIR=/downloads
      - MUSIC_DIR=/music
      - BEETS_CONFIG=/app/data/beets-config.yaml
    volumes:
      - ./data:/app/data
      - ./slskd:/slskd
      - ./downloads:/downloads
      - ./themes:/app/themes               # thèmes de l'interface (Réglages > Apparence) : ajoutés sans reconstruire l'image
      - "$MUSIC:/music"                    # ◀ dossier de la bibliothèque sur le serveur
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
      - "$SLSK_PORT:$SLSK_PORT"             # connexions Soulseek entrantes (à ouvrir sur ta box pour de meilleurs résultats)
    volumes:
      - ./slskd:/app
      - ./downloads:/downloads
EOF
chown -R "$OWNER_UID:$OWNER_GID" slskd downloads data 2>/dev/null || true
ok "docker-compose.yml et slskd/slskd.yml créés"

# --- 5. Lancement -----------------------------------------------------------------------
say ""
say "⏳ Construction et démarrage (la première fois peut prendre quelques minutes)…"
docker compose up -d --build

CODE=""
for _ in $(seq 1 60); do
  CODE="$(docker logs "$APP_CONTAINER" 2>&1 | grep -o "Code d'installation : [A-Z0-9-]*" | tail -1 | awk '{print $NF}')" || true
  [ -n "$CODE" ] && break
  sleep 2
done

IP="$(hostname -I 2>/dev/null | awk '{print $1}')"
say ""
say "============================================================"
say "✅ MusicAmp est lancé."
say ""
say "   Ouvre :  http://${IP:-IP-DU-SERVEUR}:$PORT"
if [ -n "$CODE" ]; then
  say "   Code d'installation :  $CODE"
else
  say "   Code d'installation : pas encore affiché. Récupère-le avec :"
  say "      docker logs $APP_CONTAINER | grep \"Code d'installation\""
fi
say ""
say "   Bibliothèque : $MUSIC   ·   Port Soulseek : $SLSK_PORT"
say "   (le code change à chaque redémarrage tant que l'installation n'est pas terminée)"
say "============================================================"
