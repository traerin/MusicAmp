/**
 * Archives envoyées depuis l'ordinateur (Import › Envoyer des fichiers) : .zip, .tar, .tar.gz / .tgz.
 *
 * Une archive est traitée comme le dossier qu'elle contient : ses fichiers audio et ses pochettes sont extraits dans le
 * dossier de l'envoi, puis importés par Beets avec le reste (voir src/localUpload.js). Mêmes règles qu'un dossier envoyé :
 *   - un dossier à la racine de l'archive = un import (ses sous-dossiers CD1/CD2… restent dedans) ;
 *   - des fichiers à la racine = un import nommé d'après l'archive (« Daft Punk - Discovery.zip » → « Daft Punk - Discovery »).
 * Le reste (.nfo, .m3u, .txt, .cue, archives dans l'archive, liens) est ignoré. L'archive est effacée après extraction.
 *
 * Garde-fous : chaque chemin est reconstruit segment par segment (jamais de « .. » ni de chemin absolu), seuls les vrais
 * fichiers sont extraits (pas de lien symbolique), taille totale décompressée limitée (archive « bombe »), nombre de
 * fichiers limité, archive protégée par mot de passe refusée.
 */
const path = require('path');
const fs = require('fs-extra');
const crypto = require('crypto');
const i18n = require('./i18n');

const ARCHIVE_RE = /\.(zip|tar|tgz|tar\.gz)$/i;
const AUDIO_RE = /\.(mp3|flac|wav|aiff?|m4a|aac|ogg|opus|wma)$/i;
const COVER_RE = /\.(jpe?g|png)$/i;

/** Nom de l'archive sans son extension (« a.tar.gz » → « a »). */
const baseName = (file) => path.basename(file).replace(ARCHIVE_RE, '');

/** Erreur montrée telle quelle à l'utilisateur (sur la ligne du fichier). */
const userError = (msg) => Object.assign(new Error(msg), { user: true });

/**
 * Extrait les fichiers utiles de l'archive dans `destRoot` (dossier de l'envoi).
 * @param {object} o
 * @param {string} o.file        archive reçue (sur le disque)
 * @param {string} o.destRoot    dossier de l'envoi (les imports y sont des sous-dossiers)
 * @param {Function} o.clean     nettoyage d'un segment de chemin (celui de localUpload)
 * @param {Function} o.freePath  « a.flac » → « a (2).flac » si déjà pris
 * @param {number} o.maxBytes    taille décompressée maximale
 * @param {number} o.maxFiles    nombre de fichiers maximal
 * @returns {Promise<{groups: Map<string, number>, audio: number, files: number, bytes: number, ignored: number}>}
 */
async function extract({ file, destRoot, clean, freePath, maxBytes, maxFiles }) {
  const isZip = /\.zip$/i.test(file);
  const tmp = path.join(destRoot, `.archive-${crypto.randomBytes(4).toString('hex')}`);
  await fs.ensureDir(tmp);
  let found; // [{ parts: [segments nettoyés], tmpPath }]
  try {
    found = isZip ? await fromZip(file, tmp, clean, maxBytes, maxFiles) : await fromTar(file, tmp, clean, maxBytes, maxFiles);
    const keep = found.list;
    if (!keep.some((f) => AUDIO_RE.test(f.parts[f.parts.length - 1]))) throw userError(i18n.t('batch.archive_no_audio'));
    // Rangement : même découpage qu'un dossier envoyé (premier dossier = un import)
    const fallback = clean(baseName(file)) || 'Archive';
    const groups = new Map();
    let bytes = 0;
    for (const f of keep) {
      const dirs = f.parts.slice(0, -1);
      const group = dirs.length ? dirs[0] : fallback;
      const rel = dirs.length ? f.parts.slice(1) : f.parts;
      const target = await freePath(path.join(destRoot, group, ...rel));
      if (!path.resolve(target).startsWith(path.resolve(destRoot) + path.sep)) continue; // ne peut pas arriver : chemins nettoyés
      await fs.ensureDir(path.dirname(target));
      await fs.move(f.tmpPath, target);
      bytes += f.size;
      groups.set(group, (groups.get(group) || 0) + 1);
    }
    const audio = keep.filter((f) => AUDIO_RE.test(f.parts[f.parts.length - 1])).length;
    return { groups, audio, files: keep.length, bytes, ignored: found.ignored };
  } finally {
    await fs.remove(tmp).catch(() => {});
  }
}

/** Segments nettoyés d'un chemin interne à l'archive, ou null s'il n'est pas à garder. */
function partsOf(name, clean) {
  const parts = String(name || '').split(/[\\/]+/).map(clean).filter(Boolean);
  if (!parts.length) return null;
  if (parts.some((p) => p === '__MACOSX')) return null; // copies de métadonnées ajoutées par macOS
  const leaf = parts[parts.length - 1];
  if (leaf.startsWith('._')) return null;
  return AUDIO_RE.test(leaf) || COVER_RE.test(leaf) ? parts : null;
}

/*
 * ZIP lu par Python (présent dans l'image pour Beets) : son module zipfile lit l'archive au fil de l'eau, alors que les
 * bibliothèques Node chargent l'archive entière en mémoire (2 Go d'album = 2 Go de mémoire). Deux passes : la liste des
 * fichiers (choix fait ici), puis l'extraction des seuls fichiers retenus, chacun dans un fichier numéroté.
 */
const ZIP_PY = `
import sys, json, zipfile, shutil
mode, src = sys.argv[1], sys.argv[2]
try:
    z = zipfile.ZipFile(src)
except Exception:
    print(json.dumps({"error": "unreadable"})); sys.exit(0)
infos = z.infolist()
if mode == "list":
    print(json.dumps([{"name": i.filename, "size": i.file_size, "dir": i.is_dir(), "enc": bool(i.flag_bits & 1)} for i in infos])); sys.exit(0)
tmp, pick = sys.argv[3], json.loads(sys.stdin.read())
for k, idx in enumerate(pick):
    i = infos[idx]
    try:
        with z.open(i) as r, open(tmp + "/" + str(k), "wb") as w:
            n = 0
            while True:
                b = r.read(1 << 20)
                if not b: break
                n += len(b)
                if n > i.file_size: raise ValueError("size")
                w.write(b)
    except Exception:
        print(json.dumps({"error": "unreadable"})); sys.exit(0)
print(json.dumps({"ok": True}))
`;

function py(args, input) {
  const { spawn } = require('child_process');
  return new Promise((resolve, reject) => {
    const ch = spawn('python3', ['-c', ZIP_PY, ...args], { stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    ch.stdout.on('data', (d) => { out += d; });
    ch.stderr.on('data', () => {});
    ch.on('error', reject);
    ch.on('close', () => { try { resolve(JSON.parse(out)); } catch (e) { reject(new Error('zip')); } });
    ch.stdin.end(input || '');
  });
}

async function fromZip(file, tmp, clean, maxBytes, maxFiles) {
  let infos;
  try { infos = await py(['list', file]); } catch (e) { throw userError(i18n.t('batch.archive_unreadable')); }
  if (!Array.isArray(infos)) throw userError(i18n.t('batch.archive_unreadable'));
  const pick = [], list = [];
  let ignored = 0, total = 0;
  infos.forEach((e, idx) => {
    if (e.dir) return;
    const parts = partsOf(e.name, clean);
    if (!parts) { ignored++; return; }
    if (e.enc) throw userError(i18n.t('batch.archive_password'));
    total += Number(e.size) || 0;
    if (total > maxBytes) throw userError(i18n.t('batch.archive_too_big', Math.round(maxBytes / 1073741824)));
    if (pick.length >= maxFiles) throw userError(i18n.t('batch.archive_too_many', maxFiles));
    list.push({ parts, tmpPath: path.join(tmp, String(pick.length)), size: Number(e.size) || 0 });
    pick.push(idx);
  });
  if (pick.length) {
    let r;
    try { r = await py(['extract', file, tmp], JSON.stringify(pick)); } catch (e) { throw userError(i18n.t('batch.archive_unreadable')); }
    if (!r || !r.ok) throw userError(i18n.t('batch.archive_unreadable'));
  }
  return { list, ignored };
}

async function fromTar(file, tmp, clean, maxBytes, maxFiles) {
  const tar = require('tar');
  const list = [];
  let ignored = 0, total = 0, n = 0, failure = null;
  const raw = path.join(tmp, 'raw');
  await fs.ensureDir(raw);
  try {
    await tar.x({
      file,
      cwd: raw,
      strict: false,
      preservePaths: false,     // ni chemin absolu ni « .. » (refusés par tar)
      preserveOwner: false,
      filter: (p, entry) => {
        if (failure) return false;
        if (entry.type !== 'File' && entry.type !== 'OldFile' && entry.type !== 'ContiguousFile') { if (entry.type !== 'Directory') ignored++; return false; }
        const parts = partsOf(p, clean);
        if (!parts) { ignored++; return false; }
        total += Number(entry.size) || 0;
        if (total > maxBytes) { failure = i18n.t('batch.archive_too_big', Math.round(maxBytes / 1073741824)); return false; }
        if (++n > maxFiles) { failure = i18n.t('batch.archive_too_many', maxFiles); return false; }
        list.push({ parts, raw: p, size: Number(entry.size) || 0 });
        return true;
      }
    });
  } catch (err) {
    throw userError(i18n.t('batch.archive_unreadable'));
  }
  if (failure) throw userError(failure);
  // Fichiers écrits par tar sous leur nom d'origine : on vérifie qu'ils sont bien là, dans le dossier temporaire
  const out = [];
  for (const f of list) {
    const p = path.resolve(raw, f.raw);
    if (!p.startsWith(path.resolve(raw) + path.sep)) continue;
    const st = await fs.lstat(p).catch(() => null);
    if (!st || !st.isFile()) continue;
    out.push({ parts: f.parts, tmpPath: p, size: st.size });
  }
  return { list: out, ignored };
}

module.exports = { extract, ARCHIVE_RE };
