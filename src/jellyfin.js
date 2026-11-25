/**
 * Jellyfin : même rôle que Plex, au choix pour chaque profil de bibliothèque.
 *   - liste des bibliothèques de musique (choix de la bibliothèque d'un profil, assistant d'installation) ;
 *   - scan d'une bibliothèque après un import, et « est-elle en train de scanner ? » (voir postProcess.js) ;
 *   - playlists : ajouter des fichiers de la bibliothèque à une playlist existante ou nouvelle, sans doublon
 *     (même principe que plexPlaylists.js : chaque fichier est retrouvé par la fin de son chemin).
 *
 * Connexion : adresse du serveur + clé d'API (Tableau de bord Jellyfin › Clés API), envoyée dans l'en-tête
 * « Authorization: MediaBrowser Token=… », la seule forme encore acceptée par Jellyfin 12.
 * Les playlists Jellyfin appartiennent à un utilisateur : JELLYFIN_USER_ID, sinon le premier administrateur.
 * Un identifiant de bibliothèque Jellyfin est un GUID ; il est gardé sans tirets, en minuscules.
 */
const axios = require('axios');
const path = require('path');
const config = require('./config');
const { log } = require('./logger');
const { HttpError } = require('./helpers');
const { segments, commonTail, titleGuess, searchVariants, AUDIO_EXT, MAX_FILES } = require('./plexPlaylists')._internals;

const TIMEOUT = 15000;
const PAGE = 200;
const CLIENT_VERSION = '2.0';

/** Identifiant Jellyfin normalisé (GUID sans tirets, minuscules) ; '' s'il n'en est pas un. */
function normId(value) {
  const id = String(value || '').trim().replace(/[{}-]/g, '').toLowerCase();
  return /^[0-9a-f]{32}$/.test(id) ? id : '';
}

function isConfigured() {
  return Boolean(config.JELLYFIN_URL && config.JELLYFIN_API_KEY);
}

const baseOf = (url) => String(url || '').replace(/\/+$/, '');
// DeviceId : identifiant technique gardé tel quel (Jellyfin le connaît déjà) ; seul le nom affiché devient MusicAmp
const authHeader = (key) => `MediaBrowser Client="MusicAmp", Device="MusicAmp", DeviceId="music-app-server", Version="${CLIENT_VERSION}", Token="${encodeURIComponent(String(key || ''))}"`;

/**
 * Appel à l'API Jellyfin. `conn` ({ url, apiKey }) sert aux tests de connexion (assistant, Réglages) ; sinon la configuration.
 * Les erreurs deviennent des HttpError au message lisible (jamais la clé).
 */
async function jf(method, route, { params, data, conn, timeout = TIMEOUT } = {}) {
  const url = baseOf(conn ? conn.url : config.JELLYFIN_URL);
  const key = conn ? conn.apiKey : config.JELLYFIN_API_KEY;
  try {
    const res = await axios.request({
      method,
      url: `${url}${route}`,
      params,
      data,
      headers: { Authorization: authHeader(key), Accept: 'application/json' },
      timeout
    });
    return res.data;
  } catch (err) {
    const status = err.response?.status;
    if (status === 401 || status === 403) throw new HttpError(502, conn ? 'Jellyfin a refusé cette clé d\'API' : 'Jellyfin a refusé la clé d\'API (JELLYFIN_API_KEY invalide)');
    if (status) throw new HttpError(502, `Jellyfin a répondu ${status}`);
    throw new HttpError(502, `Jellyfin injoignable : ${err.message}`);
  }
}

function requireConfigured() {
  if (!isConfigured()) throw new HttpError(503, 'Jellyfin n\'est pas configuré (JELLYFIN_URL / JELLYFIN_API_KEY)');
}

// ---------------------------------------------------------------------------
// Bibliothèques et scan
// ---------------------------------------------------------------------------

const folderView = (f) => ({ id: normId(f.ItemId), title: f.Name || 'Bibliothèque', locations: (f.Locations || []).filter(Boolean) });

/** Bibliothèques de type « musique » : [{ id, title, locations }]. */
async function listMusicSections(conn) {
  if (!conn) requireConfigured();
  const folders = await jf('get', '/Library/VirtualFolders', { conn });
  return (Array.isArray(folders) ? folders : [])
    .filter((f) => String(f.CollectionType || '').toLowerCase() === 'music' && normId(f.ItemId))
    .map(folderView);
}

/** Toutes les bibliothèques (assistant : pour dire qu'aucune n'est de type musique). */
async function listAllSections(conn) {
  const folders = await jf('get', '/Library/VirtualFolders', { conn });
  return (Array.isArray(folders) ? folders : []).filter((f) => normId(f.ItemId)).map((f) => ({ ...folderView(f), type: String(f.CollectionType || '').toLowerCase() }));
}

/**
 * Jellyfin est-il en train de scanner cette bibliothèque ? (null si on ne sait pas)
 * Oui si la bibliothèque est « Active », ou si l'analyse complète des bibliothèques (tâche planifiée) tourne.
 */
async function isScanning(libraryId) {
  try {
    const folders = await jf('get', '/Library/VirtualFolders', { timeout: 10000 });
    const folder = (Array.isArray(folders) ? folders : []).find((f) => normId(f.ItemId) === normId(libraryId));
    if (!folder) return null;
    if (String(folder.RefreshStatus || '').toLowerCase() === 'active') return true;
    const tasks = await jf('get', '/ScheduledTasks', { params: { isHidden: false }, timeout: 10000 });
    const scan = (Array.isArray(tasks) ? tasks : []).find((t) => t.Key === 'RefreshLibrary');
    return scan ? String(scan.State || '').toLowerCase() === 'running' : false;
  } catch (err) {
    return null;
  }
}

/** Demande à Jellyfin de rescanner une bibliothèque (comme « Analyser la bibliothèque » dans Jellyfin) : nouveaux fichiers trouvés. */
async function requestScan(libraryId) {
  const id = normId(libraryId);
  if (!id) throw new Error('identifiant de bibliothèque Jellyfin invalide');
  await jf('post', `/Items/${id}/Refresh`, {
    params: { Recursive: true, ImageRefreshMode: 'Default', MetadataRefreshMode: 'Default', ReplaceAllImages: false, ReplaceAllMetadata: false }
  });
}

// ---------------------------------------------------------------------------
// Utilisateur des playlists
// ---------------------------------------------------------------------------

let userCache = null; // { key, id, at }

/** Utilisateurs (assistant et Réglages) : [{ id, name, admin }]. */
async function listUsers(conn) {
  const users = await jf('get', '/Users', { conn });
  return (Array.isArray(users) ? users : []).filter((u) => normId(u.Id)).map((u) => ({ id: normId(u.Id), name: u.Name || '', admin: Boolean(u.Policy?.IsAdministrator) }));
}

/** Utilisateur propriétaire des playlists : JELLYFIN_USER_ID s'il existe, sinon le premier administrateur. */
async function playlistUserId() {
  const wanted = normId(config.JELLYFIN_USER_ID);
  const key = `${config.JELLYFIN_URL}|${wanted}`;
  if (userCache && userCache.key === key && Date.now() - userCache.at < 10 * 60 * 1000) return userCache.id;
  const users = await listUsers();
  const user = users.find((u) => u.id === wanted) || users.find((u) => u.admin) || users[0];
  if (!user) throw new HttpError(502, 'Jellyfin n\'a renvoyé aucun utilisateur (la clé d\'API doit être une clé administrateur)');
  if (wanted && user.id !== wanted) log(`[Jellyfin] Utilisateur JELLYFIN_USER_ID introuvable : playlists de « ${user.name} » à la place.`);
  userCache = { key, id: user.id, at: Date.now() };
  return user.id;
}

// ---------------------------------------------------------------------------
// Playlists
// ---------------------------------------------------------------------------

/** Playlists musicales de l'utilisateur (Jellyfin n'a pas de playlists « intelligentes » : skippedSmart vaut toujours 0). */
async function listPlaylists() {
  requireConfigured();
  const userId = await playlistUserId();
  const data = await jf('get', '/Items', { params: { userId, IncludeItemTypes: 'Playlist', Recursive: true, Fields: 'ChildCount', SortBy: 'SortName' } });
  const items = data?.Items || [];
  const playlists = items
    .filter((p) => !p.MediaType || ['audio', 'unknown'].includes(String(p.MediaType).toLowerCase()))
    .map((p) => ({ id: normId(p.Id), title: p.Name || '', count: Number(p.ChildCount) || 0 }))
    .filter((p) => p.id)
    .sort((a, b) => a.title.localeCompare(b.title, 'fr', { sensitivity: 'base' }));
  log(`[Jellyfin] ${playlists.length} playlist(s) musicale(s) (${items.length} reçue(s) de Jellyfin).`);
  return { playlists, skippedSmart: 0 };
}

async function playlistItemIds(playlistId, userId) {
  const ids = new Set();
  let start = 0;
  for (;;) {
    const data = await jf('get', `/Playlists/${playlistId}/Items`, { params: { userId, StartIndex: start, Limit: PAGE } });
    const items = data?.Items || [];
    for (const m of items) ids.add(normId(m.Id));
    start += items.length;
    const total = Number(data?.TotalRecordCount);
    if (items.length === 0 || (Number.isFinite(total) && start >= total) || (!Number.isFinite(total) && items.length < PAGE)) break;
  }
  return ids;
}

/** Cherche, parmi des morceaux Jellyfin, celui dont le fichier correspond (≥ 2 segments communs : dossier + fichier). */
function pickMatch(tracks, wanted) {
  let best = null;
  let bestScore = 1;
  for (const t of tracks) {
    if (!t.Path) continue;
    const score = commonTail(segments(t.Path), wanted);
    if (score > bestScore) { best = normId(t.Id); bestScore = score; }
  }
  return best;
}

const RECENT_PAGES = 4;
const RECENT_PAGE_SIZE = 250;

async function recentTracks(libraryId, userId) {
  const out = [];
  for (let page = 0; page < RECENT_PAGES; page++) {
    const data = await jf('get', '/Items', {
      params: { userId, ParentId: libraryId, Recursive: true, IncludeItemTypes: 'Audio', Fields: 'Path', SortBy: 'DateCreated', SortOrder: 'Descending', StartIndex: page * RECENT_PAGE_SIZE, Limit: RECENT_PAGE_SIZE }
    });
    const items = data?.Items || [];
    out.push(...items);
    if (items.length < RECENT_PAGE_SIZE) break;
  }
  return out;
}

async function findTrackId(file, libraryId, userId, cache) {
  const wanted = segments(file);
  const title = titleGuess(file);
  const folder = path.basename(path.dirname(String(file).replace(/\\/g, '/')));

  // 1. par titre (déduit du nom de fichier), puis variantes ; et le nom brut (fichier sans tags)
  const rawName = path.basename(String(file).replace(/\\/g, '/')).replace(AUDIO_EXT, '').trim();
  const queries = searchVariants(title);
  if (rawName.length >= 2 && !queries.some((q) => q.toLowerCase() === rawName.toLowerCase())) queries.push(rawName);
  for (const query of queries) {
    const data = await jf('get', '/Items', { params: { userId, ParentId: libraryId, Recursive: true, IncludeItemTypes: 'Audio', searchTerm: query, Fields: 'Path', Limit: 100 } });
    const id = pickMatch(data?.Items || [], wanted);
    if (id) return id;
  }

  // 2. par album (nom du dossier) : toutes les pistes des albums trouvés sont comparées
  if (folder) {
    for (const query of searchVariants(folder, { year: true })) {
      let tracks = cache.get(query);
      if (!tracks) {
        tracks = [];
        const albums = await jf('get', '/Items', { params: { userId, ParentId: libraryId, Recursive: true, IncludeItemTypes: 'MusicAlbum', searchTerm: query, Limit: 5 } });
        for (const a of (albums?.Items || []).slice(0, 5)) {
          const kids = await jf('get', '/Items', { params: { userId, ParentId: a.Id, Recursive: true, IncludeItemTypes: 'Audio', Fields: 'Path' } });
          tracks.push(...(kids?.Items || []));
        }
        cache.set(query, tracks);
      }
      const id = pickMatch(tracks, wanted);
      if (id) return id;
    }
  }

  // 3. dernier recours : les pistes ajoutées récemment
  let recent = cache.get('\u0000recent');
  if (!recent) { recent = await recentTracks(libraryId, userId); cache.set('\u0000recent', recent); }
  return pickMatch(recent, wanted);
}

const RESCAN_DELAYS_MS = (process.env.JELLYFIN_RESCAN_DELAYS || process.env.PLEX_RESCAN_DELAYS || '5000,10000,15000').split(',').map(Number).filter((n) => n >= 0);

let queue = Promise.resolve();
function serialized(fn) {
  const run = queue.then(fn, fn);
  queue = run.catch(() => {});
  return run;
}

/**
 * Même contrat que plexPlaylists.addFilesToPlaylist.
 * @returns {Promise<{playlist: {id, title, created}, added, duplicates, notFound, total}>}
 */
function addFilesToPlaylist(files, target) {
  return serialized(() => doAdd(files, target));
}

async function doAdd(files, target) {
  requireConfigured();
  const list = [...new Set((Array.isArray(files) ? files : []).filter((f) => typeof f === 'string' && AUDIO_EXT.test(f)))];
  if (list.length === 0) throw new HttpError(409, 'Aucun fichier audio à ajouter');
  if (list.length > MAX_FILES) throw new HttpError(400, `Trop de fichiers (${MAX_FILES} maximum à la fois)`);

  const playlistId = target?.playlistId ? normId(target.playlistId) : '';
  const newTitle = typeof target?.title === 'string' ? target.title.trim().replace(/\s+/g, ' ') : '';
  if (target?.playlistId && !playlistId) throw new HttpError(404, 'Playlist introuvable (supprimée dans Jellyfin ?)');
  if (!playlistId && !newTitle) throw new HttpError(400, 'Choisis une playlist ou saisis un nom');
  if (newTitle.length > 150) throw new HttpError(400, 'Nom de playlist trop long (150 caractères maximum)');

  const userId = await playlistUserId();
  const all = (await listPlaylists()).playlists;
  const existing = playlistId
    ? all.find((p) => p.id === playlistId)
    : all.find((p) => p.title.toLocaleLowerCase('fr') === newTitle.toLocaleLowerCase('fr')) || null; // nom déjà pris : même playlist
  if (playlistId && !existing) throw new HttpError(404, 'Playlist introuvable (supprimée dans Jellyfin ?)');

  const profile = require('./libraryProfiles').forPath(list[0]);
  const libraryId = normId(profile.sectionId);
  if (!libraryId) throw new HttpError(409, `Le profil « ${profile.name} » n'a pas de bibliothèque Jellyfin valide`);
  const ids = [];
  const lookup = async (batch) => {
    const cache = new Map();
    const notYet = [];
    for (const file of batch) {
      const id = await findTrackId(file, libraryId, userId, cache);
      if (id) ids.push(id); else notYet.push(file);
    }
    return notYet;
  };
  let missing = await lookup(list);

  // Fichiers pas encore connus de Jellyfin : nouveau scan, puis quelques nouveaux essais (seulement pour ceux-là)
  for (let attempt = 0; missing.length > 0 && attempt < RESCAN_DELAYS_MS.length; attempt++) {
    if (attempt === 0) {
      log(`[Jellyfin] ${missing.length} fichier(s) pas encore connu(s) de Jellyfin : nouveau scan de la bibliothèque, puis nouvel essai.`);
      await require('./postProcess').triggerLibraryScan(profile);
    }
    await new Promise((resolve) => setTimeout(resolve, RESCAN_DELAYS_MS[attempt]));
    missing = await lookup(missing);
  }
  const notFound = missing.length;
  for (const file of missing.slice(0, 20)) log(`[Jellyfin] Introuvable dans la bibliothèque Jellyfin « ${profile.sectionTitle || libraryId} » : ${file}`);

  const unique = [...new Set(ids)];
  let duplicates = ids.length - unique.length;
  let toAdd = unique;
  if (existing) {
    const present = await playlistItemIds(existing.id, userId);
    toAdd = unique.filter((id) => !present.has(id));
    duplicates += unique.length - toAdd.length;
  }

  if (toAdd.length === 0) {
    const out = { playlist: { id: existing?.id || '', title: existing?.title || newTitle, created: false }, added: 0, duplicates, notFound, total: list.length };
    log(`[Jellyfin] Playlist « ${out.playlist.title} » : rien à ajouter (${duplicates} déjà présent(s), ${notFound} introuvable(s)).`);
    return out;
  }

  const CHUNK = 100;
  const chunks = [];
  for (let i = 0; i < toAdd.length; i += CHUNK) chunks.push(toAdd.slice(i, i + CHUNK));

  let playlist;
  if (existing) {
    playlist = { id: existing.id, title: existing.title, created: false };
  } else {
    const created = await jf('post', '/Playlists', { data: { Name: newTitle, Ids: chunks.shift(), UserId: userId, MediaType: 'Audio' } });
    const id = normId(created?.Id);
    if (!id) throw new HttpError(502, 'Jellyfin n\'a pas confirmé la création de la playlist');
    playlist = { id, title: newTitle, created: true };
  }
  for (const chunk of chunks) {
    await jf('post', `/Playlists/${playlist.id}/Items`, { params: { ids: chunk.join(','), userId } });
  }

  log(`[Jellyfin] Playlist « ${playlist.title} »${playlist.created ? ' (créée)' : ''} : ${toAdd.length} ajouté(s), ${duplicates} déjà présent(s), ${notFound} introuvable(s).`);
  return { playlist, added: toAdd.length, duplicates, notFound, total: list.length };
}

/**
 * Test de connexion (assistant d'installation, Réglages) : bibliothèques de musique et utilisateurs.
 * @returns {Promise<{ sections, music, users, serverName, version }>}
 */
async function testConnection({ url, apiKey }) {
  const conn = { url, apiKey };
  const info = await jf('get', '/System/Info', { conn, timeout: 8000 });
  const sections = await listAllSections(conn);
  let users = [];
  try { users = await listUsers(conn); } catch (err) { /* clé sans droit sur les utilisateurs : signalé par l'appelant */ }
  return { sections, music: sections.filter((s) => s.type === 'music'), users, serverName: info?.ServerName || '', version: info?.Version || '' };
}

module.exports = { isConfigured, normId, listMusicSections, listPlaylists, addFilesToPlaylist, isScanning, requestScan, testConnection, listUsers, _internals: { pickMatch, authHeader, jf },
  _ops: { jf, playlistUserId, playlistItemIds, requireConfigured, authHeader } // outil Playlists (src/playlistManager.js)
};
