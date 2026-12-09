#!/usr/bin/env node
const i18n = require('../src/i18n');
/**
 * Repasse sur toute la bibliothèque musicale : vérifie l'organisation Artiste / Album (Année) / piste - titre,
 * identifie chaque album sur MusicBrainz pour corriger les tags (artiste, album, année, titres, numéros de piste),
 * puis renomme et déplace les fichiers en conséquence.
 *
 * Trois étapes, volontairement séparées :
 *
 *   1) node /app/scripts/library-audit.js scan [options]
 *        Parcourt la bibliothèque, interroge MusicBrainz et écrit un PLAN (data/library-audit/plan-….json) et un
 *        RAPPORT lisible (plan-….txt). NE MODIFIE RIEN. À relire avant de continuer.
 *
 *   2) node /app/scripts/library-audit.js apply [plan.json] [--yes]
 *        Sans --yes : résumé de ce qui serait fait. Avec --yes : écrit les tags, déplace les fichiers (et leurs
 *        pochettes / .cue / .lrc), supprime les dossiers devenus vides, met la base Beets à jour, relance un scan Plex.
 *        Un JOURNAL (data/library-audit/journal-….json) garde les anciens chemins et anciens tags.
 *
 *   3) node /app/scripts/library-audit.js undo [journal.json] [--yes]
 *        Remet les fichiers et les tags comme avant (d'après le journal).
 *
 * Options de scan :
 *   --artist "Air"        ne traite que les fichiers dont le chemin contient ce texte (pour essayer sur un artiste)
 *   --no-musicbrainz      pas de recherche MusicBrainz : seulement les chemins, d'après les tags déjà présents
 *   --min-score 88        seuil de ressemblance (0-100) pour accepter un album MusicBrainz (défaut 88)
 *   --dir /chemin         autre dossier que MUSIC_DIR
 * Options d'apply :
 *   --no-tags             ne touche pas aux tags, seulement aux chemins
 *   --no-beets            ne touche pas à la base Beets
 *   --only "Air"          n'applique que les albums dont le chemin / titre contient ce texte
 *
 * Règle de nommage (la même que la config Beets recommandée) :
 *   Album :       Artiste d'album / Album (Année) / [disque-]NN - Titre.ext
 *   Compilation : Compilations / Album (Année) / [disque-]NN - Titre.ext
 *   Morceau seul (sans album) : Artiste / Singles / Titre.ext
 *
 * Sécurité : le plan ne s'applique qu'aux fichiers inchangés depuis le scan ; rien n'est jamais écrasé (si la
 * destination existe, le fichier est laissé en place et signalé) ; rien en dehors du dossier de la bibliothèque.
 */
const path = require('path');
const fs = require('fs-extra');
const axios = require('axios');
const fuzzball = require('fuzzball');
const { execFile } = require('child_process');
const { promisify } = require('util');

const execFileAsync = promisify(execFile);
let config = {};
try { config = require('../src/config'); } catch (e) { /* lancé hors du projet : variables d'environnement seulement */ }

// =============================================================================
// RÉGLAGES
// =============================================================================

const ROOT = path.resolve(argValue('--dir') || process.env.MUSIC_DIR || config.MUSIC_DIR || '/NAS/Musique');
const DATA_DIR = process.env.LIBRARY_AUDIT_DIR || path.join(__dirname, '..', 'data', 'library-audit');
const BEETS_CONFIG = process.env.BEETS_CONFIG || config.BEETS_CONFIG || '/app/beets-config.yaml';
const MB_BASE = (process.env.MB_BASE_URL || 'https://musicbrainz.org/ws/2').replace(/\/+$/, '');
const MB_HEADERS = config.MUSICBRAINZ_HEADERS || { 'User-Agent': 'MusicAutomationApp/1.0.0 ( contact@example.com )' };
const MB_DELAY_MS = Number(process.env.MB_DELAY_MS ?? 1100); // MusicBrainz : 1 requête par seconde
const AUDIO = /\.(mp3|flac|m4a|aac|ogg|opus|wma|wav)$/i;
const SIDECAR = /\.(jpe?g|png|cue|lrc|nfo|txt|log|m3u8?)$/i;
const VARIOUS = 'Various Artists';

function argValue(name) {
  const i = process.argv.indexOf(name);
  return i > -1 ? process.argv[i + 1] : null;
}
const hasFlag = (name) => process.argv.includes(name);
const MIN_SCORE = Number(argValue('--min-score') || 88);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const nfc = (s) => String(s ?? '').normalize('NFC');
const stripAccents = (s) => String(s ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '');
/** Forme comparable : sans accents, casse ni ponctuation. */
const norm = (s) => stripAccents(s).toLowerCase().replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, ' ').trim();
const tidy = (s) => nfc(s).replace(/\s+/g, ' ').trim();
const stripFeat = (s) => tidy(s).replace(/\s+[(\[]?\s*(feat\.?|ft\.?|featuring)\s+.*$/i, '').trim();

function isInside(root, target) {
  const rel = path.relative(path.resolve(root), path.resolve(target));
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

// =============================================================================
// NOMS DE FICHIERS (mêmes remplacements que Beets par défaut)
// =============================================================================

function safeName(value, max = 200) {
  let s = nfc(value)
    .replace(/[\\/]/g, '_')
    .replace(/[\x00-\x1f]/g, '_')
    .replace(/[<>:"?*|]/g, '_')
    .replace(/^\./, '_')
    .replace(/\.$/, '_')
    .trim();
  while (Buffer.byteLength(s) > max) s = s.slice(0, -1);
  return s || '_';
}

function pad2(n) { return String(n).padStart(2, '0'); }

/** Chemin relatif voulu pour un fichier : { dir: [..], file } */
function targetFor(t, ext) {
  const albumFolder = (name, year) => safeName(`${name}${year ? ` (${year})` : ''}`);
  if (!t.album) {
    return { dir: [safeName(t.albumartist || t.artist), 'Singles'], file: `${safeName(t.title)}${ext}` };
  }
  const top = t.compilation ? 'Compilations' : safeName(t.albumartist || t.artist);
  const prefix = `${t.discTotal > 1 && t.disc ? `${t.disc}-` : ''}${t.track ? `${pad2(t.track)} - ` : ''}`;
  return { dir: [top, albumFolder(t.album, t.year)], file: `${safeName(prefix + t.title, 200)}${ext}` };
}

// =============================================================================
// LECTURE / ÉCRITURE DES TAGS
// =============================================================================

function loadTaglib() {
  try { return require('../src/taglibFix')(); } catch (e) { return require(path.join(__dirname, '..', 'node_modules', 'node-taglib-sharp')); }
}
const taglib = loadTaglib();

function readTags(file) {
  let f = null;
  try {
    f = taglib.File.createFromPath(file);
    const t = f.tag;
    return {
      title: tidy(t.title),
      artist: tidy(t.joinedPerformers),
      albumartist: tidy(t.joinedAlbumArtists),
      album: tidy(t.album),
      year: t.year || 0,
      track: t.track || 0,
      trackTotal: t.trackCount || 0,
      disc: t.disc || 0,
      discTotal: t.discCount || 0,
      compilation: Boolean(t.isCompilation),
      mbRelease: t.musicBrainzReleaseId || ''
    };
  } finally {
    if (f) try { f.dispose(); } catch (e) { /* déjà libéré */ }
  }
}

/** Écrit les champs demandés (clés de readTags). */
function writeTags(file, fields) {
  const f = taglib.File.createFromPath(file);
  try {
    const t = f.tag;
    if ('title' in fields) t.title = fields.title;
    if ('artist' in fields) t.performers = fields.artist ? [fields.artist] : [];
    if ('albumartist' in fields) t.albumArtists = fields.albumartist ? [fields.albumartist] : [];
    if ('album' in fields) t.album = fields.album;
    if ('year' in fields) t.year = fields.year || 0;
    if ('track' in fields) t.track = fields.track || 0;
    if ('trackTotal' in fields) t.trackCount = fields.trackTotal || 0;
    if ('disc' in fields) t.disc = fields.disc || 0;
    if ('discTotal' in fields) t.discCount = fields.discTotal || 0;
    if ('compilation' in fields) t.isCompilation = Boolean(fields.compilation);
    if ('mbRelease' in fields) t.musicBrainzReleaseId = fields.mbRelease || '';
    f.save();
  } finally {
    try { f.dispose(); } catch (e) { /* déjà libéré */ }
  }
}

// =============================================================================
// MUSICBRAINZ
// =============================================================================

const cacheFile = path.join(DATA_DIR, 'mb-cache.json');
let mbCache = {};
let lastMb = 0;

function loadCache() {
  try { mbCache = JSON.parse(fs.readFileSync(cacheFile, 'utf8')); } catch (e) { mbCache = {}; }
}
function saveCache() {
  try {
    fs.ensureDirSync(DATA_DIR);
    fs.writeFileSync(cacheFile, JSON.stringify(mbCache));
  } catch (e) { /* le cache est facultatif */ }
}

async function mbGet(endpoint, params) {
  const key = `${endpoint}?${new URLSearchParams(params).toString()}`;
  if (mbCache[key]) return mbCache[key];
  for (let attempt = 1; attempt <= 4; attempt++) {
    const wait = lastMb + MB_DELAY_MS - Date.now();
    if (wait > 0) await sleep(wait);
    lastMb = Date.now();
    try {
      const { data } = await axios.get(`${MB_BASE}/${endpoint}`, { params: { ...params, fmt: 'json' }, headers: MB_HEADERS, timeout: 20000 });
      mbCache[key] = data;
      return data;
    } catch (err) {
      const status = err.response?.status;
      if (attempt === 4 || (status && status < 500 && status !== 429)) throw err;
      await sleep(2000 * attempt);
    }
  }
  return null;
}

const creditName = (credit) => (credit || []).map((c) => (c.name || c.artist?.name || '') + (c.joinphrase || '')).join('').trim();
const luceneEscape = (s) => String(s).replace(/(["\\])/g, '\\$1');

function mbTracksOf(release) {
  const tracks = [];
  for (const medium of release.media || []) {
    for (const tr of medium.tracks || []) {
      tracks.push({
        disc: medium.position || 1,
        number: tr.position || Number(tr.number) || 0,
        title: tidy(tr.title || tr.recording?.title),
        artist: tidy(creditName(tr['artist-credit']) || '')
      });
    }
  }
  return tracks;
}

/** Associe chaque fichier local à une piste MusicBrainz (appariement glouton par ressemblance des titres). */
function matchTracks(files, mbTracks) {
  const pairs = [];
  files.forEach((f, i) => {
    mbTracks.forEach((t, j) => {
      let score = fuzzball.ratio(norm(f.guessTitle), norm(t.title));
      if (f.tags.track && f.tags.track === t.number && (!f.disc || f.disc === t.disc)) score += 12;
      pairs.push({ i, j, score });
    });
  });
  pairs.sort((a, b) => b.score - a.score);
  const usedFile = new Set();
  const usedTrack = new Set();
  const result = new Map();
  for (const p of pairs) {
    if (p.score < 80 || usedFile.has(p.i) || usedTrack.has(p.j)) continue;
    usedFile.add(p.i);
    usedTrack.add(p.j);
    result.set(p.i, mbTracks[p.j]);
  }
  return result;
}

/**
 * Cherche l'album sur MusicBrainz. @returns {{release, score, coverage, matches}|null}
 * Choisit, parmi les meilleures sorties, celle qui contient le plus des fichiers locaux (édition standard
 * ou deluxe), puis la plus ancienne.
 */
async function identifyAlbum(group) {
  const artistForSearch = group.compilation ? '' : group.albumartist;
  const query = `release:"${luceneEscape(group.album)}"${artistForSearch ? ` AND artist:"${luceneEscape(artistForSearch)}"` : ''}`;
  const search = await mbGet('release/', { query, limit: 12 });
  const wantedAlbum = norm(group.album);
  const wantedArtist = norm(group.albumartist);

  const candidates = (search?.releases || [])
    .map((r) => {
      const albumSim = fuzzball.ratio(norm(r.title), wantedAlbum);
      const credit = norm(creditName(r['artist-credit']));
      const artistSim = group.compilation || !wantedArtist ? 100 : Math.max(
        fuzzball.ratio(credit, wantedArtist),
        ...(r['artist-credit'] || []).map((c) => fuzzball.ratio(norm(c.artist?.name || c.name), wantedArtist)),
        0
      );
      return { r, albumSim, artistSim, sim: (albumSim * 2 + artistSim) / 3 };
    })
    .filter((c) => c.albumSim >= MIN_SCORE && c.artistSim >= 80)
    .sort((a, b) => {
      const off = (x) => (x.r.status === 'Official' ? 0 : 1);
      return off(a) - off(b) || b.sim - a.sim || String(a.r.date || '9999').localeCompare(String(b.r.date || '9999'));
    })
    .slice(0, 4);

  let best = null;
  for (const c of candidates) {
    const detail = await mbGet(`release/${c.r.id}`, { inc: 'recordings artist-credits release-groups' });
    const tracks = mbTracksOf(detail);
    const matches = matchTracks(group.files, tracks);
    const coverage = matches.size / group.files.length;
    const date = detail.date || '9999';
    const better = !best
      || coverage > best.coverage + 1e-9
      || (Math.abs(coverage - best.coverage) < 1e-9 && date < (best.release.date || '9999'));
    if (better) best = { release: detail, score: Math.round(c.sim), coverage, matches, tracks };
    if (coverage === 1 && tracks.length === group.files.length) break; // édition exacte trouvée
  }
  return best;
}

// =============================================================================
// SCAN
// =============================================================================

async function walk(dir, out = []) {
  for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
    if (entry.name.startsWith('.')) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) await walk(full, out);
    else if (entry.isFile() && AUDIO.test(entry.name)) out.push(full);
  }
  return out;
}

const discFromFolder = (file) => {
  const m = path.basename(path.dirname(file)).match(/(?:cd|disc|disk|disque)\s*0*(\d+)/i);
  return m ? Number(m[1]) : 0;
};
const titleFromFilename = (file) => tidy(path.parse(file).name.replace(/^\s*(?:\d+[-.])?\d{1,3}\s*[-._)]*\s*/, ''));

/** Regroupe les fichiers par album (d'après les tags ; à défaut d'après le dossier). */
function groupFiles(files) {
  const groups = new Map();
  for (const f of files) {
    const t = f.tags;
    const compilation = t.compilation || norm(t.albumartist) === norm(VARIOUS);
    const albumartist = compilation ? VARIOUS : (tidy(t.albumartist) || stripFeat(t.artist));
    let album = t.album;
    let inferred = false;
    const parts = path.relative(ROOT, f.file).split(path.sep);
    const generic = /^(singles?|singletracks|non-album|unknown album|\[unknown album\])$/i.test(parts[parts.length - 2] || '');
    if (!album && parts.length >= 3 && !generic) { // Artiste/Album/fichier sans tag album : on le déduit du dossier
      album = tidy(parts[parts.length - 2].replace(/\s*\((?:19|20)\d{2}\)\s*$/, '').replace(/^(?:19|20)\d{2}\s*-\s*/, ''));
      inferred = true;
    }
    f.inferredAlbum = inferred;
    const key = album ? `${norm(albumartist)}|${norm(album)}` : `single|${f.file}`;
    if (!groups.has(key)) groups.set(key, { key, albumartist, album, compilation, inferred, files: [] });
    const g = groups.get(key);
    g.files.push(f);
    if (inferred) g.inferred = true;
  }
  return Array.from(groups.values());
}

async function planGroup(group, useMusicBrainz) {
  const notes = [];
  const files = group.files;
  files.forEach((f) => { f.disc = f.tags.disc || discFromFolder(f.file); f.guessTitle = f.tags.title || titleFromFilename(f.file); });

  const single = !group.album;
  let mb = null;
  if (useMusicBrainz && !single) {
    const cacheKey = `identify|${group.key}|${files.length}`;
    if (mbCache[cacheKey] === undefined) {
      try {
        const found = await identifyAlbum(group);
        mbCache[cacheKey] = found && found.coverage >= 0.9 ? {
          id: found.release.id, score: found.score, coverage: found.coverage,
          title: tidy(found.release.title), artist: tidy(creditName(found.release['artist-credit'])),
          year: Number((found.release.date || '').slice(0, 4)) || 0,
          discTotal: (found.release.media || []).length,
          tracks: files.map((f, i) => {
            const t = found.matches.get(i);
            return t ? { disc: t.disc, number: t.number, title: t.title, artist: t.artist, total: (found.release.media || []).find((m) => m.position === t.disc)?.['track-count'] || 0 } : null;
          }),
          various: (found.release['artist-credit'] || []).some((c) => norm(c.artist?.name || c.name) === norm(VARIOUS))
        } : null;
      } catch (err) {
        notes.push(`MusicBrainz injoignable (${err.message}) : chemins seulement`);
        mbCache[cacheKey] = undefined;
        mb = null;
      }
      saveCache();
    }
    mb = mbCache[cacheKey] || null;
  }

  // Tags voulus pour chaque fichier
  const planned = files.map((f, i) => {
    const t = f.tags;
    const want = {
      title: f.guessTitle || titleFromFilename(f.file),
      artist: t.artist,
      albumartist: group.albumartist,
      album: group.album,
      year: t.year,
      track: t.track,
      trackTotal: t.trackTotal,
      disc: f.disc,
      discTotal: t.discTotal,
      compilation: group.compilation
    };
    if (mb) {
      const m = mb.tracks[i];
      const compilation = mb.various || group.compilation;
      want.album = mb.title;
      want.albumartist = compilation ? VARIOUS : (mb.artist || group.albumartist);
      want.compilation = compilation;
      want.year = mb.year || want.year;
      want.discTotal = mb.discTotal || want.discTotal;
      want.mbRelease = mb.id;
      if (m) {
        want.title = m.title || want.title;
        want.track = m.number;
        want.disc = m.disc;
        want.trackTotal = m.total || want.trackTotal;
        if (m.artist) want.artist = m.artist;
      }
    }
    if (!want.artist) want.artist = want.albumartist;
    if (!want.albumartist && !single) want.albumartist = stripFeat(want.artist);
    return want;
  });

  // Nombre de disques : le plus grand de ce qu'on sait
  const discTotal = Math.max(...planned.map((p) => p.discTotal || 0), ...planned.map((p) => p.disc || 0), 0);
  planned.forEach((p) => { p.discTotal = discTotal > 1 ? discTotal : (p.discTotal || 0); });

  let status = 'ok';
  const entries = [];
  if (single) {
    // Morceau seul : on a besoin d'au moins un artiste et un titre
    if (!planned[0].artist || !planned[0].title) {
      return { key: group.key, status: 'review', reasonCode: 'no_artist_title', reason: 'Fichier sans artiste ou sans titre : à corriger à la main', album: '', albumartist: '', files: files.map((f) => ({ from: f.file })), notes };
    }
    planned[0].albumartist = planned[0].albumartist || stripFeat(planned[0].artist);
  } else if (!planned[0].albumartist) {
    return { key: group.key, status: 'review', reasonCode: 'unknown_artist', reason: 'Artiste inconnu : à corriger à la main', album: group.album, albumartist: '', files: files.map((f) => ({ from: f.file })), notes };
  }

  // Un album déduit du seul nom de dossier n'est accepté que s'il est confirmé par MusicBrainz
  if (group.inferred && !mb) {
    return { key: group.key, status: 'review', reasonCode: 'album_unconfirmed', reason: 'Tag « album » absent (nom de dossier utilisé) et album non confirmé par MusicBrainz', album: group.album, albumartist: group.albumartist, files: files.map((f) => ({ from: f.file })), notes };
  }

  files.forEach((f, i) => {
    const want = planned[i];
    const target = targetFor(want, path.extname(f.file).toLowerCase());
    const to = path.join(ROOT, ...target.dir, target.file);
    const changes = {};
    const cur = f.tags;
    for (const k of Object.keys(want)) {
      const a = cur[k] ?? (typeof want[k] === 'number' ? 0 : '');
      const b = want[k] ?? '';
      if (a !== b && !(a === '' && b === '') && !(k === 'compilation' && !a && !b)) changes[k] = [a, b];
    }
    // « discTotal » seul n'est pas une raison de réécrire un fichier d'album à disque unique
    if (changes.discTotal && !changes.disc && (changes.discTotal[1] <= 1 && !changes.discTotal[0])) delete changes.discTotal;
    // Compléments sans importance (totaux, numéro de disque d'un album à un seul disque, identifiant MusicBrainz) :
    // on ne réécrit pas un fichier pour ça seul, ils sont ajoutés quand le fichier est modifié pour une vraie raison
    const significant = Object.keys(changes).some((k) => ['title', 'artist', 'albumartist', 'album', 'year', 'track', 'compilation'].includes(k)
      || (k === 'disc' && want.discTotal > 1));
    const samePlace = nfc(to) === nfc(f.file);
    entries.push({ from: f.file, to: samePlace ? f.file : to, tagChanges: significant || !samePlace ? changes : {}, size: f.stat.size, mtimeMs: f.stat.mtimeMs });
  });

  // Doublons de destination dans l'album : le second est laissé en place
  const seen = new Map();
  for (const e of entries) {
    if (e.to === e.from) continue;
    if (seen.has(e.to)) { e.conflict = 'Même destination qu\'un autre fichier de l\'album (doublon ?)'; e.to = e.from; } else seen.set(e.to, e);
  }

  const moved = entries.some((e) => e.to !== e.from);
  const retag = entries.some((e) => Object.keys(e.tagChanges).length > 0);
  if (moved || retag) status = mb ? 'fix' : 'fix-paths';
  if (mb && mb.coverage < 1) notes.push(`${files.length - mb.tracks.filter(Boolean).length} fichier(s) non retrouvé(s) dans la sortie MusicBrainz : ils gardent leurs titres`);

  return {
    key: group.key,
    status,
    album: planned[0].album,
    albumartist: planned[0].albumartist,
    matched: mb ? { id: mb.id, score: mb.score, coverage: Math.round(mb.coverage * 100) } : null,
    files: entries,
    notes
  };
}

async function scan() {
  if (!(await fs.pathExists(ROOT))) fail(`Dossier introuvable : ${ROOT}`);
  const useMb = !hasFlag('--no-musicbrainz');
  const only = argValue('--artist');
  loadCache();

  console.log(`${i18n.t('tools.scanning_x', ROOT)}`);
  let paths = await walk(ROOT);
  if (only) paths = paths.filter((p) => norm(p).includes(norm(only)));
  console.log(`   ${i18n.t('tools.x_audio_file_s_x', paths.length, only ? ` ${i18n.t('tools.for_x', only)}` : '')}`);

  const files = [];
  const unreadable = [];
  for (const file of paths) {
    try { files.push({ file, tags: readTags(file), stat: await fs.stat(file) }); } catch (e) { unreadable.push({ file, error: e.message }); }
  }

  const groups = groupFiles(files);
  console.log(`   ${i18n.t('tools.x_album_s_single_track_s', groups.length, useMb ? ` ${i18n.t('tools.musicbrainz_about_1_s_per_request')}` : '')}`);

  const albums = [];
  let n = 0;
  for (const g of groups) {
    n++;
    if (useMb && n % 10 === 0) console.log(`   … ${n}/${groups.length}`);
    albums.push(await planGroup(g, useMb));
  }
  saveCache();

  const plan = { version: 1, created: new Date().toISOString(), root: ROOT, musicbrainz: useMb, minScore: MIN_SCORE, albums, unreadable };
  fs.ensureDirSync(DATA_DIR);
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const planPath = path.join(DATA_DIR, `plan-${stamp}.json`);
  fs.writeFileSync(planPath, JSON.stringify(plan, null, 1));
  const report = renderReport(plan);
  const reportPath = planPath.replace(/\.json$/, '.txt');
  fs.writeFileSync(reportPath, report.text);

  console.log(report.summary);
  console.log(`
${i18n.t('tools.report_x_plan_x_read_the', reportPath, planPath, path.relative(process.cwd(), __filename) || 'library-audit.js', planPath)}`);
}

function renderReport(plan) {
  const rel = (p) => path.relative(plan.root, p);
  const count = (s) => plan.albums.filter((a) => a.status === s).length;
  const fixFiles = plan.albums.flatMap((a) => a.files).filter((f) => f.to && f.to !== f.from).length;
  const retagFiles = plan.albums.flatMap((a) => a.files).filter((f) => f.tagChanges && Object.keys(f.tagChanges).length).length;
  const summary = [
    `\n===== RÉSULTAT DU SCAN =====`,
    `Albums / morceaux déjà corrects        : ${count('ok')}`,
    `À corriger (avec MusicBrainz)          : ${count('fix')}`,
    `À corriger (chemins seulement)         : ${count('fix-paths')}`,
    `À vérifier à la main (non modifiés)    : ${count('review')}`,
    `Fichiers à déplacer / renommer         : ${fixFiles}`,
    `Fichiers dont les tags changeraient    : ${retagFiles}`,
    plan.unreadable.length ? `Fichiers illisibles (ignorés)           : ${plan.unreadable.length}` : null
  ].filter(Boolean).join('\n');

  const lines = [`RAPPORT DE LA REPASSE BIBLIOTHÈQUE — ${plan.created}`, `Dossier : ${plan.root}`, `MusicBrainz : ${plan.musicbrainz ? `oui (seuil ${plan.minScore})` : 'non'}`, summary, ''];
  const section = (title, list, detail) => {
    if (!list.length) return;
    lines.push('', `----- ${title} (${list.length}) -----`);
    list.forEach((a) => { lines.push(...detail(a)); });
  };
  section('À VÉRIFIER À LA MAIN — rien ne sera modifié', plan.albums.filter((a) => a.status === 'review'), (a) =>
    [`• ${a.albumartist ? `${a.albumartist} — ` : ''}${a.album || '(sans album)'} : ${a.reason}`, ...a.files.slice(0, 3).map((f) => `    ${rel(f.from)}`), ...(a.files.length > 3 ? [`    … ${a.files.length - 3} autre(s)`] : [])]);
  section('À CORRIGER', plan.albums.filter((a) => a.status === 'fix' || a.status === 'fix-paths'), (a) => {
    const out = [`• ${a.albumartist} — ${a.album || 'Singles'}${a.matched ? `  [MusicBrainz ${a.matched.score}%, ${a.matched.coverage}% des fichiers retrouvés]` : '  [chemins seulement]'}`];
    for (const f of a.files) {
      if (f.conflict) out.push(`    ⚠ ${rel(f.from)} : ${f.conflict}`);
      if (f.to !== f.from) out.push(`    ${rel(f.from)}\n      → ${rel(f.to)}`);
      const tc = Object.entries(f.tagChanges || {}).map(([k, [o, nw]]) => `${k}: « ${o} » → « ${nw} »`);
      if (tc.length) out.push(`      tags : ${tc.join(' ; ')}`);
    }
    (a.notes || []).forEach((n) => out.push(`    ℹ ${n}`));
    return out;
  });
  if (plan.unreadable.length) {
    lines.push('', `----- FICHIERS ILLISIBLES (${plan.unreadable.length}) -----`, ...plan.unreadable.map((u) => `• ${rel(u.file)} : ${u.error}`));
  }
  return { text: lines.join('\n') + '\n', summary };
}

// =============================================================================
// APPLICATION
// =============================================================================

async function beet(...args) {
  return execFileAsync('beet', ['-c', BEETS_CONFIG, ...args], { maxBuffer: 20 * 1024 * 1024 });
}

async function removeEmptyDirs(start) {
  let dir = start;
  while (isInside(ROOT, dir)) {
    let entries;
    try { entries = await fs.readdir(dir); } catch (e) { return; }
    // Un dossier qui ne contient plus que des pochettes / fichiers annexes est considéré comme vide
    const left = entries.filter((n) => !n.startsWith('.'));
    if (left.length > 0) return;
    if (entries.length) for (const n of entries) await fs.remove(path.join(dir, n)); // fichiers cachés type .DS_Store
    try { await fs.rmdir(dir); } catch (e) { return; }
    dir = path.dirname(dir);
  }
}

/** Albums « review » + valeurs tapées -> entrées comme celles d'un album corrigé (chemins d'après la règle de nommage). */
function replanEdited(plan, edits) {
  const picked = new Set();
  for (const ed of edits) {
    const album = plan.albums.find((a) => a.key === ed.key && (a.status === 'review' || a.status === 'review-skipped'));
    if (!album || !(ed.albumartist || ed.artist)) continue;
    const files = [];
    for (const f of album.files) {
      let tags; let stat;
      try { tags = readTags(f.from); stat = fs.statSync(f.from); } catch (e) { continue; }
      const want = {
        ...tags,
        albumartist: ed.albumartist || ed.artist,
        artist: tags.artist || ed.artist || ed.albumartist,
        album: ed.album !== undefined ? ed.album : (tags.album || album.album || ''),
        title: (album.files.length === 1 && ed.title) || tags.title || titleFromFilename(f.from),
        year: ed.year ? Number(ed.year) : tags.year,
        track: album.files.length === 1 && ed.track ? Number(ed.track) : tags.track
      };
      if (album.files.length === 1 && ed.artist) want.artist = ed.artist;
      const target = targetFor(want, path.extname(f.from).toLowerCase());
      const to = path.join(ROOT, ...target.dir, target.file);
      const tagChanges = {};
      for (const k of ['title', 'artist', 'albumartist', 'album', 'year', 'track']) if ((tags[k] ?? '') !== (want[k] ?? '')) tagChanges[k] = [tags[k], want[k]];
      files.push({ from: f.from, to: nfc(to) === nfc(f.from) ? f.from : to, tagChanges, size: stat.size, mtimeMs: stat.mtimeMs });
    }
    if (!files.length) continue;
    album.files = files; album.status = 'fix-paths'; album.typed = true;
    album.albumartist = ed.albumartist || ed.artist; album.album = ed.album !== undefined ? ed.album : album.album;
    picked.add(album.key);
  }
  return picked;
}

/** Albums « à vérifier à la main » laissés tels quels (vue « Résultats » › « Ignorer »). */
function skipReview() {
  const planPath = latest('plan-', '.json');
  if (!planPath) fail('Aucun plan trouvé : lance d\'abord « scan ».');
  const plan = JSON.parse(fs.readFileSync(planPath, 'utf8'));
  const keys = new Set(JSON.parse(fs.readFileSync(argValue('--groups-file'), 'utf8')));
  let n = 0;
  for (const a of plan.albums) if (a.status === 'review' && keys.has(a.key)) { a.status = 'review-skipped'; n++; }
  fs.writeFileSync(planPath, JSON.stringify(plan, null, 1));
  console.log(i18n.n('tools.count_albums_left_as_is', n));
}

async function apply() {
  const planArg = process.argv[3] && !process.argv[3].startsWith('--') ? process.argv[3] : null;
  const planPath = planArg || latest('plan-', '.json');
  if (!planPath) fail('Aucun plan trouvé : lance d\'abord « scan ».');
  const plan = JSON.parse(fs.readFileSync(planPath, 'utf8'));
  if (path.resolve(plan.root) !== ROOT) fail(`Ce plan concerne ${plan.root}, pas ${ROOT}.`);

  const only = argValue('--only');
  const doTags = !hasFlag('--no-tags');
  // --edits-file : albums « à vérifier à la main » complétés dans la vue « Résultats » (artiste, album, année…) :
  // replanifiés d'après ces valeurs, puis seuls eux sont appliqués
  const picked = argValue('--edits-file') ? replanEdited(plan, JSON.parse(fs.readFileSync(argValue('--edits-file'), 'utf8'))) : null;
  if (picked) fs.writeFileSync(planPath, JSON.stringify(plan, null, 1));
  const albums = plan.albums.filter((a) => (picked ? picked.has(a.key) : (a.status === 'fix' || a.status === 'fix-paths'))
    && (!only || norm(`${a.albumartist} ${a.album} ${a.files.map((f) => f.from).join(' ')}`).includes(norm(only))));
  const fileCount = albums.reduce((n, a) => n + a.files.filter((f) => f.to !== f.from || (doTags && Object.keys(f.tagChanges).length)).length, 0);

  console.log(`${i18n.t('tools.plan_x_x_album_s_to', planPath, albums.length, fileCount, doTags ? '' : ` ${i18n.t('tools.tags_unchanged')}`)}`);
  if (!hasFlag('--yes')) {
    console.log(`
${i18n.t('tools.simulation_only_to_apply_add_yes')}`);
    return;
  }
  if (albums.length === 0) return;

  fs.ensureDirSync(DATA_DIR);
  const journalPath = path.join(DATA_DIR, `journal-${new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)}.json`);
  const journal = { version: 1, created: new Date().toISOString(), root: ROOT, plan: planPath, albums: [] };
  const flush = () => fs.writeFileSync(journalPath, JSON.stringify(journal, null, 1));

  let useBeets = !hasFlag('--no-beets');
  if (useBeets) {
    try { await beet('version'); } catch (e) { console.log(i18n.t('tools.beets_not_found_beets_database_not')); useBeets = false; }
  }

  const stats = { moved: 0, retagged: 0, skipped: 0 };
  const touchedDirs = new Set();
  const newAlbumDirs = new Set();

  // Playlists (titres aimés compris) : notées avant de déplacer, pour que les morceaux y reviennent à leur place
  const follow = await require('../src/playlistFollow').snapshot(albums.flatMap((a) => a.files.filter((f) => f.to !== f.from).map((f) => f.from)));
  const followed = [];
  for (const album of albums) {
    const jAlbum = { key: album.key, name: `${album.albumartist} — ${album.album || 'Singles'}`, files: [], sidecars: [] };
    journal.albums.push(jAlbum);

    for (const f of album.files) {
      const wantMove = f.to !== f.from;
      const tagChanges = doTags ? f.tagChanges : {};
      if (!wantMove && Object.keys(tagChanges).length === 0) continue;

      let stat;
      try { stat = await fs.stat(f.from); } catch (e) { console.log(`${i18n.t('tools.not_found_already_moved_x', path.relative(ROOT, f.from))}`); stats.skipped++; continue; }
      if (stat.size !== f.size || Math.abs(stat.mtimeMs - f.mtimeMs) > 1) { console.log(`${i18n.t('tools.changed_since_the_scan_ignored_x', path.relative(ROOT, f.from))}`); stats.skipped++; continue; }
      if (wantMove && (!isInside(ROOT, f.to) || !isInside(ROOT, f.from))) { console.log(`${i18n.t('tools.path_outside_the_library_ignored_x', f.to)}`); stats.skipped++; continue; }
      if (wantMove && await fs.pathExists(f.to)) { console.log(`${i18n.t('tools.the_destination_already_exists_nothing_overwritt', path.relative(ROOT, f.to))}`); stats.skipped++; continue; }

      const entry = { from: f.from, to: wantMove ? f.to : f.from };
      try {
        if (Object.keys(tagChanges).length) {
          entry.oldTags = Object.fromEntries(Object.entries(tagChanges).map(([k, [o]]) => [k, o]));
          writeTags(f.from, Object.fromEntries(Object.entries(tagChanges).map(([k, [, nw]]) => [k, nw])));
          stats.retagged++;
        }
        if (useBeets && wantMove) await beet('remove', '-f', `path:${f.from}`).catch(() => {});
        if (wantMove) {
          await fs.ensureDir(path.dirname(f.to));
          await fs.move(f.from, f.to, { overwrite: false });
          stats.moved++;
          if (follow.has(f.from)) followed.push({ from: f.from, to: f.to, memberships: follow.get(f.from) });
          touchedDirs.add(path.dirname(f.from));
          newAlbumDirs.add(path.dirname(f.to));
        }
        jAlbum.files.push(entry);
        flush();
      } catch (err) {
        console.log(`❌ ${path.relative(ROOT, f.from)} : ${err.message}`);
        stats.skipped++;
        if (entry.oldTags) jAlbum.files.push({ ...entry, to: f.from }); // tags déjà écrits : le journal permet de les restaurer
        flush();
      }
    }

    // Fichiers annexes (pochette, .cue, .lrc…) : ils suivent l'album quand son dossier est entièrement vidé de musique
    for (const dir of Array.from(touchedDirs)) {
      let remaining;
      try { remaining = await fs.readdir(dir); } catch (e) { continue; }
      if (remaining.some((n) => AUDIO.test(n))) continue;
      const dest = [...newAlbumDirs].find((d) => album.files.some((f) => path.dirname(f.to) === d && path.dirname(f.from) === dir));
      if (!dest) continue;
      for (const n of remaining.filter((x) => SIDECAR.test(x))) {
        const target = path.join(dest, n);
        if (await fs.pathExists(target)) continue;
        try { await fs.move(path.join(dir, n), target, { overwrite: false }); jAlbum.sidecars.push({ from: path.join(dir, n), to: target }); } catch (e) { /* on le laisse */ }
      }
    }
    flush();
  }

  for (const dir of touchedDirs) await removeEmptyDirs(dir);

  if (useBeets) {
    for (const dir of newAlbumDirs) {
      try { await beet('import', '-A', '-C', '-W', '-q', dir); } catch (e) { console.log(`${i18n.t('tools.beets_could_not_reimport_x_x', path.relative(ROOT, dir), e.message.split('\n')[0])}`); }
    }
  }
  await plexScan();
  // Albums complétés à la main : faits (vue « Résultats »), ou de nouveau « à vérifier » si rien n'a pu être appliqué
  if (picked) {
    albums.forEach((a, i) => { a.status = journal.albums[i] && journal.albums[i].files.some((f) => f.to !== f.from || f.oldTags) ? 'review-done' : 'review'; });
    fs.writeFileSync(planPath, JSON.stringify(plan, null, 1));
  }
  { const kept = require('../src/playlistFollow').remember(followed); if (kept) console.log(i18n.n('tools.count_playlist_entries_will_follow', kept)); }

  console.log(`
${i18n.t('tools.done_x_file_s_moved_renamed', stats.moved, stats.retagged, stats.skipped, journalPath, path.basename(__filename), journalPath)}`);
  if (!useBeets) console.log('ℹ️ Base Beets non mise à jour : lance « beet update » (retire les anciens chemins) puis « beet import -A -C -W -q <dossier> » sur les dossiers déplacés.');
}

async function plexScan() {
  const url = (process.env.PLEX_URL || config.PLEX_URL || '').replace(/\/+$/, '');
  const token = process.env.PLEX_TOKEN || config.PLEX_TOKEN;
  if (!url || !token) return;
  try {
    await axios.get(`${url}/library/sections/${process.env.PLEX_SECTION_ID || config.PLEX_SECTION_ID || 4}/refresh?X-Plex-Token=${token}`, { timeout: 15000 });
    console.log(i18n.t('tools.plex_scan_triggered_remember_to_empty'));
  } catch (e) { console.log(`${i18n.t('tools.plex_scan_not_triggered_x', e.message)}`); }
}

// =============================================================================
// ANNULATION
// =============================================================================

async function undo() {
  const arg = process.argv[3] && !process.argv[3].startsWith('--') ? process.argv[3] : null;
  const journalPath = arg || latest('journal-', '.json');
  if (!journalPath) fail('Aucun journal trouvé.');
  const journal = JSON.parse(fs.readFileSync(journalPath, 'utf8'));
  if (path.resolve(journal.root) !== ROOT) fail(`Ce journal concerne ${journal.root}, pas ${ROOT}.`);
  const total = journal.albums.reduce((n, a) => n + a.files.length, 0);
  console.log(`${i18n.t('tools.log_x_x_file_s_to', journalPath, total)}`);
  if (!hasFlag('--yes')) { console.log(i18n.t('tools.simulation_only_to_undo_for_real')); return; }

  let restored = 0;
  let skipped = 0;
  // Albums complétés à la main puis annulés : de nouveau « à vérifier » dans la vue « Résultats »
  try {
    if (journal.plan && fs.existsSync(journal.plan)) {
      const plan = JSON.parse(fs.readFileSync(journal.plan, 'utf8')); const keys = new Set(journal.albums.map((a) => a.key).filter(Boolean));
      let changed = false; for (const a of plan.albums) if (keys.has(a.key) && a.status === 'review-done') { a.status = 'review'; changed = true; }
      if (changed) fs.writeFileSync(journal.plan, JSON.stringify(plan, null, 1));
    }
  } catch (e) { /* plan illisible : seulement l'affichage */ }
  for (const album of [...journal.albums].reverse()) {
    for (const s of [...(album.sidecars || [])].reverse()) {
      if (await fs.pathExists(s.to) && !(await fs.pathExists(s.from))) { await fs.ensureDir(path.dirname(s.from)); await fs.move(s.to, s.from).catch(() => {}); }
    }
    for (const f of [...album.files].reverse()) {
      try {
        if (f.to !== f.from) {
          if (!(await fs.pathExists(f.to))) { console.log(`${i18n.t('tools.not_found_x', path.relative(ROOT, f.to))}`); skipped++; continue; }
          if (await fs.pathExists(f.from)) { console.log(`${i18n.t('tools.the_old_location_is_taken_x', path.relative(ROOT, f.from))}`); skipped++; continue; }
          await fs.ensureDir(path.dirname(f.from));
          await fs.move(f.to, f.from, { overwrite: false });
        }
        if (f.oldTags) writeTags(f.from, f.oldTags);
        restored++;
        await removeEmptyDirs(path.dirname(f.to));
      } catch (err) { console.log(`❌ ${path.relative(ROOT, f.to)} : ${err.message}`); skipped++; }
    }
  }
  await plexScan();
  console.log(`
${i18n.t('tools.x_file_s_restored_x_ignored', restored, skipped)}`);
}

// =============================================================================

function latest(prefix, suffix) {
  try {
    const names = fs.readdirSync(DATA_DIR).filter((n) => n.startsWith(prefix) && n.endsWith(suffix)).sort();
    return names.length ? path.join(DATA_DIR, names[names.length - 1]) : null;
  } catch (e) { return null; }
}

function fail(message) {
  console.error(`❌ ${message}`);
  process.exit(1);
}

(async () => {
  const command = process.argv[2] && !process.argv[2].startsWith('--') ? process.argv[2] : 'scan';
  if (command === 'scan') await scan();
  else if (command === 'apply') await apply();
  else if (command === 'undo') await undo();
  else if (command === 'skip') skipReview();
  else fail(`Commande inconnue : ${command} (scan | apply | undo)`);
})().catch((err) => {
  console.error(`💥 ${err.stack || err.message}`);
  process.exit(1);
});
