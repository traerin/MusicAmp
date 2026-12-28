/**
 * Où est maintenant un fichier rangé par MusicAmp ? L'historique des téléchargements garde l'emplacement du jour du
 * rangement ; le fichier peut bouger ensuite (tags modifiés, outils Beets, albums réunis…).
 *
 *   follow(cfg, work)       emplacements de la base Beets avant et après `work` : les fichiers déplacés sont suivis dans l'historique
 *                           (même numéro Beets, donc sûr : l'historique peut ensuite supprimer ou déplacer le bon fichier) ;
 *   fileNow(id, i)          fichier n° i d'une ligne de l'historique : là où il était, sinon retrouvé par le serveur multimédia d'après son
 *                           titre. Pour l'écoute et la pochette seulement : l'historique n'est pas modifié d'après un titre.
 */
const path = require('path');
const fs = require('fs');
const { execFile } = require('child_process');
const i18n = require('./i18n');
const { log } = require('./logger');

// Lecture directe de la base (30 000 morceaux : une fraction de seconde ; « beet ls » prendrait plusieurs secondes)
const READ = `
import json, sqlite3, sys, urllib.parse
db = sqlite3.connect('file:' + urllib.parse.quote(sys.argv[1]) + '?mode=ro', uri=True, timeout=10)
f = lambda p: p.decode('utf-8', 'surrogateescape') if isinstance(p, bytes) else str(p or '')
print(json.dumps([[i, f(p), a] for i, p, a in db.execute('select id, path, album_id from items')]))`;

/** Valeur d'une ligne simple de la configuration Beets (« library: », « directory: »), en chemin complet. */
function configPath(cfg, key) {
  const m = new RegExp(`^${key}:\\s*(.+?)\\s*(?:\\s#.*)?$`, 'm').exec(fs.readFileSync(cfg, 'utf8'));
  return m ? path.resolve(path.dirname(cfg), m[1].replace(/^(['"])(.*)\1$/, '$2')) : null;
}
const libraryDb = (cfg) => configPath(cfg, 'library');
/** Morceaux de la base Beets : [{ id, albumId, path }], ou null si elle n'est pas lisible. Beets récent : emplacements relatifs au dossier de musique. */
function rows(cfg) {
  return new Promise((resolve) => {
    let db; let dir; try { db = libraryDb(cfg); dir = configPath(cfg, 'directory') || '/'; } catch (e) { db = null; }
    if (!db || !fs.existsSync(db)) { resolve(null); return; }
    execFile('python3', ['-c', READ, db], { timeout: 30000, maxBuffer: 256 * 1024 * 1024 }, (err, out) => {
      if (err) { resolve(null); return; }
      try { resolve(JSON.parse(out).map(([id, p, albumId]) => ({ id, albumId: albumId || null, path: path.resolve(dir, p) }))); } catch (e) { resolve(null); }
    });
  });
}
/** Numéro Beets → emplacement, ou null (le suivi est alors sauté, rien d'autre). */
const snapshot = async (cfg) => { const l = await rows(cfg); return l && new Map(l.map((r) => [r.id, r.path])); };
async function follow(cfg, work) {
  const before = cfg ? await snapshot(cfg) : null;
  try { return await work(); } finally {
    const after = before && before.size ? await snapshot(cfg) : null;
    if (after) {
      const moved = new Map();
      for (const [id, was] of before) { const now = after.get(id); if (now && now !== was && fs.existsSync(now) && !fs.existsSync(was)) moved.set(path.resolve(was), path.resolve(now)); }
      const n = moved.size ? require('./downloadHistory').followMoves(moved) : 0;
      if (n) log(i18n.t('log.history_x_moved_files_followed', n));
    }
  }
}

const cache = new Map(); // « id|i » → { file, at }
const KEEP = 10 * 60 * 1000; const MISS = 60 * 1000;
async function fileNow(id, i) {
  const history = require('./downloadHistory');
  const was = history.fileOf(id, i); if (!was) return null;
  if (fs.existsSync(was)) return was;
  const key = `${id}|${i}`; const hit = cache.get(key);
  if (hit && Date.now() - hit.at < (hit.file ? KEEP : MISS) && (!hit.file || fs.existsSync(hit.file))) return hit.file;
  const entry = history.list().find((e) => e.id === id);
  const file = entry ? await require('./playerDownloads').locateFile(entry, was).catch(() => null) : null;
  cache.set(key, { file, at: Date.now() }); if (cache.size > 500) cache.delete(cache.keys().next().value);
  return file;
}

module.exports = { rows, follow, fileNow, _internals: { snapshot, libraryDb } };
