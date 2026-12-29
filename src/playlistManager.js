/**
 * Outil « Playlists » (page Outils) : gérer les playlists du serveur du profil actif (Plex, Jellyfin, Emby ou Navidrome).
 *   - liste, la plus récemment modifiée d'abord, avec le contenu de chaque playlist (pour cocher les cases des morceaux) ;
 *   - recherche dans la bibliothèque du serveur : morceaux, albums, et albums des artistes trouvés ;
 *   - ajout de morceaux ou d'albums entiers à une playlist (sans doublon), retrait d'un morceau ou d'un album ;
 *   - créer (Plex ne sait pas créer une playlist vide : une nouvelle playlist l'est au premier ajout), renommer, supprimer.
 * Les identifiants manipulés sont ceux du serveur (ratingKey Plex, Id Jellyfin, id Navidrome).
 */
const i18n = require('./i18n');
const mediaServer = require('./mediaServer');
const libraryProfiles = require('./libraryProfiles');
const plexPlaylists = require('./plexPlaylists');
const jellyfin = require('./jellyfin');
const emby = require('./emby');
const navidrome = require('./navidrome');
const { HttpError } = require('./helpers');
const config = require('./config');
const axios = require('axios');
const path = require('path');
const crypto = require('crypto');
const fs = require('fs-extra');
const libraryStream = require('./libraryStream');
const serverGate = require('./serverGate');
const { log } = require('./logger');

const MAX_TITLE = 150;
const MAX_ADD = 2000; // morceaux par ajout
const RESULTS = 40;
const MAX_TRACKS = 1000; // titres renvoyés par recherche (la page les affiche par paquets de 50)

const cleanTitle = (t) => {
  const title = typeof t === 'string' ? t.trim().replace(/\s+/g, ' ') : '';
  if (!title) throw new HttpError(400, i18n.t('server.give_the_playlist_a_name'));
  if (title.length > MAX_TITLE) throw new HttpError(400, `${i18n.t('server.playlist_name_too_long_x_characters', MAX_TITLE)}`);
  return title;
};
const ids = (v) => [...new Set((Array.isArray(v) ? v : []).map((x) => String(x || '').trim()).filter((x) => /^[\w-]{1,80}$/.test(x)))];
const yearOf = (y) => (Number(y) > 0 ? Number(y) : null);

/** Serveur et bibliothèque d'un profil (celui choisi dans la page Outils, sinon le profil actif). */
function target(profileId) {
  const profile = (profileId && libraryProfiles.byId(String(profileId))) || libraryProfiles.current();
  const server = mediaServer.serverOf(profile);
  if (!mediaServer.isConfigured(server)) throw new HttpError(503, `${i18n.t('server.x_is_not_configured_settings', mediaServer.labelOf(server))}`);
  return { server, label: mediaServer.labelOf(server), sectionId: profile.sectionId, profile: profile.name };
}

// ---------------------------------------------------------------------------
// Plex
// ---------------------------------------------------------------------------
const P = plexPlaylists._ops;
const PAGE = 200;
/**
 * Liste entière, par paquets de PAGE. Le premier donne le total ; les suivants sont demandés 6 à la fois (une playlist de
 * 2 000 titres demandait 10 réponses l'une après l'autre : 4 à 6 s). Total inconnu : l'un après l'autre.
 * fetchPage(début) -> { items, total } ; onFirst({ items, total }) : appelé dès le premier paquet.
 */
async function allPages(fetchPage, onFirst) {
  const first = await fetchPage(0);
  if (onFirst && Number.isFinite(first.total)) onFirst(first);
  const step = first.items.length;
  if (!step) return [];
  if (!Number.isFinite(first.total)) {
    const out = first.items; let last = step;
    while (last >= PAGE) { const r = await fetchPage(out.length); last = r.items.length; out.push(...r.items); }
    return out;
  }
  const starts = []; for (let x = step; x < first.total; x += step) starts.push(x);
  const parts = new Array(starts.length); let next = 0;
  await Promise.all(Array.from({ length: Math.min(6, starts.length) }, async () => {
    while (next < starts.length) { const k = next++; parts[k] = (await fetchPage(starts[k])).items; }
  }));
  return first.items.concat(...parts);
}
const isSmart = (p) => p.smart === true || String(p.smart) === '1' || String(p.smart) === 'true';
const plex = {
  async playlists() {
    const c = await P.plex('get', '/playlists', { playlistType: 'audio' });
    const audio = (c.Metadata || []).filter((p) => !p.playlistType || p.playlistType === 'audio');
    const playlists = audio.filter((p) => !isSmart(p)).map((p) => ({ id: String(p.ratingKey), title: p.title || '', count: Number(p.leafCount) || 0, updatedAt: (Number(p.updatedAt) || Number(p.addedAt) || 0) * 1000,
      // Image de la playlist (« pl-<id>-<mise à jour> », voir art) : celle choisie dans Plex, sinon la mosaïque qu'il compose
      art: p.thumb || p.composite ? `pl-${p.ratingKey}-${Number(p.updatedAt) || Number(p.addedAt) || 0}` : '' }));
    return { playlists, skippedSmart: audio.length - playlists.length };
  },
  /** Contenu : [{ key: ratingKey du morceau, entry: playlistItemID (pour le retirer) }] */
  entries: (id, onFirst) => allPages(async (start) => {
    const c = await P.plex('get', `/playlists/${id}/items`, { 'X-Plex-Container-Start': start, 'X-Plex-Container-Size': PAGE });
    return { total: Number(c.totalSize), items: (c.Metadata || []).map((m) => ({ key: String(m.ratingKey), entry: String(m.playlistItemID || ''), title: m.title || '', artist: m.originalTitle || m.grandparentTitle || '', duration: Math.round((Number(m.duration) || 0) / 1000), art: String(m.parentRatingKey || ''), album: m.parentTitle || '', albumId: String(m.parentRatingKey || '') })) };
  }, onFirst),
  async removeEntries(id, list) { for (const e of list) await P.plex('delete', `/playlists/${id}/items/${e.entry}`); },
  async search(q, sectionId, get = (route) => P.plex('get', route).catch(() => ({}))) { // get : partagé entre les recherches d'une même saisie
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
    const byArtist = Promise.all(of('artist').slice(0, 2).map(async (a) => [a, ...await Promise.all([get(`/library/metadata/${a.ratingKey}/children`), get(`/library/metadata/${a.ratingKey}/allLeaves`)])]));
    const byAlbum = Promise.all(of('album').slice(0, 5).map((al) => get(`/library/metadata/${al.ratingKey}/children`)));
    for (const [a, ch, leaves] of await byArtist) {
      for (const m of ch.Metadata || []) albums.push(album(m, a.title));
      for (const m of leaves.Metadata || []) tracks.push(track(m));
    }
    // Albums trouvés par leur titre : leurs morceaux correspondent aussi à la recherche
    for (const c2 of await byAlbum) for (const m of c2.Metadata || []) tracks.push(track(m));
    return { tracks, albums, artists };
  },
  /** Lecture : le fichier (Media/Part) tel que Plex le sert ; en MP3, converti ici par ffmpeg. */
  async source(id) {
    const m = ((await P.plex('get', `/library/metadata/${id}`)).Metadata || [])[0];
    const part = m && m.Media && m.Media[0] && m.Media[0].Part && m.Media[0].Part[0];
    if (!part || !part.key) throw new HttpError(404, i18n.t('server.file_not_found_in_plex'));
    const url = `${P.baseUrl()}${part.key}?X-Plex-Token=${encodeURIComponent(config.PLEX_TOKEN)}`;
    return { url, mp3: { ffmpeg: url }, name: part.file || part.key };
  },
  async art(id, size = 160) {
    let url = `/library/metadata/${id}/thumb`;
    const pl = /^pl-(\d+)-\d+$/.exec(id); // image d'une playlist : son image à elle, ou la mosaïque composée par Plex
    if (pl) {
      const m = ((await P.plex('get', `/playlists/${pl[1]}`)).Metadata || [])[0] || {};
      url = m.thumb || m.composite;
      if (!url) throw new HttpError(404, i18n.t('server.no_image'));
    } else if (artRevisions()[id]) {
      // Pochette corrigée : adresse exacte de l'image (avec sa date), pour que Plex ne resserve pas l'ancienne vignette
      const m = ((await P.plex('get', `/library/metadata/${id}`).catch(() => ({}))).Metadata || [])[0] || {};
      if (m.thumb) url = m.thumb;
    }
    const res = await axios.get(`${P.baseUrl()}/photo/:/transcode`, { params: { width: size, height: size, minSize: 1, upscale: 1, url, 'X-Plex-Token': config.PLEX_TOKEN }, responseType: 'arraybuffer', timeout: 15000 });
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
    if (!made || !made.ratingKey) throw new HttpError(502, i18n.t('server.plex_did_not_confirm_the_creation'));
    if (keys.length > 100) await plex.append(String(made.ratingKey), keys.slice(100));
    return String(made.ratingKey);
  },
  rename: (id, title) => P.plex('put', `/playlists/${id}`, { title }),
  remove: (id) => P.plex('delete', `/playlists/${id}`)
};

// ---------------------------------------------------------------------------
// Jellyfin
// ---------------------------------------------------------------------------
/** Jellyfin et Emby (même API, src/mediaBrowser.js) : mêmes opérations, chacune avec son client J. */
function mbPlaylists(J) {
  const jelly = {
    async playlists() {
      const userId = await J.playlistUserId();
      const data = await J.jf('get', '/Items', { params: { userId, IncludeItemTypes: 'Playlist', Recursive: true, Fields: 'ChildCount,DateCreated,DateLastMediaAdded' } });
      const playlists = (data.Items || []).filter((p) => !p.MediaType || ['audio', 'unknown'].includes(String(p.MediaType).toLowerCase()))
        .map((p) => ({ id: J.normId(p.Id), title: p.Name || '', count: Number(p.ChildCount) || 0, updatedAt: Date.parse(p.DateLastMediaAdded || p.DateCreated || '') || 0,
          art: p.ImageTags && p.ImageTags.Primary ? J.normId(p.Id) : '' })).filter((p) => p.id);
      return { playlists, skippedSmart: 0 };
    },
    async entries(id, onFirst) {
      const userId = await J.playlistUserId();
      return allPages(async (start) => {
        const data = await J.jf('get', `/Playlists/${id}/Items`, { params: { userId, StartIndex: start, Limit: PAGE } });
        return { total: data ? Number(data.TotalRecordCount) : NaN, items: ((data && data.Items) || []).map((m) => ({ key: J.normId(m.Id), entry: String(m.PlaylistItemId || ''), title: m.Name || '', artist: (m.Artists || [])[0] || m.AlbumArtist || '', duration: Math.round((Number(m.RunTimeTicks) || 0) / 1e7), art: J.normId(m.AlbumId || ''), album: m.Album || '', albumId: J.normId(m.AlbumId || '') })) };
      }, onFirst);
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
      const track = (m) => ({ id: J.normId(m.Id), title: m.Name || '', artist: (m.Artists || [])[0] || m.AlbumArtist || '', album: m.Album || '', albumId: J.normId(m.AlbumId || ''), art: J.normId(m.AlbumId || m.Id), year: yearOf(m.ProductionYear), disc: Number(m.ParentIndexNumber) || 1, no: Number(m.IndexNumber) || 0, duration: Math.round((Number(m.RunTimeTicks) || 0) / 1e7) });
      const album = (m, artist) => ({ id: J.normId(m.Id), title: m.Name || '', artist: m.AlbumArtist || artist || '', year: yearOf(m.ProductionYear), count: Number(m.ChildCount) || null, art: J.normId(m.Id) });
      const tracks = (t.Items || []).map(track);
      const albums = (a.Items || []).map((m) => album(m));
      const artists = (ar.Items || []).slice(0, 2).map((x) => ({ id: J.normId(x.Id), name: x.Name || '', art: J.normId(x.Id) }));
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
    /** Lecture : le fichier d'origine (static), ou converti en MP3 par le serveur. */
    async source(id) {
      const base = J.base();
      const headers = J.headers(J.apiKey());
      return { url: `${base}/Audio/${id}/stream?static=true`, headers, mp3: { url: `${base}/Audio/${id}/stream.mp3?audioCodec=mp3&audioBitRate=320000`, headers } };
    },
    async art(id, size = 160) {
      const res = await axios.get(`${J.base()}/Items/${id}/Images/Primary`, { params: { maxWidth: size, maxHeight: size, quality: 85 }, headers: J.headers(J.apiKey()), responseType: 'arraybuffer', timeout: 15000 });
      return { data: Buffer.from(res.data), type: res.headers['content-type'] || 'image/jpeg' };
    },
    async albumTracks(albumId) {
      const userId = await J.playlistUserId();
      const d = await J.jf('get', '/Items', { params: { userId, ParentId: albumId, IncludeItemTypes: 'Audio', Recursive: true, SortBy: 'ParentIndexNumber,IndexNumber' } });
      return (d.Items || []).map((m) => ({ id: J.normId(m.Id), title: m.Name || '', artist: (m.Artists || [])[0] || m.AlbumArtist || '', disc: Number(m.ParentIndexNumber) || 1, no: Number(m.IndexNumber) || 0, duration: Math.round((Number(m.RunTimeTicks) || 0) / 1e7) }));
    },
    async append(playlistId, list) {
      const userId = await J.playlistUserId();
      for (let i = 0; i < list.length; i += 100) await J.jf('post', `/Playlists/${playlistId}/Items`, { params: { ids: list.slice(i, i + 100).join(','), userId } });
    },
    async create(title, list) {
      const userId = await J.playlistUserId();
      const made = await J.createPlaylist(title, list.slice(0, 100), userId);
      const id = J.normId(made && made.Id);
      if (!id) throw new HttpError(502, i18n.t(J.tk('server.jellyfin_did_not_confirm_the_creation')));
      if (list.length > 100) await jelly.append(id, list.slice(100));
      return id;
    },
    async rename(id, title) {
      // Jellyfin 10.9 et plus : POST /Playlists/{id} ; avant, et Emby : mise à jour de la fiche entière
      try { await J.jf('post', `/Playlists/${id}`, { data: { Name: title } }); } catch (e) {
        const userId = await J.playlistUserId();
        const item = await J.jf('get', `/Users/${userId}/Items/${id}`);
        await J.jf('post', `/Items/${id}`, { data: { ...item, Name: title } });
      }
    },
    remove: (id) => J.jf('delete', `/Items/${id}`)
  };
  return jelly;
}
const jelly = mbPlaylists(jellyfin._ops);
const embyOps = mbPlaylists(emby._ops);

// ---------------------------------------------------------------------------
// Navidrome (API Subsonic)
// ---------------------------------------------------------------------------
const N = navidrome._ops;
const navi = {
  async playlists() {
    const all = N.list(((await N.sub('getPlaylists')).playlists || {}).playlist);
    const user = String(config.NAVIDROME_USER || '').toLowerCase();
    const own = all.filter((p) => !p.owner || String(p.owner).toLowerCase() === user);
    return { playlists: own.map((p) => ({ id: String(p.id), title: p.name || '', count: Number(p.songCount) || 0, updatedAt: Date.parse(p.changed || p.created || '') || 0, art: p.coverArt ? String(p.coverArt) : '' })), skippedSmart: 0 };
  },
  /** Navidrome retire par position dans la playlist (songIndexToRemove) */
  async entries(id) { return N.list(((await N.sub('getPlaylist', { id })).playlist || {}).entry).map((e, i) => ({ key: String(e.id), entry: String(i), title: e.title || '', artist: e.artist || '', duration: Number(e.duration) || 0, art: String(e.coverArt || e.albumId || ''), album: e.album || '', albumId: String(e.albumId || '') })); },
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
  art: (id, size = 160) => N.coverArt(id, size),
  /** Lecture : le fichier d'origine (format raw), ou converti en MP3 par Navidrome. */
  async source(id) { return { url: N.streamUrl(id), mp3: { url: N.streamUrl(id, { mp3: true }) } }; },
  async albumTracks(albumId) {
    const body = await N.sub('getAlbum', { id: albumId });
    return N.list(body.album && body.album.song).map((m) => ({ id: String(m.id), title: m.title || '', artist: m.artist || '', disc: Number(m.discNumber) || 1, no: Number(m.track) || 0, duration: Number(m.duration) || 0 }));
  },
  async append(playlistId, list) { for (let i = 0; i < list.length; i += 100) await N.sub('updatePlaylist', { playlistId, songIdToAdd: list.slice(i, i + 100) }); },
  async create(title, list) {
    const body = await N.sub('createPlaylist', { name: title, songId: list.slice(0, 100) });
    const id = body.playlist && String(body.playlist.id);
    if (!id) throw new HttpError(502, i18n.t('server.navidrome_did_not_confirm_the_creation'));
    if (list.length > 100) await navi.append(id, list.slice(100));
    return id;
  },
  rename: (id, title) => N.sub('updatePlaylist', { playlistId: id, name: title }),
  remove: (id) => N.sub('deletePlaylist', { id })
};

const OPS = { plex, jellyfin: jelly, emby: embyOps, navidrome: navi };

// Une opération d'écriture à la fois (deux ajouts simultanés à la même playlist créeraient des doublons)
let chain = Promise.resolve();
const serialized = (fn) => { const run = chain.then(fn, fn); chain = run.catch(() => {}); return run; };

/**
 * Date de dernière modification FAITE DANS MUSICAMP (lecteur, site) : ajout, retrait, cœur, renommage, création.
 * La date du serveur (updatedAt) bouge aussi pour ses tâches à lui (mosaïque de pochettes refaite, scan…) : le tri
 * « modifiées récemment » met d'abord celles modifiées ici (touchedAt), puis les autres selon la date du serveur.
 * Une modification faite directement dans l'application Plex/Jellyfin/Navidrome n'est pas connue ici.
 */
const TOUCH_FILE = process.env.PLAYLIST_TOUCH_FILE || path.join(path.dirname(process.env.SETTINGS_FILE || path.join(__dirname, '..', 'data', 'settings.json')), 'playlist-touched.json');
let touchedMap = null;
const touchedAll = () => { if (!touchedMap) { try { touchedMap = fs.readJsonSync(TOUCH_FILE); } catch (e) { touchedMap = {}; } } return touchedMap; };
const changeListeners = [];
/** Appelé à chaque modification d'une playlist par MusicAmp (le cœur du lecteur s'en sert pour « Titres aimés »). */
function onChange(fn) { changeListeners.push(fn); }
/** Image d'une playlist modifiée dans MusicAmp : oubliée, pour être refaite au prochain affichage (voir art). */
function forgetPlaylistArt(server, id) {
  for (const size of [160, ...Object.values(ART_SIZES).filter((x) => x !== 160), 600]) {
    const file = path.join(config.COVER_CACHE_DIR, `srv-${crypto.createHash('md5').update(`${server}|pl-${id}${size !== 160 ? `|${size}` : ''}`).digest('hex')}`);
    fs.remove(file).catch(() => {}); fs.remove(`${file}.json`).catch(() => {});
    if (server === 'plex') continue;
    const own = path.join(config.COVER_CACHE_DIR, `srv-${crypto.createHash('md5').update(`${server}|${id}${size !== 160 ? `|${size}` : ''}`).digest('hex')}`); // Jellyfin, Emby : image demandée sous le numéro de la playlist
    fs.remove(own).catch(() => {}); fs.remove(`${own}.json`).catch(() => {});
  }
}
function touch(server, id, gone = false) {
  forgetPlaylistArt(server, id);
  for (const fn of changeListeners) { try { fn(server, String(id)); } catch (e) { /* écouteur en erreur : ignoré */ } }
  const m = touchedAll(); const k = `${server}|${id}`;
  if (gone) delete m[k]; else m[k] = Date.now();
  try { fs.outputJsonSync(TOUCH_FILE, m); } catch (e) { log(`${i18n.t('log.playlists_modification_date_not_saved_x', e.message)}`); }
}
const withTouched = (server, list) => { const m = touchedAll(); for (const p of list) { const v = m[`${server}|${p.id}`]; if (v) p.touchedAt = v; } return list; };
const byRecent = (a, b) => (b.touchedAt || 0) - (a.touchedAt || 0) || (b.updatedAt || 0) - (a.updatedAt || 0) || a.title.localeCompare(b.title, 'fr', { sensitivity: 'base' });
async function findPlaylist(ops, id) {
  const pl = (await ops.playlists()).playlists.find((p) => p.id === id);
  if (!pl) throw new HttpError(404, i18n.t('server.playlist_not_found_deleted_on_the'));
  return pl;
}

/**
 * Playlists modifiables, la plus récemment modifiée d'abord, avec leur contenu (identifiants des morceaux) :
 * c'est ce qui coche les cases de la mini-fenêtre d'un morceau.
 */
async function list(profileId) {
  const t = target(profileId); const ops = OPS[t.server];
  const { playlists, skippedSmart } = await ops.playlists();
  withTouched(t.server, playlists).sort(byRecent);
  const members = {};
  for (let i = 0; i < playlists.length; i += 4) {
    await Promise.all(playlists.slice(i, i + 4).map(async (p) => { members[p.id] = (await contents(t.server, p.id, p).catch(() => [])).map((e) => e.key); }));
  }
  return { server: t.server, label: t.label, profile: t.profile, playlists, members, skippedSmart: skippedSmart || 0 };
}

/**
 * Contenu des playlists gardé en mémoire (pages du lecteur, cœurs, cases à cocher) : relire « Titres aimés » chez Plex à
 * chaque visite prenait plusieurs secondes. La copie sert tant que la playlist n'a pas changé sur le serveur (date de mise
 * à jour et nombre de titres, donnés par la liste des playlists) ; au-delà d'un quart d'heure, elle est aussi relue derrière,
 * pour les titres renommés. Ces relectures passent après les demandes de la personne (serverGate). Playlist modifiée par MusicAmp : copie oubliée, puis relue tout de suite en arrière-plan.
 * Les grosses playlists sont aussi gardées sur le disque (data/playlist-cache) : un redémarrage ne les fait pas relire.
 * Les opérations qui modifient une playlist (set, removeEntry…) lisent toujours le serveur, jamais cette copie.
 */
const kept = new Map(); // clé → { stamp, items, at }
const readings = new Map(); // clé → lecture en cours (partagée)
const KEPT_MAX = 300; const KEPT_FRESH = 15 * 60 * 1000;
const contentKey = (server, id) => `${server}|${{ plex: config.PLEX_URL, jellyfin: config.JELLYFIN_URL, emby: config.EMBY_URL, navidrome: config.NAVIDROME_URL }[server] || ''}|${id}`;
const stampOf = (p) => (p ? `${p.updatedAt || 0}|${p.count || 0}` : '');
const KEPT_DIR = path.join(path.dirname(process.env.SETTINGS_FILE || path.join(__dirname, '..', 'data', 'settings.json')), 'playlist-cache');
const keptFile = (key) => path.join(KEPT_DIR, `${crypto.createHash('md5').update(key).digest('hex')}.json`);
const looked = new Map(); // clé → fichier déjà cherché (une fois par démarrage)
function fromDisk(key) {
  if (!looked.has(key)) {
    looked.set(key, fs.readJson(keptFile(key)).then((d) => {
      if (d && d.key === key && Array.isArray(d.items) && looked.get(key) !== 'changed' && !kept.has(key)) kept.set(key, { stamp: d.stamp, items: d.items, at: Number(d.at) || 0 });
    }).catch(() => { /* pas de copie */ }));
  }
  return looked.get(key);
}
function toDisk(key, c) {
  if (c.items.length <= PAGE) return;
  const file = keptFile(key); const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.outputJson(tmp, { key, ...c }).then(() => fs.move(tmp, file, { overwrite: true })).catch(() => { fs.remove(tmp).catch(() => {}); });
}
function readContents(server, id, stamp, bg = false) { // bg : lecture de fond (personne ne l'attend)
  const key = contentKey(server, id);
  if (readings.has(key)) {
    const r = readings.get(key);
    if (!bg && r.token.bg) { r.token.bg = false; serverGate.wake(); } // quelqu'un l'attend maintenant : prioritaire
    return r;
  }
  const token = { bg };
  let gotFirst; const first = new Promise((r) => { gotFirst = r; });
  const p = Promise.all([serverGate.background(() => OPS[server].entries(id, gotFirst), token), stamp]).then(([items, st]) => {
    if (readings.get(key) === p) { // sinon : modifiée pendant la lecture, pas gardée
      kept.delete(key); const c = { stamp: st, items, at: Date.now() }; kept.set(key, c); toDisk(key, c);
      if (kept.size > KEPT_MAX) kept.delete(kept.keys().next().value);
    }
    return items;
  }).finally(() => { if (readings.get(key) === p) readings.delete(key); });
  p.token = token;
  p.first = first; // premier paquet, dès qu'il arrive (voir head)
  readings.set(key, p);
  return p;
}
/** Contenu d'une playlist. `info` : sa fiche ({ updatedAt, count }), ou une promesse de sa fiche. */
async function contents(server, id, info) {
  const key = contentKey(server, id);
  const stamp = Promise.resolve(info).then(stampOf); stamp.catch(() => {});
  await fromDisk(key);
  if (!kept.has(key)) return readContents(server, id, stamp);
  const st = await stamp; const c = kept.get(key);
  if (!c || c.stamp !== st) return readContents(server, id, st);
  if (Date.now() - c.at > KEPT_FRESH) readContents(server, id, st, true).catch(() => {});
  return c.items;
}
/**
 * Pour afficher une page sans attendre : { items, partial }. Contenu entier s'il est en mémoire et à jour ; sinon le premier
 * paquet dès qu'il arrive (partial : true), pendant que la suite est lue (contents la rendra, sans la redemander).
 */
async function head(server, id, info) {
  const key = contentKey(server, id);
  const stamp = Promise.resolve(info).then(stampOf); stamp.catch(() => {});
  await fromDisk(key);
  if (kept.has(key)) {
    const st = await stamp; const c = kept.get(key);
    if (c && c.stamp === st) return { items: await contents(server, id, info), partial: false };
  }
  const p = readContents(server, id, stamp);
  p.catch(() => {}); // la suite peut échouer après le premier paquet : l'erreur sera rendue à qui demande la liste entière
  return Promise.race([p.first.then((f) => ({ items: f.items, partial: f.items.length < f.total })), p.then((items) => ({ items, partial: false }))]);
}
/** Grosses playlists lues d'avance, l'une après l'autre (ouverture du lecteur) : leur page s'ouvre ensuite aussitôt. */
let warming = false;
async function warm(server, playlists) {
  if (warming) return;
  warming = true;
  try {
    for (const p of playlists.filter((x) => x.count > PAGE).slice(0, 10)) {
      await fromDisk(contentKey(server, p.id));
      const c = kept.get(contentKey(server, p.id));
      if (!c || c.stamp !== stampOf(p)) await readContents(server, p.id, stampOf(p), true).catch(() => {});
    }
  } finally { warming = false; }
}
const rereads = new Map();
onChange((server, id) => dropContents(server, id));
function dropContents(server, id) {
  const key = contentKey(server, id); const had = kept.has(key) || readings.has(key);
  kept.delete(key); readings.delete(key); looked.set(key, 'changed'); fs.remove(keptFile(key)).catch(() => {});
  if (!had && !rereads.has(key)) return;
  clearTimeout(rereads.get(key)); // plusieurs cœurs de suite : une seule relecture
  const h = setTimeout(async () => {
    rereads.delete(key);
    try { const p = (await OPS[server].playlists()).playlists.find((x) => x.id === id); if (p) { await fromDisk(key); if (!kept.has(key)) await readContents(server, id, stampOf(p), true); } } catch (e) { /* relue à la prochaine visite */ }
  }, 800);
  if (h.unref) h.unref();
  rereads.set(key, h);
}
/**
 * Morceaux modifiés (titre, artiste, album) ou supprimés : la date de leurs playlists ne bouge pas chez le serveur, leurs copies
 * montreraient encore les anciennes informations. Celles qui contiennent un de ces morceaux sont oubliées, puis relues derrière.
 */
async function forgetTracks(server, trackIds) {
  const want = new Set([...(trackIds || [])].map(String)); if (!want.size) return 0;
  const pre = contentKey(server, ''); const hit = new Set();
  const holds = (items) => items.some((e) => want.has(e.key));
  for (const [key, c] of kept) if (key.startsWith(pre) && holds(c.items)) hit.add(key);
  for (const key of readings.keys()) if (key.startsWith(pre)) hit.add(key); // lecture commencée avant le changement
  for (const name of await fs.readdir(KEPT_DIR).catch(() => [])) {
    if (!name.endsWith('.json')) continue;
    const d = await fs.readJson(path.join(KEPT_DIR, name)).catch(() => null);
    if (d && typeof d.key === 'string' && d.key.startsWith(pre) && !kept.has(d.key) && Array.isArray(d.items) && holds(d.items)) hit.add(d.key);
  }
  for (const key of hit) dropContents(server, key.slice(pre.length));
  return hit.size;
}

/** Playlists seules, sans leur contenu (rapide) : accueil et colonne de gauche du lecteur. */
async function titles(profileId) {
  const t = target(profileId);
  const { playlists } = await OPS[t.server].playlists();
  return withTouched(t.server, playlists).sort(byRecent);
}

/** Recherche dans l'index local (branchée par playerLibrary) : (t, q) -> { tracks, albums, artists, found } ou null. */
let indexSearch = null;
const setIndexSearch = (fn) => { indexSearch = fn; };
async function search(query, profileId) {
  const q = String(query || '').trim().slice(0, 200);
  if (q.length < 2) return { tracks: [], albums: [] };
  const t = target(profileId);
  const indexed = indexSearch ? await indexSearch(t, q).catch(() => null) : null; // index local à jour : sans interroger le serveur
  const shared = new Map(); // même saisie, plusieurs recherches (une par mot) : chaque fiche demandée une seule fois
  const get = (route) => { if (!shared.has(route)) shared.set(route, P.plex('get', route).catch(() => ({}))); return shared.get(route); };
  // Plusieurs mots (« orelsan sale pute ») : le serveur multimédia cherche la phrase entière dans un seul champ, et ne
  // trouve pas un titre dont l'artiste et le titre se partagent les mots. On cherche aussi chaque mot (les 3 plus longs),
  // puis on garde ce qui contient TOUS les mots, répartis entre titre, artiste et album.
  const fold = (x) => String(x || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
  const words = [...new Set(fold(q).split(/[^a-z0-9]+/).filter((w) => w.length >= 2))];
  const probes = !indexed && words.length >= 2 ? words.slice().sort((a, b) => b.length - a.length).slice(0, 3) : [];
  const [r, ...extra] = indexed ? [indexed] : await Promise.all([OPS[t.server].search(q, t.sectionId, t.server === 'plex' ? get : undefined), ...probes.map((w) => OPS[t.server].search(w, t.sectionId, t.server === 'plex' ? get : undefined).catch(() => ({ tracks: [], albums: [], artists: [] })))]);
  if (extra.length) {
    const hasAll = (...fields) => { const text = fold(fields.join(' ')); return words.every((w) => text.includes(w)); };
    for (const x of extra) {
      r.tracks = [...(r.tracks || []), ...(x.tracks || []).filter((tr) => hasAll(tr.title, tr.artist, tr.album, tr.albumArtist))];
      r.albums = [...(r.albums || []), ...(x.albums || []).filter((al) => hasAll(al.title, al.artist))];
    }
  }
  const uniq = (list) => { const seen = new Set(); return list.filter((x) => x.id && !seen.has(x.id) && seen.add(x.id)); };
  const tracks = uniq(r.tracks).sort((a, b) => a.artist.localeCompare(b.artist, 'fr', { sensitivity: 'base' }) || (a.year || 0) - (b.year || 0) || a.album.localeCompare(b.album, 'fr', { sensitivity: 'base' }) || a.disc - b.disc || a.no - b.no);
  const albums = uniq(r.albums).sort((a, b) => a.artist.localeCompare(b.artist, 'fr', { sensitivity: 'base' }) || (a.year || 0) - (b.year || 0) || a.title.localeCompare(b.title, 'fr', { sensitivity: 'base' }));
  // Même artiste en deux graphies (« Orelsan » / « OrelSan ») : une seule entrée (sa page réunit les deux, voir playerLibrary.artist)
  const sameName = new Set();
  const artists = uniq(r.artists || []).filter((a) => { const k = String(a.name || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase(); return !sameName.has(k) && sameName.add(k); })
    .map((a) => ({ ...a, albums: albums.filter((x) => x.artist.toLocaleLowerCase('fr') === a.name.toLocaleLowerCase('fr')).length }));
  // Ordre des artistes (le premier est le « Meilleur résultat ») : le serveur multimédia rend une recherche approchée, où
  // « alpha wa » met « Alpha Blondy » avant « Alpha Wann ». On classe par ressemblance avec ce qui est tapé : nom identique,
  // nom qui commence par la saisie, chaque mot tapé au début d'un mot du nom, chaque mot contenu, puis le reste.
  const fq = fold(q).trim();
  const qWords = fq.split(/[^a-z0-9]+/).filter(Boolean);
  const relevance = (name) => {
    const n = fold(name).trim(); const tokens = n.split(/[^a-z0-9]+/).filter(Boolean);
    if (n === fq) return 5;
    if (n.startsWith(fq)) return 4;
    if (qWords.length && qWords.every((w) => tokens.some((tk) => tk.startsWith(w)))) return 3;
    if (qWords.length && qWords.every((w) => n.includes(w))) return 2;
    return qWords.some((w) => tokens.some((tk) => tk.startsWith(w))) ? 1 : 0;
  };
  artists.forEach((a, i) => { a.relevance = relevance(a.name); a._i = i; });
  artists.sort((a, b) => b.relevance - a.relevance || a._i - b._i).forEach((a) => { delete a._i; });
  return { tracks: tracks.slice(0, MAX_TRACKS), albums, artists, more: Math.max(0, Math.max(tracks.length, (indexed && indexed.found) || 0) - Math.min(tracks.length, MAX_TRACKS)) };
}

/** Morceaux visés : les morceaux donnés et ceux des albums donnés (sans doublon). */
async function wantedKeys(ops, tracks, albums) {
  const keys = ids(tracks);
  for (const a of ids(albums)) keys.push(...(await ops.albumTracks(a)).map((t) => t.id));
  const wanted = [...new Set(keys)];
  if (!wanted.length) throw new HttpError(400, i18n.t('player.nothing_to_add'));
  if (wanted.length > MAX_ADD) throw new HttpError(400, `${i18n.t('server.too_many_tracks_at_once_x', MAX_ADD)}`);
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
      if (!on) throw new HttpError(400, i18n.t('server.unknown_playlist'));
      const name = cleanTitle(title);
      const same = (await ops.playlists()).playlists.find((p) => p.title.toLocaleLowerCase('fr') === name.toLocaleLowerCase('fr'));
      if (same) throw new HttpError(409, `${i18n.t('server.a_playlist_x_already_exists', same.title)}`);
      const id = await ops.create(name, wanted);
      touch(t.server, id);
      return { playlist: { id, title: name, created: true }, added: wanted.length, removed: 0, already: 0 };
    }
    const id = ids([playlistId])[0];
    const pl = await findPlaylist(ops, id);
    const entries = await ops.entries(id);
    if (on) {
      const present = new Set(entries.map((e) => e.key));
      const toAdd = wanted.filter((k) => !present.has(k));
      if (toAdd.length) { await ops.append(id, toAdd); touch(t.server, id); }
      return { playlist: { id, title: pl.title, created: false }, added: toAdd.length, removed: 0, already: wanted.length - toAdd.length };
    }
    const drop = new Set(wanted);
    const gone = entries.filter((e) => drop.has(e.key));
    if (gone.length) { await ops.removeEntries(id, gone); touch(t.server, id); }
    return { playlist: { id, title: pl.title, created: false }, added: 0, removed: gone.length, already: 0 };
  });
}

function rename(id, title, profileId) {
  return serialized(async () => {
    const t = target(profileId); const ops = OPS[t.server]; const name = cleanTitle(title); const pid = ids([id])[0];
    if (!pid) throw new HttpError(400, i18n.t('server.unknown_playlist'));
    const all = (await ops.playlists()).playlists;
    if (!all.some((p) => p.id === pid)) throw new HttpError(404, i18n.t('server.playlist_not_found_deleted_on_the'));
    if (all.some((p) => p.id !== pid && p.title.toLocaleLowerCase('fr') === name.toLocaleLowerCase('fr'))) throw new HttpError(409, `${i18n.t('server.a_playlist_x_already_exists', name)}`);
    await ops.rename(pid, name);
    touch(t.server, pid);
    return { id: pid, title: name };
  });
}

function remove(id, profileId) {
  return serialized(async () => {
    const t = target(profileId); const ops = OPS[t.server]; const pid = ids([id])[0];
    if (!pid) throw new HttpError(400, i18n.t('server.unknown_playlist'));
    if (!(await ops.playlists()).playlists.some((p) => p.id === pid)) throw new HttpError(404, i18n.t('server.playlist_not_found_already_deleted'));
    await ops.remove(pid);
    touch(t.server, pid, true);
    return { id: pid };
  });
}

/**
 * Pochette d'un album (ou photo d'un artiste) du serveur, en 160 px, gardée en cache disque 30 jours.
 * Le jeton du serveur reste ici : la page ne voit que /api/playlists/art?id=…
 */
const ART_TTL = 180 * 864e5; // pochettes de la bibliothèque : rarement changées ; 30 jours obligeait Plex à les refaire souvent
// Pochettes demandées au serveur : 4 à la fois au plus (une longue liste de titres en demande des centaines, et Plex
// redimensionne chaque image) ; une même image demandée plusieurs fois en même temps n'est demandée qu'une fois ;
// une image absente n'est pas redemandée pendant 10 minutes.
const ART_PARALLEL = 8; // pochettes demandées en même temps au serveur multimédia (celles déjà en cache ne comptent pas)
const ART_MISSING_TTL = 10 * 60 * 1000;
const PL_ART_MIN_AGE = 7 * 864e5; // image d'une playlist : refaite au plus une fois par semaine (tout de suite si elle est modifiée dans MusicAmp)
const artInflight = new Map();
const artMissing = new Map();
let artActive = 0; const artWaiting = [];
const artSlot = () => new Promise((resolve) => { if (artActive < ART_PARALLEL) { artActive++; resolve(); } else artWaiting.push(resolve); });
const artFree = () => { const next = artWaiting.shift(); if (next) next(); else artActive--; };

/**
 * Pochette changée (fichier corrigé, serveur de musique qui l'a relue) : l'image gardée ici est effacée, et le numéro de
 * version de la pochette change. Le lecteur l'ajoute à l'adresse de l'image (&r=…) : le navigateur et l'appareil, qui
 * gardent les pochettes longtemps, la redemandent alors.
 */
const REV_FILE = path.join(path.dirname(process.env.SETTINGS_FILE || path.join(__dirname, '..', 'data', 'settings.json')), 'art-revisions.json');
const REV_KEEP = 200 * 864e5;
let revs = null;
function artRevisions() {
  if (!revs) { try { revs = fs.readJsonSync(REV_FILE); } catch (e) { revs = {}; } }
  const now = Date.now();
  for (const [k, v] of Object.entries(revs)) if (now - v > REV_KEEP) delete revs[k];
  return revs;
}
async function forgetArt(server, ids) {
  const r = artRevisions(); const now = Date.now(); let n = 0;
  for (const id of [...new Set((ids || []).map(String).filter(Boolean))]) {
    for (const size of [160, 320, 600]) {
      const file = path.join(config.COVER_CACHE_DIR, `srv-${crypto.createHash('md5').update(`${server}|${id}${size !== 160 ? `|${size}` : ''}`).digest('hex')}`);
      await fs.remove(file).catch(() => {}); await fs.remove(`${file}.json`).catch(() => {});
      artMissing.delete(file);
    }
    r[id] = now; n++;
  }
  if (n) await fs.outputJson(REV_FILE, r).catch(() => {});
  return n;
}

/**
 * Une seule fois (version 2.1) : pochettes d'albums gardées avant que les pochettes corrigées aient un numéro de version,
 * effacées pour être redemandées au serveur de musique. Les images des playlists (mosaïques, coûteuses pour Plex) restent.
 */
const ART_GEN = 2;
let genReady = null;
function artGeneration() {
  if (!genReady) {
    genReady = (async () => {
      const mark = path.join(config.COVER_CACHE_DIR, `.generation-${ART_GEN}`);
      if (await fs.pathExists(mark)) return;
      let n = 0;
      for (const name of await fs.readdir(config.COVER_CACHE_DIR).catch(() => [])) {
        if (!/^srv-[0-9a-f]{32}$/.test(name)) continue;
        const meta = await fs.readJson(path.join(config.COVER_CACHE_DIR, `${name}.json`)).catch(() => ({}));
        if (meta.stamp) continue; // image de playlist
        await fs.remove(path.join(config.COVER_CACHE_DIR, name)).catch(() => {}); await fs.remove(path.join(config.COVER_CACHE_DIR, `${name}.json`)).catch(() => {});
        n++;
      }
      await fs.outputFile(mark, new Date().toISOString()).catch(() => {});
      if (n) log(i18n.t('log.album_covers_cache_renewed_x', n));
    })().catch(() => {});
  }
  return genReady;
}

/** Tailles des pochettes : listes (160), cartes de l'accueil et de la bibliothèque (320), grandes (600 : en-têtes, écran « En cours »). */
const ART_SIZES = { small: 160, card: 320, big: 600 };
async function art(id, profileId, big = false) {
  const t = target(profileId); const aid = ids([id])[0];
  if (!aid) throw new HttpError(400, i18n.t('server.unknown_image'));
  const size = big === true ? 600 : ART_SIZES[big] || 160; // big : true (600, compatibilité) ou 'small' / 'card' / 'big'
  // Image d'une playlist (« pl-<id>-<mise à jour> ») : gardée sous « pl-<id> » seul. La date de mise à jour donnée par
  // Plex peut changer sans que l'image change ; avec elle dans le nom, chaque affichage faisait recomposer à Plex la
  // mosaïque de chaque playlist (gros calcul : c'était Plex à 260 % à chaque ouverture de l'accueil). Une image dont la
  // date a changé est refaite, mais au plus une fois par semaine ; tout de suite si la playlist est modifiée dans MusicAmp (touch).
  await artGeneration();
  const pl = /^(pl-\d+)-(\d+)$/.exec(aid);
  const file = path.join(config.COVER_CACHE_DIR, `srv-${crypto.createHash('md5').update(`${t.server}|${pl ? pl[1] : aid}${size !== 160 ? `|${size}` : ''}`).digest('hex')}`);
  try {
    const st = await fs.stat(file);
    const age = Date.now() - st.mtimeMs;
    if (age < ART_TTL) {
      const meta = await fs.readJson(`${file}.json`).catch(() => ({}));
      if (!pl || meta.stamp === pl[2] || age < PL_ART_MIN_AGE) return { data: await fs.readFile(file), type: meta.type || 'image/jpeg' };
    }
  } catch (e) { /* pas en cache */ }
  if ((artMissing.get(file) || 0) > Date.now()) throw new HttpError(404, i18n.t('server.no_image'));
  if (artInflight.has(file)) return artInflight.get(file);
  const job = (async () => {
    await artSlot();
    try {
      let img;
      try { img = await OPS[t.server].art(aid, size); } catch (e) { img = null; }
      if (!img || !img.data.length || !/^image\//.test(img.type)) {
        if (artMissing.size > 5000) artMissing.clear();
        artMissing.set(file, Date.now() + ART_MISSING_TTL);
        throw new HttpError(404, i18n.t('server.no_image'));
      }
      await fs.ensureDir(config.COVER_CACHE_DIR);
      await fs.writeFile(file, img.data); await fs.writeJson(`${file}.json`, pl ? { type: img.type, stamp: pl[2] } : { type: img.type });
      artCount.covers++; artCount.bytes += img.data.length; // compteur des Réglages du lecteur (voir artStats)
      return img;
    } finally { artFree(); }
  })();
  artInflight.set(file, job);
  try { return await job; } finally { artInflight.delete(file); }
}

/**
 * Écoute d'un morceau du serveur (lecteur du site) : relaie le flux, ou le convertit en MP3 (?mp3=1) quand le navigateur
 * ne lit pas le format d'origine. Écrit directement la réponse.
 */
async function stream(req, res) {
  const t = target(req.query.profile); const id = ids([req.query.id])[0];
  if (!id) return res.status(400).end();
  let src;
  try { src = await OPS[t.server].source(id); } catch (err) { return res.status(err.upstream === 404 ? 404 : err instanceof HttpError ? err.status : 502).end(); }
  if (req.query.mp3 === '1') {
    if (src.mp3.ffmpeg) return libraryStream.mp3(req, res, src.mp3.ffmpeg);
    return libraryStream.proxy(req, res, src.mp3.url, src.mp3.headers || {}, { name: 'x.mp3' });
  }
  return libraryStream.proxy(req, res, src.url, src.headers || {}, { name: src.name });
}

// --- Plex : conversion faite par Plex lui-même (flux HLS relayé) --------------------------------
// Le navigateur ne parle qu'à l'application : les listes HLS de Plex sont réécrites pour que chaque
// segment passe par /api/playlists/hls (le jeton Plex reste côté serveur). HLS permet d'avancer dans le morceau.
const HLS_PREFIX = '/music/:/transcode/universal/';
const PLEX_CLIENT = 'music-app-lecteur'; // identifiant technique gardé tel quel (Plex le connaît déjà) : ne pas renommer

function hlsParams(id) {
  const session = crypto.randomUUID();
  return {
    path: `/library/metadata/${id}`, mediaIndex: 0, partIndex: 0, protocol: 'hls', fastSeek: 1,
    directPlay: 0, directStream: 0, directStreamAudio: 0, hasMDE: 1, musicBitrate: 320, session,
    'X-Plex-Session-Identifier': session, 'X-Plex-Product': 'MusicAmp', 'X-Plex-Platform': 'Chrome', 'X-Plex-Client-Identifier': PLEX_CLIENT,
    'X-Plex-Client-Profile-Extra': 'add-transcode-target(type=musicProfile&context=streaming&protocol=hls&container=mpegts&audioCodec=aac,mp3)'
  };
}

/** Réécrit les adresses d'une liste HLS de Plex vers notre relais. */
function rewriteHls(text, route, profileQs) {
  const toProxy = (uri) => {
    const u = new URL(uri, `http://plex${route}`);
    return `/api/playlists/hls?p=${encodeURIComponent(u.pathname + u.search)}${profileQs}`;
  };
  return text.split(/\r?\n/).map((line) => {
    if (!line.trim()) return line;
    if (line.startsWith('#')) return line.replace(/URI="([^"]+)"/g, (m, uri) => `URI="${toProxy(uri)}"`);
    return toProxy(line.trim());
  }).join('\n');
}

/** GET /api/playlists/hls?id=… (début) ou ?p=… (liste ou segment de la session Plex). */
async function plexHls(req, res) {
  const t = target(req.query.profile);
  if (t.server !== 'plex') return res.status(404).end();
  const profileQs = req.query.profile ? `&profile=${encodeURIComponent(req.query.profile)}` : '';
  let route; let params = {};
  if (req.query.id) {
    const id = ids([req.query.id])[0];
    if (!id) return res.status(400).end();
    params = hlsParams(id);
    // Plex prépare la conversion (décision), puis la lance : on ignore une décision refusée, start dira s'il échoue
    await axios.get(`${P.baseUrl()}${HLS_PREFIX}decision`, { params, headers: { 'X-Plex-Token': config.PLEX_TOKEN, Accept: 'application/json' }, timeout: 15000 }).catch(() => {});
    route = `${HLS_PREFIX}start.m3u8`;
  } else {
    route = String(req.query.p || '');
    if (!route.startsWith(`${HLS_PREFIX}session/`) || route.includes('..')) return res.status(400).end();
  }
  let r;
  try {
    r = await axios.get(`${P.baseUrl()}${route}`, { params, headers: { 'X-Plex-Token': config.PLEX_TOKEN, 'X-Plex-Client-Identifier': PLEX_CLIENT, Accept: '*/*' }, responseType: 'arraybuffer', timeout: 30000, validateStatus: () => true });
  } catch (err) { return res.status(502).end(); }
  if (r.status >= 400) { log(`${i18n.t('log.playback_plex_refuses_the_conversion_x', r.status)}`); return res.status(r.status).end(); }
  res.setHeader('Cache-Control', 'private, no-store');
  const type = String(r.headers['content-type'] || '');
  if (/mpegurl/i.test(type) || /\.m3u8($|\?)/.test(route)) {
    return res.type('application/vnd.apple.mpegurl').send(rewriteHls(Buffer.from(r.data).toString('utf8'), route.split('?')[0], profileQs));
  }
  return res.type(type || 'video/mp2t').send(Buffer.from(r.data));
}

/** Titres d'une playlist, dans l'ordre : [{ key, entry, title, artist, duration, art }] (entry : l'entrée à retirer). */
async function items(id, profileId) {
  const t = target(profileId); const ops = OPS[t.server]; const pid = ids([id])[0];
  if (!pid) throw new HttpError(400, i18n.t('server.unknown_playlist'));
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
    if (!pid) throw new HttpError(400, i18n.t('server.unknown_playlist'));
    const pl = await findPlaylist(ops, pid);
    const list = await ops.entries(pid);
    const e = list.find((x) => x.entry === String(entry) && x.key === String(key));
    if (!e) throw new HttpError(409, i18n.t('server.the_playlist_changed_in_the_meantime'));
    await ops.removeEntries(pid, [e]);
    touch(t.server, pid);
    return { playlist: { id: pid, title: pl.title }, removed: 1, stillIn: list.filter((x) => x.key === e.key).length > 1 };
  });
}

/** Morceaux d'un album, pour le déplier : [{ id, title, artist, disc, no, duration }]. */
async function albumTracks(albumId, profileId) {
  const t = target(profileId); const id = ids([albumId])[0];
  if (!id) throw new HttpError(400, i18n.t('server.unknown_album'));
  return { tracks: await OPS[t.server].albumTracks(id) };
}

/**
 * Nombre et poids des pochettes du serveur en cache (Réglages du lecteur). Relire tout le dossier est lent : le compte est
 * fait une fois en arrière-plan (au démarrage, puis au plus toutes les 5 minutes quand on le demande), et suivi entre-temps
 * à chaque pochette ajoutée. La réponse est donc immédiate ; `at` dit de quand date le dernier compte complet.
 */
const artCount = { covers: 0, bytes: 0, at: 0, running: null };
function recountArt() {
  if (artCount.running) return artCount.running;
  artCount.running = (async () => {
    let covers = 0; let bytes = 0;
    const dir = config.COVER_CACHE_DIR;
    if (await fs.pathExists(dir)) {
      for (const name of await fs.readdir(dir)) {
        if (!name.startsWith('srv-') || name.endsWith('.json')) continue;
        try { const st = await fs.stat(path.join(dir, name)); covers++; bytes += st.size; } catch (e) { /* disparu */ }
      }
    }
    Object.assign(artCount, { covers, bytes, at: Date.now() });
  })().catch(() => {}).finally(() => { artCount.running = null; });
  return artCount.running;
}
setTimeout(recountArt, 20 * 1000).unref?.(); // premier compte peu après le démarrage
function artStats() {
  if (Date.now() - artCount.at > 5 * 60 * 1000) recountArt(); // en arrière-plan : on répond tout de suite
  return { covers: artCount.covers, bytes: artCount.bytes, at: artCount.at || null, counting: !artCount.at };
}

module.exports = { contents, forgetTracks, head, warm, _allPages: allPages, forgetArt, artRevisions, artGeneration, touch, onChange, artStats, list, titles, search, set, rename, remove, albumTracks, art, items, removeEntry, stream, plexHls,
  _player: { target, ids, OPS, setIndexSearch } }; // lecteur /player (src/playerLibrary.js)
