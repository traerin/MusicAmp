/**
 * Playlists Plex : ajouter des fichiers de la bibliothèque (téléchargements terminés) à une playlist
 * existante ou à une nouvelle playlist, sans jamais ajouter deux fois le même morceau.
 *
 * Principe :
 *   1. les fichiers viennent de `libraryFiles` (chemins vus par cette application) ;
 *   2. chaque fichier est retrouvé dans Plex (chemins différents côté Plex → comparaison par la fin du chemin :
 *      « Artiste/Album/01 - Titre.flac ») ;
 *   3. les morceaux déjà présents dans la playlist (ou en double dans la sélection) sont écartés ;
 *   4. le reste est ajouté.
 *
 * Une seule opération à la fois (file d'attente) : évite deux playlists du même nom créées en parallèle
 * et les doublons si on clique deux fois.
 */
const i18n = require('./i18n');
const path = require('path');
const serverGate = require('./serverGate');
const axios = require('axios');
const config = require('./config');
const { log } = require('./logger');
const { HttpError, plainSearchText } = require('./helpers');

const TIMEOUT = 15000;
const PAGE = 200;
const MAX_FILES = 3000;
const AUDIO_EXT = /\.(mp3|flac|wav|aiff?|m4a|aac|ogg|opus|wma)$/i;

function isConfigured() {
  return Boolean(config.PLEX_URL && config.PLEX_TOKEN);
}

function baseUrl() {
  return String(config.PLEX_URL).replace(/\/+$/, '');
}

async function plex(method, route, params = {}) {
  const done = await serverGate.slot(); // travail de fond : après les demandes de la personne
  try {
    const res = await axios.request({
      method,
      url: `${baseUrl()}${route}`,
      params: { ...params, 'X-Plex-Token': config.PLEX_TOKEN },
      headers: { Accept: 'application/json' },
      timeout: TIMEOUT,
      // Les paramètres `uri` contiennent « : » et « / » : on laisse axios les encoder normalement.
    });
    return res.data?.MediaContainer || {};
  } catch (err) {
    if (err.response?.status === 401) throw new HttpError(502, i18n.t('server.plex_refused_the_token_plex_token'));
    // upstream : réponse de Plex (le lecteur distingue un morceau qui n'existe plus, 404, d'une panne)
    if (err.response) throw Object.assign(new HttpError(502, `${i18n.t('server.plex_answered_x', err.response.status)}`), { upstream: err.response.status });
    throw new HttpError(502, `${i18n.t('server.plex_unreachable_x', err.message)}`);
  } finally { done(); }
}

function requireConfigured() {
  if (!isConfigured()) throw new HttpError(503, i18n.t('server.plex_is_not_configured_plex_url'));
}

// ---------------------------------------------------------------------------
// Lecture
// ---------------------------------------------------------------------------

async function getMachineId() {
  const root = await plex('get', '/');
  if (!root.machineIdentifier) throw new HttpError(502, i18n.t('server.plex_did_not_give_its_server'));
  return root.machineIdentifier;
}

const isSmart = (p) => p.smart === true || String(p.smart) === '1' || String(p.smart) === 'true';

/**
 * Playlists musicales de Plex. Les playlists « intelligentes » (règles automatiques) ne sont pas modifiables à la main :
 * elles sont écartées mais comptées (`skippedSmart`) pour pouvoir l'expliquer à l'écran.
 * Le filtre « audio » est appliqué ici (et pas seulement côté Plex) : certains serveurs ignorent ce paramètre.
 */
async function listPlaylists() {
  requireConfigured();
  const c = await plex('get', '/playlists', { playlistType: 'audio' });
  const audio = (c.Metadata || []).filter((p) => !p.playlistType || p.playlistType === 'audio');
  const playlists = audio
    .filter((p) => !isSmart(p))
    .map((p) => ({ id: String(p.ratingKey), title: p.title || '', count: Number(p.leafCount) || 0 }))
    .sort((a, b) => a.title.localeCompare(b.title, 'fr', { sensitivity: 'base' }));
  const skippedSmart = audio.length - playlists.length;
  log(`${i18n.t('log.plex_x_editable_music_playlist_s', playlists.length, skippedSmart ? `, ${skippedSmart} intelligente(s) ignorée(s)` : '', (c.Metadata || []).length)}`);
  return { playlists, skippedSmart };
}

async function playlistItemKeys(playlistId) {
  const keys = new Set();
  let start = 0;
  for (;;) {
    const c = await plex('get', `/playlists/${encodeURIComponent(playlistId)}/items`, {
      'X-Plex-Container-Start': start,
      'X-Plex-Container-Size': PAGE
    });
    const items = c.Metadata || [];
    for (const m of items) keys.add(String(m.ratingKey));
    start += items.length;
    const total = Number(c.totalSize);
    if (items.length === 0 || (Number.isFinite(total) && start >= total) || (!Number.isFinite(total) && items.length < PAGE)) break;
  }
  return keys;
}

// ---------------------------------------------------------------------------
// Retrouver un fichier dans Plex
// ---------------------------------------------------------------------------

function segments(p) {
  return String(p).replace(/\\/g, '/').split('/').filter(Boolean).map((s) => s.normalize('NFC').toLowerCase());
}

/** Nombre de segments identiques en partant de la fin des deux chemins. */
function commonTail(a, b) {
  let n = 0;
  while (n < a.length && n < b.length && a[a.length - 1 - n] === b[b.length - 1 - n]) n++;
  return n;
}

function trackFiles(meta) {
  const out = [];
  for (const m of meta.Media || []) for (const part of m.Part || []) if (part.file) out.push(part.file);
  return out;
}

/** Cherche, parmi des morceaux Plex, celui dont le fichier correspond (≥ 2 segments communs : dossier + fichier). */
function pickMatch(tracks, wanted) {
  let best = null;
  let bestScore = 1; // il faut au moins 2
  for (const t of tracks) {
    for (const f of trackFiles(t)) {
      const score = commonTail(segments(f), wanted);
      if (score > bestScore) {
        best = String(t.ratingKey);
        bestScore = score;
      }
    }
  }
  return best;
}

function titleGuess(file) {
  return path
    .basename(String(file).replace(/\\/g, '/'))
    .replace(AUDIO_EXT, '')
    .replace(/^\s*(\d+\s*[-_.)]\s*)+/, '')
    .replace(/^\s*\d{1,3}\s+/, '')
    .trim();
}

const RECENT_PAGES = 4;   // dernières pistes ajoutées lues dans Plex en dernier recours
const RECENT_PAGE_SIZE = 250;

/** Les pistes les plus récemment ajoutées à la bibliothèque (avec leurs fichiers), de la plus récente à la plus ancienne. */
async function recentTracks(sectionId) {
  const out = [];
  for (let page = 0; page < RECENT_PAGES; page++) {
    const c = await plex('get', `/library/sections/${sectionId}/all`, {
      type: 10,
      sort: 'addedAt:desc',
      'X-Plex-Container-Start': page * RECENT_PAGE_SIZE,
      'X-Plex-Container-Size': RECENT_PAGE_SIZE
    });
    const items = c.Metadata || [];
    out.push(...items);
    if (items.length < RECENT_PAGE_SIZE) break;
  }
  return out;
}

/** Retire les groupes entre parenthèses / crochets : « Rat Race (Original) » -> « Rat Race ». */
const withoutGroups = (text) => String(text).replace(/\s*[([][^)\]]*[)\]]/g, ' ').replace(/\s+/g, ' ').trim();

/** Textes à essayer dans Plex, du plus précis au plus large (Plex ne cherche que dans ses propres titres, pas dans les noms de fichiers). */
function searchVariants(text, { year = false } = {}) {
  const list = [];
  const add = (t) => { const v = String(t || '').replace(/\s+/g, ' ').trim(); if (v.length >= 2 && !list.some((x) => x.toLowerCase() === v.toLowerCase())) list.push(v); };
  add(text);
  if (year) add(String(text).replace(/\s*[([]\s*(19|20)\d{2}\s*[)\]]\s*$/, '')); // « Rat Race (2026) » -> « Rat Race » (Plex n'a pas l'année dans le titre)
  add(withoutGroups(text));
  add(plainSearchText(withoutGroups(text)));
  return list.slice(0, 4);
}

async function findTrackKey(file, sectionId, albumCache) {
  const wanted = segments(file);
  const title = titleGuess(file);
  const folder = path.basename(path.dirname(String(file).replace(/\\/g, '/')));

  // 1. recherche par titre (déduit du nom de fichier), puis sans « (Original) », sans ponctuation…
  // Fichier sans tags (Plex le nomme d'après le fichier) : on essaie aussi le nom brut, numéro compris (« 00 - »)
  const rawName = path.basename(String(file).replace(/\\/g, '/')).replace(AUDIO_EXT, '').trim();
  const queries = searchVariants(title);
  if (rawName.length >= 2 && !queries.some((q) => q.toLowerCase() === rawName.toLowerCase())) queries.push(rawName);
  for (const query of queries) {
    const c = await plex('get', `/library/sections/${sectionId}/search`, { type: 10, query });
    const key = pickMatch(c.Metadata || [], wanted);
    if (key) return key;
  }

  // 2. recherche par album (nom du dossier, avec puis sans « (année) ») : toutes les pistes de l'album sont comparées
  if (folder) {
    for (const query of searchVariants(folder, { year: true })) {
      let tracks = albumCache.get(query);
      if (!tracks) {
        tracks = [];
        const albums = await plex('get', `/library/sections/${sectionId}/search`, { type: 9, query });
        for (const a of (albums.Metadata || []).slice(0, 5)) {
          const kids = await plex('get', `/library/metadata/${a.ratingKey}/children`);
          tracks.push(...(kids.Metadata || []));
        }
        albumCache.set(query, tracks);
      }
      const key = pickMatch(tracks, wanted);
      if (key) return key;
    }
  }

  // 3. dernier recours : les pistes récemment ajoutées (un fichier téléchargé récemment y est forcément, quels que soient ses tags)
  let recent = albumCache.get('\u0000recent');
  if (!recent) { recent = await recentTracks(sectionId); albumCache.set('\u0000recent', recent); }
  return pickMatch(recent, wanted);
}

// ---------------------------------------------------------------------------
// Ajout
// ---------------------------------------------------------------------------

// Attentes (ms) avant chaque nouvel essai quand des fichiers sont encore inconnus de Plex (≈ 30 s au total au maximum)
const RESCAN_DELAYS_MS = process.env.PLEX_RESCAN_DELAYS ? process.env.PLEX_RESCAN_DELAYS.split(',').map(Number) : [5000, 10000, 15000];

let queue = Promise.resolve();
function serialized(fn) {
  const run = queue.then(fn, fn);
  queue = run.catch(() => {});
  return run;
}

function itemUri(machineId, keys) {
  return `server://${machineId}/com.plexapp.plugins.library/library/metadata/${keys.join(',')}`;
}

/**
 * @param {string[]} files  chemins de fichiers (bibliothèque)
 * @param {{playlistId?: string, title?: string}} target  playlist existante OU titre d'une nouvelle
 * @returns {Promise<{playlist: {id: string, title: string, created: boolean}, added: number, duplicates: number, notFound: number, total: number}>}
 */
function addFilesToPlaylist(files, target) {
  return serialized(() => doAdd(files, target));
}

async function doAdd(files, target) {
  requireConfigured();
  const list = [...new Set((Array.isArray(files) ? files : []).filter((f) => typeof f === 'string' && AUDIO_EXT.test(f)))];
  if (list.length === 0) throw new HttpError(409, i18n.t('server.no_audio_file_to_add'));
  if (list.length > MAX_FILES) throw new HttpError(400, `${i18n.t('server.too_many_files_x_maximum_at', MAX_FILES)}`);

  const playlistId = target?.playlistId ? String(target.playlistId) : '';
  const newTitle = typeof target?.title === 'string' ? target.title.trim().replace(/\s+/g, ' ') : '';
  if (!playlistId && !newTitle) throw new HttpError(400, i18n.t('server.choose_a_playlist_or_enter_a'));
  if (newTitle.length > 150) throw new HttpError(400, i18n.t('server.playlist_name_too_long_150_characters'));

  const machineId = await getMachineId();

  // Playlist visée : existante, ou nouvelle (un nom déjà pris réutilise la playlist existante : pas de doublon de playlist).
  let playlist = null;
  let existing = null;
  if (playlistId) {
    const all = (await listPlaylists()).playlists;
    existing = all.find((p) => p.id === playlistId);
    if (!existing) throw new HttpError(404, i18n.t('server.playlist_not_found_deleted_in_plex'));
  } else {
    const all = (await listPlaylists()).playlists;
    existing = all.find((p) => p.title.toLocaleLowerCase('fr') === newTitle.toLocaleLowerCase('fr')) || null;
  }

  // Retrouver les morceaux dans Plex
  const profile = require('./libraryProfiles').forPath(list[0]); // profil qui contient ces fichiers (sinon le profil actif)
  const sectionId = profile.sectionId;
  const keys = [];
  let missing = [];
  const lookup = async (batch) => {
    const albumCache = new Map(); // cache neuf à chaque passage : un album pas encore connu de Plex ne doit pas rester « vide »
    const notYet = [];
    for (const file of batch) {
      const key = await findTrackKey(file, sectionId, albumCache);
      if (key) keys.push(key);
      else notYet.push(file);
    }
    return notYet;
  };
  missing = await lookup(list);

  // Fichiers pas encore connus de Plex (scan en cours ou pas encore lancé) : on redemande un scan de la bibliothèque,
  // puis on réessaie quelques fois, seulement pour les fichiers manquants. Rien de tout cela si tout est trouvé.
  for (let attempt = 0; missing.length > 0 && attempt < RESCAN_DELAYS_MS.length; attempt++) {
    if (attempt === 0) {
      log(`${i18n.t('log.plex_x_file_s_not_yet', missing.length)}`);
      await require('./postProcess').triggerLibraryScan(profile);
    }
    await new Promise((resolve) => setTimeout(resolve, RESCAN_DELAYS_MS[attempt]));
    missing = await lookup(missing);
  }
  const notFound = missing.length;
  for (const file of missing.slice(0, 20)) log(`${i18n.t('log.plex_not_found_in_the_plex', sectionId, file)}`);
  if (missing.length) {
    try {
      const latest = (await recentTracks(sectionId)).slice(0, 3).map((t) => trackFiles(t)[0] || t.title).filter(Boolean);
      log(`${i18n.t('log.plex_for_comparison_last_files_added', latest.join(' | ') || i18n.t('server.none_read'))}`);
    } catch (err) { /* diagnostic seulement */ }
  }

  // Écarter les doublons (dans la sélection, puis dans la playlist)
  const unique = [...new Set(keys)];
  let duplicates = keys.length - unique.length;
  let toAdd = unique;
  if (existing) {
    const present = await playlistItemKeys(existing.id);
    toAdd = unique.filter((k) => !present.has(k));
    duplicates += unique.length - toAdd.length;
  }

  if (toAdd.length === 0) {
    const out = {
      playlist: { id: existing?.id || '', title: existing?.title || newTitle, created: false },
      added: 0,
      duplicates,
      notFound,
      total: list.length
    };
    log(`${i18n.t('log.plex_playlist_x_nothing_to_add', out.playlist.title, duplicates, notFound)}`);
    return out;
  }

  const CHUNK = 100; // URL de taille raisonnable
  const chunks = [];
  for (let i = 0; i < toAdd.length; i += CHUNK) chunks.push(toAdd.slice(i, i + CHUNK));

  if (existing) {
    playlist = { id: existing.id, title: existing.title, created: false };
  } else {
    const c = await plex('post', '/playlists', {
      type: 'audio',
      title: newTitle,
      smart: 0,
      uri: itemUri(machineId, chunks.shift())
    });
    const created = (c.Metadata || [])[0];
    if (!created?.ratingKey) throw new HttpError(502, i18n.t('server.plex_did_not_confirm_the_creation'));
    playlist = { id: String(created.ratingKey), title: created.title || newTitle, created: true };
  }
  for (const chunk of chunks) {
    await plex('put', `/playlists/${encodeURIComponent(playlist.id)}/items`, { uri: itemUri(machineId, chunk) });
  }

  log(`${i18n.t('log.plex_playlist_x_x_x_added', playlist.title, playlist.created ? ` ${i18n.t('server.created')}` : '', toAdd.length, duplicates, notFound)}`);
  return { playlist, added: toAdd.length, duplicates, notFound, total: list.length };
}

/** Bibliothèques de type « musique » du serveur Plex : [{ id, title, locations }]. */
async function listMusicSections() {
  requireConfigured();
  const c = await plex('get', '/library/sections');
  return (c.Directory || [])
    .filter((d) => d.type === 'artist')
    .map((d) => ({ id: String(d.key), title: d.title || `Bibliothèque ${d.key}`, locations: (d.Location || []).map((l) => l.path).filter(Boolean) }));
}

module.exports = { findByFile: findTrackKey, isConfigured, listPlaylists, listMusicSections, addFilesToPlaylist, _internals: { segments, commonTail, titleGuess, pickMatch, searchVariants, AUDIO_EXT, MAX_FILES },
  _ops: { plex, getMachineId, playlistItemKeys, itemUri, requireConfigured, baseUrl, findTrackKey, isSmart } // outil Playlists (src/playlistManager.js)
};
