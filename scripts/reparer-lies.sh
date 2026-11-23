# Réunit les 2 morceaux de DJ Dagger dans l'album Beets « "LIES" » (2025), artiste d'album « DJ Dagger », avec une pochette.
#   - morceau n°11162 « TUNNEL VISION » : déjà dans l'album n°6521 « "LIES" » ;
#   - morceau n°6743 « Lies » (.wav) : rattaché à un album n°2480 qui n'existe plus → rejoint l'album n°6521.
# Pochette : celle intégrée à un des fichiers, sinon celle de la fiche Plex « LIES ».
# Lancement : docker exec music-automation bash /app/scripts/reparer-lies.sh
CFG="${CFG:-/app/beets-config.yaml}"
ALBUM_ID="${ALBUM_ID:-6521}"; ITEM_ID="${ITEM_ID:-6743}"
NOM='"LIES"'; ANNEE=2025; ARTISTE_ALBUM='DJ Dagger'
APP="${APP:-/app}"

# 1. Python qui sait charger Beets (sur ce conteneur : Beets est dans /usr/share/beets)
IMPORT='import beets'
PY=""
BEET=$(command -v beet || true)
CANDS="$( [ -n "$BEET" ] && head -1 "$BEET" | sed -n 's/^#! *//p' | awk '{print ($1 ~ /env$/) ? $2 : $1}') /usr/bin/python3 python3"
for c in $CANDS; do if "$c" -c "$IMPORT" 2>/dev/null; then PY="$c"; break; fi; done
if [ -z "$PY" ] && [ -n "$BEET" ]; then
  for c in $CANDS; do
    INIT=$("$c" -v "$BEET" version 2>&1 | grep -o "/[^ ']*/beets/__init__.py" | head -1)
    [ -n "$INIT" ] || continue
    export PYTHONPATH="$(dirname "$(dirname "$INIT")")${PYTHONPATH:+:$PYTHONPATH}"
    if "$c" -c "$IMPORT" 2>/dev/null; then PY="$c"; break; fi
  done
fi
[ -n "$PY" ] || { echo "Aucun Python ne sait charger Beets dans ce conteneur."; exit 1; }
echo "Python de Beets : $PY${PYTHONPATH:+ (Beets dans $PYTHONPATH)}"

# 2. Pochette de la fiche Plex « LIES » (servira si aucun fichier n'a de pochette intégrée)
rm -f /tmp/lies-plex.jpg
( cd "$APP" 2>/dev/null && node -e '
const fs = require("fs"); const axios = require("axios");
const config = require("./src/config"); const profiles = require("./src/libraryProfiles"); const mediaServer = require("./src/mediaServer");
(async () => {
  const p = profiles.current();
  if (mediaServer.serverOf(p) !== "plex") return console.log("Pochette Plex : profil sans Plex, ignorée.");
  const base = String(config.PLEX_URL).replace(/\/+$/, ""); const T = config.PLEX_TOKEN;
  const { data } = await axios.get(`${base}/library/sections/${p.sectionId}/all`, { params: { type: 9, title: "lies", "X-Plex-Token": T }, headers: { Accept: "application/json" }, timeout: 30000 });
  const n = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9]/g, "");
  const f = (data.MediaContainer.Metadata || []).filter((m) => n(m.parentTitle).includes("dagger") && n(m.title) === "lies" && m.thumb)
    .sort((a, b) => (b.year ? 1 : 0) - (a.year ? 1 : 0))[0];
  if (!f) return console.log("Pochette Plex : aucune fiche « LIES » avec pochette.");
  const img = await axios.get(`${base}/photo/:/transcode`, { params: { url: f.thumb, width: 1400, height: 1400, minSize: 1, "X-Plex-Token": T }, responseType: "arraybuffer", timeout: 30000 });
  fs.writeFileSync("/tmp/lies-plex.jpg", Buffer.from(img.data));
  console.log(`Pochette Plex récupérée (fiche « ${f.title} »${f.year ? `, ${f.year}` : ""}).`);
})().catch((e) => console.log("Pochette Plex indisponible :", e.message));
' 2>/dev/null ) || echo "Pochette Plex : non récupérée."

# 3. Réunion dans Beets, rangement, tags, pochette
"$PY" - "$CFG" "$ALBUM_ID" "$ITEM_ID" "$NOM" "$ANNEE" "$ARTISTE_ALBUM" <<'PY'
import os, sys, warnings
warnings.simplefilter('ignore')
from beets import config, ui
try:
    from mediafile import MediaFile
except ImportError:  # sans mediafile : pas de lecture des pochettes intégrées
    MediaFile = None
cfg, album_id, item_id, nom, annee, aa = sys.argv[1], int(sys.argv[2]), int(sys.argv[3]), sys.argv[4], int(sys.argv[5]), sys.argv[6]
config.read(user=False); config.set_file(cfg)
lib = ui._open_library(config)
keep, item = lib.get_album(album_id), lib.get_item(item_id)
if keep is None or item is None:
    sys.exit(f'Introuvable dans Beets : album n°{album_id} ({keep is not None}), morceau n°{item_id} ({item is not None}). Rien n\'a été modifié.')
print(f'Album n°{keep.id} « {keep.album} » ({keep.year}) ; morceau n°{item.id} « {item.title} » (album « {item.album} », n°{item.album_id})')
old_album = lib.get_album(item.album_id) if item.album_id and item.album_id != keep.id else None
with lib.transaction():
    keep.album, keep.year, keep.albumartist = nom, annee, aa
    keep.store()
    item.album_id = keep.id
    item.store()
    for it in keep.items():
        for k in keep.item_keys:
            it[k] = keep[k]
        it.store()
    if old_album is not None and not list(old_album.items()):
        old_album.remove(delete=False, with_items=False)
        print(f'Ancien album n°{old_album.id} vide : retiré de la base (aucun fichier supprimé).')
for it in keep.items():
    it.move(); it.try_write(); it.store()
keep.load()
d = os.fsdecode(keep.item_dir())
# Pochette : intégrée à un fichier, sinon celle de Plex
cover = ''
for it in keep.items():
    try:
        art = MediaFile(os.fsdecode(it.path)).art if MediaFile else None
    except Exception:
        art = None
    if art:
        cover = '/tmp/lies-integree' + ('.png' if art[:4] == b'\x89PNG' else '.jpg')
        open(cover, 'wb').write(art)
        print(f'Pochette intégrée trouvée dans « {it.title} ».')
        break
if not cover and os.path.isfile('/tmp/lies-plex.jpg'):
    cover = '/tmp/lies-plex.jpg'
    print('Pochette : celle de la fiche Plex.')
art_now = os.fsdecode(keep.artpath or b'')
if cover and not (art_now and os.path.isfile(art_now)):
    dest = os.fsdecode(keep.art_destination(cover.encode()))
    if os.path.exists(dest):
        os.rename(dest, os.path.join(os.path.dirname(dest), 'ancienne-pochette-' + os.path.basename(dest)))
    keep.set_art(cover.encode(), copy=True); keep.store()
elif not cover:
    print('Aucune pochette trouvée (ni dans les fichiers, ni dans Plex).')
keep.load()
print('Fait :', d)
for it in keep.items():
    print('  -', it.title, '→', os.fsdecode(it.path))
print('  pochette :', os.fsdecode(keep.artpath or b'') or 'aucune')
PY
