/**
 * Outil « Playlists » (page Outils) : gérer les playlists du serveur du profil actif (Plex, Jellyfin ou Navidrome).
 *   - liste, la plus récemment modifiée d'abord, avec le contenu de chaque playlist (pour cocher les cases des morceaux) ;
 *   - recherche dans la bibliothèque du serveur : morceaux, albums, et albums des artistes trouvés ;
 *   - ajout de morceaux ou d'albums entiers à une playlist (sans doublon), retrait d'un morceau ou d'un album ;
 *   - créer (Plex ne sait pas créer une playlist vide : une nouvelle playlist l'est au premier ajout), renommer, supprimer.
 * Les identifiants manipulés sont ceux du serveur (ratingKey Plex, Id Jellyfin, id Navidrome).
 */
const mediaServer = require('./mediaServer');
const libraryProfiles = require('./libraryProfiles');
const plexPlaylists = require('./plexPlaylists');
const jellyfin = require('./jellyfin');
const navidrome = require('./navidrome');
const { HttpError } = require('./helpers');
const config = require('./config');
const axios = require('axios');
const path = require('path');
const crypto = require('crypto');
const fs = require('fs-extra');

const MAX_TITLE = 150;
const MAX_ADD = 2000; // morceaux par ajout
const RESULTS = 40;
const MAX_TRACKS = 1000; // titres renvoyés par recherche (la page les affiche par paquets de 50)

const cleanTitle = (t) => {
  const title = typeof t === 'string' ? t.trim().replace(/\s+/g, ' ') : '';
  if (!title) throw new HttpError(400, 'Donne un nom à la playlist');
  if (title.length > MAX_TITLE) throw new HttpError(400, `Nom de playlist trop long (${MAX_TITLE} caractères maximum)`);
  return title;
};
const ids = (v) => [...new Set((Array.isArray(v) ? v : []).map((x) => String(x || '').trim()).filter((x) => /^[\w-]{1,80}$/.test(x)))];
const yearOf = (y) => (Number(y) > 0 ? Number(y) : null);

/** Serveur et bibliothèque d'un profil (celui choisi dans la page Outils, sinon le profil actif). */
function target(profileId) {
  const profile = (profileId && libraryProfiles.byId(String(profileId))) || libraryProfiles.current();
  const server = mediaServer.serverOf(profile);
  if (!mediaServer.isConfigured(server)) throw new HttpError(503, `${mediaServer.labelOf(server)} n'est pas configuré (Réglages)`);
  return { server, label: mediaServer.labelOf(server), sectionId: profile.sectionId, profile: profile.name };
}

// ---------------------------------------------------------------------------
// Plex
// ---------------------------------------------------------------------------
const P = plexPlaylists._ops;
const PAGE = 200;
const isSmart = (p) => p.smart === true || String(p.smart) === '1' || String(p.smart) === 'true';
const plex = {
  async playlists() {
    const c = await P.plex('get', '/playlists', { playlistType: 'audio' });
    const audio = (c.Metadata || []).filter((p) => !p.playlistType || p.playlistType === 'audio');
    const playlists = audio.filter((p) => !isSmart(p)).map((p) => ({ id: String(p.ratingKey), title: p.title || '', count: Number(p.leafCount) || 0, updatedAt: (Number(p.updatedAt) || Number(p.addedAt) || 0) * 1000 }));
    return { playlists, skippedSmart: audio.length - playlists.length };
  },
  /** Contenu : [{ key: ratingKey du morceau, entry: playlistItemID (pour le retirer) }] */
  async entries(id) {
    const out = []; let start = 0;
    for (;;) {
      const c = await P.plex('get', `/playlists/${id}/items`, { 'X-Plex-Container-Start': start, 'X-Plex-Container-Size': PAGE });
      const items = c.Metadata || [];
      for (const m of items) out.push({ key: String(m.ratingKey), entry: String(m.playlistItemID || ''), title: m.title || '', artist: m.originalTitle || m.grandparentTitle || '', duration: Math.round((Number(m.duration) || 0) / 1000), art: String(m.parentRatingKey || '') });
      start += items.length;
      const total = Number(c.totalSize);
      if (!items.length || (Number.isFinite(total) && start >= total) || (!Number.isFinite(total) && items.length < PAGE)) break;
    }
    return out;
  },
  async removeEntries(id, list) { for (const e of list) await P.plex('delete', `/playlists/${id}/items/${e.entry}`); },
  async search(q, sectionId) {
    const c = await P.plex('get', '/hubs/search', { query: q, sectionId: sectionId || undefined, limit: RESULTS });
    const hubs = c.Hub || [];
    const of = (type) => (hubs.find((h) => h.type === type) || {}).Metadata || [];
    const track = (m) => ({ id: String(m.ratingKey), title: m.title || '', artist: m.originalTitle || m.grandparentTitle || '', album: m.parentTitle || '', albumId: String(m.parentRatingKey || ''), art: String(m.parentRatingKey || ''), year: yearOf(m.parentYear || m.year), disc: Number(m.parentIndex) || 1, no: Number(m.index) || 0, duration: Math.round((Number(m.duration) || 0) / 1000) });
    const album = (m, artist) => ({ id: String(m.ratingKey), title: m.title || '', artist: m.parentTitle || artist || '', year: yearOf(m.year), count: Number(m.leafCount) || null, art: String(m.ratingKey) });
    const tracks = of('track').map(track);
    const albums = of('album').map((m) => album(m));
    const artists = of('artist').slice(0, 2).map((a) => ({ id: String(a.ratingKey), name: a.title || '', art: String(a.ratingKey) }));
    // Artistes trouvés (les 2 premiers) : leurs albums et tous leurs morceaux (la recherche de Plex ne renvoie que
    // les morceaux dont le titre correspond)
    for (const a of of('artist').slice(0, 2)) {
      const [ch, leaves] = await Promise.all([P.plex('get', `/library/metadata/${a.ratingKey}/children`).catch(() => ({})), P.plex('get', `/library/metadata/${a.ratingKey}/allLeaves`).catch(() => ({}))]);
      for (const m of ch.Metadata || []) albums.push(album(m, a.title));
      for (const m of leaves.Metadata || []) tracks.push(track(m));
    }
    // Albums trouvés par leur titre : leurs morceaux correspondent aussi à la recherche
    for (const al of of('album').slice(0, 5)) for (const m of (await P.plex('get', `/library/metadata/${al.ratingKey}/children`).catch(() => ({}))).Metadata || []) tracks.push(track(m));
    return { tracks, albums, artists };
  },
  async art(id) {
    const res = await axios.get(`${P.baseUrl()}/photo/:/transcode`, { params: { width: 160, height: 160, minSize: 1, upscale: 1, url: `/library/metadata/${id}/thumb`, 'X-Plex-Token': config.PLEX_TOKEN }, responseType: 'arraybuffer', timeout: 15000 });
    return { data: Buffer.from(res.data), type: res.headers['content-type'] || 'image/jpeg' };
  },
  async albumTracks(albumId) {
    const c = await P.plex('get', `/library/metadata/${albumId}/children`);
    return (c.Metadata || []).map((m) => ({ id: String(m.ratingKey), title: m.title || '', artist: m.originalTitle || m.grandparentTitle || '', disc: Number(m.parentIndex) || 1, no: Number(m.index) || 0, duration: Math.round((Number(m.duration) || 0) / 1000) }));
  },
  async append(playlistId, keys) {
    const machine = await P.getMachineId();
    for (let i = 0; i < keys.length; i += 100) await P.plex('put', `/playlists/${playlistId}/items`, { uri: P.itemUri(machine, keys.slice(i, i + 100)) });
  },
  async create(title, keys) {
    const machine = await P.getMachineId();
    const c = await P.plex('post', '/playlists', { type: 'audio', title, smart: 0, uri: P.itemUri(machine, keys.slice(0, 100)) });
    const made = (c.Metadata || [])[0];
    if (!made || !made.ratingKey) throw new HttpError(502, 'Plex n\'a pas confirmé la création de la playlist');
    if (keys.length > 100) await plex.append(String(made.ratingKey), keys.slice(100));
    return String(made.ratingKey);
  },
  rename: (id, title) => P.plex('put', `/playlists/${id}`, { title }),
  remove: (id) => P.plex('delete', `/playlists/${id}`)
};

// ---------------------------------------------------------------------------
// Jellyfin
// ---------------------------------------------------------------------------
const J = jellyfin._ops;
const jelly = {
  async playlists() {
    const userId = await J.playlistUserId();
    const data = await J.jf('get', '/Items', { params: { userId, IncludeItemTypes: 'Playlist', Recursive: true, Fields: 'ChildCount,DateCreated,DateLastMediaAdded' } });
    const playlists = (data.Items || []).filter((p) => !p.MediaType || ['audio', 'unknown'].includes(String(p.MediaType).toLowerCase()))
      .map((p) => ({ id: jellyfin.normId(p.Id), title: p.Name || '', count: Number(p.ChildCount) || 0, updatedAt: Date.parse(p.DateLastMediaAdded || p.DateCreated || '') || 0 })).filter((p) => p.id);
    return { playlists, skippedSmart: 0 };
  },
  async entries(id) {
    const userId = await J.playlistUserId();
    const out = []; let start = 0;
    for (;;) {
      const data = await J.jf('get', `/Playlists/${id}/Items`, { params: { userId, StartIndex: start, Limit: PAGE } });
      const items = (data && data.Items) || [];
      for (const m of items) out.push({ key: jellyfin.normId(m.Id), entry: String(m.PlaylistItemId || ''), title: m.Name || '', artist: (m.Artists || [])[0] || m.AlbumArtist || '', duration: Math.round((Number(m.RunTimeTicks) || 0) / 1e7), art: jellyfin.normId(m.AlbumId || '') });
      start += items.length;
      const total = Number(data && data.TotalRecordCount);
      if (!items.length || (Number.isFinite(total) && start >= total) || (!Number.isFinite(total) && items.length < PAGE)) break;
    }
    return out;
  },
  async removeEntries(id, list) { for (let i = 0; i < list.length; i += 100) await J.jf('delete', `/Playlists/${id}/Items`, { params: { entryIds: list.slice(i, i + 100).map((e) => e.entry).join(',') } }); },
  async search(q, sectionId) {
    const userId = await J.playlistUserId();
    const base = { userId, searchTerm: q, Recursive: true, ParentId: sectionId || undefined, Limit: RESULTS };
    const [t, a, ar] = await Promise.all([
      J.jf('get', '/Items', { params: { ...base, IncludeItemTypes: 'Audio' } }),
      J.jf('get', '/Items', { params: { ...base, IncludeItemTypes: 'MusicAlbum', Fields: 'ChildCount' } }),
      J.jf('get', '/Artists', { params: { userId, searchTerm: q, Limit: 2, ParentId: sectionId || undefined } }).catch(() => ({}))
    ]);
    const track = (m) => ({ id: jellyfin.normId(m.Id), title: m.Name || '', artist: (m.Artists || [])[0] || m.AlbumArtist || '', album: m.Album || '', albumId: jellyfin.normId(m.AlbumId || ''), art: jellyfin.normId(m.AlbumId || m.Id), year: yearOf(m.ProductionYear), disc: Number(m.ParentIndexNumber) || 1, no: Number(m.IndexNumber) || 0, duration: Math.round((Number(m.RunTimeTicks) || 0) / 1e7) });
    const album = (m, artist) => ({ id: jellyfin.normId(m.Id), title: m.Name || '', artist: m.AlbumArtist || artist || '', year: yearOf(m.ProductionYear), count: Number(m.ChildCount) || null, art: jellyfin.normId(m.Id) });
    const tracks = (t.Items || []).map(track);
    const albums = (a.Items || []).map((m) => album(m));
    const artists = (ar.Items || []).slice(0, 2).map((x) => ({ id: jellyfin.normId(x.Id), name: x.Name || '', art: jellyfin.normId(x.Id) }));
    for (const art of (ar.Items || []).slice(0, 2)) {
      const [more, songs] = await Promise.all([
        J.jf('get', '/Items', { params: { userId, ArtistIds: art.Id, IncludeItemTypes: 'MusicAlbum', Recursive: true, Fields: 'ChildCount', SortBy: 'ProductionYear,SortName' } }).catch(() => ({})),
        J.jf('get', '/Items', { params: { userId, ArtistIds: art.Id, IncludeItemTypes: 'Audio', Recursive: true, Limit: 500 } }).catch(() => ({}))]);
      for (const m of more.Items || []) albums.push(album(m, art.Name));
      for (const m of songs.Items || []) tracks.push(track(m));
    }
    for (const al of (a.Items || []).slice(0, 5)) {
      const d = await J.jf('get', '/Items', { params: { userId, ParentId: al.Id, IncludeItemTypes: 'Audio', Recursive: true } }).catch(() => ({}));
      for (const m of d.Items || []) tracks.push(track(m));
    }
    return { tracks, albums, artists };
  },
  async art(id) {
    const res = await axios.get(`${String(config.JELLYFIN_URL).replace(/\/+$/, '')}/Items/${id}/Images/Primary`, { params: { maxWidth: 160, maxHeight: 160, quality: 85 }, headers: { Authorization: J.authHeader(config.JELLYFIN_API_KEY) }, responseType: 'arraybuffer', timeout: 15000 });
    return { data: Buffer.from(res.data), type: res.headers['content-type'] || 'image/jpeg' };
  },
  async albumTracks(albumId) {
    const userId = await J.playlistUserId();
    const d = await J.jf('get', '/Items', { params: { userId, ParentId: albumId, IncludeItemTypes: 'Audio', Recursive: true, SortBy: 'ParentIndexNumber,IndexNumber' } });
    return (d.Items || []).map((m) => ({ id: jellyfin.normId(m.Id), title: m.Name || '', artist: (m.Artists || [])[0] || m.AlbumArtist || '', disc: Number(m.ParentIndexNumber) || 1, no: Number(m.IndexNumber) || 0, duration: Math.round((Number(m.RunTimeTicks) || 0) / 1e7) }));
  },
  async append(playlistId, list) {
    const userId = await J.playlistUserId();
    for (let i = 0; i < list.length; i += 100) await J.jf('post', `/Playlists/${playlistId}/Items`, { params: { ids: list.slice(i, i + 100).join(','), userId } });
  },
  async create(title, list) {
    const userId = await J.playlistUserId();
    const made = await J.jf('post', '/Playlists', { data: { Name: title, Ids: list.slice(0, 100), UserId: userId, MediaType: 'Audio' } });
    const id = jellyfin.normId(made && made.Id);
    if (!id) throw new HttpError(502, 'Jellyfin n\'a pas confirmé la création de la playlist');
    if (list.length > 100) await jelly.append(id, list.slice(100));
    return id;
  },
  async rename(id, title) {
    // Jellyfin 10.9 et plus : POST /Playlists/{id} ; avant : mise à jour de la fiche entière
    try { await J.jf('post', `/Playlists/${id}`, { data: { Name: title } }); } catch (e) {
      const userId = await J.playlistUserId();
      const item = await J.jf('get', `/Users/${userId}/Items/${id}`);
      await J.jf('post', `/Items/${id}`, { data: { ...item, Name: title } });
    }
  },
  remove: (id) => J.jf('delete', `/Items/${id}`)
};

// ---------------------------------------------------------------------------
// Navidrome (API Subsonic)
// ---------------------------------------------------------------------------
const N = navidrome._ops;
const navi = {
  async playlists() {
    const all = N.list(((await N.sub('getPlaylists')).playlists || {}).playlist);
    const user = String(config.NAVIDROME_USER || '').toLowerCase();
    const own = all.filter((p) => !p.owner || String(p.owner).toLowerCase() === user);
    return { playlists: own.map((p) => ({ id: String(p.id), title: p.name || '', count: Number(p.songCount) || 0, updatedAt: Date.parse(p.changed || p.created || '') || 0 })), skippedSmart: 0 };
  },
  /** Navidrome retire par position dans la playlist (songIndexToRemove) */
  async entries(id) { return N.list(((await N.sub('getPlaylist', { id })).playlist || {}).entry).map((e, i) => ({ key: String(e.id), entry: String(i), title: e.title || '', artist: e.artist || '', duration: Number(e.duration) || 0, art: String(e.coverArt || e.albumId || '') })); },
  async removeEntries(id, list) { await N.sub('updatePlaylist', { playlistId: id, songIndexToRemove: list.map((e) => e.entry) }); },
  async search(q, sectionId) {
    // La recherche de Navidrome trouve les morceaux par titre, artiste et album ; limitée à la bibliothèque du profil
    // (musicFolderId : numéro du dossier de musique de Navidrome, comme ailleurs dans l'application)
    const musicFolderId = /^\d{1,9}$/.test(String(sectionId || '')) ? String(sectionId) : undefined;
    const body = await N.sub('search3', { query: q, songCount: 300, albumCount: RESULTS, artistCount: 2, musicFolderId });
    const r = body.searchResult3 || {};
    const track = (m) => ({ id: String(m.id), title: m.title || '', artist: m.artist || '', album: m.album || '', albumId: String(m.albumId || ''), art: String(m.coverArt || m.albumId || ''), year: yearOf(m.year), disc: Number(m.discNumber) || 1, no: Number(m.track) || 0, duration: Number(m.duration) || 0 });
    const tracks = N.list(r.song).map(track);
    const albums = N.list(r.album).map((m) => ({ id: String(m.id), title: m.name || m.title || '', artist: m.artist || '', year: yearOf(m.year), count: Number(m.songCount) || null, art: String(m.coverArt || m.id) }));
    const artists = N.list(r.artist).slice(0, 2).map((x) => ({ id: String(x.id), name: x.name || '', art: String(x.coverArt || x.id) }));
    // Pas de getArtist ici : il ignore les bibliothèques ; search3 trouve déjà les albums d'un artiste par son nom
    return { tracks, albums, artists };
  },
  art: (id) => N.coverArt(id, 160),
  async albumTracks(albumId) {
    const body = await N.sub('getAlbum', { id: albumId });
    return N.list(body.album && body.album.song).map((m) => ({ id: String(m.id), title: m.title || '', artist: m.artist || '', disc: Number(m.discNumber) || 1, no: Number(m.track) || 0, duration: Number(m.duration) || 0 }));
  },
  async append(playlistId, list) { for (let i = 0; i < list.length; i += 100) await N.sub('updatePlaylist', { playlistId, songIdToAdd: list.slice(i, i + 100) }); },
  async create(title, list) {
    const body = await N.sub('createPlaylist', { name: title, songId: list.slice(0, 100) });
    const id = body.playlist && String(body.playlist.id);
    if (!id) throw new HttpError(502, 'Navidrome n\'a pas confirmé la création de la playlist');
    if (list.length > 100) await navi.append(id, list.slice(100));
    return id;
  },
  rename: (id, title) => N.sub('updatePlaylist', { playlistId: id, name: title }),
  remove: (id) => N.sub('deletePlaylist', { id })
};

const OPS = { plex, jellyfin: jelly, navidrome: navi };

// Une opération d'écriture à la fois (deux ajouts simultanés à la même playlist créeraient des doublons)
let chain = Promise.resolve();
const serialized = (fn) => { const run = chain.then(fn, fn); chain = run.catch(() => {}); return run; };

const byRecent = (a, b) => (b.updatedAt || 0) - (a.updatedAt || 0) || a.title.localeCompare(b.title, 'fr', { sensitivity: 'base' });
async function findPlaylist(ops, id) {
  const pl = (await ops.playlists()).playlists.find((p) => p.id === id);
  if (!pl) throw new HttpError(404, 'Playlist introuvable (supprimée sur le serveur ?)');
  return pl;
}

/**
 * Playlists modifiables, la plus récemment modifiée d'abord, avec leur contenu (identifiants des morceaux) :
 * c'est ce qui coche les cases de la mini-fenêtre d'un morceau.
 */
async function list(profileId) {
  const t = target(profileId); const ops = OPS[t.server];
  const { playlists, skippedSmart } = await ops.playlists();
  playlists.sort(byRecent);
  const members = {};
  for (let i = 0; i < playlists.length; i += 4) {
    await Promise.all(playlists.slice(i, i + 4).map(async (p) => { members[p.id] = (await ops.entries(p.id).catch(() => [])).map((e) => e.key); }));
  }
  return { server: t.server, label: t.label, profile: t.profile, playlists, members, skippedSmart: skippedSmart || 0 };
}

async function search(query, profileId) {
  const q = String(query || '').trim().slice(0, 200);
  if (q.length < 2) return { tracks: [], albums: [] };
  const t = target(profileId);
  const r = await OPS[t.server].search(q, t.sectionId);
  const uniq = (list) => { const seen = new Set(); return list.filter((x) => x.id && !seen.has(x.id) && seen.add(x.id)); };
  const tracks = uniq(r.tracks).sort((a, b) => a.artist.localeCompare(b.artist, 'fr', { sensitivity: 'base' }) || (a.year || 0) - (b.year || 0) || a.album.localeCompare(b.album, 'fr', { sensitivity: 'base' }) || a.disc - b.disc || a.no - b.no);
  const albums = uniq(r.albums).sort((a, b) => a.artist.localeCompare(b.artist, 'fr', { sensitivity: 'base' }) || (a.year || 0) - (b.year || 0) || a.title.localeCompare(b.title, 'fr', { sensitivity: 'base' }));
  const artists = uniq(r.artists || []).map((a) => ({ ...a, albums: albums.filter((x) => x.artist.toLocaleLowerCase('fr') === a.name.toLocaleLowerCase('fr')).length }));
  return { tracks: tracks.slice(0, MAX_TRACKS), albums, artists, more: Math.max(0, tracks.length - MAX_TRACKS) };
}

/** Morceaux visés : les morceaux donnés et ceux des albums donnés (sans doublon). */
async function wantedKeys(ops, tracks, albums) {
  const keys = ids(tracks);
  for (const a of ids(albums)) keys.push(...(await ops.albumTracks(a)).map((t) => t.id));
  const wanted = [...new Set(keys)];
  if (!wanted.length) throw new HttpError(400, 'Rien à ajouter');
  if (wanted.length > MAX_ADD) throw new HttpError(400, `Trop de morceaux en une fois (${MAX_ADD} au maximum)`);
  return wanted;
}

/**
 * Coche (on: true) : ajoute des morceaux ou des albums à une playlist (playlistId), sans doublon, ou à une nouvelle playlist
 * (title) créée avec ce premier ajout. Décoche (on: false) : les retire de la playlist (toutes leurs occurrences).
 * @returns {{ playlist: {id, title, created}, added, removed, already }}
 */
function set({ playlistId, title, tracks, albums, on = true, profile }) {
  return serialized(async () => {
    const t = target(profile); const ops = OPS[t.server];
    const wanted = await wantedKeys(ops, tracks, albums);
    if (!playlistId) {
      if (!on) throw new HttpError(400, 'Playlist inconnue');
      const name = cleanTitle(title);
      const same = (await ops.playlists()).playlists.find((p) => p.title.toLocaleLowerCase('fr') === name.toLocaleLowerCase('fr'));
      if (same) throw new HttpError(409, `Une playlist « ${same.title} » existe déjà`);
      const id = await ops.create(name, wanted);
      return { playlist: { id, title: name, created: true }, added: wanted.length, removed: 0, already: 0 };
    }
    const id = ids([playlistId])[0];
    const pl = await findPlaylist(ops, id);
    const entries = await ops.entries(id);
    if (on) {
      const present = new Set(entries.map((e) => e.key));
      const toAdd = wanted.filter((k) => !present.has(k));
      if (toAdd.length) await ops.append(id, toAdd);
      return { playlist: { id, title: pl.title, created: false }, added: toAdd.length, removed: 0, already: wanted.length - toAdd.length };
    }
    const drop = new Set(wanted);
    const gone = entries.filter((e) => drop.has(e.key));
    if (gone.length) await ops.removeEntries(id, gone);
    return { playlist: { id, title: pl.title, created: false }, added: 0, removed: gone.length, already: 0 };
  });
}

function rename(id, title, profileId) {
  return serialized(async () => {
    const t = target(profileId); const ops = OPS[t.server]; const name = cleanTitle(title); const pid = ids([id])[0];
    if (!pid) throw new HttpError(400, 'Playlist inconnue');
    const all = (await ops.playlists()).playlists;
    if (!all.some((p) => p.id === pid)) throw new HttpError(404, 'Playlist introuvable (supprimée sur le serveur ?)');
    if (all.some((p) => p.id !== pid && p.title.toLocaleLowerCase('fr') === name.toLocaleLowerCase('fr'))) throw new HttpError(409, `Une playlist « ${name} » existe déjà`);
    await ops.rename(pid, name);
    return { id: pid, title: name };
  });
}

function remove(id, profileId) {
  return serialized(async () => {
    const t = target(profileId); const ops = OPS[t.server]; const pid = ids([id])[0];
    if (!pid) throw new HttpError(400, 'Playlist inconnue');
    if (!(await ops.playlists()).playlists.some((p) => p.id === pid)) throw new HttpError(404, 'Playlist introuvable (déjà supprimée ?)');
    await ops.remove(pid);
    return { id: pid };
  });
}

/**
 * Pochette d'un album (ou photo d'un artiste) du serveur, en 160 px, gardée en cache disque 30 jours.
 * Le jeton du serveur reste ici : la page ne voit que /api/playlists/art?id=…
 */
const ART_TTL = 30 * 864e5;
async function art(id, profileId) {
  const t = target(profileId); const aid = ids([id])[0];
  if (!aid) throw new HttpError(400, 'Image inconnue');
  const file = path.join(config.COVER_CACHE_DIR, `srv-${crypto.createHash('md5').update(`${t.server}|${aid}`).digest('hex')}`);
  try {
    const st = await fs.stat(file);
    if (Date.now() - st.mtimeMs < ART_TTL) { const meta = await fs.readJson(`${file}.json`).catch(() => ({})); return { data: await fs.readFile(file), type: meta.type || 'image/jpeg' }; }
  } catch (e) { /* pas en cache */ }
  let img;
  try { img = await OPS[t.server].art(aid); } catch (e) { throw new HttpError(404, 'Pas d\'image'); }
  if (!img.data.length || !/^image\//.test(img.type)) throw new HttpError(404, 'Pas d\'image');
  await fs.ensureDir(config.COVER_CACHE_DIR);
  await fs.writeFile(file, img.data); await fs.writeJson(`${file}.json`, { type: img.type });
  return img;
}

/** Titres d'une playlist, dans l'ordre : [{ key, entry, title, artist, duration, art }] (entry : l'entrée à retirer). */
async function items(id, profileId) {
  const t = target(profileId); const ops = OPS[t.server]; const pid = ids([id])[0];
  if (!pid) throw new HttpError(400, 'Playlist inconnue');
  await findPlaylist(ops, pid);
  return { items: await ops.entries(pid) };
}

/**
 * Retire une entrée précise d'une playlist (un titre présent deux fois n'en perd qu'une). L'entrée est revérifiée :
 * elle doit toujours porter ce titre (avec Navidrome, l'entrée est une position, qui change quand la playlist bouge).
 */
function removeEntry({ id, entry, key, profile }) {
  return serialized(async () => {
    const t = target(profile); const ops = OPS[t.server]; const pid = ids([id])[0];
    if (!pid) throw new HttpError(400, 'Playlist inconnue');
    const pl = await findPlaylist(ops, pid);
    const list = await ops.entries(pid);
    const e = list.find((x) => x.entry === String(entry) && x.key === String(key));
    if (!e) throw new HttpError(409, 'La playlist a changé entre-temps : recharge-la');
    await ops.removeEntries(pid, [e]);
    return { playlist: { id: pid, title: pl.title }, removed: 1, stillIn: list.filter((x) => x.key === e.key).length > 1 };
  });
}

/** Morceaux d'un album, pour le déplier : [{ id, title, artist, disc, no, duration }]. */
async function albumTracks(albumId, profileId) {
  const t = target(profileId); const id = ids([albumId])[0];
  if (!id) throw new HttpError(400, 'Album inconnu');
  return { tracks: await OPS[t.server].albumTracks(id) };
}

module.exports = { list, search, set, rename, remove, albumTracks, art, items, removeEntry };
