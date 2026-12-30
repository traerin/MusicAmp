/**
 * Envoi de fichiers audio depuis l'ordinateur de l'utilisateur :
 *   1. le navigateur ouvre une « session » d'envoi (start),
 *   2. envoie les fichiers un par un (file) — corps brut, écrit directement sur le disque ; les gros fichiers et les archives
 *      arrivent en morceaux (part), parce qu'un proxy (Nginx, Cloudflare…) refuse souvent les gros envois,
 *   3. demande l'import (finish) : chaque dossier envoyé passe par Beets (comme un téléchargement terminé)
 *      et se retrouve classé dans la bibliothèque, puis Plex est rescanné.
 *
 * Les fichiers sont déposés dans DOWNLOADS_DIR/_uploads/<session>/<dossier>/… puis importés avec
 * processWithBeets() (file d'attente unique, déplacement de secours, scan Plex : tout est réutilisé).
 * Aucune dépendance supplémentaire : pas de « multipart », le corps de la requête EST le fichier.
 */
const i18n = require('./i18n');
const crypto = require('crypto');
const path = require('path');
const fs = require('fs-extra');
const config = require('./config');
const { log } = require('./logger');
const { transition } = require('./stateMachines'); // états : voir src/stateMachines.js
const { processWithBeets } = require('./postProcess');

// Lu à chaque usage : le dossier des téléchargements peut changer à chaud (assistant d'installation)
const stagingRoot = () => path.join(config.DOWNLOADS_DIR, '_uploads');

const AUDIO_RE = /\.(mp3|flac|wav|aiff?|m4a|aac|ogg|opus|wma)$/i; // formats acceptés (.m4a : AAC ou ALAC)
const { ARCHIVE_RE } = require('./uploadArchive');                 // .zip, .tar, .tar.gz : extraites à l'arrivée
const COVER_RE = /\.(jpe?g|png)$/i;                                 // pochettes d'un dossier d'album (facultatif)
// Lue à chaque envoi : réglable dans l'assistant d'installation et dans Réglages › Téléchargements (UPLOAD_MAX_MB l'emporte)
const maxFileBytes = () => require('./settingsStore').getUploadMaxMb().mb * 1024 * 1024;
const MAX_FILES_PER_SESSION = 2000;
const archiveMaxBytes = () => 2 * maxFileBytes(); // taille d'une archive une fois décompressée (garde-fou « archive bombe »)
const STALE_MS = 24 * 3600 * 1000;      // une session abandonnée est effacée après 24 h
const KEEP_SESSIONS = 30;               // sessions gardées en mémoire (pour l'affichage)
const LOOSE_GROUP = 'Fichiers envoyés'; // dossier des fichiers envoyés sans dossier

const STALLED_MS = 60 * 1000;           // fichier envoyé en morceaux dont plus rien n'arrive : abandonné (page fermée)

const sessions = new Map(); // id → session
/** Fichier en morceaux laissé en plan : aucune requête en cours, rien reçu depuis une minute, et pas en train d'être ouvert. */
const stalled = (s) => Boolean(s.part && !s.part.result && !s.part.settling && !s.req && Date.now() - s.lastActivity > STALLED_MS);
const ID_RE = /^[a-f0-9]{16}$/;

// ---------------------------------------------------------------------------
// Noms de fichiers
// ---------------------------------------------------------------------------

/** Nettoie UN segment de chemin (jamais de « .. », de séparateur ni de caractère interdit). */
function cleanSegment(seg) {
  let s = String(seg || '')
    .normalize('NFC')
    .replace(/[\u0000-\u001f\u007f<>:"|?*\\/]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^\.+/, '')       // pas de fichier caché ni de « .. »
    .replace(/[. ]+$/, '');
  if (s.length > 180) {
    const ext = path.extname(s);
    s = s.slice(0, 180 - ext.length) + ext;
  }
  return s;
}

/**
 * Chemin relatif envoyé par le navigateur → { group, rel } sûr, ou { error }.
 * Le premier dossier devient le « groupe » (= un import Beets) ; sans dossier, groupe commun.
 */
function parseName(raw) {
  let decoded;
  try { decoded = decodeURIComponent(String(raw || '')); } catch { return { error: 'nom de fichier illisible' }; }
  const parts = decoded.split(/[\\/]+/).map(cleanSegment).filter(Boolean);
  if (!parts.length) return { error: 'nom de fichier vide' };
  const file = parts[parts.length - 1];
  if (ARCHIVE_RE.test(file)) return { archive: true, file };
  if (!AUDIO_RE.test(file) && !COVER_RE.test(file)) return { error: 'format non accepté (audio uniquement)' };
  const dirs = parts.slice(0, -1);
  const group = dirs.length ? dirs[0] : LOOSE_GROUP;
  const rel = dirs.length ? [...dirs.slice(1), file] : [file];
  return { group, rel, isAudio: AUDIO_RE.test(file) };
}

/** Évite d'écraser un fichier déjà présent : « a.flac » → « a (2).flac ». */
async function freePath(full) {
  if (!(await fs.pathExists(full))) return full;
  const ext = path.extname(full);
  const base = full.slice(0, full.length - ext.length);
  let n = 2;
  while (await fs.pathExists(`${base} (${n})${ext}`)) n++;
  return `${base} (${n})${ext}`;
}

// ---------------------------------------------------------------------------
// Sessions
// ---------------------------------------------------------------------------

function publicView(s) {
  return {
    id: s.id,
    status: s.status, // receiving | queued | importing | done | error | cancelled
    createdAt: s.createdAt,
    files: s.files,
    bytes: s.bytes || 0,
    lastActivity: s.lastActivity || s.createdAt,
    // Fichier en cours de réception (vu par le serveur : visible depuis n'importe quel appareil)
    current: s.current && !stalled(s) ? { name: s.current.name, received: s.current.received, total: s.current.total, startedAt: s.current.startedAt } : null,
    groups: [...s.groups.values()].map((g) => ({
      name: g.name, files: g.files, status: g.status, destination: g.destination || null, message: g.message || ''
    }))
  };
}

function state() {
  return { now: Date.now(), sessions: [...sessions.values()].sort((a, b) => b.createdAt - a.createdAt).map(publicView) };
}

function start() {
  const id = crypto.randomBytes(8).toString('hex');
  sessions.set(id, { id, status: 'receiving', createdAt: Date.now(), lastActivity: Date.now(), files: 0, bytes: 0, current: null, req: null, groups: new Map() });
  // On ne garde en mémoire que les dernières sessions terminées
  const done = [...sessions.values()].filter((s) => s.status === 'done' || s.status === 'error' || s.status === 'cancelled').sort((a, b) => b.createdAt - a.createdAt);
  for (const old of done.slice(KEEP_SESSIONS)) sessions.delete(old.id);
  // Envoi resté « en réception » sans rien recevoir depuis 24 h (page fermée en plein envoi) : oublié (ses fichiers sont
  // effacés au prochain démarrage par cleanupStale)
  for (const old of sessions.values()) {
    if (old.status === 'receiving' && (!old.current || stalled(old)) && Date.now() - (old.lastActivity || old.createdAt) > STALE_MS) sessions.delete(old.id);
  }
  return id;
}

/**
 * Reçoit UN fichier (le flux de la requête est écrit tel quel sur le disque).
 * @returns {Promise<{ok: true, name: string} | {ok: false, status: number, error: string}>}
 */
async function receiveFile(id, rawName, req) {
  const p = await prepare(id, rawName, Number(req.headers['content-length']));
  if (p.error) return p;
  const { s, parsed, target, partial } = p;
  const MAX_FILE_BYTES = maxFileBytes();
  const declared = Number(req.headers['content-length']);
  let written = 0;
  const startedAt = Date.now();
  s.current = { name: path.basename(target), received: 0, total: declared || 0, startedAt };
  s.req = req;
  try {
    await new Promise((resolve, reject) => {
      const out = fs.createWriteStream(partial);
      let failed = false;
      const fail = (err) => { if (!failed) { failed = true; out.destroy(); reject(err); } };
      req.on('data', (chunk) => {
        written += chunk.length;
        s.current.received = written;
        s.lastActivity = Date.now();
        if (written > MAX_FILE_BYTES) fail(Object.assign(new Error('Fichier trop gros'), { code: 'TOO_BIG' }));
      });
      req.on('aborted', () => fail(new Error('Envoi interrompu')));
      req.on('error', fail);
      out.on('error', fail);
      out.on('finish', () => { if (!failed) resolve(); });
      req.pipe(out);
    });
    if (s.status === 'cancelled') throw Object.assign(new Error('Envoi annulé'), { code: 'CANCELLED' });
    if (!written) throw Object.assign(new Error('Fichier vide'), { code: 'EMPTY' });
    if (declared && written !== declared) throw new Error('Envoi incomplet');
    await fs.move(partial, target);
  } catch (err) {
    s.current = null; s.req = null;
    await fs.remove(partial).catch(() => {});
    if (s.status === 'cancelled') return { ok: false, status: 410, error: 'Envoi annulé' };
    const status = err.code === 'TOO_BIG' ? 413 : (err.code === 'EMPTY' ? 400 : 500);
    return { ok: false, status, error: err.message };
  }
  s.req = null;
  return settle(s, parsed, target, written, startedAt);
}

/** Vérifications communes (envoi entier ou en morceaux) ; renvoie l'emplacement du fichier, ou { ok: false, status, error }. */
async function prepare(id, rawName, declared) {
  const s = ID_RE.test(String(id)) ? sessions.get(id) : null;
  if (s && s.status === 'cancelled') return { ok: false, status: 410, error: 'Envoi annulé' };
  if (!s || s.status !== 'receiving') return { ok: false, status: 404, error: 'Session d\'envoi inconnue ou déjà terminée.' };
  if (s.files >= MAX_FILES_PER_SESSION) return { ok: false, status: 413, error: `Trop de fichiers (maximum ${MAX_FILES_PER_SESSION} par envoi).` };

  const parsed = parseName(rawName);
  if (parsed.error) return { ok: false, status: 415, error: parsed.error };

  const MAX_FILE_BYTES = maxFileBytes();
  if (declared > MAX_FILE_BYTES) return { ok: false, status: 413, error: `Fichier trop gros (maximum ${Math.round(MAX_FILE_BYTES / 1048576)} Mo).` };

  // Archive : reçue à part (dossier caché de la session), puis extraite dans la session (voir plus bas)
  const groupDir = parsed.archive ? path.join(stagingRoot(), id, '.incoming') : path.join(stagingRoot(), id, parsed.group);
  const target = await freePath(parsed.archive ? path.join(groupDir, parsed.file) : path.join(groupDir, ...parsed.rel));
  // Garde-fou : on reste forcément dans le dossier de la session
  if (!path.resolve(target).startsWith(path.resolve(stagingRoot(), id) + path.sep)) return { ok: false, status: 400, error: 'Chemin refusé.' };
  await fs.ensureDir(path.dirname(target));
  return { s, parsed, target, partial: `${target}.part` };
}

/**
 * Reçoit UN morceau d'un gros fichier : écrit à la suite des précédents. Un morceau interrompu est effacé et peut être renvoyé ;
 * « received » dit toujours où reprendre. Au dernier morceau, l'archive est ouverte APRÈS la réponse (un proxy coupe les réponses
 * trop longues) : le navigateur demande ensuite le résultat (partResult).
 * @param {{key: string, offset: number, total: number}} part  key : tirée au sort par le navigateur pour ce fichier
 */
async function receivePart(id, rawName, req, { key, offset, total }) {
  if (!/^[a-z0-9]{8,40}$/i.test(String(key || '')) || !Number.isSafeInteger(offset) || !Number.isSafeInteger(total) || offset < 0 || total <= 0) return { ok: false, status: 400, error: 'Morceau illisible.' };
  let s = ID_RE.test(String(id)) ? sessions.get(id) : null;
  if (s && s.req && s.status === 'receiving') return { ok: false, status: 409, error: 'Un morceau est déjà en cours de réception.', busy: true };
  let f = s && s.part;
  if (f && f.key === key && (f.settling || f.result)) return { ok: true, received: f.total, complete: true }; // réponse perdue en route : déjà complet
  if (!f || f.key !== key) {
    if (offset) return { ok: false, status: 409, error: 'Envoi à reprendre depuis le début.', received: 0 };
    if (f && f.settling) return { ok: false, status: 409, error: 'Un fichier est encore en cours d\'ouverture.', busy: true };
    const p = await prepare(id, rawName, total);
    if (p.error) return p;
    if (f) await fs.remove(f.partial).catch(() => {}); // le précédent n'a jamais été fini
    s = p.s;
    f = s.part = { key, parsed: p.parsed, target: p.target, partial: p.partial, total, received: 0, startedAt: Date.now(), settling: false, result: null };
    s.current = { name: path.basename(f.target), received: 0, total, startedAt: f.startedAt };
  }
  if (s.status !== 'receiving') return { ok: false, status: 410, error: 'Envoi annulé' };
  if (offset !== f.received) return { ok: false, status: 409, error: 'Morceau inattendu.', received: f.received };

  s.req = req;
  s.lastActivity = Date.now();
  let written = 0;
  try {
    await new Promise((resolve, reject) => {
      const out = fs.createWriteStream(f.partial, offset ? { flags: 'r+', start: offset } : {});
      let failed = false; let err = null;
      const fail = (e) => { if (!failed) { failed = true; err = e; out.destroy(); } };
      req.on('data', (chunk) => {
        written += chunk.length;
        s.current.received = offset + written;
        s.lastActivity = Date.now();
        if (offset + written > f.total) fail(new Error('Morceau trop long'));
      });
      req.on('aborted', () => fail(new Error('Envoi interrompu')));
      req.on('error', fail);
      out.on('error', fail);
      out.on('close', () => (failed ? reject(err) : resolve())); // fichier refermé : on peut le raccourcir sans risque
      if (req.destroyed) { fail(new Error('Envoi interrompu')); return; } // coupé pendant les vérifications
      req.pipe(out);
    });
    const declared = Number(req.headers['content-length']);
    if (!written || (declared && written !== declared)) throw new Error('Envoi incomplet');
  } catch (err) {
    s.req = null;
    s.lastActivity = Date.now();
    if (s.status === 'cancelled') return { ok: false, status: 410, error: 'Envoi annulé' };
    await fs.truncate(f.partial, offset).catch(() => {}); // le morceau à moitié reçu est effacé
    if (s.current) s.current.received = offset;
    return { ok: false, status: 500, error: err.message, received: offset };
  }
  s.req = null;
  if (s.status === 'cancelled') return { ok: false, status: 410, error: 'Envoi annulé' };
  if (s.part !== f) return { ok: false, status: 410, error: 'Envoi annulé' }; // abandonné entre-temps (dropPart)
  f.received = offset + written;
  if (f.received < f.total) return { ok: true, received: f.received };
  f.settling = true;
  (async () => {
    await fs.move(f.partial, f.target);
    return settle(s, f.parsed, f.target, f.total, f.startedAt);
  })().catch((err) => { s.current = null; return { ok: false, status: 500, error: err.message }; })
    .then((r) => { f.result = s.status === 'cancelled' ? { ok: false, status: 410, error: 'Envoi annulé' } : r; f.settling = false; s.lastActivity = Date.now(); });
  return { ok: true, received: f.received, complete: true };
}

/** Résultat d'un fichier envoyé en morceaux, une fois complet (archive ouverte ou refusée). */
function partResult(id, key) {
  const s = ID_RE.test(String(id)) ? sessions.get(id) : null;
  if (s && s.status === 'cancelled') return { done: true, error: 'Envoi annulé' };
  const f = s && s.part;
  if (!f || f.key !== key) return { done: true, error: 'Session d\'envoi inconnue ou déjà terminée.' };
  if (!f.result) return { done: false };
  return f.result.ok ? { done: true, extracted: f.result.extracted || null } : { done: true, error: f.result.error };
}

/** Le navigateur renonce à un fichier envoyé en morceaux (bouton Arrêter) : ce qui en est arrivé est effacé, le reste de l'envoi est gardé. */
async function dropPart(id) {
  const s = ID_RE.test(String(id)) ? sessions.get(id) : null;
  const f = s && s.part;
  if (!f || f.settling || f.result) return { ok: true };
  if (s.req) { try { s.req.destroy(); } catch (e) { /* déjà fermée */ } }
  for (let i = 0; i < 40 && s.req; i++) await new Promise((r) => setTimeout(r, 50));
  if (s.part === f) { s.part = null; s.current = null; }
  await fs.remove(f.partial).catch(() => {});
  return { ok: true };
}

/** Fichier entièrement reçu : une archive est ouverte, un morceau compté dans son dossier. */
async function settle(s, parsed, target, written, startedAt) {
  const { id } = s;
  if (parsed.archive) {
    // Extraction tout de suite : une archive sans audio, abîmée ou protégée est signalée sur sa ligne, comme un fichier refusé
    s.current = { name: path.basename(target), received: written, total: written, startedAt, extracting: true };
    let x;
    try {
      x = await require('./uploadArchive').extract({
        file: target, destRoot: path.join(stagingRoot(), id), clean: cleanSegment, freePath,
        maxBytes: archiveMaxBytes(), maxFiles: Math.max(0, MAX_FILES_PER_SESSION - s.files)
      });
    } catch (err) {
      s.current = null;
      await fs.remove(path.dirname(target)).catch(() => {});
      log(`${i18n.t('log.upload_archive_refused_x_x', path.basename(target), err.message)}`);
      return { ok: false, status: err.user ? 422 : 500, error: err.user ? err.message : i18n.t('batch.archive_unreadable') };
    }
    await fs.remove(path.dirname(target)).catch(() => {}); // .incoming : l'archive (un fichier à la fois)
    s.current = null;
    s.bytes = (s.bytes || 0) + written;
    s.lastActivity = Date.now();
    s.files += x.files;
    for (const [name, n] of x.groups) {
      let g = s.groups.get(name);
      if (!g) { g = { name, files: 0, status: 'waiting' }; s.groups.set(name, g); }
      g.files += n;
    }
    log(`${i18n.t('log.upload_archive_extracted_x_x_x', path.basename(target), x.audio, x.groups.size)}`);
    return { ok: true, name: path.basename(target), extracted: { audio: x.audio, folders: [...x.groups.keys()], ignored: x.ignored } };
  }
  s.current = null;
  s.bytes = (s.bytes || 0) + written;
  s.lastActivity = Date.now();
  // Vitesse réelle de réception, pour comprendre un envoi lent (réseau, disque…)
  const secs = Math.max(0.001, (Date.now() - startedAt) / 1000);
  log(`${i18n.t('log.upload_received_x_x_mb_in', path.basename(target), (written / 1048576).toFixed(1), secs < 10 ? secs.toFixed(1) : Math.round(secs), (written / 1048576 / secs).toFixed(1))}`);

  s.files++;
  let g = s.groups.get(parsed.group);
  if (!g) { g = { name: parsed.group, files: 0, status: 'waiting' }; s.groups.set(parsed.group, g); }
  g.files++;
  return { ok: true, name: path.basename(target) };
}

/** Lance l'import des dossiers reçus (en arrière-plan) ; renvoie tout de suite. */
function finish(id) {
  const s = ID_RE.test(String(id)) ? sessions.get(id) : null;
  if (s && s.status === 'receiving' && stalled(s)) { fs.remove(s.part.partial).catch(() => {}); s.part = null; s.current = null; } // resté en plan : le reste peut être importé
  if (!s) return { ok: false, status: 404, error: 'Session d\'envoi inconnue.' };
  if (s.status !== 'receiving') return { ok: true, session: publicView(s) }; // déjà lancé
  if (s.current) return { ok: false, status: 409, error: 'Un fichier est encore en cours de réception : arrête d\'abord l\'envoi, ou attends la fin de ce fichier.' };
  if (!s.files) {
    transition('upload', s, 'error');
    fs.remove(path.join(stagingRoot(), id)).catch(() => {});
    return { ok: false, status: 400, error: 'Aucun fichier reçu.' };
  }
  transition('upload', s, 'queued');
  runImport(s).catch((err) => { transition('upload', s, 'error'); log(`${i18n.t('log.upload_import_x_x', id, err.message)}`); });
  return { ok: true, session: publicView(s) };
}

/**
 * Annule un envoi en cours de réception : le fichier en cours est interrompu, rien n'est importé et les fichiers déjà reçus
 * sont effacés. Les demandes suivantes du navigateur reçoivent « Envoi annulé » (410) et il s'arrête.
 */
async function cancel(id) {
  const s = ID_RE.test(String(id)) ? sessions.get(id) : null;
  if (!s) return { ok: false, status: 404, error: 'Session d\'envoi inconnue.' };
  if (s.status !== 'receiving') return { ok: false, status: 409, error: 'Cet envoi est déjà en cours d\'import : il ne peut plus être annulé.' };
  transition('upload', s, 'cancelled');
  if (s.req) { try { s.req.destroy(); } catch (e) { /* déjà fermée */ } }
  await new Promise((r) => setTimeout(r, 300)); // laisse le fichier en cours se fermer
  await fs.remove(path.join(stagingRoot(), id)).catch(() => {});
  log(`${i18n.t('log.upload_cancelled_x_file_s_already', s.files)}`);
  return { ok: true, session: publicView(s) };
}

async function runImport(s) {
  transition('upload', s, 'importing');
  let failures = 0;
  for (const g of s.groups.values()) {
    const dir = path.join(stagingRoot(), s.id, g.name);
    transition('uploadFolder', g, 'importing');
    if (!(await fs.pathExists(dir))) { transition('uploadFolder', g, 'error'); g.message = 'Dossier introuvable.'; failures++; continue; }
    // Seuls des fichiers de pochette, sans audio : rien à importer
    if (!(await hasAudio(dir))) { transition('uploadFolder', g, 'error'); g.message = 'Aucun fichier audio.'; failures++; await fs.remove(dir).catch(() => {}); continue; }
    log(`${i18n.t('log.import_of_uploaded_files_x_x', g.name, g.files)}`);
    // Même chemin que pour un téléchargement terminé : tri par les tags (Beets), secours manuel, scan Plex
    const result = await processWithBeets({
      mode: 'album',
      parentDir: path.posix.join('_uploads', s.id, g.name),
      filename: '',
      meta: {},
      searchQuery: g.name
    });
    if (result && result.imported) {
      transition('uploadFolder', g, 'done');
      g.destination = result.destination || null;
    } else {
      transition('uploadFolder', g, 'error');
      g.message = 'Beets n\'a pas pu importer ce dossier (voir les logs). Les fichiers restent dans le dossier d\'envoi.';
      failures++;
    }
  }
  transition('upload', s, failures ? 'error' : 'done');
  // Plus rien d'audio dans la session (tout est importé) : on retire le dossier
  const root = path.join(stagingRoot(), s.id);
  if (!(await hasAudio(root))) await fs.remove(root).catch(() => {});
}

async function hasAudio(dir) {
  try {
    for (const e of await fs.readdir(dir, { withFileTypes: true })) {
      const full = path.join(dir, e.name);
      if (e.isDirectory() ? await hasAudio(full) : AUDIO_RE.test(e.name)) return true;
    }
  } catch { /* dossier absent */ }
  return false;
}

/** Au démarrage : efface les envois abandonnés ou restés là après un redémarrage (plus de 24 h). */
async function cleanupStale() {
  try {
    if (!(await fs.pathExists(stagingRoot()))) return;
    for (const name of await fs.readdir(stagingRoot())) {
      const full = path.join(stagingRoot(), name);
      const st = await fs.stat(full).catch(() => null);
      if (st && Date.now() - st.mtimeMs > STALE_MS) {
        await fs.remove(full);
        log(`${i18n.t('log.abandoned_upload_deleted_x', name)}`);
      }
    }
  } catch (err) {
    log(`${i18n.t('log.uploads_cleanup_x', err.message)}`);
  }
}

module.exports = { start, receiveFile, receivePart, partResult, dropPart, finish, cancel, state, cleanupStale, _internals: { parseName, cleanSegment, get STAGING_ROOT() { return stagingRoot(); } } };
