/**
 * Navidrome : même rôle que Plex et Jellyfin, au choix pour chaque profil de bibliothèque.
 *   - bibliothèques de musique (choix de la bibliothèque d'un profil, assistant d'installation) ;
 *   - scan après un import, et « est-il en train de scanner ? » (voir postProcess.js) ;
 *   - playlists : ajouter des fichiers de la bibliothèque à une playlist existante ou nouvelle, sans doublon.
 *
 * Connexion : API Subsonic (/rest/…), identifiant + mot de passe Navidrome (envoyé sous forme de jeton salé, jamais en clair).
 * Les playlists appartiennent à ce compte. Navidrome scanne toutes ses bibliothèques à la fois (startScan n'en vise pas une).
 *
 * CHEMINS RÉELS. Pour retrouver un fichier, on compare la fin de son chemin (comme pour Plex et Jellyfin). Or, par défaut,
 * Navidrome ne donne pas le vrai chemin des fichiers mais un chemin reconstruit d'après les tags (Artiste/Album/01 - Titre.flac).
 * Le réglage « Report Real Path » existe pour chaque application connectée (« player ») : MusicAmp l'active pour elle seule,
 * par l'API de l'interface web de Navidrome (/auth/login puis /api/player), puis vérifie qu'un morceau lu a bien un vrai chemin
 * (chemin absolu). Cette API n'est pas documentée officiellement : si l'activation échoue, la marche à suivre s'affiche dans
 * les Réglages. La vérification est refaite au démarrage puis toutes les 6 heures. Sans vrais chemins, les morceaux sont
 * retrouvés par leurs tags (titre + album ou numéro de piste), moins sûr.
 */
const i18n = require('./i18n');
const axios = require('axios');
const crypto = require('crypto');
const path = require('path');
const config = require('./config');
const { log } = require('./logger');
const { HttpError, stripAccents } = require('./helpers');
const { segments, commonTail, titleGuess, searchVariants, AUDIO_EXT, MAX_FILES } = require('./plexPlaylists')._internals;

const CLIENT = 'MusicApp'; // identifiant technique gardé (le réglage « Report Real Path » de Navidrome y est attaché) : ne pas renommer. Nom de l'application auprès de Navidrome (« player » dans Navidrome)
const API_VERSION = '1.16.1';
const TIMEOUT = 15000;

const isConfigured = () => Boolean(config.NAVIDROME_URL && config.NAVIDROME_USER && config.NAVIDROME_PASSWORD);
const baseOf = (url) => String(url || '').replace(/\/+$/, '');
const currentConn = () => ({ url: config.NAVIDROME_URL, user: config.NAVIDROME_USER, password: config.NAVIDROME_PASSWORD });

/** Identifiant de bibliothèque Navidrome (numéro) ; '' s'il n'en est pas un. */
const normId = (value) => (/^\d{1,9}$/.test(String(value ?? '').trim()) ? String(value).trim() : '');

/**
 * Appel à l'API Subsonic. `conn` ({ url, user, password }) sert aux tests de connexion ; sinon la configuration.
 * Les paramètres en tableau sont répétés (songId=a&songId=b), comme l'attend l'API Subsonic.
 */
/** Pochette (getCoverArt) : { data, type } ; l'image brute, pas du JSON. */
/** Adresse de lecture d'un morceau (stream), authentifiée : l'original, ou converti en MP3 par Navidrome. */
function streamUrl(id, { mp3 = false } = {}) {
  const conn = currentConn();
  const salt = crypto.randomBytes(8).toString('hex');
  const token = crypto.createHash('md5').update(String(conn.password || '') + salt).digest('hex');
  const query = new URLSearchParams({ u: conn.user || '', t: token, s: salt, v: API_VERSION, c: CLIENT, id: String(id), ...(mp3 ? { format: 'mp3', maxBitRate: '320' } : { format: 'raw' }) });
  return `${baseOf(conn.url)}/rest/stream?${query}`;
}

async function coverArt(id, size = 160) {
  const conn = currentConn();
  const salt = crypto.randomBytes(8).toString('hex');
  const token = crypto.createHash('md5').update(String(conn.password || '') + salt).digest('hex');
  const query = new URLSearchParams({ u: conn.user || '', t: token, s: salt, v: API_VERSION, c: CLIENT, id: String(id), size: String(size) });
  const res = await axios.get(`${baseOf(conn.url)}/rest/getCoverArt`, { params: query, timeout: TIMEOUT, responseType: 'arraybuffer' });
  return { data: Buffer.from(res.data), type: res.headers['content-type'] || 'image/jpeg' };
}

async function sub(method, params = {}, conn = currentConn(), timeout = TIMEOUT) {
  const salt = crypto.randomBytes(8).toString('hex');
  const token = crypto.createHash('md5').update(String(conn.password || '') + salt).digest('hex');
  const query = new URLSearchParams({ u: conn.user || '', t: token, s: salt, v: API_VERSION, c: CLIENT, f: 'json' });
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === null || v === '') continue;
    for (const one of Array.isArray(v) ? v : [v]) query.append(k, String(one));
  }
  let data;
  try {
    ({ data } = await axios.get(`${baseOf(conn.url)}/rest/${method}`, { params: query, timeout, headers: { Accept: 'application/json' } }));
  } catch (err) {
    if (err.response) throw new HttpError(502, `${i18n.t('server.navidrome_answered_x', err.response.status)}`);
    throw new HttpError(502, `${i18n.t('server.navidrome_unreachable_x', err.message)}`);
  }
  const body = data && data['subsonic-response'];
  if (!body) throw new HttpError(502, i18n.t('server.navidrome_gave_an_unexpected_answer_is'));
  if (body.status !== 'ok') {
    const code = body.error?.code;
    if (code === 40 || code === 41) throw Object.assign(new HttpError(502, i18n.t('server.navidrome_refused_the_username_or_password')), { refused: true });
    if (code === 50) throw new HttpError(502, i18n.t('server.this_navidrome_account_is_not_allowed'));
    if (code === 70) throw new HttpError(404, i18n.t('server.not_found_in_navidrome'));
    throw new HttpError(502, `${i18n.t('server.navidrome_x', body.error?.message || 'erreur inconnue')}`);
  }
  return body;
}

function requireConfigured() {
  if (!isConfigured()) throw new HttpError(503, i18n.t('server.navidrome_is_not_configured_navidrome_url'));
}

const list = (v) => (Array.isArray(v) ? v : v ? [v] : []);

// ---------------------------------------------------------------------------
// API de l'interface web (non documentée officiellement) : dossiers des bibliothèques, réglage « Report Real Path »
// ---------------------------------------------------------------------------

async function nativeLogin(conn) {
  const { data } = await axios.post(`${baseOf(conn.url)}/auth/login`, { username: conn.user, password: conn.password }, { timeout: 10000 });
  if (!data || !data.token) throw new Error('pas de jeton');
  return data.token;
}
const nativeHeaders = (token) => ({ 'x-nd-authorization': `Bearer ${token}`, Accept: 'application/json' });

/** Dossiers des bibliothèques (compte administrateur seulement) : { id -> chemin } ; vide si indisponible. */
async function libraryPaths(conn) {
  try {
    const token = await nativeLogin(conn);
    const { data } = await axios.get(`${baseOf(conn.url)}/api/library`, { headers: nativeHeaders(token), timeout: 10000 });
    return Object.fromEntries(list(data).filter((l) => l && l.id != null).map((l) => [String(l.id), l.path || '']));
  } catch (err) {
    return {};
  }
}

// ---------------------------------------------------------------------------
// Bibliothèques et scan
// ---------------------------------------------------------------------------

/** Bibliothèques de musique : [{ id, title, locations }] (dossier connu si le compte est administrateur). */
async function listMusicSections(conn) {
  if (!conn) requireConfigured();
  const c = conn || currentConn();
  const body = await sub('getMusicFolders', {}, c);
  const folders = list(body.musicFolders?.musicFolder);
  const paths = folders.length ? await libraryPaths(c) : {};
  return folders.filter((f) => normId(f.id)).map((f) => ({ id: String(f.id), title: f.name || `Bibliothèque ${f.id}`, locations: paths[String(f.id)] ? [paths[String(f.id)]] : [] }));
}

/** Navidrome est-il en train de scanner ? (null si on ne sait pas). Il scanne toutes ses bibliothèques à la fois. */
async function isScanning() {
  try {
    const body = await sub('getScanStatus', {}, currentConn(), 10000);
    return Boolean(body.scanStatus?.scanning);
  } catch (err) {
    return null;
  }
}

/** Demande un scan (rapide : seulement les fichiers nouveaux ou modifiés). */
async function requestScan() {
  await sub('startScan');
}

// ---------------------------------------------------------------------------
// Chemins réels (« Report Real Path »)
// ---------------------------------------------------------------------------

const isRealPath = (p) => /^(\/|[A-Za-z]:[\\/])/.test(String(p || ''));
const EVERY_MS = 6 * 60 * 60 * 1000;
let realPathState = { state: 'unknown', message: 'Pas encore vérifié.', checkedAt: null, autoEnabled: false };

/**
 * Active « Report Real Path » pour le player de MusicAmp (et seulement lui), puis vérifie sur quelques morceaux.
 * @returns {Promise<{ state: 'ok'|'off'|'unknown'|'error', message, checkedAt, autoEnabled }>}
 *   ok : vrais chemins reçus ; off : chemins reconstruits (réglage à activer à la main) ; unknown : bibliothèque vide.
 */
async function checkRealPath(conn = currentConn(), { libraryId } = {}) {
  const previous = realPathState.state;
  const out = { state: 'unknown', message: '', checkedAt: new Date().toISOString(), autoEnabled: false };
  try {
    await sub('ping', {}, conn); // crée le player « MusicApp » s'il n'existe pas encore
    // 1. Activation automatique pour le player de MusicAmp
    let autoError = '';
    try {
      const token = await nativeLogin(conn);
      const { data } = await axios.get(`${baseOf(conn.url)}/api/player`, { headers: nativeHeaders(token), timeout: 10000 });
      const mine = list(data).filter((p) => p && p.client === CLIENT && (!p.userName || String(p.userName).toLowerCase() === String(conn.user).toLowerCase()));
      if (!mine.length) autoError = 'player « MusicApp » introuvable';
      for (const p of mine) {
        if (p.reportRealPath === true) continue;
        await axios.put(`${baseOf(conn.url)}/api/player/${encodeURIComponent(p.id)}`, { ...p, reportRealPath: true }, { headers: nativeHeaders(token), timeout: 10000 });
        out.autoEnabled = true;
      }
    } catch (err) {
      autoError = err.response ? `HTTP ${err.response.status}` : err.message;
    }
    // 2. Vérification sur de vrais morceaux
    const body = await sub('getRandomSongs', { size: 5, musicFolderId: normId(libraryId) || undefined }, conn);
    const songs = list(body.randomSongs?.song).filter((s) => s.path);
    if (!songs.length) {
      out.state = 'unknown';
      out.message = 'Bibliothèque encore vide : la vérification sera refaite quand des morceaux y seront.';
    } else if (songs.every((s) => isRealPath(s.path))) {
      out.state = 'ok';
      out.message = out.autoEnabled ? 'Chemins réels activés pour MusicAmp (réglage « Report Real Path »).' : 'Chemins réels reçus : les morceaux sont retrouvés par leur fichier.';
    } else {
      out.state = 'off';
      out.message = `Navidrome donne des chemins reconstruits d'après les tags${autoError ? ` (activation automatique impossible : ${autoError})` : ''}. Dans Navidrome : icône du profil › Players › « MusicApp » › active « Report Real Path ». Sans ce réglage, les morceaux des playlists sont retrouvés par leurs tags, ce qui est moins sûr.`;
    }
  } catch (err) {
    out.state = 'error';
    out.message = `Vérification impossible : ${err.message}.`;
  }
  if (conn === currentConn() || (conn.url === config.NAVIDROME_URL && conn.user === config.NAVIDROME_USER)) {
    realPathState = out;
    if (out.state === 'off' && previous !== 'off') log(`${i18n.t('log.navidrome_x_2', out.message)}`);
    if (out.state === 'ok' && (previous !== 'ok' || out.autoEnabled)) log(`${i18n.t('log.navidrome_x', out.message)}`);
  }
  return out;
}

const realPathStatus = () => ({ ...realPathState });

/** Vérification régulière (démarrage + toutes les 6 h), seulement si un profil utilise Navidrome. */
function usedByAProfile() {
  try { return require('./libraryProfiles').list().some((p) => p.server === 'navidrome'); } catch (err) { return false; }
}
function periodicCheck() {
  if (isConfigured() && usedByAProfile()) checkRealPath().catch(() => {});
}
setTimeout(periodicCheck, 20 * 1000).unref?.();
setInterval(periodicCheck, EVERY_MS).unref?.();

// ---------------------------------------------------------------------------
// Playlists
// ---------------------------------------------------------------------------

/** Playlists du compte (seules les siennes sont modifiables ; Navidrome n'a pas de playlists « intelligentes » modifiables à la main). */
async function listPlaylists() {
  requireConfigured();
  const body = await sub('getPlaylists');
  const all = list(body.playlists?.playlist);
  const user = String(config.NAVIDROME_USER).toLowerCase();
  const own = all.filter((p) => !p.owner || String(p.owner).toLowerCase() === user);
  const playlists = own.map((p) => ({ id: String(p.id), title: p.name || '', count: Number(p.songCount) || 0 }))
    .sort((a, b) => a.title.localeCompare(b.title, 'fr', { sensitivity: 'base' }));
  log(`${i18n.t('log.navidrome_x_editable_playlist_s_x', playlists.length, all.length > own.length ? `, ${i18n.t('server.x_from_other_accounts_ignored', all.length - own.length)}` : '')}`);
  return { playlists, skippedSmart: 0 };
}

async function playlistSongIds(playlistId) {
  const body = await sub('getPlaylist', { id: playlistId });
  return new Set(list(body.playlist?.entry).map((e) => String(e.id)));
}

// --- Retrouver un fichier ---

const norm = (t) => stripAccents(String(t || '')).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const trackOf = (file) => { const m = /^\s*(?:\d{1,2}-)?(\d{1,3})\b/.exec(path.basename(String(file).replace(/\\/g, '/'))); return m ? Number(m[1]) : null; };
const albumOf = (file) => path.basename(path.dirname(String(file).replace(/\\/g, '/'))).replace(/\s*[([]\s*(19|20)\d{2}\s*[)\]]\s*$/, '');

/**
 * Meilleur morceau pour ce fichier. Vrai chemin : fin du chemin commune (≥ 2 segments : dossier + fichier).
 * Chemin reconstruit : par les tags, titre identique ET (album identique OU même numéro de piste).
 */
let sawRebuiltPath = false; // un chemin reconstruit vu pendant une recherche : le réglage a peut-être été désactivé
function pickMatch(songs, file) {
  if (songs.some((s) => s.path && !isRealPath(s.path))) sawRebuiltPath = true;
  const wanted = segments(file);
  const title = norm(titleGuess(file));
  const album = norm(albumOf(file));
  const track = trackOf(file);
  let best = null;
  let bestScore = 0;
  for (const s of songs) {
    let score = 0;
    if (isRealPath(s.path)) {
      const tail = commonTail(segments(s.path), wanted);
      if (tail >= 2) score = 10 + tail;
    } else if (title && norm(s.title) === title) {
      const sameAlbum = album && norm(s.album) === album;
      const sameTrack = track != null && Number(s.track) === track;
      if (sameAlbum || sameTrack) score = 1 + (sameAlbum ? 1 : 0) + (sameTrack ? 1 : 0);
    }
    if (score > bestScore) { best = String(s.id); bestScore = score; }
  }
  return best;
}

async function findSongId(file, libraryId, cache) {
  const folder = path.basename(path.dirname(String(file).replace(/\\/g, '/')));
  const rawName = path.basename(String(file).replace(/\\/g, '/')).replace(AUDIO_EXT, '').trim();
  const queries = searchVariants(titleGuess(file));
  if (rawName.length >= 2 && !queries.some((q) => q.toLowerCase() === rawName.toLowerCase())) queries.push(rawName);
  // 1. par titre
  for (const query of queries) {
    const body = await sub('search3', { query, songCount: 100, artistCount: 0, albumCount: 0, musicFolderId: libraryId });
    const id = pickMatch(list(body.searchResult3?.song), file);
    if (id) return id;
  }
  // 2. par album (nom du dossier) : toutes ses pistes
  if (folder) {
    for (const query of searchVariants(folder, { year: true })) {
      let songs = cache.get(query);
      if (!songs) {
        songs = [];
        const body = await sub('search3', { query, songCount: 0, artistCount: 0, albumCount: 5, musicFolderId: libraryId });
        for (const a of list(body.searchResult3?.album).slice(0, 5)) {
          const al = await sub('getAlbum', { id: a.id });
          songs.push(...list(al.album?.song));
        }
        cache.set(query, songs);
      }
      const id = pickMatch(songs, file);
      if (id) return id;
    }
  }
  // 3. dernier recours : les albums ajoutés récemment
  let recent = cache.get('\u0000recent');
  if (!recent) {
    recent = [];
    const body = await sub('getAlbumList2', { type: 'newest', size: 15, musicFolderId: libraryId });
    for (const a of list(body.albumList2?.album)) {
      const al = await sub('getAlbum', { id: a.id });
      recent.push(...list(al.album?.song));
    }
    cache.set('\u0000recent', recent);
  }
  return pickMatch(recent, file);
}

const RESCAN_DELAYS_MS = (process.env.NAVIDROME_RESCAN_DELAYS || process.env.PLEX_RESCAN_DELAYS || '5000,10000,15000').split(',').map(Number).filter((n) => n >= 0);

let queue = Promise.resolve();
function serialized(fn) {
  const run = queue.then(fn, fn);
  queue = run.catch(() => {});
  return run;
}

/** Même contrat que plexPlaylists.addFilesToPlaylist. */
function addFilesToPlaylist(files, target) {
  return serialized(() => doAdd(files, target));
}

async function doAdd(files, target) {
  requireConfigured();
  const wanted = [...new Set((Array.isArray(files) ? files : []).filter((f) => typeof f === 'string' && AUDIO_EXT.test(f)))];
  if (wanted.length === 0) throw new HttpError(409, i18n.t('server.no_audio_file_to_add'));
  if (wanted.length > MAX_FILES) throw new HttpError(400, `${i18n.t('server.too_many_files_x_maximum_at', MAX_FILES)}`);

  const playlistId = target?.playlistId ? String(target.playlistId) : '';
  const newTitle = typeof target?.title === 'string' ? target.title.trim().replace(/\s+/g, ' ') : '';
  if (!playlistId && !newTitle) throw new HttpError(400, i18n.t('server.choose_a_playlist_or_enter_a'));
  if (newTitle.length > 150) throw new HttpError(400, i18n.t('server.playlist_name_too_long_150_characters'));

  const all = (await listPlaylists()).playlists;
  const existing = playlistId
    ? all.find((p) => p.id === playlistId)
    : all.find((p) => p.title.toLocaleLowerCase('fr') === newTitle.toLocaleLowerCase('fr')) || null;
  if (playlistId && !existing) throw new HttpError(404, i18n.t('server.playlist_not_found_deleted_in_navidrome'));

  const profile = require('./libraryProfiles').forPath(wanted[0]);
  const libraryId = normId(profile.sectionId) || undefined;
  if (realPathState.state !== 'ok') await checkRealPath(currentConn(), { libraryId }).catch(() => {}); // réglage peut-être désactivé entre-temps
  const ids = [];
  const lookup = async (batch) => {
    const cache = new Map();
    const notYet = [];
    for (const file of batch) {
      const id = await findSongId(file, libraryId, cache);
      if (id) ids.push(id); else notYet.push(file);
    }
    return notYet;
  };
  sawRebuiltPath = false;
  let missing = await lookup(wanted);
  // Chemins reconstruits alors que les vrais chemins étaient actifs : réglage désactivé entre-temps ? On le réactive
  // si possible (et l'avertissement des Réglages se met à jour) ; les morceaux non trouvés sont recherchés de nouveau.
  if (sawRebuiltPath && realPathState.state === 'ok') {
    const rp = await checkRealPath(currentConn(), { libraryId }).catch(() => null);
    if (rp && rp.state === 'ok' && missing.length) missing = await lookup(missing);
  }
  for (let attempt = 0; missing.length > 0 && attempt < RESCAN_DELAYS_MS.length; attempt++) {
    if (attempt === 0) {
      log(`${i18n.t('log.navidrome_x_file_s_not_yet', missing.length)}`);
      await require('./postProcess').triggerLibraryScan(profile);
    }
    await new Promise((resolve) => setTimeout(resolve, RESCAN_DELAYS_MS[attempt]));
    missing = await lookup(missing);
  }
  const notFound = missing.length;
  for (const file of missing.slice(0, 20)) log(`${i18n.t('log.navidrome_not_found_in_navidrome_x', file)}`);

  const unique = [...new Set(ids)];
  let duplicates = ids.length - unique.length;
  let toAdd = unique;
  if (existing) {
    const present = await playlistSongIds(existing.id);
    toAdd = unique.filter((id) => !present.has(id));
    duplicates += unique.length - toAdd.length;
  }
  if (toAdd.length === 0) {
    const out = { playlist: { id: existing?.id || '', title: existing?.title || newTitle, created: false }, added: 0, duplicates, notFound, total: wanted.length };
    log(`${i18n.t('log.navidrome_playlist_x_nothing_to_add', out.playlist.title, duplicates, notFound)}`);
    return out;
  }

  const CHUNK = 100; // adresses de taille raisonnable
  const chunks = [];
  for (let i = 0; i < toAdd.length; i += CHUNK) chunks.push(toAdd.slice(i, i + CHUNK));
  let playlist;
  if (existing) {
    playlist = { id: existing.id, title: existing.title, created: false };
  } else {
    const body = await sub('createPlaylist', { name: newTitle, songId: chunks.shift() });
    let id = body.playlist?.id != null ? String(body.playlist.id) : '';
    if (!id) id = ((await listPlaylists()).playlists.find((p) => p.title === newTitle) || {}).id || ''; // anciennes versions : pas de réponse détaillée
    if (!id) throw new HttpError(502, i18n.t('server.navidrome_did_not_confirm_the_creation'));
    playlist = { id, title: newTitle, created: true };
  }
  for (const chunk of chunks) await sub('updatePlaylist', { playlistId: playlist.id, songIdToAdd: chunk });

  log(`${i18n.t('log.navidrome_playlist_x_x_x_added', playlist.title, playlist.created ? ` ${i18n.t('server.created')}` : '', toAdd.length, duplicates, notFound)}`);
  return { playlist, added: toAdd.length, duplicates, notFound, total: wanted.length };
}

/**
 * Test de connexion (assistant d'installation, Réglages) : bibliothèques, version, et chemins réels (activés si possible).
 * @returns {Promise<{ music, serverVersion, realPath }>}
 */
async function testConnection({ url, user, password }) {
  const conn = { url, user, password };
  const ping = await sub('ping', {}, conn, 8000);
  const music = await listMusicSections(conn);
  const realPath = await checkRealPath(conn, { libraryId: music[0]?.id });
  return { music, serverVersion: ping.serverVersion || ping.version || '', realPath };
}

module.exports = { findByFile: findSongId, isConfigured, normId, listMusicSections, listPlaylists, addFilesToPlaylist, isScanning, requestScan, testConnection, checkRealPath, realPathStatus, CLIENT, _internals: { pickMatch, isRealPath, sub },
  _ops: { sub, playlistSongIds, list, requireConfigured, coverArt, streamUrl } // outil Playlists (src/playlistManager.js)
};
