"""
Albums Beets d'un artiste, pour choisir l'album de destination d'une réunion (outil « Albums en double » du serveur).

    python3 beets-album-info.py <config beets> <artiste> <nom d'album> [<nom d'album> …] [--art-dir DOSSIER]

Affiche une ligne JSON : { "albums": [ { id, album, albumartist, year, tracks, titles, dir, art, images, embedded,
mb_albumid, label } ], "orphans": [ { id, title, artist, albumartist, album, year, path, embedded } ] }
- album : nom exact parmi ceux donnés ; artiste comparé sans tenir compte de la casse (artiste d'album, sinon artiste des morceaux).
- art : pochette connue de Beets (fichier existant) ; images : autres images du dossier de l'album (pochettes possibles).
- orphans : morceaux du même artiste, au nom d'album proche (casse et ponctuation ignorées), rattachés à aucun album
  Beets existant (album supprimé, morceau importé seul…) : la réunion peut les rattacher.
- embedded : avec --art-dir, la pochette intégrée au premier fichier (album) ou au fichier (orphelin), copiée dans ce
  dossier pour être proposée.
Ne modifie rien (sauf les copies de pochettes intégrées dans --art-dir).
"""
import json
import os
import re
import sys

try:  # Beets installé en « egg » (en-tête EASY-INSTALL de la commande beet) : visible seulement via pkg_resources
    import beets  # noqa: F401
except ImportError:
    import pkg_resources
    pkg_resources.require('beets')
from beets import config, ui  # noqa: E402

IMAGES = ('.jpg', '.jpeg', '.png', '.webp')
try:
    from mediafile import MediaFile
except ImportError:
    try:
        from beets.mediafile import MediaFile  # anciennes versions de Beets
    except ImportError:
        MediaFile = None


def text(v):
    return os.fsdecode(v) if isinstance(v, bytes) else (v or '')


def loose(t):
    return re.sub(r'[^0-9a-z]+', '', (t or '').lower())


def embedded(item, art_dir):
    """Pochette intégrée au fichier, copiée dans art_dir (chemin, ou '' si aucune)."""
    if not art_dir or MediaFile is None:
        return ''
    try:
        data = MediaFile(text(item.path)).art
    except Exception:
        return ''
    if not data:
        return ''
    out = os.path.join(art_dir, f'morceau-{item.id}' + ('.png' if data[:4] == b'\x89PNG' else '.jpg'))
    with open(out, 'wb') as f:
        f.write(data)
    return out


def main():
    args, art_dir = sys.argv[1:], ''
    if '--art-dir' in args:
        i = args.index('--art-dir')
        art_dir = args[i + 1]
        del args[i:i + 2]
        os.makedirs(art_dir, exist_ok=True)
    cfg, artist, titles = args[0], args[1].strip().lower(), set(args[2:])
    config.read(user=False)
    config.set_file(cfg)
    lib = ui._open_library(config)
    found, album_ids = {}, set()
    for a in lib.albums():
        album_ids.add(a.id)
        if a.album not in titles:
            continue
        items = list(a.items())
        if a.albumartist.strip().lower() != artist and not any(i.artist.strip().lower() == artist for i in items):
            continue
        d = text(a.item_dir()) if items else ''
        art = text(a.artpath)
        art = art if art and os.path.isfile(art) else ''
        images = []
        if d and os.path.isdir(d):
            images = sorted(os.path.join(d, f) for f in os.listdir(d) if f.lower().endswith(IMAGES) and os.path.join(d, f) != art)[:8]
        found[a.id] = {
            'id': a.id, 'album': a.album, 'albumartist': a.albumartist, 'year': int(a.year or 0) or None,
            'tracks': len(items), 'titles': [i.title for i in sorted(items, key=lambda i: (i.disc or 0, i.track or 0))][:40],
            'dir': d, 'art': art, 'images': images, 'embedded': embedded(items[0], art_dir) if items else '',
            'mb_albumid': a.mb_albumid or '', 'label': a.label or '',
        }
    # Morceaux orphelins : même artiste, nom d'album proche, album Beets inexistant
    names = {loose(t) for t in titles}
    orphans = []
    for i in lib.items():
        if i.album_id in album_ids or loose(i.album) not in names:
            continue
        if artist not in (i.artist.strip().lower(), i.albumartist.strip().lower()):
            continue
        orphans.append({'id': i.id, 'title': i.title, 'artist': i.artist, 'albumartist': i.albumartist, 'album': i.album,
                        'year': int(i.year or 0) or None, 'path': text(i.path), 'embedded': embedded(i, art_dir)})
    print(json.dumps({'albums': list(found.values()), 'orphans': orphans[:50]}, ensure_ascii=False))


if __name__ == '__main__':
    main()
