"""
Script ponctuel (hors projet) : ramène dans leur album les morceaux de Janis Joplin téléchargés aujourd'hui depuis la
page album du lecteur, que Beets a rangés dans un autre album (tags de la compilation d'origine).

    python3 janis-joplin.py              # simulation : affiche ce qui serait fait, ne touche à rien
    python3 janis-joplin.py --apply      # le fait

Options : --config <beets config.yaml> (sinon celle du profil actif ou /app/beets-config.yaml), --days N (morceaux
ajoutés depuis N jours, 2 par défaut).

Ce qu'il fait, morceau par morceau : l'album de destination est celui de la page (l'album Janis Joplin dont la liste
officielle est dans data/album-missing-cache.json) ; un morceau de Janis Joplin ajouté récemment, dont le titre est
un des titres de cette liste, et qui n'est pas dans cet album, en prend les informations d'album (nom, artiste de
l'album, année) et son numéro de piste ; ses tags sont réécrits et Beets le range dans le dossier de l'album. Les albums
Beets vidés sont retirés de la base. Aucun fichier de musique n'est supprimé.
"""
import json
import os
import re
import sys
import time
import unicodedata

try:
    import beets  # noqa: F401
except ImportError:
    import pkg_resources
    pkg_resources.require('beets')
from beets import config, ui  # noqa: E402
from beets.library import Album  # noqa: E402

ARTIST = 'janis joplin'
args = sys.argv[1:]
APPLY = '--apply' in args
DAYS = float(args[args.index('--days') + 1]) if '--days' in args else 2


def norm(t):
    t = unicodedata.normalize('NFD', str(t or '').lower())
    t = ''.join(c for c in t if not unicodedata.combining(c))
    t = t.replace('&', ' and ')
    t = re.sub(r"['’`]", '', t)
    return re.sub(r'[\W_]+', ' ', t).strip()


SAME = re.compile(r'^(original( mix| version)?|album version|(\d{4} )?remaster(ed)?( version)?( \d{4})?)$', re.I)


def title_key(t):
    t = re.sub(r'[(\[]\s*(feat|ft|featuring)\b[^)\]]*[)\]]', ' ', str(t or ''), flags=re.I)
    t = re.sub(r'\s+(feat|ft|featuring)\.?\s.*$', '', t, flags=re.I)
    return norm(t)


def song_key(t):
    t = re.sub(r'\s*[(\[]([^)\]]*)[)\]]', lambda m: ' ' if SAME.match(m.group(1).strip()) else m.group(0), str(t or ''))
    return title_key(t)


def loose(t):
    return title_key(re.sub(r'\s+-\s+.*$', '', re.sub(r'\s*[(\[][^)\]]*[)\]]', ' ', str(t or ''))))


def text(v):
    return os.fsdecode(v) if isinstance(v, bytes) else (v or '')


# 1. Liste officielle de l'album (celle affichée par la page du lecteur)
data_dir = os.path.dirname(os.environ.get('SETTINGS_FILE') or '/app/data/settings.json')
cache = json.load(open(os.path.join(data_dir, 'album-missing-cache.json'), encoding='utf-8'))
refs = [(k.split('|', 1)[1], v['ref']) for k, v in cache.items() if k.startswith(ARTIST + '|') and v.get('ref')]
if not refs:
    sys.exit('Aucune liste d\'album de Janis Joplin dans le cache : rouvre la page de l\'album dans le lecteur, puis relance.')

# 2. Bibliothèque Beets du profil actif
cfg = args[args.index('--config') + 1] if '--config' in args else None
if not cfg:
    try:
        settings = json.load(open(os.path.join(data_dir, 'library-profiles.json'), encoding='utf-8'))
        act = settings.get('active')
        cand = os.path.join(data_dir, 'beets', act, 'config.yaml') if act else ''
        cfg = cand if cand and os.path.exists(cand) else None
    except Exception:
        cfg = None
cfg = cfg or os.environ.get('BEETS_CONFIG') or '/app/beets-config.yaml'
config.set_file(cfg)
lib = ui._open_library(config)
print(f'Configuration Beets : {cfg}')

albums = [a for a in lib.albums() if norm(a.albumartist) == ARTIST]
dest, ref = None, None
for key_title, r in refs:
    hits = [a for a in albums if norm(a.album) == key_title]
    if len(hits) == 1:
        dest, ref = hits[0], r
        break
    if len(hits) > 1:
        print(f'Plusieurs albums Beets « {hits[0].album} » : ' + ', '.join(f'#{a.id} {text(a.path)}' for a in hits))
if not dest:
    sys.exit('Album de destination introuvable dans Beets (noms dans le cache : ' + ', '.join(k for k, _ in refs) + ').')
total = len(ref['tracks'])
print(f'Album de destination : « {dest.album} » ({dest.year}) #{dest.id} → {text(dest.path)}')

# 3. Morceaux à ramener : Janis Joplin, ajoutés récemment, hors de l'album, titre de la liste officielle
by_song = {song_key(t['title']): t for t in ref['tracks']}
by_loose = {loose(t['title']): t for t in ref['tracks']}
in_dest = {song_key(i.title) for i in dest.items()}
since = time.time() - DAYS * 86400
todo = []
for it in lib.items():
    if norm(it.artist) != ARTIST and norm(it.albumartist) != ARTIST:
        continue
    if it.album_id == dest.id or (it.added or 0) < since:
        continue
    t = by_song.get(song_key(it.title)) or by_loose.get(loose(it.title))
    if not t:
        continue
    if song_key(t['title']) in in_dest:
        print(f'  (déjà dans l\'album, laissé tel quel : « {it.title} » #{it.id} {text(it.path)})')
        continue
    todo.append((it, t))

if not todo:
    sys.exit(f'Aucun morceau à ramener (ajoutés depuis {DAYS:g} jour(s)). Essaie --days 7 si le téléchargement est plus ancien.')
for it, t in todo:
    print(f'  {t["pos"]:>2}. « {it.title} » : album actuel « {it.album} » → {text(it.path)}')
if not APPLY:
    print(f'\nSimulation : {len(todo)} morceau(x) seraient ramenés. Relance avec --apply pour le faire.')
    sys.exit(0)

# 4. Application
done, emptied = 0, 0
for it, t in todo:
    old = it.get_album()
    try:
        it.album_id = dest.id
        for k in Album.item_keys:
            if k in dest:
                it[k] = dest[k]
        it.track = int(t['pos'])
        it.tracktotal = total
        it.comp = False
        it.store()
        it.try_write()
        it.move()
        it.store()
        done += 1
        print(f'  ✔ « {it.title} » → {text(it.path)}')
    except Exception as e:  # noqa: BLE001
        print(f'  ✘ « {it.title} » : {e}')
        continue
    if old and old.id != dest.id and not list(old.items()):
        old.remove(delete=False)  # entrée de la base seulement (sa pochette éventuelle reste sur le disque)
        emptied += 1
print(f'\n{done} morceau(x) ramené(s) dans « {dest.album} », {emptied} album(s) Beets vidé(s) retiré(s) de la base.')
print('Lance une analyse de la bibliothèque musicale dans Plex (ou attends le prochain scan) pour voir le résultat.')
