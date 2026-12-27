/**
 * Historique des téléchargements terminés (page Téléchargements, bloc « Historique »).
 *
 * Stocké en dur dans un fichier JSON : data/download-history.json (dossier « data » du projet, donc conservé
 * après un redémarrage du conteneur puisque /app est monté). Autre emplacement possible avec DOWNLOAD_HISTORY_FILE.
 *
 * Une entrée = un morceau ou un album téléchargé et rangé dans la bibliothèque :
 *   id, mode ('track' | 'album'), title, artist, album, year, trackCount, tracks[] (noms de fichiers),
 *   username (source Soulseek), completedAt (ISO, date + heure de fin), destination (dossier final),
 *   libraryFiles[] (fichiers rangés ; sert à la poubelle), imported (false si Beets n'a rien pu ranger).
 *
 * Fonctions :
 *   add(entry)                   ajoute une entrée (appelée par downloads/cleanup.js à la fin d'un téléchargement)
 *   list()                       toutes les entrées, la plus récente d'abord
 *   remove(id)                   enlève UNE entrée de la liste, sans toucher aux fichiers
 *   removeMany(ids)              idem pour plusieurs entrées
 *   deleteFiles(ids)             poubelle : supprime les fichiers de la bibliothèque PUIS enlève l'entrée (une ou plusieurs)
 */
const i18n = require('./i18n');
const path = require('path');
const crypto = require('crypto');
const fs = require('fs-extra');
const { log } = require('./logger');

const HISTORY_FILE = process.env.DOWNLOAD_HISTORY_FILE || path.join(__dirname, '..', 'data', 'download-history.json');
const MAX_ENTRIES = 5000; // garde-fou : les plus anciennes partent au-delà

let items = null; // chargé au premier usage
let writeChain = Promise.resolve(); // les écritures se font l'une après l'autre
const listeners = new Set();

function load() {
  if (items) return items;
  items = [];
  try {
    const parsed = JSON.parse(fs.readFileSync(HISTORY_FILE, 'utf8'));
    if (Array.isArray(parsed?.items)) items = parsed.items.filter((e) => e && typeof e.id === 'string');
  } catch (err) {
    if (err.code !== 'ENOENT') {
      // Fichier illisible : on le met de côté pour ne pas l'écraser, et on repart d'une liste vide
      const backup = `${HISTORY_FILE}.illisible-${Date.now()}`;
      try { fs.copyFileSync(HISTORY_FILE, backup); } catch (e) { /* copie impossible : sans importance */ }
      log(`${i18n.t('log.download_history_ignored_x_can_t', HISTORY_FILE, err.message, backup)}`);
    }
  }
  return items;
}

/** Écrit le fichier (atomique : jamais à moitié écrit). Ne lève pas d'exception : l'historique ne doit jamais bloquer un téléchargement. */
function save() {
  const snapshot = JSON.stringify({ version: 1, items: load() }, null, 2);
  writeChain = writeChain.then(async () => {
    const tmp = `${HISTORY_FILE}.${process.pid}.tmp`;
    try {
      await fs.ensureDir(path.dirname(HISTORY_FILE));
      await fs.writeFile(tmp, snapshot, { mode: 0o600 });
      await fs.rename(tmp, HISTORY_FILE);
    } catch (err) {
      log(`${i18n.t('log.download_history_not_saved_x', err.message)}`);
      fs.remove(tmp).catch(() => {});
    }
  });
  return writeChain;
}

function notify() {
  for (const fn of listeners) {
    try { fn(); } catch (e) { /* sans importance */ }
  }
}

/** Appelle `fn` à chaque changement de l'historique (sert à prévenir les pages ouvertes). */
function onChange(fn) {
  listeners.add(fn);
}

const text = (v) => (typeof v === 'string' ? v.trim() : '');

/** Ajoute une entrée. @returns {object} l'entrée enregistrée */
function add(entry) {
  const list = load();
  const files = Array.isArray(entry.libraryFiles) ? entry.libraryFiles.filter((f) => typeof f === 'string') : [];
  const tracks = Array.isArray(entry.tracks) ? entry.tracks.map(text).filter(Boolean) : [];
  const record = {
    id: crypto.randomUUID(),
    mode: entry.mode === 'album' ? 'album' : 'track',
    title: text(entry.title) || 'Sans titre',
    artist: text(entry.artist),
    album: text(entry.album),
    year: text(String(entry.year || '')),
    trackCount: Number.isInteger(entry.trackCount) ? entry.trackCount : tracks.length,
    tracks,
    username: text(entry.username),
    ...(Array.isArray(entry.sourceFiles) && entry.sourceFiles.length
      ? { sourceFiles: entry.sourceFiles.slice(0, 200).map((f) => ({ username: text(f && f.username), path: text(f && f.path), name: text(f && f.name), size: Number(f && f.size) > 0 ? Number(f.size) : 0 })) }
      : {}),
    // Album réuni à partir de plusieurs sources : chacune avec son nombre de pistes ('' = pistes gardées d'un essai précédent)
    ...(Array.isArray(entry.sources) && entry.sources.length > 1
      ? { sources: entry.sources.map((s) => ({ username: text(s.username), tracks: Number.isInteger(s.tracks) ? s.tracks : 0 })).slice(0, 20) }
      : {}),
    completedAt: entry.completedAt || new Date().toISOString(),
    destination: text(entry.destination) || null,
    libraryFiles: files,
    ...(entry.player ? { player: true } : {}), // demandé depuis le lecteur (src/playerDownloads.js)
    imported: entry.imported !== false
  };
  list.unshift(record);
  if (list.length > MAX_ENTRIES) list.length = MAX_ENTRIES;
  save();
  notify();
  require('./plugins').emit('download:completed', record); // plugins : un album ou un titre vient d'être rangé
  return record;
}

/** Toutes les entrées, la plus récente d'abord. `canDelete` = on connaît les fichiers rangés dans la bibliothèque. */
function list() {
  return load()
    .slice()
    .sort((a, b) => String(b.completedAt).localeCompare(String(a.completedAt)))
    .map((e) => ({ ...e, canDelete: Array.isArray(e.libraryFiles) && e.libraryFiles.length > 0, profiles: profilesOf(e.libraryFiles) }));
}

/** Profils de bibliothèque qui contiennent les fichiers d'une entrée : [{ id, name }] (vide si inconnus). */
function profilesOf(files) {
  const profiles = require('./libraryProfiles');
  const seen = new Map();
  for (const f of Array.isArray(files) ? files : []) {
    const p = profiles.ownerOf(f);
    if (p && !seen.has(p.id)) seen.set(p.id, { id: p.id, name: p.name });
  }
  return [...seen.values()];
}

/** Enlève des entrées de la liste (les fichiers ne sont pas touchés). @returns {number} nombre d'entrées retirées */
function removeMany(ids) {
  const wanted = new Set((Array.isArray(ids) ? ids : []).filter((i) => typeof i === 'string'));
  if (wanted.size === 0) return 0;
  const before = load().length;
  items = load().filter((e) => !wanted.has(e.id));
  const removed = before - items.length;
  if (removed > 0) {
    save();
    notify();
  }
  return removed;
}

function remove(id) {
  return removeMany([id]);
}

/**
 * Poubelle : supprime de la bibliothèque les fichiers des entrées demandées, puis les retire de la liste.
 * Une entrée dont la suppression échoue (ou dont les fichiers ne sont pas connus) reste dans la liste.
 * @returns {Promise<{removed: number, filesDeleted: number, kept: Array<{id: string, title: string, reason: string}>}>}
 */
async function deleteFiles(ids) {
  const wanted = new Set((Array.isArray(ids) ? ids : []).filter((i) => typeof i === 'string'));
  const result = { removed: 0, filesDeleted: 0, kept: [] };
  const { deleteLibraryFiles } = require('./libraryTrash');
  const done = [];

  for (const entry of load().filter((e) => wanted.has(e.id))) {
    if (!entry.libraryFiles?.length) {
      result.kept.push({ id: entry.id, title: entry.title, reason: 'Emplacement des fichiers inconnu' });
      continue;
    }
    try {
      const r = await deleteLibraryFiles(entry.libraryFiles);
      if (r.deleted === 0 && r.missing === 0) {
        result.kept.push({ id: entry.id, title: entry.title, reason: 'Aucun fichier supprimé' });
        continue;
      }
      result.filesDeleted += r.deleted;
      done.push(entry.id);
    } catch (err) {
      log(`${i18n.t('log.can_t_delete_x_x_2', entry.title, err.message)}`);
      result.kept.push({ id: entry.id, title: entry.title, reason: err.message });
    }
  }

  result.removed = removeMany(done);
  if (result.removed > 0) log(`${i18n.t('log.history_x_download_s_deleted_from', result.removed, result.filesDeleted)}`);
  return result;
}

/** Fichier n° i d'une ligne de l'historique (écoute dans le lecteur), ou null. */
function fileOf(id, i) {
  const e = load().find((x) => x.id === id);
  const files = e && Array.isArray(e.libraryFiles) ? e.libraryFiles : [];
  const n = Number(i);
  return Number.isInteger(n) && n >= 0 && n < files.length ? files[n] : null;
}

/** Fichiers rangés dans la bibliothèque pour des lignes de l'historique (ids inconnus ignorés). */
function libraryFilesOf(ids) {
  const wanted = new Set((Array.isArray(ids) ? ids : []).filter((i) => typeof i === 'string'));
  return load()
    .filter((e) => wanted.has(e.id))
    .flatMap((e) => (Array.isArray(e.libraryFiles) ? e.libraryFiles : []));
}

/**
 * Valide une sélection { id, files? }[] venant du navigateur.
 * `files` absent = toute la ligne ; sinon seulement ces fichiers (ceux qui n'appartiennent pas à la ligne sont ignorés).
 * @returns {Array<{entry: object, files: string[]|null}>} `files` = null pour « toute la ligne » (ou si tout est coché)
 */
function resolveSelection(items) {
  const out = [];
  const seen = new Set();
  const byId = new Map(); // une seule passe sur l'historique, même pour 5000 lignes cochées (1re ligne d'un id, comme find)
  for (const e of load()) if (!byId.has(e.id)) byId.set(e.id, e);
  for (const it of Array.isArray(items) ? items : []) {
    if (!it || typeof it.id !== 'string' || seen.has(it.id)) continue;
    const entry = byId.get(it.id);
    if (!entry) continue;
    seen.add(it.id);
    const all = Array.isArray(entry.libraryFiles) ? entry.libraryFiles : [];
    if (!Array.isArray(it.files) || all.length === 0) { out.push({ entry, files: null }); continue; }
    const wanted = new Set(it.files.filter((f) => typeof f === 'string'));
    const subset = all.filter((f) => wanted.has(f));
    if (subset.length === 0) continue;
    out.push({ entry, files: subset.length === all.length ? null : subset });
  }
  return out;
}

/** Fichiers de la bibliothèque d'une sélection (playlist Plex…). */
function libraryFilesOfSelection(items) {
  return resolveSelection(items).flatMap(({ entry, files }) => files || entry.libraryFiles || []);
}

/** Retire des fichiers d'une ligne (qui reste dans la liste avec les fichiers restants). */
function trimEntry(entry, dropped) {
  const drop = new Set(dropped);
  entry.libraryFiles = entry.libraryFiles.filter((f) => !drop.has(f));
  entry.trackCount = entry.libraryFiles.length;
}

/**
 * Gomme sur une sélection : une ligne entièrement cochée est retirée ; une ligne partiellement cochée perd seulement
 * les fichiers cochés (ils restent dans la bibliothèque).
 * @returns {number} lignes retirées + lignes modifiées
 */
function removeSelection(items) {
  const sel = resolveSelection(items);
  const whole = sel.filter((x) => !x.files).map((x) => x.entry.id);
  let touched = removeMany(whole);
  const partial = sel.filter((x) => x.files);
  for (const { entry, files } of partial) { trimEntry(entry, files); touched++; }
  if (partial.length) { save(); notify(); }
  return touched;
}

/**
 * Poubelle sur une sélection : lignes entières → comme deleteFiles ; lignes partielles → seuls les fichiers cochés sont
 * supprimés de la bibliothèque et la ligne garde les autres.
 */
async function deleteSelection(items) {
  const sel = resolveSelection(items);
  const result = await deleteFiles(sel.filter((x) => !x.files).map((x) => x.entry.id));
  const { deleteLibraryFiles } = require('./libraryTrash');
  for (const { entry, files } of sel.filter((x) => x.files)) {
    try {
      const r = await deleteLibraryFiles(files);
      if (r.deleted === 0 && r.missing === 0) {
        result.kept.push({ id: entry.id, title: entry.title, reason: 'Aucun fichier supprimé' });
        continue;
      }
      result.filesDeleted += r.deleted;
      trimEntry(entry, files);
      save();
      notify();
      result.partial = (result.partial || 0) + 1;
    } catch (err) {
      log(`${i18n.t('log.can_t_partially_delete_x_x', entry.title, err.message)}`);
      result.kept.push({ id: entry.id, title: entry.title, reason: err.message });
    }
  }
  return result;
}

/**
 * Change de profil de bibliothèque : déplace les fichiers d'une sélection (lignes entières ou morceaux cochés) vers le dossier
 * du profil cible. Les entrées gardent leur place dans l'historique, avec les nouveaux chemins.
 * @returns {Promise<{moved: number, skipped: Array<{file: string, reason: string}>}>}
 */
async function moveSelection(items, profileId) {
  const { moveFiles } = require('./libraryMove');
  const sel = resolveSelection(items);
  const files = sel.flatMap(({ entry, files }) => files || entry.libraryFiles || []);
  if (files.length === 0) return { moved: 0, skipped: [{ file: '', reason: 'Emplacement des fichiers inconnu' }] };
  const result = await moveFiles(files, profileId);

  const newPath = new Map(result.moved.map((m) => [m.from, m.to]));
  for (const { entry } of sel) {
    const old = Array.isArray(entry.libraryFiles) ? entry.libraryFiles : [];
    // Dossier de destination de l'entrée : on remonte depuis un fichier déplacé, autant de niveaux que l'ancien dossier
    if (entry.destination) {
      const hit = old.find((f) => newPath.has(f) && f.startsWith(entry.destination + path.sep));
      if (hit) {
        let dest = newPath.get(hit);
        for (let i = path.relative(entry.destination, hit).split(path.sep).length; i > 0; i--) dest = path.dirname(dest);
        entry.destination = dest;
      }
    }
    entry.libraryFiles = old.map((f) => newPath.get(f) || f);
  }
  if (result.moved.length > 0) { save(); notify(); }
  return { moved: result.moved.length, skipped: result.skipped };
}

/** Fichiers déplacés (ancien chemin → nouveau) : les lignes de l'historique suivent. @returns {number} fichiers suivis */
function followMoves(moved) {
  let n = 0;
  for (const e of load()) {
    if (!Array.isArray(e.libraryFiles) || !e.libraryFiles.some((f) => moved.has(path.resolve(f)))) continue;
    e.libraryFiles = e.libraryFiles.map((f) => { const to = moved.get(path.resolve(f)); if (to) n++; return to || f; });
    const dirs = new Set(e.libraryFiles.map((f) => path.dirname(f)));
    if (e.destination && dirs.size === 1) [e.destination] = dirs;
  }
  if (n) { save(); notify(); }
  return n;
}

/** Attend la fin des écritures en cours (pour les tests). */
function flush() {
  return writeChain;
}

module.exports = { followMoves, HISTORY_FILE, add, list, remove, removeMany, deleteFiles, fileOf, libraryFilesOf, libraryFilesOfSelection, removeSelection, deleteSelection, moveSelection, onChange, flush };
