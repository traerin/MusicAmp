/**
 * « Ce n'est pas le bon morceau » : un morceau téléchargé sans erreur, mais dont l'audio n'est pas celui demandé.
 *
 * Depuis le lecteur (menu « … » d'un morceau) ou la page Téléchargements › Historique :
 *   1. le fichier Soulseek d'où vient ce morceau est écarté pour toujours (rejectedSources.js) : il ne sera plus choisi ;
 *   2. le mauvais fichier est mis de côté dans « .a-supprimer » à la racine du dossier de musique (rien n'est effacé :
 *      Outils › « Vider .a-supprimer »), retiré de Beets, puis le serveur multimédia est rescanné ;
 *   3. le morceau est demandé à nouveau, comme « Trouver en ligne » du lecteur (même file d'attente, même suivi).
 *
 * La source est retrouvée par l'historique des téléchargements. Un morceau qui n'y est pas (historique vidé, fichier
 * ajouté à la main) est quand même mis de côté et redemandé, mais sans source à écarter : la réponse le dit.
 */
const path = require('path');
const fs = require('fs-extra');
const { execFile } = require('child_process');
const { promisify } = require('util');
const fuzzball = require('fuzzball');
const i18n = require('./i18n');
const { log } = require('./logger');
const { HttpError, cleanTrackTitle, stripAccents } = require('./helpers');
const history = require('./downloadHistory');
const rejected = require('./rejectedSources');
const profiles = require('./libraryProfiles');

const execFileAsync = promisify(execFile);
const TRASH_NAME = '.a-supprimer'; // même dossier que les outils de nettoyage (scripts/library-health.js)
const SIDECAR_ART_REGEX = /^(cover|folder|front|albumart|album)\.(jpe?g|png)$/i;
const AUDIO_FILE_REGEX = /\.(mp3|flac|wav|aiff?|m4a|aac|ogg|opus|wma|alac)$/i;

const fold = (v) => stripAccents(String(v || '').normalize('NFC')).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const key = (v) => cleanTrackTitle(String(v || '').split(/[\\/]/).pop()).replace(/\s+/g, ' ').trim();
const sameFile = (a, b) => path.resolve(String(a || '')).normalize('NFC') === path.resolve(String(b || '')).normalize('NFC');
/** Artistes « compatibles » : l'un contient l'autre (« Orelsan » / « Orelsan feat Gringe »). */
const artistFits = (a, b) => { const x = fold(a); const y = fold(b); return !x || !y || x.includes(y) || y.includes(x); };

/** Indice du nom (parmi names) qui correspond le mieux au titre ou au fichier local, ou -1. */
function bestName(names, title, localFile) {
  const wanted = [key(title), key(localFile)].filter(Boolean);
  if (!wanted.length || !names.length) return -1;
  const keys = names.map(key);
  let i = keys.findIndex((k) => wanted.includes(k));
  if (i >= 0) return i;
  i = keys.findIndex((k) => k && wanted.some((w) => k.includes(w) || w.includes(k)));
  if (i >= 0) return i;
  let best = -1; let score = 0;
  keys.forEach((k, j) => { const s = Math.max(...wanted.map((w) => fuzzball.token_set_ratio(k, w))); if (s > score) { score = s; best = j; } });
  return score >= 85 ? best : -1;
}

/** Ligne de l'historique d'où vient ce fichier (ou ce titre), ou null. */
function findEntry({ file, title, artist }) {
  const all = history.list();
  if (file) {
    const hit = all.find((e) => (e.libraryFiles || []).some((f) => sameFile(f, file)));
    if (hit) return hit;
  }
  // Fichier déplacé depuis (informations modifiées, changement de profil…) : par le titre et l'artiste
  const t = fold(title);
  if (!t) return null;
  const track = all.find((e) => e.mode === 'track' && fold(e.title) === t && artistFits(e.artist, artist));
  if (track) return track;
  return all.find((e) => e.mode === 'album' && artistFits(e.artist, artist) && bestName(e.tracks || [], title, '') >= 0) || null;
}

/** Fichier(s) Soulseek d'où vient ce morceau, d'après la ligne de l'historique. */
function sourcesOf(entry, { file, title }) {
  if (!entry) return [];
  const exact = Array.isArray(entry.sourceFiles) ? entry.sourceFiles.filter((f) => f && (f.name || f.path)) : [];
  if (exact.length) {
    if (exact.length === 1) return exact;
    const i = bestName(exact.map((f) => f.name || f.path), title, file);
    return i >= 0 ? [exact[i]] : [];
  }
  // Ligne ancienne : seulement les noms de fichiers et la (les) source(s)
  const names = Array.isArray(entry.tracks) ? entry.tracks : [];
  const i = names.length === 1 ? 0 : bestName(names, title, file);
  if (i < 0) return [];
  const users = (Array.isArray(entry.sources) && entry.sources.length ? entry.sources.map((s) => s.username) : [entry.username]).filter(Boolean);
  return users.map((username) => ({ username, name: names[i] }));
}

/** Met un fichier de la bibliothèque dans « .a-supprimer » (même chemin relatif, rien n'est écrasé). */
async function setAside(file, { quiet = false } = {}) { // quiet : l'appelant dit lui-même ce qui s'est passé
  const prof = profiles.forPath(file);
  const root = path.resolve(prof.musicDir);
  const resolved = path.resolve(file);
  const rel = path.relative(root, resolved);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel) || rel.split(path.sep)[0] === TRASH_NAME || !AUDIO_FILE_REGEX.test(resolved)) {
    throw new HttpError(409, i18n.t('player.wrong_track_outside_library'));
  }
  const stamp = new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-');
  let dest = path.join(root, TRASH_NAME, stamp, rel);
  if (await fs.pathExists(dest)) dest = `${dest}.${Date.now()}`;
  await fs.move(resolved, dest);
  if (!quiet) log(i18n.t('log.wrong_track_set_aside_x_x', resolved, dest));
  // Dossier de l'album vidé (il ne reste qu'une pochette) : retiré, comme pour la poubelle des téléchargements
  for (let dir = path.dirname(resolved); dir.startsWith(root + path.sep); dir = path.dirname(dir)) {
    try {
      const left = await fs.readdir(dir);
      if (left.length && !left.every((n) => SIDECAR_ART_REGEX.test(n))) break;
      for (const n of left) await fs.move(path.join(dir, n), path.join(path.dirname(dest), n), { overwrite: false }).catch(() => fs.remove(path.join(dir, n)));
      await fs.rmdir(dir);
    } catch (e) { break; }
  }
  // Retiré de la base Beets (sinon un nouvel import serait pris pour un doublon), à son tour dans la file Beets
  await require('./postProcess').runBeetsExclusive(() => execFileAsync('beet', ['-c', prof.beetsConfig, 'remove', '-f', `path:${resolved}`])
    .catch((err) => log(i18n.t('log.beets_entry_not_removed_for_x', resolved, err.message))));
  require('./postProcess').triggerLibraryScan(prof).catch(() => {});
  return { dest, profile: prof };
}

/**
 * @param {object} o
 * @param {string|null} o.file      fichier de la bibliothèque (chemin vu par MusicAmp), ou null s'il est introuvable
 * @param {string} o.title, o.artist, o.album, o.year   morceau à redemander
 * @param {object|null} o.entry     ligne de l'historique, si déjà connue
 * @param {string|null} o.profileId profil de bibliothèque où le redemander
 */
async function report({ file, title, artist, album = '', year = null, entry = null, profileId = null }) {
  if (!String(title || '').trim()) throw new HttpError(400, i18n.t('common.unknown_title'));
  const line = entry || findEntry({ file, title, artist });
  const sources = sourcesOf(line, { file, title });
  // Ce qu'il faut redemander, c'est ce qui avait été demandé, pas ce que dit le mauvais fichier : ses tags (et donc ce que
  // le lecteur affiche) sont ceux de l'autre morceau (« Batara Gang » au lieu d'« Orelsan »). La ligne de l'historique
  // garde la demande d'origine : morceau seul, tout ; album, l'artiste et l'album (le titre reste celui du morceau).
  if (line && line.mode === 'track') {
    artist = line.artist || artist; title = line.title || title; album = line.album || album; year = line.year || year;
  } else if (line) {
    artist = line.artist || artist; album = line.album || line.title || album; year = line.year || year;
  }
  for (const s of sources) rejected.add({ ...s, artist, title });
  if (!sources.length) log(i18n.t('log.wrong_track_source_unknown_x', `${artist} - ${title}`));

  let setAsideTo = null; let prof = null;
  if (file && await fs.pathExists(file)) ({ dest: setAsideTo, profile: prof } = await setAside(file));
  if (line && file) history.removeSelection([{ id: line.id, files: (line.libraryFiles || []).filter((f) => sameFile(f, file)) }]);

  const ext = require('./extApi');
  const pid = profileId || (prof && prof.id) || null;
  // « Vidéo YouTube » : album de remplacement d'un résultat vidéo, pas un vrai album (il ne doit pas être imposé aux tags)
  const realAlbum = /^(vid[ée]o youtube|youtube video)\b/i.test(String(album || '').trim()) ? '' : album;
  const { request } = ext.addRequest({ ...ext.PLAYER_KEY, profileId: pid }, { kind: 'track', artist, title, album: realAlbum, year: Number(year) || undefined });
  try { require('./playerLibrary').libraryChanged(); } catch (e) { /* lecteur indisponible */ }
  log(i18n.t('log.wrong_track_reported_x_x', `${artist} - ${title}`, sources.map((s) => s.username).filter(Boolean).join(', ') || '?'));
  return { sources: sources.map((s) => ({ username: s.username || '', name: s.name || String(s.path || '').split(/[\\/]/).pop() })), setAside: setAsideTo, requestId: request.id };
}

/** Depuis l'historique : ligne `id`, fichier n° i (0 par défaut). Titre et artiste : ceux du fichier si possible. */
async function fromHistory(id, i = 0) {
  const entry = history.list().find((e) => e.id === id);
  if (!entry) throw new HttpError(404, i18n.t('server.request_not_found'));
  const file = (entry.libraryFiles || [])[Number(i) || 0] || null;
  let title = entry.mode === 'track' ? entry.title : '';
  const artist = entry.artist;
  // Album : titre du morceau lu dans le fichier (l'artiste et l'album restent ceux de la demande, voir report)
  const tags = file && !title ? readTags(file) : null;
  if (tags) title = tags.title || title;
  if (!title && file) title = cleanTrackTitle(path.basename(file)).replace(/\s+/g, ' ');
  return report({ file, title, artist, album: entry.mode === 'album' ? entry.album || entry.title : entry.album, year: entry.year, entry });
}

/** Titre et artiste écrits dans le fichier (null si illisible). */
function readTags(file) {
  let taglib; try { taglib = require('./taglibFix')(); } catch (e) { return null; }
  let f = null;
  try {
    f = taglib.File.createFromPath(file);
    return { title: f.tag.title || '', artist: (f.tag.performers || [])[0] || '' };
  } catch (e) { return null; } finally { try { if (f) f.dispose(); } catch (e) { /* déjà fermé */ } }
}

module.exports = { report, fromHistory, setAside, _internals: { bestName, sourcesOf, findEntry } };
