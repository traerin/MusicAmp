"""
Réunit des albums Beets en un seul (outil « Albums en double » du serveur, bouton « Choisir et réunir… » :
server-tools.js reunir).

    python3 beets-merge-albums.py <config beets> <id de l'album de destination> [<id d'un autre album> …]
            [--album NOM] [--year ANNÉE] [--albumartist ARTISTE] [--cover FICHIER] [--items ID,ID…]

- L'album de destination garde son dossier et ses références (MusicBrainz, label…). Ses informations sont d'abord
  corrigées avec les choix donnés : --album, --year (0 : sans année), --albumartist.
- Les morceaux des autres albums le rejoignent et prennent ses informations d'album ; les albums vidés sont retirés
  de la base (aucun fichier supprimé).
- Les fichiers sont rangés d'après la base (même dossier pour tous) et leurs tags réécrits.
- --items : morceaux sans album Beets (orphelins) qui rejoignent aussi la destination.
- --cover : image choisie comme pochette de l'album (copiée dans son dossier). L'ancienne pochette et les
  autres images du dossier nommées comme une pochette (cover, folder…) sont renommées « ancienne-pochette-… » pour que
  le serveur prenne la choisie.

Beets n'a pas de commande pour ça : changer seulement le nom d'album laisserait deux albums Beets du même nom, rangés
dans deux dossiers (« Album » et « Album [2] » avec %aunique). Affiche une ligne JSON de bilan.
"""
import json
import os
import sys

try:  # Beets installé en « egg » (en-tête EASY-INSTALL de la commande beet) : visible seulement via pkg_resources
    import beets  # noqa: F401
except ImportError:
    import pkg_resources
    pkg_resources.require('beets')
from beets import config, ui  # noqa: E402

IMAGES = ('.jpg', '.jpeg', '.png', '.webp')
COVER_NAMES = ('cover', 'folder', 'front', 'poster', 'album', 'albumart', 'artwork')  # noms lus par Plex, Jellyfin, Navidrome


def text(v):
    return os.fsdecode(v) if isinstance(v, bytes) else (v or '')


def move(item):
    """Range le fichier d'après la base. Sur un disque qui ne distingue pas les majuscules (NAS, SMB), un chemin qui ne
    change que par la casse (« DJ DAGGER » → « DJ Dagger ») désigne le même fichier : Beets croirait la place prise et
    ajouterait « .1 » au nom. Dans ce cas, renommage en deux temps vers le nouveau nom."""
    src, dest = item.path, item.destination()
    if dest != src and os.path.exists(dest) and os.path.samefile(dest, src):
        tmp = src + b'.renommage-en-cours'
        os.rename(src, tmp)
        os.rename(tmp, dest)
        item.path = dest
    else:
        item.move()


def parse(argv):
    pos, opts, i = [], {}, 0
    while i < len(argv):
        if argv[i].startswith('--') and i + 1 < len(argv):
            opts[argv[i][2:]] = argv[i + 1]
            i += 2
        else:
            pos.append(argv[i])
            i += 1
    return pos, opts


def main():
    pos, opts = parse(sys.argv[1:])
    cfg, keep_id, other_ids = pos[0], int(pos[1]), [int(x) for x in pos[2:]]
    config.read(user=False)
    config.set_file(cfg)
    lib = ui._open_library(config)
    keep = lib.get_album(keep_id)
    if keep is None:
        print(json.dumps({'error': f'Album Beets n°{keep_id} introuvable'}))
        sys.exit(1)
    old_dirs = set()
    for aid in [keep_id, *other_ids]:
        a = lib.get_album(aid)
        if a is not None and list(a.items()):
            old_dirs.add(text(a.item_dir()))
    for iid in [int(x) for x in opts.get('items', '').split(',') if x.strip()]:
        item = lib.get_item(iid)
        if item is not None:
            old_dirs.add(os.path.dirname(text(item.path)))
    moved, failed, removed = 0, [], 0
    with lib.transaction():
        # 1. Les choix : nom, année, artiste d'album de la destination
        if 'album' in opts:
            keep.album = opts['album']
        if 'year' in opts:
            keep.year = int(opts['year'] or 0)
        if 'albumartist' in opts:
            keep.albumartist = opts['albumartist']
        keep.store()
        # 2. Les morceaux des autres albums rejoignent la destination
        for oid in other_ids:
            other = lib.get_album(oid)
            if other is None or other.id == keep.id:
                continue
            for item in other.items():
                item.album_id = keep.id
                moved += 1
                item.store()
            other.remove(delete=False, with_items=False)  # album vidé : retiré de la base, rien sur le disque
            removed += 1
        for iid in [int(x) for x in opts.get('items', '').split(',') if x.strip()]:
            item = lib.get_item(iid)
            if item is None or item.album_id == keep.id:
                continue
            gone = lib.get_album(item.album_id) if item.album_id else None
            item.album_id = keep.id
            item.store()
            moved += 1
            if gone is not None and not list(gone.items()):
                gone.remove(delete=False, with_items=False)
                removed += 1
        for item in keep.items():  # informations d'album identiques sur tous les morceaux
            for key in keep.item_keys:
                item[key] = keep[key]
            item.store()
    # 3. Rangement (même dossier) et tags des fichiers
    for item in keep.items():
        try:
            move(item)
            item.try_write()
            item.store()
        except Exception as err:  # fichier en lecture seule, disparu…
            failed.append(f'{text(item.path)} : {err}')
    keep.load()
    new_dir = text(keep.item_dir()) if list(keep.items()) else ''
    # 4. Pochette choisie. Beets supprime l'ancienne pochette et tout fichier déjà à la place de la nouvelle :
    #    ils sont d'abord renommés « ancienne-pochette-… » (rien n'est supprimé).
    cover, art_error, renamed = opts.get('cover'), '', []

    def put_aside(full):
        d, f = os.path.split(full)
        dest, n = os.path.join(d, f'ancienne-pochette-{f}'), 2
        while os.path.exists(dest):
            dest, n = os.path.join(d, f'ancienne-pochette-{n}-{f}'), n + 1
        os.rename(full, dest)
        renamed.append(os.path.basename(dest))

    if cover:
        try:
            cover = os.path.abspath(cover)
            if not os.path.isfile(cover):
                raise FileNotFoundError(cover)
            if new_dir and os.path.dirname(cover) == new_dir:
                keep.artpath = cover  # déjà dans le dossier de l'album : rien à copier
            else:
                old_art = text(keep.artpath)
                if old_art and os.path.isfile(old_art):
                    put_aside(old_art)
                keep.artpath = None
                dest = text(keep.art_destination(cover))
                if os.path.isfile(dest):
                    put_aside(dest)
                keep.set_art(cover, copy=True)
            keep.store()
        except Exception as err:
            art_error = str(err)
    # Autres pochettes du dossier (celle d'un album réuni, par ex.) : renommées pour que le serveur prenne la choisie
    keep.load()
    art = text(keep.artpath)
    if cover and not art_error and art and new_dir and os.path.isdir(new_dir):
        for f in sorted(os.listdir(new_dir)):
            full = os.path.join(new_dir, f)
            stem, ext = os.path.splitext(f.lower())
            if full != art and ext in IMAGES and stem in COVER_NAMES:
                put_aside(full)
    keep.load()
    left = []
    for d in sorted(old_dirs - {new_dir}):
        # Seulement un dossier devenu sans musique ni sous-dossier (le dossier d'un artiste qui garde d'autres albums n'est pas signalé)
        if os.path.isdir(d) and (not new_dir or os.path.samefile(d, new_dir) is False):
            names = os.listdir(d)
            if any(os.path.isdir(os.path.join(d, f)) or not f.lower().endswith(IMAGES + ('.txt', '.nfo', '.log', '.cue', '.m3u', '.db', '.ini')) and not f.startswith('.') for f in names):
                continue
            left.append({'dir': d, 'files': sorted(names)[:10]})
    print(json.dumps({'moved': moved, 'removed': removed, 'failed': failed, 'dir': new_dir,
                      'album': keep.album, 'year': int(keep.year or 0) or None, 'art': text(keep.artpath),
                      'artError': art_error, 'renamed': renamed, 'left': left}, ensure_ascii=False))


if __name__ == '__main__':
    main()
