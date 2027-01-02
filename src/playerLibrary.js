/**
 * Lecteur maison (/player) : parcourir la bibliothèque du serveur multimédia (Plex, Jellyfin ou Navidrome),
 * comme dans Deezer ou Spotify, et signaler les écoutes au serveur.
 *
 * Même serveur et même bibliothèque que l'outil Playlists (profil choisi, sinon le profil actif). La recherche, les
 * playlists, les pochettes et la lecture reprennent celles de l'outil Playlists (src/playlistManager.js).
 *
 * Forme commune renvoyée au navigateur :
 *   album  { id, title, artist, artistId, year, count, art }
 *   artist { id, name, art }
 *   track  { id, title, artist, album, albumId, art, disc, no, duration }
 */

const { HttpError } = require('./helpers');
const config = require('./config');
const plexPlaylists = require('./plexPlaylists');
const jellyfin = require('./jellyfin');
const emby = require('./emby');
const navidrome = require('./navidrome');
const playlistManager = require('./playlistManager');
const libraryTrash = require('./libraryTrash');
const listens = require('./listens');
const catalog = require('./catalog');
const trackFeatures = require('./trackFeatures');
const artistCountry = require('./artistCountry');
const localAi = require('./localAi');
const playerMixes = require('./playerMixes');
const newReleasesStore = require('./newReleases');
const libraryProfiles = require('./libraryProfiles');
const fs = require('fs-extra');
const path = require('path');
const { log } = require('./logger');

const { target, ids, OPS: PM_OPS, setIndexSearch } = playlistManager._player;
const libraryIndex = require('./libraryIndex');
const artistNames = require('./artistNames');
const serverGate = require('./serverGate');
const P = plexPlaylists._ops;
const N = navidrome._ops;

const SHELF = 20;      // albums par rangée de l'accueil
const PAGE_MAX = 100;  // albums ou artistes par page de la bibliothèque
const SORTS = ['recent', 'name', 'name-desc', 'year', 'played', 'random'];   // albums
const ARTIST_SORTS = ['name', 'name-desc'];
const TRACK_SORTS = ['title', 'title-desc', 'artist', 'album', 'recent'];
/** Texte du filtre de la bibliothèque (contient), raccourci. */
const filterOf = (q) => String(q || '').trim().slice(0, 100);
const yearOf = (y) => (Number(y) > 0 ? Number(y) : null);
const page = (start, size, max = PAGE_MAX) => ({ start: Math.max(0, Number(start) || 0), size: Math.min(max, Math.max(1, Number(size) || 50)) });
const TRACKS_PAGE_MAX = 500; // Bibliothèque › Titres : gros paquets, le défilement reste fluide
const oneId = (v, what) => { const id = ids([v])[0]; if (!id) throw new HttpError(400, `${what} inconnu`); return id; };

// ---------------------------------------------------------------------------
// Plex
// ---------------------------------------------------------------------------
// added / played : dates (secondes) pour trier un résultat filtré ici ; albumArtist : pour filtrer les titres par artiste d'album
const plexAlbum = (m) => ({ id: String(m.ratingKey), title: m.title || '', artist: m.parentTitle || '', artistId: String(m.parentRatingKey || ''), year: yearOf(m.year), count: Number(m.leafCount) || null, art: String(m.ratingKey), added: Number(m.addedAt) || 0, played: Number(m.lastViewedAt) || 0 });
const plexTrack = (m) => ({ id: String(m.ratingKey), title: m.title || '', artist: m.originalTitle || m.grandparentTitle || '', albumArtist: m.grandparentTitle || '', artistId: String(m.grandparentRatingKey || ''), album: m.parentTitle || '', albumId: String(m.parentRatingKey || ''), art: String(m.parentRatingKey || m.ratingKey), disc: Number(m.parentIndex) || 1, no: Number(m.index) || 0, duration: Math.round((Number(m.duration) || 0) / 1000), added: Number(m.addedAt) || 0 });
const PLEX_SORT = { recent: 'addedAt:desc', name: 'titleSort', 'name-desc': 'titleSort:desc', year: 'year:desc,titleSort', played: 'lastViewedAt:desc', random: 'random' };
const PLEX_TRACK_SORT = { title: 'titleSort', 'title-desc': 'titleSort:desc', artist: 'artist.titleSort,album.titleSort,album.index,track.index', album: 'album.titleSort,album.index,track.index', recent: 'addedAt:desc' };
/** Paramètres d'une page de la bibliothèque Plex ; filtre : « title » (le titre contient le texte). */
const plexPage = (type, sort, start, size, q) => ({ type, sort, 'X-Plex-Container-Start': start, 'X-Plex-Container-Size': size, ...(q ? { title: q } : {}) });
const plex = {
  async albums(sec, sort, start, size, q) {
    const c = await P.plex('get', `/library/sections/${sec}/all`, plexPage(9, PLEX_SORT[sort], start, size, q));
    let items = c.Metadata || [];
    if (sort === 'played') items = items.filter((m) => m.lastViewedAt); // jamais écoutés : à la fin du tri, on les écarte
    return { items: items.map(plexAlbum), total: sort === 'played' ? null : Number(c.totalSize) || null };
  },
  async artists(sec, sort, start, size, q) {
    const c = await P.plex('get', `/library/sections/${sec}/all`, plexPage(8, sort === 'name-desc' ? 'titleSort:desc' : 'titleSort', start, size, q));
    return { items: (c.Metadata || []).map((m) => ({ id: String(m.ratingKey), name: m.title || '', art: m.thumb ? String(m.ratingKey) : '' })), total: Number(c.totalSize) || null };
  },
  async artist(id) {
    const [a, ch] = await Promise.all([P.plex('get', `/library/metadata/${id}`), P.plex('get', `/library/metadata/${id}/children`)]);
    const m = (a.Metadata || [])[0];
    if (!m) throw new HttpError(404, i18n.t('server.artist_not_found'));
    let list = (ch.Metadata || []).filter((x) => !x.type || x.type === 'album');
    // Les « enfants » d'un artiste peuvent manquer des albums (vus par Plex comme compilation, bande originale…) :
    // on demande aussi à la bibliothèque les albums de cet artiste, et on réunit les deux listes
    if (m.librarySectionID) {
      const more = await P.plex('get', `/library/sections/${m.librarySectionID}/all`, { type: 9, 'artist.id': id }).then((c) => c.Metadata || []).catch(() => []);
      const seen = new Set(list.map((x) => String(x.ratingKey)));
      list = [...list, ...more.filter((x) => !seen.has(String(x.ratingKey)))];
    }
    return { artist: { id: String(m.ratingKey), name: m.title || '', art: m.thumb ? String(m.ratingKey) : '' }, albums: list.map((x) => ({ ...plexAlbum(x), artist: x.parentTitle || m.title || '', artistId: String(m.ratingKey) })) };
  },
  async album(id) {
    const [a, ch] = await Promise.all([P.plex('get', `/library/metadata/${id}`), P.plex('get', `/library/metadata/${id}/children`)]);
    const m = (a.Metadata || [])[0];
    if (!m) throw new HttpError(404, i18n.t('server.album_not_found'));
    return { album: plexAlbum(m), tracks: (ch.Metadata || []).map(plexTrack) };
  },
  async tracks(sec, sort, start, size, q) {
    const c = await P.plex('get', `/library/sections/${sec}/all`, plexPage(10, PLEX_TRACK_SORT[sort], start, size, q));
    return { items: (c.Metadata || []).map(plexTrack), total: Number(c.totalSize) || null, sorted: true };
  },
  /** Écoute terminée : Plex compte une écoute de plus (nombre d'écoutes, « récemment écouté »). */
  async played(id) { await P.plex('get', '/:/scrobble', { key: id, identifier: 'com.plexapp.plugins.library' }); }
};

// ---------------------------------------------------------------------------
// Jellyfin
// ---------------------------------------------------------------------------
/* (voir mbLibrary plus bas : Jellyfin et Emby) */

// ---------------------------------------------------------------------------
// Navidrome (API Subsonic)
// ---------------------------------------------------------------------------
const ndAlbum = (m) => ({ id: String(m.id), title: m.name || m.title || '', artist: m.artist || '', artistId: String(m.artistId || ''), year: yearOf(m.year), count: Number(m.songCount) || null, art: String(m.coverArt || m.id), added: m.created ? Math.round(Date.parse(m.created) / 1000) || 0 : 0, played: m.played ? Math.round(Date.parse(m.played) / 1000) || 0 : 0 });
const ndTrack = (m) => ({ id: String(m.id), title: m.title || '', artist: m.artist || '', albumArtist: m.albumArtist || m.displayAlbumArtist || '', artistId: String(m.artistId || m.albumArtistId || ''), album: m.album || '', albumId: String(m.albumId || ''), art: String(m.coverArt || m.albumId || ''), disc: Number(m.discNumber) || 1, no: Number(m.track) || 0, duration: Number(m.duration) || 0, added: m.created ? Math.round(Date.parse(m.created) / 1000) || 0 : 0 });
const ND_SORT = { recent: 'newest', name: 'alphabeticalByName', year: 'byYear', played: 'recent', random: 'random' };
const fold = (x) => String(x || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim();
const folderOf = (sec) => (/^\d{1,9}$/.test(String(sec || '')) ? String(sec) : undefined);
const navi = {
  async albums(sec, sort, start, size, q) {
    if (q) { // filtre : recherche Subsonic (ordre du serveur)
      const body = await N.sub('search3', { query: q, albumCount: size, albumOffset: start, songCount: 0, artistCount: 0, musicFolderId: folderOf(sec) });
      return { items: N.list((body.searchResult3 || {}).album).map(ndAlbum), total: null, sorted: false };
    }
    if (sort === 'name-desc') sort = 'name'; // Subsonic ne sait pas trier de Z à A (le lecteur ne le propose pas pour Navidrome)
    const params = { type: ND_SORT[sort], size, offset: start, musicFolderId: folderOf(sec) };
    if (sort === 'year') Object.assign(params, { fromYear: 9999, toYear: 0 }); // du plus récent au plus ancien
    const body = await N.sub('getAlbumList2', params);
    const items = N.list((body.albumList2 || {}).album).map(ndAlbum);
    return { items, total: null };
  },
  async artists(sec, sort, start, size, q) {
    // Navidrome donne tous les artistes d'un coup : tri et filtre faits ici
    const body = await N.sub('getArtists', { musicFolderId: folderOf(sec) });
    const f = fold(q);
    let all = N.list((body.artists || {}).index).flatMap((i) => N.list(i.artist)).map((x) => ({ id: String(x.id), name: x.name || '', art: x.coverArt ? String(x.coverArt) : '' }));
    if (f) all = all.filter((x) => fold(x.name).includes(f));
    all.sort((a, b) => a.name.localeCompare(b.name, 'fr', { sensitivity: 'base' }) * (sort === 'name-desc' ? -1 : 1));
    return { items: all.slice(start, start + size), total: all.length };
  },
  async artist(id) {
    const a = (await N.sub('getArtist', { id })).artist;
    if (!a) throw new HttpError(404, i18n.t('server.artist_not_found'));
    const albums = N.list(a.album).map((m) => ({ ...ndAlbum(m), artist: m.artist || a.name || '', artistId: String(a.id) }))
      .sort((x, y) => (y.year || 0) - (x.year || 0));
    return { artist: { id: String(a.id), name: a.name || '', art: a.coverArt ? String(a.coverArt) : '' }, albums };
  },
  async album(id) {
    const a = (await N.sub('getAlbum', { id })).album;
    if (!a) throw new HttpError(404, i18n.t('server.album_not_found'));
    return { album: ndAlbum(a), tracks: N.list(a.song).map(ndTrack) };
  },
  /** Tous les titres : recherche vide (Navidrome la comprend comme « tout »), dans l'ordre du serveur (pas de tri possible). */
  async tracks(sec, sort, start, size, q) {
    const body = await N.sub('search3', { query: q || '', songCount: size, songOffset: start, albumCount: 0, artistCount: 0, musicFolderId: folderOf(sec) });
    return { items: N.list((body.searchResult3 || {}).song).map(ndTrack), total: null, sorted: false };
  },
  async played(id) { await N.sub('scrobble', { id, submission: true }); }
};

// ---------------------------------------------------------------------------
// Filtre de la bibliothèque (Albums, Titres) : le texte est cherché dans le titre, l'artiste ET l'album, comme la
// recherche du menu. Chaque serveur donne ses candidats (par titre, par artiste, par album), le tri et les pages
// sont faits ici.
// ---------------------------------------------------------------------------
const FILTER_MAX = 3000;     // candidats gardés au plus
const FILTER_ARTISTS = 15;   // artistes trouvés dont on prend les albums ou les titres
const FILTER_ALBUMS = 40;    // albums trouvés dont on prend les titres
const settle = (list) => Promise.all(list.map((p) => p.catch(() => [])));
plex.candidates = async (sec, kind, q) => {
  const all = (type, size, extra = {}) => P.plex('get', `/library/sections/${sec}/all`, { type, title: q, 'X-Plex-Container-Start': 0, 'X-Plex-Container-Size': size, ...extra }).then((c) => c.Metadata || []);
  const artists = await all(8, FILTER_ARTISTS).catch(() => []);
  if (kind === 'albums') {
    const [own, ...byArtist] = await settle([all(9, FILTER_MAX), ...artists.map((a) => P.plex('get', `/library/metadata/${a.ratingKey}/children`).then((c) => c.Metadata || []))]);
    return [...own, ...byArtist.flat()].map(plexAlbum);
  }
  const albumsFound = await all(9, FILTER_ALBUMS).catch(() => []);
  const [own, ...more] = await settle([all(10, FILTER_MAX),
    ...artists.map((a) => P.plex('get', `/library/metadata/${a.ratingKey}/allLeaves`).then((c) => c.Metadata || [])),
    ...albumsFound.map((a) => P.plex('get', `/library/metadata/${a.ratingKey}/children`).then((c) => c.Metadata || []))]);
  return [...own, ...more.flat()].map(plexTrack);
};
navi.candidates = async (sec, kind, q) => {
  // search3 cherche déjà dans le titre, l'artiste et l'album
  const out = [];
  for (let offset = 0; offset < FILTER_MAX; offset += 500) {
    const r = (await N.sub('search3', { query: q, musicFolderId: folderOf(sec), artistCount: 0, ...(kind === 'albums' ? { albumCount: 500, albumOffset: offset, songCount: 0 } : { songCount: 500, songOffset: offset, albumCount: 0 }) })).searchResult3 || {};
    const page = N.list(kind === 'albums' ? r.album : r.song);
    out.push(...page.map(kind === 'albums' ? ndAlbum : ndTrack));
    if (page.length < 500) break;
  }
  return out;
};

const byText = (a, b) => String(a || '').localeCompare(String(b || ''), 'fr', { sensitivity: 'base', numeric: true });
const ALBUM_ORDER = {
  recent: (a, b) => b.added - a.added, played: (a, b) => b.played - a.played, name: (a, b) => byText(a.title, b.title) || byText(a.artist, b.artist),
  'name-desc': (a, b) => byText(b.title, a.title), year: (a, b) => (b.year || 0) - (a.year || 0) || byText(a.title, b.title)
};
const TRACK_ORDER = {
  title: (a, b) => byText(a.title, b.title) || byText(a.artist, b.artist), 'title-desc': (a, b) => byText(b.title, a.title),
  artist: (a, b) => byText(a.artist, b.artist) || byText(a.album, b.album) || a.disc - b.disc || a.no - b.no,
  album: (a, b) => byText(a.album, b.album) || a.disc - b.disc || a.no - b.no, recent: (a, b) => b.added - a.added
};
const filterCache = new Map(); // clé -> { at, list } : les pages suivantes d'un même filtre ne refont pas les requêtes
const FILTER_TTL = 2 * 60 * 1000;
/** Résultat filtré, trié et mis en cache : le texte (sans accents ni casse) dans le titre, l'artiste ou l'album. */
async function filtered(t, kind, sort, q, fresh = false) {
  const key = `${t.server}|${t.profile || ''}|${sectionOf(t)}|${kind}|${sort}|${fold(q)}`;
  const hit = filterCache.get(key);
  if (hit && !fresh && Date.now() - hit.at < FILTER_TTL) return hit.list;
  const f = fold(q);
  const seen = new Set();
  let list = (await OPS[t.server].candidates(sectionOf(t), kind, q)).filter((x) => x.id && !seen.has(x.id) && seen.add(x.id))
    .filter((x) => [x.title, x.artist, x.albumArtist, x.album].some((v) => fold(v).includes(f)));
  if (kind === 'albums') {
    if (sort === 'played') list = list.filter((x) => x.played);
    if (sort === 'random') { for (let i = list.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [list[i], list[j]] = [list[j], list[i]]; } } else list.sort(ALBUM_ORDER[sort] || ALBUM_ORDER.name);
  } else list.sort(TRACK_ORDER[sort] || TRACK_ORDER.title);
  if (filterCache.size > 30) filterCache.delete(filterCache.keys().next().value);
  filterCache.set(key, { at: Date.now(), list });
  return list;
}
const filteredPage = async (t, kind, sort, q, p, fresh = false) => {
  const list = await filtered(t, kind, sort, q, fresh);
  return { items: list.slice(p.start, p.start + p.size), total: list.length, sorted: true };
};

/**
 * Jellyfin et Emby (même API, src/mediaBrowser.js) : mêmes fonctions de bibliothèque, chacune avec son client J
 * (adresse, clé, identifiants). mbLibrary(J) rend { ops, album, track, nid }.
 */
function mbLibrary(J) {
  const nid = J.normId;
  const jfDate = (d) => (d ? Math.round(Date.parse(d) / 1000) || 0 : 0);
  const jfAlbum = (m) => ({ id: nid(m.Id), title: m.Name || '', artist: m.AlbumArtist || (m.Artists || [])[0] || '', artistId: nid(((m.AlbumArtists || [])[0] || {}).Id || ''), year: yearOf(m.ProductionYear), count: Number(m.ChildCount) || null, art: nid(m.Id), added: jfDate(m.DateCreated), played: jfDate(m.UserData && m.UserData.LastPlayedDate) });
  const jfTrack = (m) => ({ id: nid(m.Id), title: m.Name || '', artist: (m.Artists || [])[0] || m.AlbumArtist || '', albumArtist: m.AlbumArtist || '', artistId: nid(((m.ArtistItems || [])[0] || (m.AlbumArtists || [])[0] || {}).Id || ''), album: m.Album || '', albumId: nid(m.AlbumId || ''), art: nid(m.AlbumId || m.Id), disc: Number(m.ParentIndexNumber) || 1, no: Number(m.IndexNumber) || 0, duration: Math.round((Number(m.RunTimeTicks) || 0) / 1e7), added: jfDate(m.DateCreated) });
  const JF_SORT = { recent: ['DateCreated', 'Descending'], name: ['SortName', 'Ascending'], 'name-desc': ['SortName', 'Descending'], year: ['ProductionYear,SortName', 'Descending'], random: ['Random', 'Ascending'] };
  const JF_TRACK_SORT = { title: ['SortName', 'Ascending'], 'title-desc': ['SortName', 'Descending'], artist: ['AlbumArtist,Album,ParentIndexNumber,IndexNumber', 'Ascending'], album: ['Album,ParentIndexNumber,IndexNumber', 'Ascending'], recent: ['DateCreated,SortName', 'Descending'] };
  const jelly = {
    async albums(sec, sort, start, size, q) {
      const userId = await J.playlistUserId();
      if (sort === 'played' && !q) {
        // Jellyfin retient les écoutes par morceau : albums des derniers morceaux écoutés, dans l'ordre
        const d = await J.jf('get', '/Items', { params: { userId, IncludeItemTypes: 'Audio', Recursive: true, ParentId: sec || undefined, Filters: 'IsPlayed', SortBy: 'DatePlayed', SortOrder: 'Descending', Limit: 300 } });
        const seen = new Set(); const out = [];
        for (const m of d.Items || []) {
          const aid = nid(m.AlbumId || '');
          if (!aid || seen.has(aid)) continue;
          seen.add(aid);
          out.push({ id: aid, title: m.Album || '', artist: m.AlbumArtist || (m.Artists || [])[0] || '', artistId: '', year: yearOf(m.ProductionYear), count: null, art: aid });
        }
        return { items: out.slice(start, start + size), total: null };
      }
      const [by, order] = JF_SORT[sort] || JF_SORT.name;
      const d = await J.jf('get', '/Items', { params: { userId, IncludeItemTypes: 'MusicAlbum', Recursive: true, ParentId: sec || undefined, SortBy: by, SortOrder: order, StartIndex: start, Limit: size, Fields: 'ChildCount', SearchTerm: q || undefined } });
      return { items: (d.Items || []).map(jfAlbum), total: Number(d.TotalRecordCount) || null };
    },
    async artists(sec, sort, start, size, q) {
      const userId = await J.playlistUserId();
      const d = await J.jf('get', '/Artists/AlbumArtists', { params: { userId, ParentId: sec || undefined, SortBy: 'SortName', SortOrder: sort === 'name-desc' ? 'Descending' : 'Ascending', StartIndex: start, Limit: size, SearchTerm: q || undefined } });
      return { items: (d.Items || []).map((x) => ({ id: nid(x.Id), name: x.Name || '', art: x.ImageTags && x.ImageTags.Primary ? nid(x.Id) : '' })), total: Number(d.TotalRecordCount) || null };
    },
    async artist(id) {
      const userId = await J.playlistUserId();
      const [a, d] = await Promise.all([
        J.jf('get', `/Items/${id}`, { params: { userId } }),
        J.jf('get', '/Items', { params: { userId, AlbumArtistIds: id, IncludeItemTypes: 'MusicAlbum', Recursive: true, SortBy: 'ProductionYear,SortName', SortOrder: 'Descending', Fields: 'ChildCount' } })]);
      if (!a || !a.Id) throw new HttpError(404, i18n.t('server.artist_not_found'));
      return { artist: { id: nid(a.Id), name: a.Name || '', art: a.ImageTags && a.ImageTags.Primary ? nid(a.Id) : '' }, albums: (d.Items || []).map(jfAlbum) };
    },
    async album(id) {
      const userId = await J.playlistUserId();
      const [a, d] = await Promise.all([
        J.jf('get', `/Items/${id}`, { params: { userId, Fields: 'ChildCount' } }),
        J.jf('get', '/Items', { params: { userId, ParentId: id, IncludeItemTypes: 'Audio', Recursive: true, SortBy: 'ParentIndexNumber,IndexNumber' } })]);
      if (!a || !a.Id) throw new HttpError(404, i18n.t('server.album_not_found'));
      return { album: jfAlbum(a), tracks: (d.Items || []).map(jfTrack) };
    },
    async tracks(sec, sort, start, size, q) {
      const userId = await J.playlistUserId();
      const [by, order] = JF_TRACK_SORT[sort];
      const d = await J.jf('get', '/Items', { params: { userId, IncludeItemTypes: 'Audio', Recursive: true, ParentId: sec || undefined, SortBy: by, SortOrder: order, StartIndex: start, Limit: size, SearchTerm: q || undefined } });
      return { items: (d.Items || []).map(jfTrack), total: Number(d.TotalRecordCount) || null, sorted: true };
    },
    async played(id) { const userId = await J.playlistUserId(); await J.jf('post', `/Users/${userId}/PlayedItems/${id}`); }
  };
  jelly.candidates = async (sec, kind, q) => {
    const userId = await J.playlistUserId();
    const items = (params) => J.jf('get', '/Items', { params: { userId, Recursive: true, ParentId: sec || undefined, Limit: FILTER_MAX, Fields: 'ChildCount,DateCreated', ...params } }).then((d) => d.Items || []);
    const artistIds = ((await J.jf('get', '/Artists', { params: { userId, searchTerm: q, Limit: FILTER_ARTISTS, ParentId: sec || undefined } }).catch(() => ({}))).Items || []).map((a) => a.Id);
    if (kind === 'albums') {
      const [own, byArtist] = await settle([items({ IncludeItemTypes: 'MusicAlbum', SearchTerm: q }), artistIds.length ? items({ IncludeItemTypes: 'MusicAlbum', ArtistIds: artistIds.join(',') }) : Promise.resolve([])]);
      return [...own, ...byArtist].map(jfAlbum);
    }
    const albumIds = (await items({ IncludeItemTypes: 'MusicAlbum', SearchTerm: q, Limit: FILTER_ALBUMS }).catch(() => [])).map((a) => a.Id);
    const [own, byArtist, byAlbum] = await settle([items({ IncludeItemTypes: 'Audio', SearchTerm: q }),
      artistIds.length ? items({ IncludeItemTypes: 'Audio', ArtistIds: artistIds.join(',') }) : Promise.resolve([]),
      albumIds.length ? items({ IncludeItemTypes: 'Audio', AlbumIds: albumIds.join(',') }) : Promise.resolve([])]);
    return [...own, ...byArtist, ...byAlbum].map(jfTrack);
  };

  return { ops: jelly, album: jfAlbum, track: jfTrack, nid };
}
const MB = { jellyfin: mbLibrary(jellyfin._ops), emby: mbLibrary(emby._ops) };
const isMB = (server) => Object.prototype.hasOwnProperty.call(MB, server);
/** Client Jellyfin / Emby du serveur `server` (J.jf, J.playlistUserId…). */
const mbOps = (server) => (server === 'emby' ? emby._ops : jellyfin._ops);

const OPS = { plex, jellyfin: MB.jellyfin.ops, emby: MB.emby.ops, navidrome: navi };

// ---------------------------------------------------------------------------
// Fonctions publiques
// ---------------------------------------------------------------------------
const sectionOf = (t) => (t.server === 'plex' ? (t.sectionId || config.PLEX_SECTION_ID) : t.sectionId);

// --- Index local de la bibliothèque (src/libraryIndex.js) -------------------------------------------------------------
/** Empreinte de la bibliothèque du serveur : nombres et dernier ajout ## dates de modification (4 ou 5 demandes légères). */
const STAMP = {
  async plex(sec) {
    const one = async (type, sort) => { const c = await P.plex('get', `/library/sections/${sec}/all`, plexPage(type, sort, 0, 1)); return { n: c.totalSize, m: (c.Metadata || [])[0] || {} }; };
    const edited = (type) => one(type, 'updatedAt:desc').then(({ m }) => `${m.ratingKey || ''}:${m.updatedAt || ''}`, (e) => { if (e.upstream === 400) return ''; throw e; }); // tri refusé par un ancien Plex : sans
    const [t, al, ar, t2, al2] = await Promise.all([one(10, 'addedAt:desc'), one(9, 'addedAt:desc'), one(8, 'titleSort'), edited(10), edited(9)]);
    return `${t.n}:${t.m.ratingKey || ''}|${al.n}:${al.m.ratingKey || ''}|${ar.n}##${t2}|${al2}`;
  },
  async jellyfin(sec, server = 'jellyfin') {
    const J = mbOps(server); const userId = await J.playlistUserId();
    const one = async (type, by) => { const d = await J.jf('get', '/Items', { params: { userId, IncludeItemTypes: type, Recursive: true, ParentId: sec || undefined, SortBy: by, SortOrder: 'Descending', Limit: 1 } }); return `${d.TotalRecordCount}:${((d.Items || [])[0] || {}).Id || ''}`; };
    return (await Promise.all([one('Audio', 'DateCreated'), one('MusicAlbum', 'DateCreated'), one('MusicAlbum', 'DateLastContentAdded')])).join('|');
  },
  emby(sec) { return this.jellyfin(sec, 'emby'); }
};
/** Index à jour de la bibliothèque de `t`, ou null : on interroge alors le serveur. Navidrome : jamais. */
async function indexOf(t) {
  if (!STAMP[t.server]) return null;
  const sec = sectionOf(t); const ops = OPS[t.server];
  const user = isMB(t.server) ? await mbOps(t.server).playlistUserId().catch(() => '') : '';
  const key = [t.server, { plex: config.PLEX_URL, jellyfin: config.JELLYFIN_URL, emby: config.EMBY_URL }[t.server] || '', sec || '', user || ''].join('|');
  return libraryIndex.get({ key, stamp: () => STAMP[t.server](sec), tracks: (start, size) => ops.tracks(sec, 'title', start, size, ''), albums: (start, size) => ops.albums(sec, 'name', start, size, ''), artists: (start, size) => ops.artists(sec, 'name', start, size, '') }).catch(() => null);
}
const rankOf = (map, id) => { const r = map.get(id); return r === undefined ? Infinity : r; };
const INDEX_ORDER = { // mêmes ordres que le serveur ; absent : le serveur (écoutés récemment, au hasard)
  albums: { name: () => null, 'name-desc': () => 'reverse', year: (d) => (a, b) => (b.year || 0) - (a.year || 0) || d.albumRank.get(a.id) - d.albumRank.get(b.id), recent: () => (a, b) => b.added - a.added },
  artists: { name: () => null, 'name-desc': () => 'reverse' },
  tracks: { title: () => null, 'title-desc': () => 'reverse',
    artist: (d) => (a, b) => cmp(rankOf(d.artistRank, a.artistId), rankOf(d.artistRank, b.artistId)) || cmp(rankOf(d.albumRank, a.albumId), rankOf(d.albumRank, b.albumId)) || a.disc - b.disc || a.no - b.no,
    album: (d) => (a, b) => cmp(rankOf(d.albumRank, a.albumId), rankOf(d.albumRank, b.albumId)) || a.disc - b.disc || a.no - b.no, recent: () => (a, b) => b.added - a.added }
};
const cmp = (x, y) => (x === y ? 0 : x < y ? -1 : 1);
/** Une page de la bibliothèque depuis l'index ({ items, total, sorted }), ou null. */
async function indexPage(t, kind, sort, q, p) {
  const make = INDEX_ORDER[kind][sort]; if (!make) return null;
  const d = await indexOf(t); if (!d) return null;
  if (sort === 'recent' && t.server !== 'plex') return null; // Jellyfin, Emby : la date d'ajout n'est pas dans l'index
  const o = make(d); let list = libraryIndex.sorted(d, kind, sort, typeof o === 'function' ? o : null, o === 'reverse');
  if (q && kind === 'artists') { const f = fold(q); list = list.filter((x) => fold(x.name).includes(f)); } else if (q) { const keep = libraryIndex.containing(d, kind, q); list = list.filter((x) => keep.has(x)); }
  return { items: list.slice(p.start, p.start + p.size).map((x) => ({ ...x })), total: list.length, sorted: true };
}
setIndexSearch(async (t, q) => {
  const d = await indexOf(t); const r = d && libraryIndex.search(d, q); if (!r) return null;
  return { found: r.found, artists: r.artists.map((x) => ({ id: x.id, name: x.name, art: x.id })),
    albums: r.albums.map((x) => ({ id: x.id, title: x.title, artist: x.artist, year: x.year, count: x.count, art: x.art })),
    tracks: r.tracks.map((x) => ({ id: x.id, title: x.title, artist: x.artist, album: x.album, albumId: x.albumId, art: x.albumId || x.art, year: (d.album.get(x.albumId) || {}).year || null, disc: x.disc, no: x.no, duration: x.duration })) };
});

/**
 * Albums sans nom (morceaux dont le tag « album » est vide) : `name` = titre de leur seul morceau, pour ne pas afficher une carte vide.
 * `title` reste vide : c'est lui qui sert à comparer les albums. Plusieurs morceaux : pas de `name`, le lecteur écrit « Sans album ».
 */
async function withNames(t, items) {
  const bare = (a) => !String(a.title || '').trim();
  if (!items.some(bare)) return items;
  const d = await indexOf(t).catch(() => null); let asks = 0;
  return Promise.all(items.map(async (a) => {
    if (!bare(a) || (a.count && a.count > 1)) return a;
    let list = d && d.byAlbum.get(a.id);
    if (!list && asks++ < 12) list = await cached(`bare|${t.server}|${a.id}`, 10 * 60 * 1000, () => OPS[t.server].album(a.id).then((r) => r.tracks)).catch(() => null);
    return list && list.length === 1 ? { ...a, name: list[0].title } : a;
  }));
}

/** Accueil : derniers ajouts, écoutés récemment, au hasard, et les playlists. Une rangée en échec reste vide. */
async function home(profileId) {
  const t = target(profileId); const ops = OPS[t.server]; const sec = sectionOf(t);
  const shelf = (sort) => ops.albums(sec, sort, 0, SHELF, '').then((r) => r.items).catch(() => []);
  // « Au hasard » gardé 15 min : sinon chaque affichage tire d'autres albums, dont Plex doit redimensionner les pochettes
  // (pas encore en cache) — c'était l'essentiel du travail du serveur à l'ouverture de l'accueil
  const random = () => cached(`random|${t.server}|${sec}`, 15 * 60 * 1000, () => shelf('random'));
  // Playlists : la liste seule (pas leur contenu, long à lire quand il y en a beaucoup)
  // Derniers ajouts et écoutés récemment : gardés 2 min (rafraîchir l'accueil ne relance pas Plex à chaque fois) ;
  // « écoutés récemment » est oublié dès qu'une écoute est notée (voir played)
  const short = (sort) => cached(`shelf|${sort}|${t.server}|${sec}`, 2 * 60 * 1000, () => ops.albums(sec, sort, 0, SHELF, '').then((r) => r.items)).catch(() => []); // un échec n'est pas gardé
  const [recent, played, randomItems, lists] = await Promise.all([short('recent'), short('played'), random(),
    playlistManager.titles(profileId).catch(() => [])]);
  playlistManager.warm(t.server, lists).catch(() => {}); // sans attendre
  const [r1, r2, r3] = await Promise.all([recent, played, randomItems].map((l) => withNames(t, l)));
  return { server: t.server, label: t.label, recent: r1, played: r2, random: r3, playlists: lists }; // déjà triées : modifiées dans MusicAmp d'abord (playlistManager.titles)
}

const withMore = (r, p, server) => ({ ...r, server, sorted: r.sorted !== false, more: r.total != null ? p.start + r.items.length < r.total : r.items.length >= p.size });

/** Albums, par pages ; `q` : filtre (titre, artiste). */
async function albums(q) {
  const t = target(q.profile); const sort = SORTS.includes(q.sort) ? q.sort : 'recent'; const p = page(q.start, q.size);
  const f = filterOf(q.q);
  // fresh=1 : relu sur le serveur (page d'un artiste qui guette l'arrivée d'un téléchargement)
  const quick = q.fresh === '1' ? null : await indexPage(t, 'albums', sort, f, p);
  const r = quick || (f ? await filteredPage(t, 'albums', sort, f, p, q.fresh === '1') : await OPS[t.server].albums(sectionOf(t), sort, p.start, p.size, ''));
  return withMore({ ...r, items: await withNames(t, r.items) }, p, t.server);
}

/** Artistes, de A à Z ou de Z à A ; `q` : filtre sur le nom. */
async function artists(q) {
  const t = target(q.profile); const sort = ARTIST_SORTS.includes(q.sort) ? q.sort : 'name'; const p = page(q.start, q.size);
  return withMore(await indexPage(t, 'artists', sort, filterOf(q.q), p) || await OPS[t.server].artists(sectionOf(t), sort, p.start, p.size, filterOf(q.q)), p, t.server);
}

/** Tous les titres, par pages (titre A → Z par défaut) ; `q` : filtre (titre, artiste, album). Navidrome sans filtre : ordre du serveur. */
async function tracks(q) {
  const t = target(q.profile); const sort = TRACK_SORTS.includes(q.sort) ? q.sort : 'title'; const p = page(q.start, q.size, TRACKS_PAGE_MAX);
  const f = filterOf(q.q);
  const quick = await indexPage(t, 'tracks', sort, f, p);
  if (quick) return withMore(quick, p, t.server);
  return withMore(f ? await filteredPage(t, 'tracks', sort, f, p) : await OPS[t.server].tracks(sectionOf(t), sort, p.start, p.size, ''), p, t.server);
}

// --- Index alphabétique de la Bibliothèque (barre # A … Z) ---------------------------------------------------
// Titres, albums, artistes. Pour chaque lettre : combien d'éléments commencent par elle, et à quelle position de la liste triée par nom elle
// commence (voir src/letterIndex.js). Plex le donne d'un coup (firstCharacter), d'après son nom de tri ; Jellyfin, Emby : un comptage par
// lettre ; Navidrome : d'après la liste des noms (pas pour les titres, qu'il ne sait pas trier). Gardé 10 minutes.
const letterIndex = require('./letterIndex');
const indexCache = new Map();
const LETTER_KINDS = { tracks: { plex: 10, mb: 'Audio', sort: 'title' }, albums: { plex: 9, mb: 'MusicAlbum', sort: 'name' }, artists: { plex: 8, mb: '', sort: 'name' } };
async function letterCounts(t, kind) {
  const sec = sectionOf(t); const key = `${t.server}|${sec}|${kind}`; const what = LETTER_KINDS[kind];
  const hit = indexCache.get(key);
  if (hit && hit.until > Date.now()) return hit.counts;
  let counts = letterIndex.empty(); const { LETTERS } = letterIndex;
  if (t.server === 'plex') {
    const c = await P.plex('get', `/library/sections/${sec}/firstCharacter`, { type: what.plex });
    for (const d of c.Directory || []) counts[letterIndex.bucket(d.title || d.key)] += Number(d.size) || 0;
  } else if (isMB(t.server)) {
    const J = mbOps(t.server);
    const userId = await J.playlistUserId();
    const ask = what.mb ? ['/Items', { IncludeItemTypes: what.mb, Recursive: true, Limit: 0 }] : ['/Artists/AlbumArtists', { Limit: 1 }];
    const count = async (extra) => Number((await J.jf('get', ask[0], { params: { userId, ParentId: sec || undefined, ...ask[1], ...extra } })).TotalRecordCount) || 0;
    const total = await count({});
    for (let i = 0; i < LETTERS.length; i += 6) {
      const part = LETTERS.slice(i, i + 6);
      (await Promise.all(part.map((l) => count({ NameStartsWith: l })))).forEach((n, k) => { counts[part[k]] = n; });
    }
    counts['#'] = Math.max(0, total - LETTERS.reduce((sum, l) => sum + counts[l], 0));
  } else if (kind === 'artists') counts = letterIndex.countNames((await navi.artists(sec, 'name', 0, 1e6, '')).items.map((x) => x.name));
  else if (kind === 'albums') {
    const names = []; const SIZE = 500;
    for (let at = 0; at < 50000; at += SIZE) { const { items } = await navi.albums(sec, 'name', at, SIZE, ''); names.push(...items.map((x) => x.title)); if (items.length < SIZE) break; }
    counts = letterIndex.countNames(names, { articles: true });
  } else return null;
  if (indexCache.size > 20) indexCache.clear();
  indexCache.set(key, { counts, until: Date.now() + 10 * 60 * 1000 });
  return counts;
}

/** Index d'une liste de la Bibliothèque, pour le tri demandé (par nom, dans un sens ou l'autre, sans filtre) ; letters : null sinon. */
async function lettersOf(kind, q) {
  const t = target(q.profile); const by = LETTER_KINDS[kind].sort;
  const sort = q.sort || by;
  if ((sort !== by && sort !== `${by}-desc`) || filterOf(q.q)) return { letters: null };
  const counts = await letterCounts(t, kind);
  return { letters: counts ? letterIndex.layout(counts, sort !== by) : null }; // dans l'ordre de la liste : # A … Z, ou Z … A #
}
const tracksIndex = (q) => lettersOf('tracks', q);
const albumsIndex = (q) => lettersOf('albums', q);
const artistsIndex = (q) => lettersOf('artists', q);

/**
 * Fiche d'un artiste. Le même artiste peut exister plusieurs fois sur le serveur sous des graphies qui ne diffèrent que par
 * la casse ou les accents (« Orelsan » et « OrelSan » : Beets prend la graphie officielle, d'anciens fichiers en avaient une
 * autre) : leurs albums sont réunis sur une même page, quel que soit celui qu'on ouvre.
 */
async function artist(id, profileId) {
  const r = await artistPage(id, profileId);
  return { ...r, albums: await withNames(target(profileId), r.albums) };
}
async function artistPage(id, profileId) {
  const t = target(profileId); const byYear = (x, y) => (y.year || 0) - (x.year || 0);
  const d = await indexOf(t); const own = d && d.artist.get(oneId(id, 'Artiste'));
  if (own) {
    const f = fold(own.name); const same = f ? d.artists.filter((x) => x.id !== own.id && fold(x.name) === f).slice(0, 5) : [];
    const albums = [own, ...same].flatMap((x) => d.byArtist.get(x.id) || []);
    if (albums.length) return { artist: { ...own }, albums: albums.map((x) => ({ ...x })).sort(byYear) };
  }
  const r = await OPS[t.server].artist(oneId(id, 'Artiste'));
  r.albums.sort(byYear); // même ordre que depuis l'index
  const name = fold(r.artist && r.artist.name);
  if (!name) return r;
  try {
    const same = ((await OPS[t.server].artists(sectionOf(t), 'name', 0, 20, r.artist.name)).items || [])
      .filter((x) => String(x.id) !== String(r.artist.id) && fold(x.name) === name);
    const seen = new Set(r.albums.map((x) => String(x.id)));
    for (const other of same.slice(0, 5)) {
      const o = await OPS[t.server].artist(other.id).catch(() => null);
      for (const al of (o && o.albums) || []) if (!seen.has(String(al.id))) { seen.add(String(al.id)); r.albums.push(al); }
    }
    if (same.length) r.albums.sort((x, y) => (y.year || 0) - (x.year || 0));
  } catch (e) { /* recherche impossible : la fiche seule */ }
  return r;
}

async function album(id, profileId) {
  const t = target(profileId); const d = await indexOf(t); const own = d && d.album.get(oneId(id, 'Album'));
  const list = own && d.byAlbum.get(own.id);
  const r = list && (!own.count || own.count === list.length) ? { album: { ...own }, tracks: list.map((x) => ({ ...x })) } : await OPS[t.server].album(oneId(id, 'Album'));
  r.tracks.sort((a, b) => (a.disc - b.disc) || (a.no - b.no));
  if (!String(r.album.title || '').trim() && r.tracks.length === 1) r.album.name = r.tracks[0].title; // voir withNames
  return r;
}

/**
 * Tous les morceaux d'un artiste dans la bibliothèque, quel que soit l'album : un morceau téléchargé seul (depuis la page
 * d'un album ou les titres populaires) est souvent rangé par Beets dans un autre album (single, compilation, autre
 * édition) ou crédité « Artiste feat. … ». Sans cette recherche, il restait grisé comme manquant alors qu'on l'a.
 * Mêmes candidats que le filtre de la bibliothèque, puis seulement les morceaux dont l'artiste contient ce nom. Gardé
 * 20 s seulement : la page d'un album relit la liste pendant qu'un téléchargement arrive.
 */
const anywhereCache = new Map();
async function artistTracksAnywhere(name, profileId) {
  const f = fold(name);
  if (f.length < 2) return [];
  const t = target(profileId);
  const key = `${t.server}|${t.profile || ''}|${sectionOf(t)}|${f}`;
  const hit = anywhereCache.get(key);
  if (hit && Date.now() - hit.at < 20000) return hit.list;
  const d = await indexOf(t); // recherche dans l'index s'il est à jour
  const all = d ? [...libraryIndex.containing(d, 'tracks', name)].map((x) => ({ ...x })) : await OPS[t.server].candidates(sectionOf(t), 'tracks', String(name).slice(0, 100)).catch(() => []);
  const list = all.filter((x) => x.id && (fold(x.artist).includes(f) || fold(x.albumArtist).includes(f)));
  if (anywhereCache.size > 50) anywhereCache.delete(anywhereCache.keys().next().value);
  anywhereCache.set(key, { at: Date.now(), list });
  return list;
}

/**
 * Artiste d'après son nom écrit sur un titre. S'il a sa fiche sur le serveur : son id. Sinon (il n'est que sur des compilations, rangées sous « Various
 * Artists ») : tous ses titres de la bibliothèque, pour lui faire une page. « A feat. B » : la page de A.
 * L'index de la bibliothèque est nécessaire (Plex ne cherche pas dans le nom écrit sur le titre) : pas encore prêt après un démarrage ou un ajout, on
 * l'attend un peu, puis « pending » : la page redemandera.
 * @returns {{ artist: { id: string, name: string }, tracks: object[], pending?: boolean }} id vide : pas de fiche
 */
async function readyIndex(t) { for (let i = 0; ; i++) { const d = await indexOf(t); if (d || !STAMP[t.server] || i >= 12) return d; await new Promise((r) => setTimeout(r, 500)); } }
async function artistByName(name, profileId) {
  const t = target(profileId); const asked = String(name || '').trim().slice(0, 200); if (!asked || artistNames.isVarious(asked)) return { artist: { id: '', name: asked }, tracks: [] };
  const d = await readyIndex(t); if (!d && STAMP[t.server]) return { artist: { id: '', name: asked }, tracks: [], pending: true };
  for (const n of [...new Set([artistNames.mainName(asked), asked])]) {
    const f = artistNames.fold(n); const same = (x) => artistNames.fold(x.name) === f;
    const own = d ? d.artists.find(same) : ((await OPS[t.server].artists(sectionOf(t), 'name', 0, 50, n).catch(() => ({}))).items || []).find(same);
    if (own) return { artist: { id: String(own.id), name: own.name }, tracks: [] };
    const tracks = (d ? [...libraryIndex.containing(d, 'tracks', n)].map((x) => ({ ...x })) : await artistTracksAnywhere(n, profileId)).filter((x) => x.id && artistNames.credited(x.artist, n));
    if (tracks.length) { tracks.sort((a, b) => (b.added || 0) - (a.added || 0)); const exact = tracks.find((x) => artistNames.fold(x.artist) === f); return { artist: { id: '', name: exact ? exact.artist : n }, tracks: await withNames(t, tracks) }; }
  }
  return { artist: { id: '', name: asked }, tracks: [] };
}
/** Titres d'un artiste rangés ailleurs que sur ses albums (compilations, albums d'un autre) : bas de sa fiche. */
async function artistElsewhere(id, profileId) {
  const d = await artistPage(id, profileId); const { name } = d.artist; if (artistNames.isVarious(name)) return { tracks: [] };
  await readyIndex(target(profileId)); const own = new Set(d.albums.map((x) => String(x.id))); const f = artistNames.fold(name);
  const tracks = (await artistTracksAnywhere(name, profileId)).filter((x) => !own.has(String(x.albumId)) && artistNames.fold(x.albumArtist) !== f && artistNames.credited(x.artist, name)).sort((a, b) => (b.added || 0) - (a.added || 0));
  return { tracks: await withNames(target(profileId), tracks) };
}

/** Album avec ses morceaux manquants (liste officielle Deezer) : voir src/albumMissing.js. */
async function albumMissing(id, profileId, { fresh = false } = {}) {
  // fresh : la page guette un téléchargement qui arrive, on ne se fie pas à la liste « ailleurs » gardée 20 s
  if (fresh) anywhereCache.clear();
  const r = await album(id, profileId);
  const AM = require('./albumMissing');
  const m = await AM.merge({ artist: r.album.artist, title: r.album.title }, r.tracks);
  if (m.missing > 0) {
    // Un morceau « manquant » rangé dans un autre album de la bibliothèque : on le relie (lecture, infos) au lieu de le griser
    const cands = await artistTracksAnywhere(r.album.artist, profileId);
    const skip = new Set(r.tracks.map((x) => x.id));
    if (cands.length) {
      m.tracks = m.tracks.map((x) => {
        if (!x.missing) return x;
        const hit = AM.findSame(x, cands, skip);
        if (!hit) return x;
        skip.add(hit.id);
        return { ...hit, pos: x.pos, elsewhere: true };
      });
      m.missing = m.tracks.filter((x) => x.missing).length;
    }
  }
  return { album: r.album, ...m };
}

/**
 * Contenu d'une playlist, au format des morceaux du lecteur. quick : si elle n'est pas en mémoire, seulement ses premiers
 * titres (partial : true), pour que la page s'affiche sans attendre ; le lecteur demande ensuite la liste entière.
 */
async function playlist(id, profileId, quick = false) {
  const pid = oneId(id, 'Playlist');
  // Titre de la playlist : la liste seule (lire le contenu de toutes les playlists rendait la page très lente)
  const t = target(profileId);
  // Contenu gardé en mémoire tant que la playlist n'a pas changé (playlistManager.contents) : seule la liste est relue
  const infoP = playlistManager.titles(profileId).then((all) => all.find((p) => p.id === pid));
  const [{ items, partial }, info] = await Promise.all([quick ? playlistManager.head(t.server, pid, infoP) : playlistManager.contents(t.server, pid, infoP).then((all) => ({ items: all })), infoP]);
  if (!info) throw new HttpError(404, i18n.t('server.playlist_not_found_deleted_on_the'));
  return { ...(partial ? { partial: true } : {}), playlist: { id: pid, title: info.title, count: partial ? info.count : items.length, art: info.art || '' }, tracks: items.map((e) => ({ id: e.key, entry: e.entry, title: e.title, artist: e.artist, album: e.album || '', albumId: e.albumId || '', art: e.art, disc: 1, no: 0, duration: e.duration })) };
}

/** Écoute terminée (plus de la moitié du morceau, ou 4 minutes) : le serveur compte une écoute. */
async function played(id, profileId) {
  const t = target(profileId);
  await OPS[t.server].played(oneId(id, 'Morceau'));
  for (const k of extrasCache.keys()) if (k.startsWith('shelf|played|')) extrasCache.delete(k);
  return { ok: true };
}

// ---------------------------------------------------------------------------
// Pochettes de la bibliothèque (cache du serveur, fichiers « srv-… ») : jamais touchées par le nettoyage du cache
// (Réglages › Cache, qui ne concerne que les pochettes des recherches) ; renouvelées tous les 30 jours à l'affichage.
// Préchargement : toutes les pochettes d'albums et les photos d'artistes, en petit (listes), doucement.
// ---------------------------------------------------------------------------
const preload = { running: false, stop: false, phase: '', done: 0, total: null, fetched: 0, missing: 0, startedAt: null, finishedAt: null, error: '' };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Pochettes en cache (compte tenu à jour sans relire le dossier, voir playlistManager.artStats) et préchargement. */
async function coverStats() {
  return { ...playlistManager.artStats(), preload: { ...preload, stop: undefined } };
}

/** Lance le préchargement (ou l'arrête avec stop: true). Une seule passe à la fois ; elle continue sans la page ouverte. */
function preloadCovers({ stop } = {}) {
  if (stop) { if (preload.running) preload.stop = true; return { ok: true }; }
  if (preload.running) return { ok: true, already: true };
  Object.assign(preload, { running: true, stop: false, phase: 'albums', done: 0, total: null, fetched: 0, missing: 0, startedAt: Date.now(), finishedAt: null, error: '' });
  (async () => {
    const t = target(); const ops = OPS[t.server]; const sec = sectionOf(t);
    const one = async (id) => {
      if (!id) { preload.missing++; return; }
      // Les deux tailles affichées le plus souvent : cartes (accueil, bibliothèque) et listes
      try { await playlistManager.art(id, undefined, 'card'); await playlistManager.art(id, undefined, 'small'); preload.fetched++; } catch (e) { preload.missing++; }
    };
    // Albums puis artistes, par pages de 100 ; 2 pochettes à la fois, une courte pause entre deux (le serveur n'est pas pressé)
    for (const kind of ['albums', 'artists']) {
      preload.phase = kind; preload.done = 0; preload.total = null;
      let start = 0;
      for (;;) {
        if (preload.stop) break;
        const r = kind === 'albums' ? await ops.albums(sec, 'name', start, PAGE_MAX, '') : await ops.artists(sec, 'name', start, PAGE_MAX, '');
        if (r.total != null) preload.total = r.total;
        const list = r.items.map((x) => x.art);
        for (let i = 0; i < list.length && !preload.stop; i += 2) {
          await Promise.all(list.slice(i, i + 2).map(one));
          preload.done = start + Math.min(i + 2, list.length);
          await sleep(40);
        }
        start += r.items.length;
        if (!r.items.length || (r.total != null ? start >= r.total : r.items.length < PAGE_MAX)) break;
      }
      if (preload.total == null) preload.total = preload.done;
    }
  })().catch((err) => { preload.error = err.message; log(`${i18n.t('log.cover_preloading_x', err.message)}`); })
    .finally(() => {
      preload.running = false; preload.finishedAt = Date.now();
      log(`${i18n.t('log.cover_preloading_x_x_covers_ready', preload.stop ? i18n.t('tools.stopped') : i18n.t('tools.finished'), preload.fetched, preload.missing)}`);
    });
  return { ok: true };
}

// --- Détail d'un titre en lecture : qualité du fichier et artiste (lien vers sa page) -------------------------------
const LOSSLESS = /^(flac|alac|wav|aiff?|ape|wv|dsd|dsf|pcm)/i;
function qualityOf({ codec, bitrate, bitDepth, sampleRate }) {
  const c = String(codec || '').toLowerCase().replace(/^pcm.*/, 'wav');
  return { codec: c ? c.toUpperCase() : '', bitrate: Number(bitrate) || null, bitDepth: Number(bitDepth) || null, sampleRate: Number(sampleRate) || null, lossless: LOSSLESS.test(c) };
}
const TRACK_INFO = {
  async plex(id) {
    const m = ((await P.plex('get', `/library/metadata/${id}`)).Metadata || [])[0];
    if (!m) throw new HttpError(404, i18n.t('server.title_not_found'));
    const media = (m.Media || [])[0] || {};
    const st = (((media.Part || [])[0] || {}).Stream || []).find((x) => Number(x.streamType) === 2) || {};
    return { artistId: String(m.grandparentRatingKey || ''), artistName: m.grandparentTitle || '', quality: qualityOf({ codec: media.audioCodec || st.codec, bitrate: media.bitrate || st.bitrate, bitDepth: st.bitDepth, sampleRate: st.samplingRate }) };
  },
  async jellyfin(id, J = jellyfin._ops) {
    const userId = await J.playlistUserId();
    const m = ((await J.jf('get', '/Items', { params: { userId, Ids: id, Fields: 'MediaStreams,MediaSources' } })).Items || [])[0];
    if (!m) throw new HttpError(404, i18n.t('server.title_not_found'));
    const st = (m.MediaStreams || ((m.MediaSources || [])[0] || {}).MediaStreams || []).find((x) => x.Type === 'Audio') || {};
    const artistId = J.normId(((m.ArtistItems || [])[0] || (m.AlbumArtists || [])[0] || {}).Id || '');
    return { artistId, artistName: ((m.ArtistItems || [])[0] || (m.AlbumArtists || [])[0] || {}).Name || '', quality: qualityOf({ codec: st.Codec || m.Container, bitrate: st.BitRate ? st.BitRate / 1000 : null, bitDepth: st.BitDepth, sampleRate: st.SampleRate }) };
  },
  emby(id) { return this.jellyfin(id, emby._ops); }, // même API (src/mediaBrowser.js)
  async navidrome(id) {
    const m = (await N.sub('getSong', { id })).song;
    if (!m) throw new HttpError(404, i18n.t('server.title_not_found'));
    return { artistId: String(m.artistId || ''), artistName: m.artist || '', quality: qualityOf({ codec: m.suffix, bitrate: m.bitRate, bitDepth: m.bitDepth, sampleRate: m.samplingRate }) };
  }
};
/** artistName : l'artiste de cet artistId. Pas toujours celui du titre : Plex donne celui de l'album, « Various Artists » sur une compilation. */
/** Qualité, artiste et « aimé » d'un titre (une requête au serveur au changement de titre ; Plex : liste des titres aimés en cache). */
/**
 * Artistes des statistiques : leur fiche dans la bibliothèque (artistId), retrouvée par un de leurs titres écoutés
 * (plus sûr que de chercher le nom : « feat. », nom écrit autrement…). Gardé en mémoire ; échec : pas de lien direct.
 */
const statsArtistCache = new Map();
async function statsArtists(list, profileId) {
  let t; try { t = target(profileId); } catch (e) { return list; }
  await Promise.all((list || []).map(async (a) => {
    if (!a.trackId) return;
    const k = `${t.server}:${a.trackId}`;
    if (!statsArtistCache.has(k)) {
      const id = await TRACK_INFO[t.server](String(a.trackId)).then((i) => (artistNames.isVarious(i.artistName) ? '' : i.artistId || '')).catch(() => null); // compilation : lien par son nom
      if (id === null) return; // serveur injoignable : redemandé la prochaine fois
      statsArtistCache.set(k, id);
    }
    const id = statsArtistCache.get(k);
    if (id) a.artistId = id;
  }));
  return list;
}

/**
 * Fiche détaillée d'un titre (menu « … » › Informations sur le morceau) : métadonnées, format et qualité du fichier
 * d'origine, taille, chemin sur le serveur de musique et chemin réel dans le dossier de musique de MusicAmp (null si le
 * fichier n'y est pas retrouvé : jamais un chemin approximatif). Champs absents : non renvoyés.
 */
const TRACK_DETAILS = {
  async plex(id) {
    const m = ((await P.plex('get', `/library/metadata/${id}`)).Metadata || [])[0];
    if (!m) throw new HttpError(404, i18n.t('server.title_not_found'));
    const media = (m.Media || [])[0] || {}; const part = (media.Part || [])[0] || {};
    const st = (part.Stream || []).find((x) => Number(x.streamType) === 2) || {};
    return {
      title: m.title, artist: m.originalTitle || m.grandparentTitle, albumArtist: m.grandparentTitle, album: m.parentTitle,
      year: m.parentYear || m.year, trackNo: m.index, discNo: m.parentIndex, duration: m.duration ? m.duration / 1000 : null,
      genres: (m.Genre || []).map((g) => g.tag), added: m.addedAt ? new Date(m.addedAt * 1000).toISOString() : null,
      format: media.container || part.container, channels: media.audioChannels || st.channels, size: part.size, serverPath: part.file,
      quality: qualityOf({ codec: media.audioCodec || st.codec, bitrate: media.bitrate || st.bitrate, bitDepth: st.bitDepth, sampleRate: st.samplingRate })
    };
  },
  async jellyfin(id, J = jellyfin._ops) {
    const userId = await J.playlistUserId();
    const m = ((await J.jf('get', '/Items', { params: { userId, Ids: id, Fields: 'MediaStreams,MediaSources,Path,Genres,DateCreated' } })).Items || [])[0];
    if (!m) throw new HttpError(404, i18n.t('server.title_not_found'));
    const src = (m.MediaSources || [])[0] || {};
    const st = (m.MediaStreams || src.MediaStreams || []).find((x) => x.Type === 'Audio') || {};
    return {
      title: m.Name, artist: (m.Artists || [])[0] || m.AlbumArtist, albumArtist: m.AlbumArtist, album: m.Album,
      year: m.ProductionYear, trackNo: m.IndexNumber, discNo: m.ParentIndexNumber, duration: m.RunTimeTicks ? m.RunTimeTicks / 1e7 : null,
      genres: m.Genres || [], added: m.DateCreated || null, format: src.Container || m.Container, channels: st.Channels,
      size: src.Size, serverPath: src.Path || m.Path,
      quality: qualityOf({ codec: st.Codec || m.Container, bitrate: st.BitRate ? st.BitRate / 1000 : null, bitDepth: st.BitDepth, sampleRate: st.SampleRate })
    };
  },
  emby(id) { return this.jellyfin(id, emby._ops); },
  async navidrome(id) {
    const m = (await N.sub('getSong', { id })).song;
    if (!m) throw new HttpError(404, i18n.t('server.title_not_found'));
    return {
      title: m.title, artist: m.artist, albumArtist: m.albumArtist || m.displayAlbumArtist, album: m.album, year: m.year,
      trackNo: m.track, discNo: m.discNumber, duration: m.duration, genres: m.genres ? m.genres.map((g) => g.name) : (m.genre ? [m.genre] : []),
      added: m.created || null, format: m.suffix, channels: m.channelCount, size: m.size, serverPath: m.path,
      quality: qualityOf({ codec: m.suffix, bitrate: m.bitRate, bitDepth: m.bitDepth, sampleRate: m.samplingRate })
    };
  }
};
async function trackDetails(id, profileId) {
  const t = target(profileId); const tid = oneId(id, 'Titre');
  const d = await TRACK_DETAILS[t.server](tid);
  const prof = (profileId && libraryProfiles.byId(String(profileId))) || libraryProfiles.current();
  const local = d.serverPath && prof && prof.musicDir ? localFile(d.serverPath, prof.musicDir) : null;
  const out = { server: t.server, localPath: local };
  for (const [k, v] of Object.entries(d)) if (v !== undefined && v !== null && v !== '' && !(Array.isArray(v) && !v.length)) out[k] = v;
  out.size = Number(out.size) || undefined; out.channels = Number(out.channels) || undefined;
  if (!out.size && local) { try { out.size = fs.statSync(local).size; } catch (e) { /* rien */ } }
  return out;
}

async function trackInfo(id, profileId) {
  const t = target(profileId); const tid = oneId(id, 'Titre');
  const [info, liked] = await Promise.all([TRACK_INFO[t.server](tid), Liked.has(t, profileId, tid).catch(() => null)]);
  return { ...info, liked };
}

// --- Titres aimés (cœur du lecteur) ---------------------------------------------------------------------------------
// Jellyfin : ses favoris ; Navidrome : ses titres « étoilés » ; Plex n'a rien d'équivalent pour la musique : une playlist
// « Titres aimés », créée au premier cœur. Ses titres sont gardés en mémoire 30 secondes (évite de la relire à chaque
// titre) ; oubliés dès qu'une playlist est modifiée par MusicAmp (cœur, menu « Ajouter à une playlist », retrait…).
// Le nom suit la langue de l'interface (« Liked tracks » en anglais) : la playlist est retrouvée par son identifiant,
// retenu dans data/liked-playlists.json, sinon par l'un de ses noms connus (toutes langues), puis renommée dans la langue
// en cours. Renommer ne touche ni à ses titres ni aux cœurs.
const LIKED_TITLE = 'Titres aimés';
const i18n = require('./i18n');
const LIKED_FILE = path.join(path.dirname(process.env.SETTINGS_FILE || path.join(__dirname, '..', 'data', 'settings.json')), 'liked-playlists.json');
const likedIds = {
  read() { try { const d = JSON.parse(fs.readFileSync(LIKED_FILE, 'utf8')); return d && typeof d === 'object' ? d : {}; } catch (e) { return {}; } },
  get(key) { return this.read()[key] || null; },
  set(key, pid) {
    const d = this.read(); if (d[key] === pid) return;
    d[key] = pid;
    try { fs.writeFileSync(`${LIKED_FILE}.tmp`, JSON.stringify(d, null, 1)); fs.renameSync(`${LIKED_FILE}.tmp`, LIKED_FILE); } catch (e) { /* sans fichier : retrouvée par son nom */ }
  }
};
const likedName = () => i18n.t('player.liked_tracks');
const likedNames = () => new Set([LIKED_TITLE, ...i18n.allValues('player.liked_tracks')].map((n) => n.toLocaleLowerCase())); // « Titres aimés » : nom d'origine, toujours reconnu
const Liked = {
  plexCache: new Map(), // profil → { pid, keys: Set, at }
  plexReading: new Map(), // profil → lecture en cours (plusieurs demandes en même temps : une seule lecture de Plex)
  renaming: new Set(),
  async plexList(profileId, fresh = false) {
    const key = profileId || '';
    const c = this.plexCache.get(key);
    if (c && !fresh && Date.now() - c.at < 30000) return c;
    if (!fresh && this.plexReading.has(key)) return this.plexReading.get(key);
    const p = this.plexRead(profileId, key);
    if (!fresh) { this.plexReading.set(key, p); p.catch(() => {}).then(() => this.plexReading.delete(key)); }
    return p;
  },
  async plexRead(profileId, key) {
    const all = await playlistManager.titles(profileId);
    const known = likedIds.get(key); const names = likedNames();
    const pl = (known && all.find((p) => p.id === known)) || all.find((p) => names.has(p.title.toLocaleLowerCase()));
    if (pl) {
      likedIds.set(key, pl.id);
      const want = likedName();
      // Langue changée : renommée une fois (sans attendre ; en cas d'échec, elle reste retrouvée par son identifiant)
      // (seulement si elle porte encore un nom « Titres aimés », d'une langue ou d'une autre : un nom choisi à la main est gardé)
      if (pl.title !== want && names.has(pl.title.toLocaleLowerCase()) && !this.renaming.has(key) && !all.some((p) => p.id !== pl.id && p.title.toLocaleLowerCase() === want.toLocaleLowerCase())) {
        this.renaming.add(key);
        playlistManager.rename(pl.id, want, profileId).catch(() => {}).finally(() => this.renaming.delete(key));
      }
    }
    const keys = new Set(pl ? (await playlistManager.contents('plex', pl.id, pl)).map((e) => e.key) : []);
    const v = { pid: pl ? pl.id : null, keys, at: Date.now() };
    this.plexCache.set(key, v);
    return v;
  },
  async has(t, profileId, id) {
    if (t.server === 'plex') return (await this.plexList(profileId)).keys.has(id);
    if (isMB(t.server)) {
      const J = mbOps(t.server);
      const userId = await J.playlistUserId();
      const m = ((await J.jf('get', '/Items', { params: { userId, Ids: id } })).Items || [])[0];
      return !!(m && m.UserData && m.UserData.IsFavorite);
    }
    const m = (await N.sub('getSong', { id })).song;
    return !!(m && m.starred);
  },
  async set(t, profileId, id, on) {
    if (isMB(t.server)) {
      const J = mbOps(t.server);
      const userId = await J.playlistUserId();
      await J.jf(on ? 'post' : 'delete', `/Users/${userId}/FavoriteItems/${id}`);
    } else if (t.server === 'navidrome') {
      await N.sub(on ? 'star' : 'unstar', { id });
    } else {
      const cur = await this.plexList(profileId, true);
      if (cur.pid) await playlistManager.set({ playlistId: cur.pid, tracks: [id], on, profile: profileId });
      else if (on) await playlistManager.set({ title: likedName(), tracks: [id], on: true, profile: profileId });
      this.plexCache.delete(profileId || '');
    }
    return { liked: on, where: t.server === 'plex' ? i18n.t('player.liked_where_plex', likedName()) : t.server === 'jellyfin' ? i18n.t('player.liked_where_jellyfin') : t.server === 'emby' ? i18n.t('player.liked_where_emby') : i18n.t('player.liked_where_navidrome') };
  }
};
playlistManager.onChange(() => Liked.plexCache.clear());

async function like(body) {
  const b = body || {}; const t = target(b.profile);
  return Liked.set(t, b.profile, oneId(b.id, 'Titre'), b.on !== false);
}

/**
 * Cœurs des listes du site (outil : recherche, album, playlists…) : POST /api/player/liked/lookup
 * { profile, tracks: [{ id?, artist, title }] } -> { items: [{ id: string|null, liked: boolean }] } dans le même ordre.
 * Un titre sans id (résultat d'une recherche en ligne) est retrouvé dans la bibliothèque par son artiste et son titre
 * (même clé de titre que le reste de MusicAmp) ; absent : id null, pas de cœur. Au plus 200 titres par demande.
 */
async function likedLookup(body) {
  const b = body || {}; const t = target(b.profile);
  // Titres donnés par leur id : toute la page d'un coup (une playlist entière) ; retrouvés par artiste et titre : 200 au plus
  let byName = 0;
  const list = (Array.isArray(b.tracks) ? b.tracks : []).slice(0, 10000).map((x) => (x && !x.id && ++byName > 200 ? null : x));
  const { titleMatchKey } = require('./helpers');
  // Titres à retrouver : une recherche par artiste (gardée 20 s), pas une par titre
  const byArtist = new Map();
  list.forEach((x, i) => { if (!x || x.id || !x.artist || !x.title) return; const k = fold(x.artist); if (!byArtist.has(k)) byArtist.set(k, { name: x.artist, idx: [] }); byArtist.get(k).idx.push(i); });
  const ids = list.map((x) => (x && x.id ? String(x.id) : null));
  await Promise.all([...byArtist.values()].map(async ({ name, idx }) => {
    const found = await artistTracksAnywhere(name, b.profile).catch(() => []);
    const keyed = new Map(); found.forEach((x) => { const k = titleMatchKey(x.title); if (k && !keyed.has(k)) keyed.set(k, x.id); });
    idx.forEach((i) => { const k = titleMatchKey(list[i].title); if (keyed.has(k)) ids[i] = String(keyed.get(k)); });
  }));
  // État « aimé » : Plex, la playlist « Titres aimés » (une lecture) ; Jellyfin, favoris ; Navidrome, étoiles
  const wanted = [...new Set(ids.filter(Boolean))];
  const liked = new Set();
  if (wanted.length) {
    if (t.server === 'plex') { const keys = (await Liked.plexList(b.profile)).keys; wanted.forEach((id) => keys.has(id) && liked.add(id)); }
    else if (isMB(t.server)) {
      const J = mbOps(t.server);
      const userId = await J.playlistUserId();
      const chunks = []; for (let i = 0; i < wanted.length; i += 100) chunks.push(wanted.slice(i, i + 100));
      for (let i = 0; i < chunks.length; i += 3) { // 3 à la fois, pour ne pas charger Jellyfin
        await Promise.all(chunks.slice(i, i + 3).map(async (ids) => {
          const items = (await J.jf('get', '/Items', { params: { userId, Ids: ids.join(',') } })).Items || [];
          items.forEach((m) => m.UserData && m.UserData.IsFavorite && liked.add(String(m.Id)));
        }));
      }
    } else {
      const st = (await N.sub('getStarred2', {})).starred2 || {};
      N.list(st.song).forEach((m) => liked.add(String(m.id)));
    }
  }
  return { items: ids.map((id) => ({ id, liked: Boolean(id && liked.has(id)) })) };
}

// --- Lecture automatique en fin de file ------------------------------------------------------------------------------
// Dans l'ordre : titres similaires donnés par le serveur (Jellyfin « Instant Mix », Navidrome « getSimilarSongs2 »,
// Plex : titres proches de l'analyse sonique, s'il l'a faite), puis titres du même artiste, puis albums au hasard.
// Jamais un titre déjà dans la file ou écouté récemment (exclude), jamais deux fois le même.
const shuffled = (a) => { const x = a.slice(); for (let i = x.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [x[i], x[j]] = [x[j], x[i]]; } return x; };
const SIMILAR = {
  async plex(id) { const c = await P.plex('get', `/library/metadata/${id}/nearest`, { limit: 30, maxDistance: 0.25 }); return (c.Metadata || []).map(plexTrack); },
  async jellyfin(id, server = 'jellyfin') { const J = mbOps(server); const userId = await J.playlistUserId(); const d = await J.jf('get', `/Items/${id}/InstantMix`, { params: { userId, Limit: 30 } }); return (d.Items || []).map(MB[server].track); },
  emby(id) { return this.jellyfin(id, 'emby'); },
  async navidrome(id) { const b = await N.sub('getSimilarSongs2', { id, count: 30 }); return N.list((b.similarSongs2 || {}).song).map(ndTrack); }
};
/** Accès aux fichiers et aux métadonnées d'album pour trackFeatures (selon le serveur du profil). */
let lastMiss = '';
/** Genres + styles (fusionnés : c'est la même chose pour l'utilisateur), ambiances et année d'un album Plex. */
const albumInfo = (x) => ({ genres: [...(x.Genre || []), ...(x.Style || [])].map((g) => g.tag).filter(Boolean), moods: (x.Mood || []).map((g) => g.tag).filter(Boolean), year: x.year || 0 });
function featureHelpers(t, profile) {
  const prof = (profile && libraryProfiles.byId(String(profile))) || libraryProfiles.current();
  return {
    server: t.server,
    filesOfAlbum: (albumId) => FILES[t.server]('album', albumId),
    localFile: (f) => { const r = prof && prof.musicDir ? localFile(f, prof.musicDir) : null; if (!r && f) lastMiss = `${f} (dossier de musique : ${(prof && prof.musicDir) || 'non renseigné'})`; return r; },
    sampleMiss: () => lastMiss,
    // Plex : 50 titres (ou albums) par requête, au lieu d'un album par requête (« Titres aimés » : un titre par album)
    filesOfTracks: t.server !== 'plex' ? null : async (ids) => {
      const m = (await P.plex('get', `/library/metadata/${ids.map(encodeURIComponent).join(',')}`)).Metadata || [];
      return m.map((x) => ({ id: String(x.ratingKey), albumId: String(x.parentRatingKey || ''), files: (x.Media || []).flatMap((md) => (md.Part || []).map((pt) => pt.file)).filter(Boolean) }));
    },
    albumMetaMany: t.server !== 'plex' ? null : async (ids) => {
      const m = (await P.plex('get', `/library/metadata/${ids.map(encodeURIComponent).join(',')}`)).Metadata || [];
      return new Map(m.map((x) => [String(x.ratingKey), albumInfo(x)]));
    },
    async albumMeta(albumId) {
      if (t.server !== 'plex') return {};
      const m = ((await P.plex('get', `/library/metadata/${albumId}`)).Metadata || [])[0] || {};
      return albumInfo(m);
    }
  };
}

/**
 * Mélange intelligent (POST /api/player/smart-shuffle) : ordre « par petits groupes de morceaux proches » de la liste
 * reçue ({ first, tracks: [{ id, albumId, artist }] }). Les tags pas encore lus le sont dans la limite de 6 s ; les
 * autres morceaux sont placés avec ce qu'on sait d'eux (artiste) et seront mieux placés la fois suivante.
 */
/** Titres de la bibliothèque à partir de leurs ids (dans l'ordre donné ; ceux qui n'existent plus sont ignorés). */
async function tracksByIds(t, ids, section = null) { // section (Plex) : seulement les titres de cette bibliothèque
  const out = new Map();
  for (let i = 0; i < ids.length; i += 50) {
    const part = ids.slice(i, i + 50);
    try {
      if (t.server === 'plex') {
        for (const m of (await P.plex('get', `/library/metadata/${part.map(encodeURIComponent).join(',')}`)).Metadata || []) if (m.type === 'track' && (!section || !m.librarySectionID || String(m.librarySectionID) === String(section))) out.set(String(m.ratingKey), plexTrack(m));
      } else if (isMB(t.server)) {
        const J = mbOps(t.server); const L = MB[t.server];
        const userId = await J.playlistUserId();
        for (const m of (await J.jf('get', '/Items', { params: { userId, Ids: part.join(',') } })).Items || []) out.set(L.nid(m.Id), L.track(m));
      } else {
        await Promise.all(part.map((id) => N.sub('getSong', { id }).then((b) => { if (b.song) out.set(String(b.song.id), ndTrack(b.song)); }).catch(() => {})));
      }
    } catch (e) { /* lot illisible : ignoré */ }
  }
  return ids.map((id) => out.get(String(id))).filter(Boolean);
}

/**
 * Mixes de l'accueil (« Tes mixes par style », « Par énergie ») : construits à partir de l'analyse des tags faite pour
 * le mélange. Pochette : 4 albums du mix. Liste gardée 6 heures.
 */
// Mix automatiques → critères de la playlist sur mesure (pour les personnaliser)
const MIX_ENERGY = { calm: 'calm', chill: 'calm', groove: 'groove', energy: 'energy' };
function autoMixCriteria(id) {
  const m = /^(style|energy):(.+)$/.exec(String(id || '')); if (!m) return null;
  const g = { genres: [], years: [], countries: [], energy: null, artists: [], moods: [] };
  if (m[1] === 'style') g.genres.push(m[2]); else g.energy = MIX_ENERGY[m[2]] || null;
  return { groups: [g], exclude: { artists: [], genres: [] }, count: 60, minutes: null };
}
/** Rangées « Tes mixes » : mix personnalisés d'abord, puis mix automatiques (sauf masqués ou remplacés). */
async function mixes(profileId, all = false) {
  const auto = await autoMixes(profileId, all ? 40 : 10);
  const mine = playerMixes.list(profileId);
  const t = target(profileId); const entries = trackFeatures.entries(t.server);
  // Vignette d'un mix sur mesure (nombre de titres, 4 pochettes) : gardée 6 h, refaite si ses critères ou la
  // bibliothèque analysée changent (avant : recalculée sur toute la bibliothèque à chaque affichage de l'accueil)
  const custom = await Promise.all(mine.custom.map(async (m) => {
    const card = await cached(`mixcard|${t.server}|${m.id}|${trackFeatures.dataVersion()}|${JSON.stringify(m.criteria || {})}`, 6 * 3600 * 1000, async () => {
      try {
        const r = promptPlaylist.generate(cleanCriteria(m.criteria), entries, { count: 12 });
        return { count: r.ids.length, arts: [...new Set((await tracksByIds(t, r.ids)).map((x) => x.art))].slice(0, 4) };
      } catch (e) { return { count: 0, arts: [] }; } // critères devenus vides
    });
    const { arts, count } = card;
    const c = m.criteria || {};
    return { id: m.id, title: m.name, sub: c.minutes && !c.count ? `≈ ${c.minutes} min` : i18n.n('common.count_titles', c.count || 50), arts, custom: true, empty: !count, replaces: m.replaces || null };
  }));
  const hidden = new Set(mine.hidden);
  const replaced = new Set(mine.custom.map((c) => c.replaces).filter(Boolean));
  const hiddenList = [...auto.styles, ...auto.energies].filter((x) => hidden.has(x.id) && !replaced.has(x.id)).map((x) => ({ id: x.id, title: x.title, sub: x.sub }));
  return { custom, hidden: hiddenList, styles: auto.styles.filter((x) => !hidden.has(x.id)), energies: auto.energies.filter((x) => !hidden.has(x.id)), hiddenCount: mine.hidden.filter((h) => !mine.custom.some((c) => c.replaces === h)).length };
}
async function autoMixes(profileId, max = 10) {
  return cached(`mixes|${profileId || ''}|${max}|${i18n.current()}`, 6 * 3600 * 1000, async () => {
    const t = target(profileId);
    const g = trackFeatures.mixGroups(t.server, max);
    const cover = async (m) => {
      const sample = trackFeatures._shuffle(m.ids).slice(0, 12);
      const tr = await tracksByIds(t, sample);
      const arts = [...new Set(tr.map((x) => x.art))].slice(0, 4);
      return { id: m.id, title: m.title, sub: m.sub, arts, count: m.ids.length };
    };
    return { styles: await Promise.all(g.styles.map(cover)), energies: await Promise.all(g.energies.map(cover)) };
  });
}

/** Un mix : 60 titres tirés au hasard dans le style ou la tranche de BPM, rangés par proximité (comme le mélange). */
async function mix(profileId, id) {
  if (String(id || '').startsWith('custom:')) { // mix personnalisé : recalculé à chaque lecture
    const m = playerMixes.get(profileId, String(id));
    if (!m) throw new HttpError(404, i18n.t('server.mix_not_found'));
    const r = await promptGenerate({ profile: profileId, criteria: m.criteria });
    return { id: m.id, title: m.name, tracks: r.tracks };
  }
  const t = target(profileId);
  const g = trackFeatures.mixGroups(t.server, 40); // aussi les mix de « Tout afficher »
  const m = [...g.styles, ...g.energies].find((x) => x.id === String(id || ''));
  if (!m) throw new HttpError(404, i18n.t('server.mix_not_found'));
  const pick = trackFeatures._shuffle(m.ids).slice(0, 90);
  const tracks = await tracksByIds(t, pick);
  const feats = trackFeatures.knownFeatures(t.server, tracks.map((x) => x.id));
  for (const tr of tracks) { const f = feats.get(tr.id); if (f) f.a = String(tr.artist || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim(); }
  const byId = new Map(tracks.map((x) => [x.id, x]));
  const order = trackFeatures.clusterOrder(tracks.map((x) => x.id), feats, null).slice(0, 60);
  return { id: m.id, title: m.title, sub: m.sub, tracks: order.map((x) => byId.get(x)).filter(Boolean) };
}

/** Récap de l'année : écoutes du journal, + styles (d'après l'analyse des tags) et fiches des artistes. */
/** Styles préférés et tempo moyen d'une liste de titres écoutés (d'après l'analyse des tags faite pour le mélange). */
function stylesOf(ids, profileId, { count: max = 5, repeat = false } = {}) { // repeat : un titre écouté dix fois compte dix fois
  const t = target(profileId);
  const feats = trackFeatures.knownFeatures(t.server, ids);
  const count = new Map();
  for (const f of repeat ? ids.map((id) => feats.get(String(id))).filter(Boolean) : feats.values()) for (const w of new Set(f.g)) count.set(w, (count.get(w) || 0) + 1);
  const label = (w) => ({ 'r&b': 'R&B', dnb: 'Drum & Bass', rap: 'Rap' }[w] || w.charAt(0).toUpperCase() + w.slice(1));
  const skip = new Set(['deep', 'tech', 'hip', 'hop', 'and', 'music', 'new', 'nu', 'uk', 'us']);
  const styles = [...count.entries()].filter(([w]) => !skip.has(w) && w.length > 2).sort((a, b) => b[1] - a[1]).slice(0, max).map(([w, n]) => ({ name: label(w), count: n }));
  const bpms = [...feats.values()].map((f) => f.b).filter(Boolean);
  return { styles, bpm: bpms.length >= 10 ? Math.round(bpms.reduce((a, b) => a + b, 0) / bpms.length) : null };
}

async function recap(year, profileId) {
  const r = listens.recap({ year, profile: profileId || '' });
  const ids = r.ids; delete r.ids;
  try {
    Object.assign(r, stylesOf(ids, profileId));
    await statsArtists(r.artists, profileId);
  } catch (e) { r.styles = []; }
  return r;
}
// --- Playlist sur mesure (une phrase → des critères → une playlist), sans IA : voir src/promptPlaylist.js ---
const promptPlaylist = require('./promptPlaylist');
function promptVocab(t) {
  return cachedSync(`vocab|${t.server}`, 10 * 60 * 1000, () => {
    const genres = new Set(); const artists = new Set(); const moods = new Set();
    for (const [, v] of trackFeatures.entries(t.server)) { for (const w of v.g || []) genres.add(w); for (const m of v.m || []) moods.add(m); if (v.ar) artists.add(v.ar.split(/\s+(?:feat\.?|ft\.?|featuring|&|\+|x)\s+|,\s*/i)[0].trim()); } // nom principal, casse d'origine
    return { genres, artists: [...artists], moods: [...moods] };
  });
}
const syncCache = new Map();
function cachedSync(key, ttl, fn) { const h = syncCache.get(key); if (h && Date.now() - h.at < ttl) return h.v; const v = fn(); syncCache.set(key, { at: Date.now(), v }); return v; }

/** Critères reçus de la page (modifiés à la main) : seulement ce qu'on attend. */
function cleanCriteria(c) {
  c = c || {};
  return { groups: Array.isArray(c.groups) ? c.groups.slice(0, 10).map((g) => ({ genres: [].concat(g.genres || []).map(String), years: [].concat(g.years || []).filter((y) => Array.isArray(y) && y.length === 2).map((y) => y.map(Number)), countries: [].concat(g.countries || []).map(String), energy: g.energy ? String(g.energy) : null, artists: [].concat(g.artists || []).map(String), moods: [].concat(g.moods || []).map(String).slice(0, 10) })) : [], exclude: { artists: [].concat((c.exclude || {}).artists || []).map(String), genres: [].concat((c.exclude || {}).genres || []).map(String) }, count: Number(c.count) || null, minutes: Number(c.minutes) || null, unknown: [] };
}
/** Autocomplétion d'une étiquette à ajouter ou modifier dans un bloc. */
function promptSuggest(body) {
  const t = target(body && body.profile);
  return { items: promptPlaylist.suggest(String((body && body.text) || '').slice(0, 100), promptVocab(t), { exclude: Boolean(body && body.exclude) }) };
}
/** Analyse d'une phrase (ou de critères modifiés à la main : body.criteria) : critères (à corriger dans la page), version lisible, part des artistes dont le pays est connu. */
// Assistant local : ce que le modèle de sens compare aux expressions inconnues (énergies décrites, ambiances, genres)
const ENERGY_ANCHOR = { calm: 'calme, doux, relaxant, apaisé, pour se détendre', groove: 'entraînant, dansant, festif, pour faire la fête', energy: 'énergique, intense, puissant, pour le sport' };
const MOOD_HINT = { // descriptions de quelques ambiances, pour mieux les rapprocher des situations
  warm: 'chaleureux, convivial, réconfortant, entre amis', 'party time': 'fête, soirée, ambiance festive', romantic: 'romantique, amoureux, en tête à tête',
  mellow: 'posé, tranquille, apéro, dîner', relaxed: 'détendu, cool, dimanche', melancholy: 'mélancolique, triste, pluie, nostalgie',
  energetic: 'énergique, sport, motivation', aggressive: 'agressif, rageur, violent', dreamy: 'rêveur, planant, la nuit', reflective: 'contemplatif, pensif, seul',
  happy: 'joyeux, heureux, soleil, été', sensual: 'sensuel, sexy, slow', peaceful: 'paisible, serein, nature, méditation', confident: 'assuré, fier, conquérant'
};
const GUESS_MIN = { energy: 0.45, moods: 0.45, genres: 0.6 }; // ressemblance minimale (0 à 1) pour retenir une proposition
/** Expressions inconnues de la phrase, en suites de mots (« diner entre amis »), avec les petits mots qui les relient. */
function unknownRuns(text, unknown) {
  const set = new Set(unknown); const glue = promptPlaylist.glueWords(); // petits mots de toutes les langues
  const words = String(text).toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').split(/[^a-z0-9&]+/).filter(Boolean);
  const runs = []; let cur = []; let pendingGlue = [];
  for (const w of words) {
    if (set.has(w)) { cur.push(...(cur.length ? pendingGlue : []), w); pendingGlue = []; }
    else if (glue.has(w) && cur.length) pendingGlue.push(w);
    else { if (cur.length) runs.push(cur); cur = []; pendingGlue = []; }
  }
  if (cur.length) runs.push(cur);
  return runs.map((r) => ({ text: r.join(' '), words: r.filter((w) => set.has(w)) }));
}
/** Expressions inconnues rapprochées par le sens (assistant local) : ajoutées aux blocs comme critères « devinés ». */
async function guessUnknown(criteria, text, vocab) {
  if (!localAi.isOn('embed') || !criteria.unknown.length) return [];
  const runs = unknownRuns(text, criteria.unknown).slice(0, 6);
  const cands = [
    ...Object.entries(ENERGY_ANCHOR).map(([v, txt]) => ({ text: i18n.t(txt), k: 'energy', v, t: promptPlaylist.energyLabel(v) })), // descriptions dans la langue du site (modèle de sens multilingue)
    ...[...new Set([...(vocab.moods || []), ...promptPlaylist.moodIds()])].map((m) => ({ text: MOOD_HINT[m] ? i18n.t(MOOD_HINT[m]) : `${promptPlaylist.moodLabel(m).toLowerCase()} (${m})`, k: 'moods', v: m, t: promptPlaylist.moodLabel(m) })),
    ...[...vocab.genres].filter((g) => g.length > 2).map((g) => ({ text: i18n.t('prompt.music_x', g), k: 'genres', v: g, t: promptPlaylist.label(g) }))
  ];
  const near = await localAi.closest(runs.map((r) => r.text), cands, 6);
  const guesses = [];
  runs.forEach((r, i) => {
    const kept = [];
    for (const c of near[i]) {
      if (c.score < GUESS_MIN[c.k] || kept.some((x) => x.k === c.k) || kept.length >= 2) continue;
      if (kept.length && c.score < kept[0].score - 0.08) break; // un second critère seulement s'il est presque aussi proche
      kept.push(c);
    }
    if (!kept.length) return;
    if (!criteria.groups.length) criteria.groups.push({ genres: [], years: [], countries: [], energy: null, artists: [], moods: [] });
    for (const c of kept) {
      for (const g of criteria.groups) {
        if (c.k === 'energy') { if (!g.energy) g.energy = c.v; } else if (!g[c.k].includes(c.v)) g[c.k].push(c.v);
      }
      guesses.push({ from: r.text, k: c.k, v: c.v, t: c.t, score: Math.round(c.score * 100) });
    }
    criteria.unknown = criteria.unknown.filter((w) => !r.words.includes(w));
  });
  return guesses;
}

/**
 * Qualité d'une transcription pour la playlist : critères reconnus moins mots incompris (après les corrections
 * retenues). Sert à choisir entre le texte de Vosk et celui de Whisper.
 */
function promptScore(text, profile) {
  const vocab = promptVocab(target(profile));
  const fixed = require('./voiceCorrections').apply(String(text || '').slice(0, 500));
  const c = promptPlaylist.parse(fixed.text, vocab);
  const found = c.groups.reduce((n, g) => n + g.genres.length + g.years.length + g.countries.length + (g.energy ? 1 : 0) + g.artists.length + (g.moods || []).length, 0) + c.exclude.artists.length + c.exclude.genres.length + (c.count || c.minutes ? 1 : 0);
  return found * 2 - c.unknown.length;
}

async function promptParse(body) {
  const t = target(body && body.profile);
  const vocab = promptVocab(t);
  // Corrections de la dictée d'abord (« dame tempo » → « downtempo »), puis l'analyse
  const manual = body && body.criteria && !body.text;
  const fixed = manual ? { text: '', changes: [] } : require('./voiceCorrections').apply(String((body && body.text) || '').slice(0, 500));
  const criteria = manual ? cleanCriteria(body.criteria) : promptPlaylist.parse(fixed.text, vocab);
  let guesses = [];
  if (!manual) try { guesses = await guessUnknown(criteria, fixed.text, vocab); } catch (e) { /* assistant local indisponible : analyse par mots-clés seule */ }
  // Un pays est demandé : les artistes concernés (ceux du rap pour « rap français »…) passent en tête de la recherche
  let relevant = [];
  if (criteria.groups.some((g) => g.countries.length)) {
    const entries = trackFeatures.entries(t.server);
    relevant = [...new Set(criteria.groups.filter((g) => g.countries.length).flatMap((g) => promptPlaylist.artistsFor(g, entries)))];
    artistCountry.enqueue(relevant, true);
  }
  const pend = relevant.length ? artistCountry.pending(relevant) : 0;
  // Texte du champ : nombres en chiffres, noms rapprochés au son écrits comme dans la bibliothèque
  const shown = manual ? { text: '', changes: [] } : promptPlaylist.displayText(fixed.text, vocab.artists, criteria.heard || []);
  delete criteria.heard;
  const original = String((body && body.text) || '').trim();
  return { criteria, guesses, ai: localAi.isOn('embed'), view: promptPlaylist.describe(criteria), corrected: !manual && shown.text.trim() !== original ? shown.text.trim() : null, changes: [...fixed.changes, ...shown.changes],
    countryCoverage: Math.round(artistCountry.coverage(relevant.length ? relevant : vocab.artists) * 100), countryArtists: relevant.length, countryPending: pend, countryEtaMin: Math.ceil(pend * 1.1 / 60) };
}

/** Génération : titres qui correspondent aux critères (corrigés ou non), répartis entre les blocs, rangés par proximité. */
/**
 * Nettoyage de l'analyse des titres : les numéros qui n'existent plus sur le serveur (fichiers déplacés par les outils,
 * ou supprimés) sont retirés, pour qu'aucune sélection (playlist sur mesure, mix) ne tire un titre fantôme. Une fois par
 * jour pour chaque bibliothèque, et quelques minutes après le démarrage.
 */
async function trackIdsOf(t) {
  const ops = OPS[t.server];
  const ids = new Set(); const size = 2000;
  for (let start = 0; start < 1000000; start += size) {
    const r = await ops.tracks(sectionOf(t), 'title', start, size, '');
    for (const x of r.items || []) ids.add(String(x.id));
    if (!r.items || r.items.length < size) break;
  }
  return ids;
}
/**
 * Les numéros sont rangés par serveur (pas par section) : deux bibliothèques peuvent partager le même Plex. On réunit
 * donc les titres de TOUTES les bibliothèques d'un même serveur avant de retirer quoi que ce soit ; si l'une ne répond
 * pas, ce serveur n'est pas nettoyé cette fois.
 */
async function pruneFeatures() {
  const byServer = new Map(); const broken = new Set(); const out = {};
  for (const p of libraryProfiles.list()) {
    let t; try { t = target(p.id); } catch (e) { continue; }
    if (!OPS[t.server] || !OPS[t.server].tracks) continue;
    if (!byServer.has(t.server)) byServer.set(t.server, new Set());
    try { for (const id of await trackIdsOf(t)) byServer.get(t.server).add(id); } catch (e) { broken.add(t.server); }
  }
  for (const [server, ids] of byServer) {
    if (broken.has(server)) { out[server] = { skipped: true, error: true }; continue; }
    const res = trackFeatures.prune(server, ids);
    if (res.removed) { filterCache.clear(); indexCache.clear(); log(i18n.t('log.features_pruned_x_x', res.removed, server)); }
    else if (res.skipped) log(i18n.t('log.features_prune_skipped_x_x_x', res.gone, res.known, res.serverTracks));
    out[server] = res;
  }
  return out;
}
let pruneTimer = null;
/** Au démarrage : grosses playlists de la bibliothèque active lues d'avance (playlistManager.warm), sans gêner le reste. */
function startPlaylistWarmup() {
  const h = setTimeout(() => { (async () => { const t = target(); await indexOf(t); await playlistManager.warm(t.server, await playlistManager.titles()); })().catch(() => {}); }, 10000);
  if (h.unref) h.unref();
}
function startFeaturesCleanup() {
  if (pruneTimer) return;
  const run = () => serverGate.background(pruneFeatures).catch(() => { /* serveur indisponible : demain */ });
  setTimeout(run, 4 * 60 * 1000).unref();
  pruneTimer = setInterval(run, 24 * 3600 * 1000); pruneTimer.unref();
}

/** n titres parmi ceux trouvés, partagés entre les blocs comme la sélection (part égale, puis complément). */
function keepPerGroup(tracks, n, groupOf, groups) {
  const share = Math.ceil(n / Math.max(1, groups));
  const kept = []; const per = new Map(); const rest = [];
  for (const t of tracks) {
    const g = groupOf.get(t.id) || 0;
    if ((per.get(g) || 0) < share && kept.length < n) { kept.push(t); per.set(g, (per.get(g) || 0) + 1); } else rest.push(t);
  }
  for (const t of rest) { if (kept.length >= n) break; kept.push(t); }
  return kept;
}

async function promptGenerate(body) {
  const t = target(body && body.profile);
  const c = (body && body.criteria) || {};
  const criteria = cleanCriteria(c);
  criteria.groups = criteria.groups.filter((g) => g.genres.length || g.years.length || g.countries.length || g.energy || g.artists.length || g.moods.length); // bloc vide (ajouté puis laissé vide) : ignoré
  const entries = trackFeatures.entries(t.server);
  // Titres de réserve : l'analyse garde des titres par leur numéro sur le serveur ; un fichier déplacé depuis (nettoyage,
  // audit…) a changé de numéro et l'ancien n'existe plus. On en tire un peu plus, puis on garde ceux qui existent encore.
  const asked = criteria.count || 0;
  const spare = asked ? { ...criteria, count: Math.min(300, Math.ceil(asked * 1.5) + 10) } : criteria;
  const r = promptPlaylist.generate(spare, entries, { count: 50 });
  let tracks = await tracksByIds(t, r.ids);
  if (asked && tracks.length > asked) tracks = keepPerGroup(tracks, asked, r.groupOf, r.groups);
  if (asked) r.want = asked;
  if (criteria.minutes && !criteria.count) tracks = promptPlaylist.fitDuration(tracks, criteria.minutes, r.groupOf, r.groups); // durée : avec les vraies durées
  const feats = trackFeatures.knownFeatures(t.server, tracks.map((x) => x.id));
  for (const tr of tracks) { const f = feats.get(tr.id); if (f) f.a = String(tr.artist || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim(); }
  const byId = new Map(tracks.map((x) => [x.id, x]));
  const order = trackFeatures.clusterOrder(tracks.map((x) => x.id), feats, null);
  log(`${i18n.t('log.custom_playlist_x_tracks_x_found', tracks.length, r.perGroup.map((g) => g.found).join(' / '))}`);
  return { tracks: order.map((id) => byId.get(id)).filter(Boolean), perGroup: r.perGroup, noCountry: r.noCountry, want: criteria.minutes && !criteria.count ? tracks.length : r.want,
    analysed: entries.length };
}

/** État de l'analyse pour le mélange (page statistiques). */
function featuresStatus(profileId) {
  const t = target(profileId);
  return { ...trackFeatures.summary(t.server), running: indexing, last: indexLast };
}

let shuffleReading = false;
async function smartShuffle(body) {
  const b = body || {}; const t = target(b.profile);
  const list = (Array.isArray(b.tracks) ? b.tracks : []).filter((x) => x && x.id).slice(0, 20000)
    .map((x) => ({ id: String(x.id), albumId: String(x.albumId || ''), artist: String(x.artist || '') }));
  const first = b.first ? String(b.first) : null;
  if (list.length < 8) return { order: trackFeatures._shuffle(list.map((x) => x.id).filter((id) => id !== first)), smart: false };
  const feats = await trackFeatures.featuresOf(first ? [...list, ...(list.some((x) => x.id === first) ? [] : [{ id: first, albumId: String(b.firstAlbumId || ''), artist: String(b.firstArtist || '') }])] : list, featureHelpers(t, b.profile), 6000);
  const known = [...feats.values()].filter((f) => f.g.length || f.b || f.y).length;
  // Pas tout lu dans le temps imparti : la suite est lue en arrière-plan (le lecteur redemandera l'ordre un peu plus tard)
  if (known < list.length * 0.9 && !shuffleReading) {
    shuffleReading = true;
    trackFeatures.featuresOf(list, featureHelpers(t, b.profile), 10 * 60 * 1000).catch(() => {}).finally(() => { shuffleReading = false; });
  }
  log(`${i18n.t('log.similarity_shuffle_x_tracks_x_with', list.length, known, known < list.length * 0.8 ? ` ${i18n.t('server.the_others_will_be_analyzed_in')}` : '')}`);
  // Fraîcheur : titres écoutés dans ce lecteur ces 3 derniers jours (repoussés vers la fin, comme le fait Spotify)
  const since = Date.now() - 3 * 24 * 3600 * 1000;
  const recent = new Set(listens._all().filter((e) => e.at >= since && (!b.profile || !e.profile || e.profile === String(b.profile))).map((e) => e.id));
  const albumOf = new Map(list.map((x) => [x.id, x.albumId]));
  return { order: trackFeatures.clusterOrder(list.map((x) => x.id), feats, first, recent, (id) => albumOf.get(id) || ''), smart: true, known, total: list.length };
}

/**
 * L'analyse des titres est rangée par serveur. Si plusieurs bibliothèques d'un même serveur sont utilisées, la lecture
 * automatique ne doit pas passer de l'une à l'autre : numéros des titres de celle-ci (gardés 1 h), ou null si une seule
 * bibliothèque utilise ce serveur. Plex donne la bibliothèque de chaque titre : rien à lire ici (voir tracksByIds).
 */
const sectionIdsCache = new Map(); // serveur|section → { at, ids (promesse) }
async function sectionIds(t) {
  if (t.server === 'plex') return null;
  const all = new Set();
  for (const p of libraryProfiles.list()) { try { const x = target(p.id); if (x.server === t.server) all.add(String(sectionOf(x) || '')); } catch (e) { /* serveur non configuré */ } }
  if (all.size < 2) return null;
  if (!OPS[t.server].tracks) return new Set();
  const d = await indexOf(t); if (d) return new Set(d.tracks.map((x) => x.id));
  const key = `${t.server}|${sectionOf(t) || ''}`; const c = sectionIdsCache.get(key);
  if (c && Date.now() - c.at < 3600 * 1000) return c.ids;
  const ids = trackIdsOf(t).catch((e) => { sectionIdsCache.delete(key); throw e; });
  sectionIdsCache.set(key, { at: Date.now(), ids });
  return ids;
}

/**
 * Lecture automatique et radio du lecteur (/api/player/autoplay). Candidats : titres similaires donnés par le serveur
 * (s'il sait le faire), titres proches de toute la bibliothèque d'après l'analyse des tags, quelques titres du même
 * artiste, et des albums au hasard s'il en manque. Puis une suite variée : voir trackFeatures.variedFollowers.
 * (Avant : presque tous les candidats venaient de 3 albums du même artiste, et le classement les préférait.)
 */
async function autoplayVaried(q) {
  const t = target(q.profile); const ops = OPS[t.server];
  const seed = ids([q.seed])[0] || null;
  if (!seed) return autoplay(q);
  const queue = String(q.exclude || '').split(',').map((x) => x.trim()).filter(Boolean).slice(0, 2000); // dans l'ordre de la file
  const exclude = new Set([...queue, seed]);
  const want = Math.min(20, Math.max(1, Number(q.count) || 10));
  const cands = new Map();
  const add = (list, how, bonus = 0) => { for (const tr of list) if (tr && tr.id && !exclude.has(tr.id) && !cands.has(tr.id)) cands.set(tr.id, { ...tr, auto: how, bonus }); };
  const seedTrack = { id: seed, albumId: String(q.seedAlbum || ''), artist: String(q.seedArtist || '') };
  await trackFeatures.featuresOf([seedTrack], featureHelpers(t, q.profile), 2000).catch(() => {}); // tags du titre en cours, s'ils n'étaient pas encore lus
  const recent = new Set(listens.recentIds(String(q.profile || ''), 3)); // écoutés ces 3 derniers jours : seulement à défaut
  const sameArtist = async () => {
    const { artistId, artistName } = await TRACK_INFO[t.server](seed);
    if (artistNames.isVarious(artistName)) return seedTrack.artist && !artistNames.isVarious(seedTrack.artist) ? shuffled((await artistTracksAnywhere(seedTrack.artist, q.profile)).filter((x) => artistNames.credited(x.artist, seedTrack.artist))).slice(0, 8) : []; // compilation : ses titres à lui, pas ceux de toutes les compilations
    if (!artistId) return [];
    const albums = shuffled((await ops.artist(artistId)).albums || []).slice(0, 4);
    return (await Promise.all(albums.map((al) => ops.album(al.id).then((r) => shuffled(r.tracks).slice(0, 2)).catch(() => [])))).flat();
  };
  const inLibrary = async () => {
    const only = await sectionIds(t);
    const near = trackFeatures.nearInLibrary(t.server, seed, { exclude, avoid: recent, count: only || t.server === 'plex' ? 100 : 60 });
    return tracksByIds(t, only ? near.filter((id) => only.has(id)) : near, t.server === 'plex' ? sectionOf(t) : null);
  };
  const [similar, near, own] = await Promise.all([SIMILAR[t.server](seed).catch(() => []), inLibrary().catch(() => []), sameArtist().catch(() => [])]);
  add(similar, 'similaire', 0.1); add(near, 'proche'); add(own, 'même artiste');
  if (cands.size < want * 3) {
    const albumsRnd = ((await ops.albums(sectionOf(t), 'random', 0, 16, '').catch(() => ({ items: [] }))).items || []);
    add((await Promise.all(albumsRnd.map((al) => ops.album(al.id).then((r) => shuffled(r.tracks).slice(0, 2)).catch(() => [])))).flat(), 'au hasard');
  }
  const list = [...cands.values()];
  const feats = await trackFeatures.featuresOf([seedTrack, ...list], featureHelpers(t, q.profile), 3000).catch(() => new Map());
  // Artistes des derniers titres de la file, puis du titre en cours : à ne pas reprendre tout de suite
  const known = new Map(trackFeatures.entries(t.server).map(([id, v]) => [id, v.ar]));
  const before = [...queue.filter((id) => id !== seed).slice(-10).map((id) => known.get(id)), seedTrack.artist || known.get(seed)].map((a) => trackFeatures.mainArtist(a || ''));
  const main = (tr) => trackFeatures.mainArtist(tr.albumArtist || '') || trackFeatures.mainArtist(tr.artist);
  const order = trackFeatures.variedFollowers(seed, list.map((x) => ({ id: x.id, artist: main(x), albumId: x.albumId, bonus: x.bonus - (recent.has(x.id) ? 0.15 : 0) })), feats, want, before);
  return { server: t.server, tracks: order.map((id) => { const { bonus, ...tr } = cands.get(id); return tr; }) };
}

/** Titres qui suivent `seed`, sans limite par artiste ni par album : sert aux « Recommandés », qui ont leurs propres règles. */
async function autoplay(q) {
  const t = target(q.profile); const ops = OPS[t.server];
  const seed = ids([q.seed])[0] || null;
  const exclude = new Set(String(q.exclude || '').split(',').map((x) => x.trim()).filter(Boolean).slice(0, 2000));
  const want = Math.min(20, Math.max(1, Number(q.count) || 10));
  const finalWant = want; const poolWant = Math.min(40, want * 3); // on rassemble 3 fois plus de candidats, puis on garde les plus proches
  const out = []; const seen = new Set();
  const take = (list, max, how) => {
    for (const tr of list) {
      if (out.length >= poolWant || max <= 0) break;
      if (!tr || !tr.id || exclude.has(tr.id) || seen.has(tr.id)) continue;
      seen.add(tr.id); out.push({ ...tr, auto: how }); max--;
    }
  };
  if (seed) {
    take(shuffled(await SIMILAR[t.server](seed).catch(() => [])), poolWant, 'similaire');
    if (out.length < poolWant) {
      try {
        const { artistId, artistName } = await TRACK_INFO[t.server](seed);
        if (artistId && !artistNames.isVarious(artistName)) {
          const albumsOf = shuffled((await ops.artist(artistId)).albums || []).slice(0, 3);
          const lists = await Promise.all(albumsOf.map((al) => ops.album(al.id).then((r) => r.tracks).catch(() => [])));
          take(shuffled(lists.flat()), Math.ceil(poolWant / 3), 'même artiste');
        }
      } catch (e) { /* artiste introuvable : on passe au hasard */ }
    }
  }
  if (out.length < poolWant) {
    const albumsRnd = ((await ops.albums(sectionOf(t), 'random', 0, 12, '').catch(() => ({ items: [] }))).items || []);
    const lists = await Promise.all(albumsRnd.map((al) => ops.album(al.id).then((r) => shuffled(r.tracks).slice(0, 3)).catch(() => [])));
    take(lists.flat(), poolWant - out.length, 'au hasard');
  }
  // Parmi les candidats : les plus proches du morceau en cours (genre, BPM, année, tonalité), enchaînés de proche en proche
  if (seed && out.length > finalWant) {
    try {
      const feats = await trackFeatures.featuresOf([{ id: seed, albumId: String(q.seedAlbum || ''), artist: String(q.seedArtist || '') }, ...out], featureHelpers(t, q.profile), 3000);
      const order = trackFeatures.bestFollowers(seed, out.map((x) => x.id), feats, finalWant);
      const byId = new Map(out.map((x) => [x.id, x]));
      return { server: t.server, tracks: order.map((id) => byId.get(id)) };
    } catch (e) { /* tags illisibles : ordre d'origine */ }
  }
  return { server: t.server, tracks: out.slice(0, finalWant) };
}

// --- Supprimer des fichiers (un titre ou un album entier) depuis le lecteur -------------------------------------------
// Le serveur donne le chemin de chaque fichier tel qu'IL le voit (ex. /data/music/Artiste/Album/01.flac) ; MusicAmp le voit
// ailleurs (ex. /NAS/Musique/…). On retrouve le fichier par la fin de son chemin dans le dossier du profil, puis la
// suppression passe par la poubelle de la page Téléchargements (libraryTrash) : seulement des fichiers audio de la
// bibliothèque, entrée Beets retirée, dossier vidé supprimé, rescan du serveur.
const FILES = {
  async plex(kind, id) {
    const r = await P.plex('get', kind === 'album' ? `/library/metadata/${id}/children` : `/library/metadata/${id}`);
    return (r.Metadata || []).filter((m) => kind === 'album' || m.type === 'track' || m.Media)
      .map((m) => ({ id: String(m.ratingKey), title: m.title || '', files: (m.Media || []).flatMap((x) => (x.Part || []).map((pt) => pt.file)).filter(Boolean) }));
  },
  async jellyfin(kind, id, J = jellyfin._ops) {
    const userId = await J.playlistUserId();
    const params = kind === 'album' ? { userId, ParentId: id, IncludeItemTypes: 'Audio', Recursive: true, Fields: 'Path,MediaSources' } : { userId, Ids: id, Fields: 'Path,MediaSources' };
    const r = await J.jf('get', '/Items', { params });
    return (r.Items || []).map((m) => ({ id: J.normId(m.Id), title: m.Name || '', files: [m.Path || ((m.MediaSources || [])[0] || {}).Path].filter(Boolean) }));
  },
  emby(kind, id) { return this.jellyfin(kind, id, emby._ops); },
  async navidrome(kind, id) {
    if (kind === 'album') return (((await N.sub('getAlbum', { id })).album || {}).song || []).map((x) => ({ id: String(x.id), title: x.title || '', files: [x.path].filter(Boolean) }));
    const x = (await N.sub('getSong', { id })).song;
    return x ? [{ id: String(x.id), title: x.title || '', files: [x.path].filter(Boolean) }] : [];
  }
};
/**
 * Demander au serveur multimédia de relire les tags d'un morceau ou d'un album modifié. Un simple scan ne suffit pas
 * toujours : Plex, notamment, garde les informations qu'il connaît d'un fichier déjà vu. Morceau : on actualise aussi
 * son album. Navidrome relit de lui-même un fichier modifié au scan.
 */
const REFRESH = {
  async plex(kind, id) {
    const ids = [id];
    if (kind === 'track') {
      const m = ((await P.plex('get', `/library/metadata/${id}`).catch(() => ({}))).Metadata || [])[0];
      if (m && m.parentRatingKey) ids.push(String(m.parentRatingKey));
    }
    for (const x of ids) await P.plex('put', `/library/metadata/${x}/refresh`, { force: 1 }).catch(() => {});
  },
  async jellyfin(kind, id, J = jellyfin._ops) {
    const userId = await J.playlistUserId();
    const ids = [id];
    if (kind === 'track') { const m = await J.jf('get', `/Users/${userId}/Items/${id}`).catch(() => ({})); if (m && m.AlbumId) ids.push(J.normId(m.AlbumId)); }
    const params = { Recursive: true, MetadataRefreshMode: 'FullRefresh', ImageRefreshMode: 'Default', ReplaceAllMetadata: false, ReplaceAllImages: false };
    for (const x of ids) await J.jf('post', `/Items/${x}/Refresh`, { params }).catch(() => {});
  },
  emby(kind, id) { return this.jellyfin(kind, id, emby._ops); },
  async navidrome() { /* le scan suffit */ }
};

/** Fichier du serveur → fichier vu par MusicAmp, dans le dossier de musique du profil (ou null). */
function localFile(serverPath, musicDir) {
  const raw = String(serverPath || '');
  const inside = (f) => { const rel = path.relative(path.resolve(musicDir), path.resolve(f)); return rel && !rel.startsWith('..') && !path.isAbsolute(rel); };
  if (path.isAbsolute(raw) && inside(raw) && fs.existsSync(raw)) return path.resolve(raw); // même chemin des deux côtés
  const segs = raw.replace(/\\/g, '/').split('/').filter(Boolean);
  const min = segs.length === 2 ? 2 : 3; // au moins Artiste/Album/fichier : jamais un fichier pris au hasard
  for (let k = Math.min(segs.length, 8); k >= min; k--) {
    const c = path.join(musicDir, ...segs.slice(-k));
    if (inside(c) && fs.existsSync(c)) return c;
  }
  return null;
}
/**
 * Dossiers d'un album vu dans le lecteur, tels que MusicAmp les voit (pour y mettre une pochette) : [{ dir, count }], le
 * dossier qui a le plus de morceaux en premier ; `files` : ses fichiers, dans tous ses dossiers. Erreur claire si aucun fichier n'est retrouvé dans le dossier de musique.
 */
async function albumDirs({ id, profile }) {
  const t = target(profile);
  const prof = (profile && libraryProfiles.byId(String(profile))) || libraryProfiles.current();
  const items = await FILES[t.server]('album', String(id || ''));
  if (!items.length) throw new HttpError(404, i18n.t('server.unknown_album'));
  const counts = new Map(); const lost = []; const files = new Set();
  for (const it of items) {
    const found = it.files.map((f) => localFile(f, prof.musicDir)).filter(Boolean);
    if (!found.length) { lost.push(it.title); continue; }
    for (const f of found) files.add(path.resolve(f));
    for (const f of found) counts.set(path.dirname(f), (counts.get(path.dirname(f)) || 0) + 1);
  }
  if (!counts.size) throw new HttpError(409, `${i18n.t('server.file_not_found_in_musicamp_s', prof.musicDir, lost.slice(0, 5).join(', '), lost.length > 5 ? '…' : '')}`);
  return { profile: prof.id, files: [...files], dirs: [...counts].sort((a, b) => b[1] - a[1]).map(([dir, count]) => ({ dir, count })) };
}

/**
 * Modifier les informations d'un morceau ou d'un album (lecteur, menu « … » › Informations › Modifier) : fichiers retrouvés
 * comme pour la suppression, modifiés par Beets (src/tagEditor.js), puis scan du serveur multimédia.
 */
async function editTags({ kind, id, changes, profile }) {
  const what = kind === 'album' ? 'album' : 'track';
  const t = target(profile);
  const prof = (profile && libraryProfiles.byId(String(profile))) || libraryProfiles.current();
  const items = await FILES[t.server](what, String(ids([id])[0] || ''));
  if (!items.length) throw new HttpError(404, what === 'album' ? i18n.t('server.unknown_album') : i18n.t('common.unknown_title'));
  const files = []; const lost = [];
  for (const it of items) {
    const found = it.files.map((f) => localFile(f, prof.musicDir)).filter(Boolean);
    if (found.length) files.push(...found); else lost.push(it.title);
  }
  if (lost.length) throw new HttpError(409, `${i18n.t('server.file_not_found_in_musicamp_s', prof.musicDir, lost.slice(0, 5).join(', '), lost.length > 5 ? '…' : '')}`);
  const r = await require('./tagEditor').edit({ kind: what, files: [...new Set(files)], changes, profile: prof });
  scanAfterEdit(prof, r.moved || []);
  // Relecture des tags : tout de suite (le fichier est déjà réécrit), puis une fois le scan passé (fichier déplacé,
  // serveur occupé). Ce qui a été déplacé change d'identifiant : le scan s'en charge, l'échec ici est sans effet.
  const refresh = () => REFRESH[t.server](what, String(ids([id])[0])).catch(() => {});
  refresh();
  setTimeout(() => { refresh(); libraryChanged(); }, 30000).unref();
  libraryChanged();
  const { paths = [], moved, ...answer } = r; const edited = items.map((x) => x.id);
  playlistManager.forgetTracks(t.server, edited).catch(() => {});
  if (paths[0]) followEdit(t, prof, paths, what, changes || {}, edited);
  return answer;
}

/**
 * Le serveur multimédia montre-t-il les nouvelles informations ? Vérifié 15 s, 45 s et 2 min après la modification, sur les fichiers
 * modifiés. Plex garde souvent l'ancien artiste d'un fichier déjà connu, même relu : il est alors corrigé directement chez lui (APPLY).
 * Encore faux au dernier passage : dit dans les journaux (le fichier, lui, est bon). Une nouvelle modification remplace le suivi en cours.
 */
const SHOWN = (kind, x) => [['albumArtist', x.albumArtist], ['album', x.album], ...(kind === 'track' ? [['title', x.title], ['artist', x.artist]] : [])];
const wrongFields = (kind, x, changes) => SHOWN(kind, x).filter(([key, shown]) => { const want = String(changes[key] || '').trim(); return want && want.normalize('NFC') !== String(shown || '').trim().normalize('NFC'); }).map(([key, shown]) => ({ key, shown: shown || '-', want: String(changes[key]).trim() }));
/**
 * Plex (documentation « Edit… all » : /library/sections/{id}/all, type 9 = albums, 10 = morceaux) : `artist.title.value` rattache un album à
 * un artiste (créé s'il n'existe pas) ; pour un seul morceau d'un album, avec `album.title.value`. Titres et artiste du morceau :
 * verrouillés, sinon la prochaine actualisation remettrait l'ancien.
 */
const APPLY = {
  async plex(sec, kind, x, wrong) {
    const put = (type, id, params) => P.plex('put', `/library/sections/${sec}/all`, { type, id, ...params });
    const val = (key) => (wrong.find((w) => w.key === key) || {}).want;
    const artist = val('albumArtist'); const album = val('album');
    if ((artist || album) && x.albumId) {
      const whole = kind === 'album' || ((await P.plex('get', `/library/metadata/${x.albumId}/children`)).Metadata || []).length === 1;
      if (!whole) await put(10, x.id, { 'artist.title.value': artist || x.albumArtist, 'album.title.value': album || x.album });
      else {
        if (album) await put(9, x.albumId, { 'artist.id.value': x.artistId, 'title.value': album, 'title.locked': 1 });
        if (artist) await put(9, x.albumId, { 'artist.title.value': artist });
      }
    }
    if (val('title')) await put(10, x.id, { 'title.value': val('title'), 'title.locked': 1 });
    if (val('artist')) await put(10, x.id, { 'originalTitle.value': val('artist'), 'originalTitle.locked': 1 });
  }
};
/** Scan après une modification. Fichiers renommés par Beets : le serveur peut leur donner un nouveau numéro, leurs playlists sont notées avant (playlistFollow). */
function scanAfterEdit(prof, moved) {
  const follow = require('./playlistFollow');
  const noted = moved.length ? follow.snapshot(moved.map((m) => m.from), { profileId: prof.id }).then((m) => follow.remember(moved.filter((x) => m.has(x.from)).map((x) => ({ ...x, memberships: m.get(x.from) })))).catch(() => {}) : Promise.resolve();
  noted.then(() => require('./postProcess').triggerLibraryScan(prof)).catch(() => {});
}
/** Listes gardées en mémoire (accueil, titres populaires d'un artiste) : tout objet qu'elles contiennent est passé à `fn`. */
function eachCopy(fn) {
  const seen = new Set();
  const walk = (v) => { if (!v || typeof v !== 'object' || seen.has(v)) return; seen.add(v); fn(v); for (const x of Array.isArray(v) ? v : Object.values(v)) walk(x); };
  for (const c of topCache.values()) walk(c.data);
  for (const c of extrasCache.values()) walk(c.value);
}
/** Morceaux relus chez le serveur après une modification : mêmes titre, artiste et album dans ces listes. */
function refreshCopies(tracks) {
  const byId = new Map(tracks.map((x) => [x.id, x])); const byAlbum = new Map(tracks.map((x) => [x.albumId, x]));
  const put = (o, from) => { for (const [k, v] of Object.entries(from)) if (k in o && v) o[k] = v; };
  eachCopy((o) => {
    if (Array.isArray(o)) return;
    const x = 'duration' in o && byId.get(String(o.id)); if (x) { put(o, { title: x.title, artist: x.artist, albumArtist: x.albumArtist, artistId: x.artistId, album: x.album, albumId: x.albumId }); return; }
    const a = byAlbum.get(String(o.albumId || '')); if (a) { put(o, { album: a.album, albumArtist: a.albumArtist }); return; }
    const al = 'count' in o && !('duration' in o) && byAlbum.get(String(o.id)); if (al) put(o, { title: al.album, artist: al.albumArtist, artistId: al.artistId });
  });
}
/** Morceaux ou albums supprimés : retirés de ces listes. */
function dropCopies(list) {
  const gone = new Set(list.map(String));
  eachCopy((o) => {
    if (Array.isArray(o)) { for (let i = o.length - 1; i >= 0; i--) if (o[i] && typeof o[i] === 'object' && gone.has(String(o[i].id))) o.splice(i, 1); } else if (o.lib && gone.has(String(o.lib.id))) o.lib = null;
  });
}
const EDIT_CHECKS = (process.env.EDIT_CHECKS_MS || '15000,45000,120000').split(',').map(Number);
const editRuns = new Map(); // fichier → numéro du dernier suivi
function followEdit(t, prof, paths, kind, changes, edited = []) {
  const key = `${kind}|${paths[0]}`; const run = (editRuns.get(key) || 0) + 1; editRuns.set(key, run); if (editRuns.size > 200) editRuns.delete(editRuns.keys().next().value);
  const label = t.label || t.server; const field = (k) => i18n.t(`player.tag_${k}`);
  const check = async (last) => {
    if (editRuns.get(key) !== run) return true;
    const seen = new Set(); let ok = true; const read = [];
    for (const file of paths) {
      const x = await trackOfFile(file, prof.id);
      if (!x) { ok = false; if (last) log(i18n.t('log.tags_edit_x_does_not_see_x', label, file)); if (kind === 'album') break; continue; }
      read.push([x, file]);
      if (kind === 'album' && seen.has(x.albumId)) continue; // un fichier par album du serveur suffit
      seen.add(x.albumId);
      const wrong = wrongFields(kind, x, changes); if (!wrong.length) continue;
      ok = false;
      if (last) { for (const w of wrong) log(i18n.t('log.tags_edit_x_still_shows_x_instead_of_x', label, w.shown, w.want, file, field(w.key))); continue; }
      if (!APPLY[t.server]) continue;
      try {
        await APPLY[t.server](sectionOf(t), kind, x, wrong);
        log(i18n.t('log.tags_edit_fixed_in_x_x', label, wrong.map((w) => `${field(w.key)} : ${w.shown} → ${w.want}`).join(' · ')));
        libraryChanged();
      } catch (err) { log(i18n.t('log.tags_edit_x_refused_x', label, err.message)); }
    }
    // Ce que MusicAmp garde de ces morceaux : playlists relues, listes de l'accueil et analyse remises d'accord
    playlistManager.forgetTracks(t.server, [...edited, ...read.map(([x]) => x.id)]).catch(() => {});
    if (ok || last) {
      refreshCopies(read.map(([x]) => x)); statsArtistCache.clear();
      if (['artist', 'albumArtist', 'genre', 'year'].some((k) => k in changes)) for (const [x, file] of read) trackFeatures.edited(t.server, x.id, { artist: x.artist, file: 'genre' in changes || 'year' in changes ? file : null });
    }
    return ok;
  };
  let settled = false;
  EDIT_CHECKS.forEach((ms, i) => { const h = setTimeout(async () => { if (!settled) settled = await check(i === EDIT_CHECKS.length - 1).catch(() => false); }, ms); if (h.unref) h.unref(); });
}

// --- Renommer un artiste ---------------------------------------------------------------------------------------------
/** Ses morceaux, avec l'artiste affiché de chacun : pour choisir ceux où le nom change aussi (un duo garde le sien). */
async function artistTracks(id, profileId) {
  const { artist: a, albums: list } = await artistPage(id, profileId); const out = [];
  for (let i = 0; i < list.length; i += 5) {
    for (const r of await Promise.all(list.slice(i, i + 5).map((al) => album(al.id, profileId)))) for (const x of r.tracks) out.push({ id: x.id, title: x.title, artist: x.artist, album: x.album || r.album.title, albumId: r.album.id });
  }
  return { artist: a, tracks: out };
}
let renaming = null; // { id, name, to, status: 'running' | 'done' | 'error', message }
/** Lancé en arrière-plan (plusieurs dizaines d'albums : une minute ou plus) ; suivi par renameStatus. */
async function renameArtist({ id, name, tracks: chosen, profile }) {
  const to = String(name || '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 200);
  if (!to) throw new HttpError(400, i18n.t('player.tag_required_x', i18n.t('player.tag_artist')));
  if (renaming && renaming.status === 'running') throw new HttpError(409, i18n.t('player.rename_artist_busy'));
  const t = target(profile); const prof = (profile && libraryProfiles.byId(String(profile))) || libraryProfiles.current();
  const job = renaming = { id: String(id), name: '', to, status: 'running', message: '', count: 0 };
  const work = async () => {
    const { artist: a, tracks: list } = await artistTracks(id, profile); job.name = a.name; job.count = list.length;
    if (!list.length) throw new HttpError(404, i18n.t('player.nothing_to_play_here'));
    if (a.name === to) throw new HttpError(400, i18n.t('player.tag_nothing_to_change'));
    const same = (x) => fold(x.artist) === fold(a.name); const picked = Array.isArray(chosen) ? new Set(chosen.map(String)) : null;
    const wants = new Map(list.map((x) => [String(x.id), !same(x) ? null : !picked || picked.has(String(x.id)) ? to : x.artist])); // null : autre artiste affiché, pas touché
    const files = []; const fileOf = new Map(); const lost = [];
    for (const albumId of new Set(list.map((x) => x.albumId))) for (const it of await FILES[t.server]('album', albumId)) {
      const f = it.files.map((y) => localFile(y, prof.musicDir)).filter(Boolean);
      if (f.length) { files.push(...f); fileOf.set(String(it.id), f[0]); } else lost.push(it.title);
    }
    if (lost.length) throw new HttpError(409, i18n.t('server.file_not_found_in_musicamp_s', prof.musicDir, lost.slice(0, 5).join(', '), lost.length > 5 ? '…' : ''));
    const own = new Set([...fileOf].filter(([tid]) => wants.get(tid) === to).map(([, f]) => f));
    const r = await require('./tagEditor').renameArtist({ files: [...new Set(files)], own, name: to, profile: prof });
    log(i18n.t('log.tags_artist_renamed_x_x_x', a.name, to, r.changed));
    // Plex : sa fiche porte maintenant ce nom (réunie avec celle qui l'avait déjà), avant qu'il ne relise les fichiers
    if (t.server === 'plex') await P.plex('put', `/library/sections/${sectionOf(t)}/all`, { type: 8, id: String(a.id), 'title.value': to, 'title.locked': 1 }).catch((err) => log(i18n.t('log.tags_edit_x_refused_x', t.label || t.server, err.message)));
    scanAfterEdit(prof, [...r.paths].filter(([from, to]) => from !== to).map(([from, to]) => ({ from, to })));
    const refresh = async () => { for (const al of new Set(list.map((x) => x.albumId))) await REFRESH[t.server]('album', al).catch(() => {}); libraryChanged(); };
    if (t.server !== 'plex') { refresh(); setTimeout(refresh, 30000).unref(); }
    libraryChanged();
    const now = (f) => r.paths.get(f); const edited = list.map((x) => x.id);
    playlistManager.forgetTracks(t.server, edited).catch(() => {});
    followEdit(t, prof, [...new Set(r.paths.values())], 'album', { albumArtist: to }, edited);
    // Artiste de chaque morceau : le nouveau nom, ou celui du duo gardé (Plex ne montre plus que l'artiste de l'album si le sien n'est pas noté)
    for (const want of new Set([...wants.values()].filter(Boolean))) {
      const l = [...fileOf].filter(([tid, f]) => wants.get(tid) === want && now(f)).map(([, f]) => now(f)).slice(0, 200);
      if (l.length) followEdit(t, prof, l, 'track', { artist: want });
    }
    if (r.skipped.length) job.message = i18n.t('player.rename_artist_x_skipped', r.skipped.length);
  };
  work().then(() => { job.status = 'done'; }, (err) => { job.status = 'error'; job.message = err.message; log(i18n.t('log.tags_artist_rename_failed_x', err.message)); });
  return { started: true };
}
const renameStatus = () => (renaming ? { ...renaming } : { status: 'none' });

/**
 * « Ce n'est pas le bon morceau » (menu « … » d'un morceau) : voir wrongTrack.js. Le titre, l'artiste et l'album sont ceux
 * affichés par le lecteur (ceux qu'il faut redemander) ; le fichier est retrouvé par le serveur multimédia.
 */
async function wrongTrack({ id, profile, title, artist, album, year }) {
  const t = target(profile);
  const prof = (profile && libraryProfiles.byId(String(profile))) || libraryProfiles.current();
  const items = await FILES[t.server]('track', String(ids([id])[0] || ''));
  if (!items.length) throw new HttpError(404, i18n.t('common.unknown_title'));
  const file = items[0].files.map((f) => localFile(f, prof.musicDir)).find(Boolean) || null;
  const s = (v, n = 300) => String(v ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, n);
  const r = await require('./wrongTrack').report({ file, title: s(title) || items[0].title, artist: s(artist, 200), album: s(album), year: Number(year) || null, profileId: prof.id });
  filterCache.clear(); indexCache.clear(); libraryChanged(); dropCopies([id]); playlistManager.forgetTracks(t.server, [id]).catch(() => {});
  return r;
}

/**
 * « Sortir de la compilation » : ce qui sera fait d'un morceau rangé dans une compilation, sans rien changer.
 *  - « album »  : un album de son artiste, dans la bibliothèque, a ce morceau dans sa liste officielle et il y manque ;
 *  - « exists » : un album de son artiste l'a déjà (la copie de la compilation n'y ajouterait qu'un doublon) ;
 *  - « single » : sinon, un single à son nom.
 */
async function compilationPlan({ id, profile }) {
  const comp = require('./outOfCompilation'); const AM = require('./albumMissing');
  const t = target(profile); const ops = OPS[t.server]; const sec = sectionOf(t);
  const prof = (profile && libraryProfiles.byId(String(profile))) || libraryProfiles.current();
  const item = (await FILES[t.server]('track', String(ids([id])[0] || '')))[0];
  if (!item) throw new HttpError(404, i18n.t('common.unknown_title'));
  const file = item.files.map((f) => localFile(f, prof.musicDir)).find(Boolean);
  if (!file) throw new HttpError(409, i18n.t('server.file_not_found_in_musicamp_s', prof.musicDir, item.title, ''));
  const tags = comp.readFile(file);
  if (!tags || !tags.title || !tags.artist) throw new HttpError(409, i18n.t('player.comp_out_no_tags'));
  if (!tags.compilation && !comp.isVarious(tags.albumArtist)) throw new HttpError(409, i18n.t('player.comp_out_not_comp'));
  let artist = comp.mainName(tags.artist);
  const found = ((await ops.artists(sec, 'name', 0, 50, artist).catch(() => ({ items: [] }))).items || []).filter((a) => fold(a.name) === fold(artist));
  if (found.length) artist = found[0].name; // écrit comme dans la bibliothèque
  const albumsOf = [];
  for (const a of found) for (const al of (await ops.artist(a.id).catch(() => ({ albums: [] }))).albums || []) if (!comp.isVarious(al.artist) && fold(al.title) !== fold(tags.album)) albumsOf.push(al);
  albumsOf.sort((a, b) => (a.year || 9999) - (b.year || 9999)); // l'album d'origine avant un best of
  const want = { title: tags.title, duration: tags.duration };
  const result = { file, title: tags.title, artist, from: tags.album };
  let join = null;
  for (let i = 0; i < Math.min(albumsOf.length, 60); i += 4) {
    const part = await Promise.all(albumsOf.slice(i, i + 4).map(async (al) => {
      try {
        const r = await ops.album(al.id);
        if (AM.findSame(want, r.tracks)) return { al, own: true };
        const m = await AM.merge({ artist, title: al.title }, r.tracks);
        const hit = m.missing ? AM.findSame(want, m.tracks.filter((x) => x.missing).map((x) => ({ ...x, id: `p${x.pos}` }))) : null;
        return hit ? { al, tracks: r.tracks, pos: hit.pos } : null;
      } catch (e) { return null; } // album illisible, ou catalogue injoignable : un single
    }));
    const own = part.find((x) => x && x.own); if (own) return { ...result, kind: 'exists', album: own.al.title, albumId: own.al.id };
    if (!join) join = part.find((x) => x && x.pos) || null;
  }
  const oneDisc = join && new Set(join.tracks.map((x) => x.disc || 1)).size === 1; // plusieurs disques : la position officielle ne dit pas lequel
  if (oneDisc) {
    const dirs = await albumDirs({ id: join.al.id, profile }).catch(() => null);
    if (dirs) return { ...result, kind: 'album', album: join.al.title, albumId: join.al.id, albumArtist: join.al.artist || artist, year: join.al.year || null, track: join.pos, dir: dirs.dirs[0].dir, artFrom: dirs.files.find((f) => path.dirname(f) === dirs.dirs[0].dir) || null };
  }
  return { ...result, kind: 'single', album: tags.title, albumArtist: artist, track: 1 };
}
const compilationPreview = async (q) => { const { kind, title, artist, album, albumId, from, track } = await compilationPlan(q); return { kind, title, artist, album, albumId, from, track }; };
/** Le fait. `single` : en faire un single même si un album de l'artiste pourrait le recevoir. */
async function outOfCompilation({ id, profile, single }) {
  const plan = await compilationPlan({ id, profile });
  if (plan.kind === 'exists') throw new HttpError(409, i18n.t('player.comp_out_exists_x', plan.album));
  const prof = (profile && libraryProfiles.byId(String(profile))) || libraryProfiles.current();
  const to = plan.kind === 'album' && single ? { kind: 'single', title: plan.title, album: plan.title, albumArtist: plan.artist, track: 1 } : plan;
  await require('./outOfCompilation').moveOut({ file: plan.file, to, profile: prof });
  filterCache.clear(); indexCache.clear(); libraryChanged(); dropCopies([id]); playlistManager.forgetTracks(target(profile).server, [id]).catch(() => {});
  return { kind: to.kind, album: to.album };
}

/**
 * Morceau qui n'existe plus sous son numéro (fichier déplacé : informations modifiées, rangement Beets, « pas le bon
 * morceau ») : le serveur multimédia lui en donne un nouveau au scan suivant. Le lecteur le retrouve ici par son titre,
 * son artiste et son album, pour continuer la file au lieu de s'arrêter. null si rien ne correspond sûrement.
 */
async function relocate({ title, artist, album, albumArtist, profile }) {
  const t = target(profile);
  const tt = fold(title); if (!tt) return { track: null };
  const r = await OPS[t.server].tracks(sectionOf(t), 'title', 0, 50, String(title).slice(0, 100)).catch(() => ({ items: [] }));
  const fits = (a, b) => { const x = fold(a); const y = fold(b); return !x || !y || x.includes(y) || y.includes(x); };
  const same = (r.items || []).filter((x) => fold(x.title) === tt && (fits(x.artist, artist) || fits(x.albumArtist, albumArtist || artist)));
  const best = same.find((x) => fold(x.album) === fold(album)) || (same.length === 1 ? same[0] : null);
  return { track: best ? { ...best, profile: profile || undefined } : null };
}

/** Artistes de la bibliothèque dont le nom contient ces lettres (saisie d'un artiste : suggestions). */
async function artistSuggest(q, profileId) {
  const t = target(profileId);
  const f = filterOf(q);
  if (f.length < 1) return { items: [] };
  const r = await OPS[t.server].artists(sectionOf(t), 'name', 0, 30, f);
  const folded = fold(f); const words = folded.split(/\s+/).filter(Boolean); const seen = new Set();
  // Dédoublonnage sur le nom exact : « Orelsan » et « OrelSan » restent tous deux proposés, pour choisir la bonne graphie
  let list = (r.items || []).filter((a) => { return a.name && !seen.has(a.name) && seen.add(a.name); });
  // Le serveur multimédia rend parfois des artistes dont le nom ne contient pas ce qu'on a tapé (titre de tri,
  // correspondance approchée) : on les écarte, sauf s'il ne reste rien d'autre
  const named = list.filter((a) => { const k = fold(a.name); return words.every((w) => k.includes(w)); });
  if (named.length) list = named;
  // Ordre : nom identique (à la casse et aux accents près) d'abord, puis ceux qui commencent par la saisie, puis le reste
  const rank = (a) => { const k = fold(a.name); return k === folded ? 0 : k.startsWith(folded) ? 1 : 2; };
  const items = list.sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name, 'fr', { sensitivity: 'base' }))
    .slice(0, 8).map((a) => ({ id: a.id, name: a.name }));
  return { items };
}

async function deleteFiles({ kind, ids: list, profile }) {
  const what = kind === 'album' ? 'album' : 'track';
  const t = target(profile);
  const prof = (profile && libraryProfiles.byId(String(profile))) || libraryProfiles.current();
  const wanted = ids(Array.isArray(list) ? list : [list]).slice(0, 50);
  if (!wanted.length) throw new HttpError(400, what === 'album' ? i18n.t('server.unknown_album') : i18n.t('common.unknown_title'));
  const items = (await Promise.all(wanted.map((id) => FILES[t.server](what, id)))).flat();
  if (!items.length) throw new HttpError(404, i18n.t('server.nothing_to_delete_not_found_on'));
  const files = []; const lost = [];
  for (const it of items) {
    const found = it.files.map((f) => localFile(f, prof.musicDir)).filter(Boolean);
    if (found.length) files.push(...found); else lost.push(it.title);
  }
  // Tout ou rien : on ne supprime pas la moitié d'un album parce qu'un chemin n'a pas été reconnu
  if (lost.length) throw new HttpError(409, `${i18n.t('server.file_not_found_in_musicamp_s', prof.musicDir, lost.slice(0, 5).join(', '), lost.length > 5 ? '…' : '')}`);
  const r = await libraryTrash.deleteLibraryFiles([...new Set(files)]);
  filterCache.clear(); indexCache.clear();
  const gone = [...items.map((x) => x.id), ...(what === 'album' ? wanted : [])];
  if (r.deleted) { dropCopies(gone); playlistManager.forgetTracks(t.server, gone).catch(() => {}); }
  // Plex garde un temps les titres supprimés « indisponibles » (albums, playlists, titres aimés) : on vide sa corbeille
  // après le scan déclenché par la suppression
  if (t.server === 'plex' && r.deleted) {
    for (const wait of [60000, 180000]) setTimeout(() => P.plex('put', `/library/sections/${sectionOf(t)}/emptyTrash`).then(() => playlistManager.forgetTracks('plex', gone)).catch(() => {}), wait).unref();
  }
  return { ids: items.map((x) => x.id), deleted: r.deleted, missing: r.missing, refused: r.refused, folders: r.foldersRemoved.length };
}

// --- Accueil : rangées « Recommandés pour toi », « Il y a un an tu écoutais… », « Nouveautés de tes artistes » -------
// Elles partent du journal des écoutes du lecteur (src/listens.js). Chacune est demandée à part par l'accueil, après
// l'affichage du reste : une rangée lente (catalogue) ne retarde pas la page. Vides, elles ne s'affichent pas.
const extrasCache = new Map(); // `${kind}|${profil}` -> { at, value }
async function cached(key, ttl, fn) {
  const c = extrasCache.get(key);
  if (c && Date.now() - c.at < ttl) return c.value;
  const value = await fn();
  extrasCache.set(key, { at: Date.now(), value });
  return value;
}
const albumKey = (x) => String(x || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[’'`]/g, '').split(/\s*(?:[([:]|\s[-–—]\s)/)[0].replace(/[^a-z0-9]+/g, '');

/**
 * « Recommandés pour toi ». Deux calculs (réglage du lecteur, « Recommandations ») :
 *  - « varied » (par défaut depuis la 2.1) : voir recommendedVaried ;
 *  - « classic » : le calcul d'avant, inchangé (titres proches des 4 plus écoutés, mis bout à bout), gardé pour comparer.
 * `fresh` : sans le cache de 30 min (relevé de la page Diagnostic).
 */
async function recommended(profileId, all = false, mode = 'varied', { fresh = false } = {}) {
  if (mode !== 'classic') return fresh ? recommendedVaried(profileId, all) : cached(`reco-v|${profileId || ''}|${all ? 'all' : ''}`, 30 * 60 * 1000, () => recommendedVaried(profileId, all));
  return fresh ? recommendedClassic(profileId, all) : cached(`reco|${profileId || ''}|${all ? 'all' : ''}`, 30 * 60 * 1000, () => recommendedClassic(profileId, all));
}

/**
 * Recommandations variées (lot 8 de la 2.1). Avant, quelques albums occupaient souvent la moitié de la liste : les titres
 * les plus écoutés viennent souvent du même album, la proximité sonore de Plex renvoie volontiers le même album, et les
 * titres proches de chaque point de départ étaient mis bout à bout, sans plafond. Désormais :
 *  1. points de départ pris dans des albums différents (et, si possible, des artistes différents) ;
 *  2. au plus 2 titres par album et 3 par artiste ;
 *  3. un titre de chaque point de départ à tour de rôle (tourniquet), au lieu de bout à bout ;
 *  4. un quart de découvertes : des artistes jamais écoutés, mêlés aux autres (un sur quatre).
 * Titres écoutés depuis 14 jours (dans ce profil) toujours écartés. Rien d'autre n'est stocké.
 */
const RECO_RULES = { perAlbum: 2, perArtist: 3, discovery: 0.25 };
async function recommendedVaried(profileId, all = false) {
  const nSeeds = all ? 12 : 5; const per = all ? 15 : 12; const max = all ? 60 : 20;
  const fav = listens.favourites({ profile: profileId || '', tracks: 60 });
  if (!fav.tracks.length) return { tracks: [], mode: 'varied' };
  const artistOf = (x) => String(x.albumArtist || x.artist || '').toLowerCase();
  const albumOf = (x) => String(x.albumId || `${albumKey(x.album)}|${artistOf(x)}`);
  // 1. Points de départ variés
  const seeds = []; const usedAlb = new Set(); const usedArt = new Set();
  for (const pass of [0, 1, 2]) {
    for (const t of fav.tracks) {
      if (seeds.length >= nSeeds) break;
      if (seeds.includes(t)) continue;
      if (pass < 2 && usedAlb.has(albumOf(t))) continue;
      if (pass < 1 && usedArt.has(artistOf(t))) continue;
      seeds.push(t); usedAlb.add(albumOf(t)); usedArt.add(artistOf(t));
    }
  }
  const recent = new Set(listens.recentIds(profileId || '', 14));
  const known = listens.knownArtists(profileId || '');
  const lists = [];
  for (const seed of seeds) {
    const r = await autoplay({ profile: profileId, seed: seed.id, count: per, exclude: [...recent].join(',') }).catch(() => ({ tracks: [] }));
    lists.push((r.tracks || []).slice());
  }
  return { tracks: arrangeReco(lists, { recent, known, max }), mode: 'varied' };
}

/**
 * Règles 2 à 4 des recommandations variées, sans rien demander au serveur (testable seule) : `lists` = titres proches
 * de chaque point de départ, dans l'ordre de préférence ; `recent` = titres à écarter ; `known` = artistes déjà écoutés.
 */
function arrangeReco(lists, { recent = new Set(), known = new Set(), max = 20 } = {}) {
  lists = lists.map((l) => l.slice());
  const artistOf = (x) => String(x.albumArtist || x.artist || '').toLowerCase();
  const albumOf = (x) => String(x.albumId || `${albumKey(x.album)}|${artistOf(x)}`);
  const seen = new Set(recent); const nAlb = new Map(); const nArt = new Map();
  let capAlb = RECO_RULES.perAlbum; let capArt = RECO_RULES.perArtist;
  const fits = (tr) => tr && tr.id && !seen.has(tr.id) && (nAlb.get(albumOf(tr)) || 0) < capAlb && (nArt.get(artistOf(tr)) || 0) < capArt;
  const take = (tr) => { seen.add(tr.id); nAlb.set(albumOf(tr), (nAlb.get(albumOf(tr)) || 0) + 1); nArt.set(artistOf(tr), (nArt.get(artistOf(tr)) || 0) + 1); return tr; };
  const roundRobin = (want, accept) => {
    const got = []; let moved = true;
    while (got.length < want && moved) {
      moved = false;
      for (const l of lists) {
        if (got.length >= want) break;
        const i = l.findIndex((tr) => fits(tr) && accept(tr));
        if (i >= 0) { got.push(take(l.splice(i, 1)[0])); moved = true; }
      }
    }
    return got;
  };
  const discoveries = roundRobin(Math.round(max * RECO_RULES.discovery), (tr) => !known.has(artistOf(tr)) && !known.has(String(tr.artist || '').toLowerCase()));
  const familiar = roundRobin(max - discoveries.length, () => true);
  // Pas assez de titres sous les plafonds (peu de titres proches proposés) : un passage un peu plus souple pour compléter
  if (familiar.length + discoveries.length < max) { capAlb = RECO_RULES.perAlbum + 1; capArt = RECO_RULES.perArtist + 1; familiar.push(...roundRobin(max - discoveries.length - familiar.length, () => true)); }
  // Une découverte tous les 4 titres
  const out = [];
  while (out.length < max && (familiar.length || discoveries.length)) {
    if (discoveries.length && (out.length % 4 === 3 || !familiar.length)) out.push(discoveries.shift()); else out.push(familiar.shift());
  }
  return out;
}

/** Le calcul d'avant la 2.1, inchangé : titres proches des plus écoutés (90 jours), mis bout à bout. */
async function recommendedClassic(profileId, all = false) {
  // Accueil : 20 titres (4 favoris de départ) ; « Tout afficher » : jusqu'à 60 (12 favoris)
  const seeds = all ? 12 : 4; const per = all ? 10 : 8; const max = all ? 60 : 20;
  return (async () => {
    const fav = listens.favourites({ profile: profileId || '' });
    if (!fav.tracks.length) return { tracks: [] };
    const recentIds = listens._all().filter((e) => e.at > Date.now() - 14 * 24 * 3600 * 1000).map((e) => e.id);
    const out = []; const seen = new Set(recentIds);
    for (const seed of fav.tracks.slice(0, seeds)) {
      const r = await autoplay({ profile: profileId, seed: seed.id, count: per, exclude: [...seen].join(',') }).catch(() => ({ tracks: [] }));
      for (const tr of r.tracks || []) { if (!seen.has(tr.id) && out.length < max) { seen.add(tr.id); out.push(tr); } }
    }
    return { tracks: out, mode: 'classic' };
  })();
}

/**
 * Relevé pour la page Diagnostic : deux tirages frais de chaque calcul, et pour chacun le nombre d'albums et d'artistes
 * différents, la part du premier album et la part de titres déjà écoutés. Coûteux (plusieurs dizaines de demandes au
 * serveur de musique) : seulement sur demande.
 */
async function recommendedMeasure(profileId) {
  const heard = new Set(listens._all().filter((e) => !profileId || !e.profile || e.profile === profileId).map((e) => e.id));
  const artistOf = (x) => String(x.albumArtist || x.artist || '').toLowerCase();
  const albumOf = (x) => String(x.albumId || `${albumKey(x.album)}|${artistOf(x)}`);
  const stats = (tracks) => {
    const alb = new Map(); tracks.forEach((t) => alb.set(albumOf(t), (alb.get(albumOf(t)) || 0) + 1));
    return { count: tracks.length, albums: alb.size, artists: new Set(tracks.map(artistOf)).size, topAlbum: tracks.length ? Math.max(...alb.values()) : 0, heard: tracks.filter((t) => heard.has(t.id)).length };
  };
  const out = {};
  for (const mode of ['classic', 'varied']) {
    out[mode] = [];
    for (let i = 0; i < 2; i++) out[mode].push(stats((await recommended(profileId, false, mode, { fresh: true })).tracks || []));
  }
  return out;
}

// --- « Recommandés pour toi » : ce qu'on n'a pas (src/discovery.js), et l'historique de Plex (src/plexHistory.js) -------
const pidOf = (profileId) => ((profileId && libraryProfiles.byId(String(profileId))) || libraryProfiles.current() || {}).id || '';
/** Titres aimés (Plex : la playlist ; Jellyfin / Emby : favoris ; Navidrome : étoiles), au plus 3 000. */
async function likedTracks(t, profileId) {
  if (t.server === 'plex') { const { pid } = await Liked.plexList(profileId); return pid ? (await playlistManager.contents('plex', pid, (await playlistManager.titles(profileId)).find((p) => p.id === pid))).map((e) => ({ title: e.title, artist: e.artist })) : []; }
  if (isMB(t.server)) { const J = mbOps(t.server); return ((await J.jf('get', '/Items', { params: { userId: await J.playlistUserId(), Filters: 'IsFavorite', IncludeItemTypes: 'Audio', Recursive: true, Limit: 3000 } })).Items || []).map(MB[t.server].track); }
  return (((await N.sub('getStarred2', {})).starred2 || {}).song || []).slice(0, 3000).map(ndTrack);
}
/** Noms de tous les artistes de la bibliothèque (artistes d'albums, et artistes des morceaux quand l'index local est là). */
async function ownedArtists(t) {
  const names = new Set(); const add = (n) => { if (n) { names.add(fold(n)); names.add(trackFeatures.mainArtist(n)); } };
  const d = await indexOf(t);
  if (d) { d.artists.forEach((a) => add(a.name)); d.tracks.forEach((x) => { add(x.artist); add(x.albumArtist); }); return names; }
  for (let start = 0; start < 50000; start += 500) { const r = await OPS[t.server].artists(sectionOf(t), 'name', start, 500, ''); r.items.forEach((a) => add(a.name)); if (r.items.length < 500) break; }
  return names;
}
const discoveryInput = (profileId) => () => serverGate.background(async () => {
  const t = target(profileId); const pid = pidOf(profileId);
  const liked = await likedTracks(t, profileId).catch(() => []); const names = await ownedArtists(t);
  const recent = listens.recentTaste(pid);
  const songs = [...shuffled(recent.tracks.slice(0, 40)).slice(0, 10).map((x) => ({ ...x, recent: true })), ...shuffled(liked.slice()).slice(0, 4)].filter((x) => x.title && x.artist);
  // Styles : ceux des titres écoutés depuis un an (analyse des tags), les récents comptant double
  let styles = []; try { styles = stylesOf([...listens.recentIds(pid, 365), ...listens.recentIds(pid, 60)], profileId, { count: 12, repeat: true }).styles; } catch (e) { /* tags pas encore analysés */ }
  // Nouveautés de ses artistes, et ses genres (nommés) pour les sorties du moment
  let news = { own: [], genres: [] }; try { news = freshReleases(profileId, pid, true); const names = await catalog.getGenres().catch(() => ({})); news.genres = news.genres.map((g) => ({ id: g.id, recent: g.recent, name: names[g.id] || '' })); } catch (e) { /* pas encore de vérification des sorties */ }
  return { ...news, recent, styles, listened: listens.artistWeights(pid).slice(0, 200), liked, songs, owned: (n) => names.has(fold(n)) || names.has(trackFeatures.mainArtist(n)) };
});
/** Sorties récentes (4 mois) qu'on n'a pas, des artistes de la bibliothèque : ceux qu'on écoute en ce moment d'abord (70 % au moins), puis les autres. */
/** all : aussi les artistes de la bibliothèque jamais écoutés ici, sorties de la durée choisie dans les réglages (pour src/discovery.js) ; genres : les genres Deezer de ce qu'on écoute. */
function freshReleases(profileId, pid, all4 = false) {
  const t = target(profileId); const weight = new Map(listens.artistWeights(pid).map((a) => [fold(a.name), a.weight]));
  const now = new Map(listens.recentTaste(pid).artists.map((a) => [fold(a.name), a.weight]));
  const since = all4 ? 0 : Date.now() - 120 * 24 * 3600 * 1000;
  const all = newReleasesStore.list(`${pid || 'actif'}|${t.server}|${sectionOf(t)}`).albums.filter((a) => !a.libId && Date.parse(a.date) >= since && (a.sources || []).includes('deezer'))
    .map(({ usualStyles, ...a }) => ({ ...a, heard: weight.get(fold(a.artist)) || 0, recent: now.has(fold(a.artist)), w: now.get(fold(a.artist)) || 0 })).filter((a) => a.heard > 0 || all4)
    .sort((a, b) => b.w - a.w || b.heard - a.heard || (a.date < b.date ? 1 : -1));
  if (all4) {
    const count = new Map(); // un artiste compte une fois par genre, selon ses écoutes : d'abord celles des 30 derniers jours
    for (const recent of [true, false]) {
      if (count.size) break; const seen = new Set();
      for (const a of all) { const k = `${fold(a.artist)}|${a.genreId}`; const w = recent ? a.w : a.heard; if (!a.genreId || !w || seen.has(k)) continue; seen.add(k); const c = count.get(a.genreId) || { id: Number(a.genreId), w: 0, recent }; c.w += Math.log2(1 + w); count.set(a.genreId, c); }
    }
    const { isRecent } = require('./discovery');
    return { own: all.filter((a) => isRecent(a.date) && Date.parse(a.date) <= Date.now()).slice(0, 60).map((a) => ({ id: String(a.catalogId), artist: a.artist, kind: 'own', recent: a.recent, genreId: Number(a.genreId) || 0 })), genres: [...count.values()].sort((a, b) => b.w - a.w).slice(0, 4) };
  }
  return require('./discovery').balance(all).slice(0, 24).map(({ heard, w, ...a }) => a);
}
async function discovery(profileId, { refresh = false } = {}) {
  const pid = pidOf(profileId); const r = require('./discovery').get(pid, discoveryInput(profileId), { refresh });
  r.tracks = r.tracks.map((x) => ({ ...x })); r.albums = r.albums.map((x) => ({ ...x })); // copies : la liste gardée n'est pas modifiée
  r.albums = require('./discovery').balance(r.albums);
  r.tracks = require('./discovery').balance(r.tracks); // après les retraits : toujours 70 % au moins d'après les écoutes récentes
  let releases = []; try { releases = r.prefs.fresh === 0 ? [] : freshReleases(profileId, pid).map((a) => ({ ...a, isNew: require('./discovery').isRecent(a.date) })).filter((a) => (a.isNew || r.prefs.fresh !== 100) && !r.albums.some((x) => x.id === String(a.catalogId)) && !r.tracks.some((x) => x.albumId === String(a.catalogId))); } catch (e) { /* pas encore de vérification des sorties */ }
  const no = new Set((r.hidden || []).map(fold)); releases = releases.filter((a) => !no.has(fold(a.artist)) && !r.dropped('album', a.catalogId)); // « Ne plus proposer cet artiste », « Enlever cette recommandation »
  // Style affiché sur chaque proposition : celui de Beatport s'il est connu (plus précis), sinon celui de Deezer
  const named = await catalog.getGenres().catch(() => ({}));
  const styled = (x) => ({ ...x, style: x.subGenre || x.genre || named[x.genreId] || '' });
  // Téléchargés depuis que la liste est faite (d'ici ou d'ailleurs) : ils y restent, en couleurs et marqués, jusqu'à la prochaine liste
  const items = [...r.tracks.map((x) => ({ kind: 'track', artist: x.artist, title: x.title, album: x.album })), ...[...r.albums, ...releases].map((x) => ({ kind: 'album', type: x.type, artist: x.artist, title: x.title }))];
  const got = await require('./playerDownloads').states(items, profileId).catch(() => []);
  [...r.tracks, ...r.albums, ...releases].forEach((x, i) => { x.got = got[i] || null; });
  const { dropped, ...rest } = r;
  return { ...rest, tracks: r.tracks.map(styled), albums: r.albums.map(styled), recentShare: require('./discovery').share([...r.tracks, ...r.albums]), releases: releases.map(styled) };
}
/**
 * « Dernières sorties » (/player/releases, rangée de l'accueil) : tout ce qui sort, dans un genre, dans tous (0), ou dans ceux qu'on écoute
 * (« mine » : les quatre premiers, mêlés). Avec l'état de chacune (déjà dans la bibliothèque, en cours…). La liste vient de src/latestReleases.js ;
 * busy.percent : la première recherche d'un genre est en cours, la page relit la liste.
 */
async function latestReleases(profileId, { genre, index, limit } = {}) {
  const from = Math.min(2000, Math.max(0, Math.floor(Number(index)) || 0)); const names = await catalog.getGenres().catch(() => ({}));
  let mine = []; try { mine = freshReleases(profileId, pidOf(profileId), true).genres.map((x) => x.id); } catch (e) { /* pas encore de vérification des sorties */ }
  const own = genre === 'mine' && mine.length > 0; const g = own ? 'mine' : Math.max(0, Math.floor(Number(genre)) || 0);
  const { items: all, busy } = require('./latestReleases').get(own ? mine : [g]); const size = Number(limit) > 0 ? Math.min(100, Number(limit)) : 60;
  const items = all.slice(from, from + size).map((x) => ({ ...x, style: names[x.genreId] || '' }));
  const rank = (id) => { const k = mine.indexOf(Number(id)); return k < 0 ? 99 : k; };
  const genres = Object.entries(names).map(([id, name]) => ({ id: Number(id), name, mine: rank(id) < 99 })).sort((a, b) => rank(a.id) - rank(b.id) || a.name.localeCompare(b.name));
  const got = await require('./playerDownloads').states(items.map((x) => ({ kind: 'album', artist: x.artist, title: x.title })), profileId).catch(() => []);
  return { genre: g, genres, busy, next: from + size < all.length ? from + size : null, items: items.map((x, i) => ({ ...x, got: got[i] || null })) };
}
/** « Voir plus » : lance la recherche ; la page relit la liste jusqu'à ce qu'elle soit finie (more.busy). */
const discoveryMore = ({ profile }) => { const pid = pidOf(profile); require('./discovery').more(pid, discoveryInput(profile)); return {}; };
const discoveryDrop = ({ profile, kind, id }) => require('./discovery').drop(pidOf(profile), kind, id);
const discoveryHide = ({ profile, artist, on }) => require('./discovery').hide(pidOf(profile), artist, on !== false);

const historyOps = (profileId) => { const t = target(profileId); const sec = sectionOf(t); return {
  history: async (from, start, size) => { const r = await P.plex('get', '/status/sessions/history/all', { ...(from ? { 'viewedAt>': from } : {}), accountID: 1, librarySectionID: sec, sort: 'viewedAt:asc', 'X-Plex-Container-Start': start, 'X-Plex-Container-Size': size }); return { items: r.Metadata || [], total: Number(r.totalSize) || 0 }; },
  tracks: (list) => tracksByIds(t, list, sec)
}; };
function plexHistory({ profile, action }) {
  const H = require('./plexHistory'); const pid = pidOf(profile); const t = target(profile);
  if (t.server !== 'plex') return { available: false };
  const answer = (s) => ({ available: true, ...s });
  if (action === 'import') { serverGate.background(() => H.sync(pid, historyOps(profile))).then((s) => { extrasCache.clear(); if (s && s.added) require('./discovery').stale(pid); }).catch(() => {}); return answer({ ...H.status(pid), running: true }); }
  if (action === 'off') return answer(H.setOn(pid, false));
  if (action === 'on') return answer(H.setOn(pid, true));
  if (action === 'forget') { const r = H.forget(pid); extrasCache.clear(); return answer(r); }
  return answer(H.status(pid));
}
/** Chaque nuit : l'historique de Plex vers 2 h, puis les recommandations vers 6 h (seulement pour qui s'en sert). */
function startNightlyListening() {
  setInterval(async () => {
    const hour = new Date().getHours(); if (hour !== 2 && hour !== 6) return;
    for (const p of libraryProfiles.list()) {
      try {
        if (hour === 2) { if (target(p.id).server === 'plex' && require('./plexHistory').status(p.id).on) await serverGate.background(() => require('./plexHistory').sync(p.id, historyOps(p.id))); }
        else if (require('./discovery').used().includes(p.id)) await require('./discovery').build(p.id, discoveryInput(p.id));
      } catch (e) { /* profil sans serveur relié */ }
    }
  }, 60 * 60 * 1000).unref();
}

/** « Il y a un an tu écoutais… » : le journal des écoutes ; avec Plex, son historique tant que le journal n'a pas un an. */
async function yearAgo(profileId) {
  return cached(`year|${profileId || ''}`, 60 * 60 * 1000, async () => {
    const mine = listens.yearAgo({ profile: profileId || '' });
    if (mine.length) return { tracks: mine };
    const t = target(profileId);
    if (t.server !== 'plex') return { tracks: [] };
    const center = Math.floor(Date.now() / 1000) - 365 * 24 * 3600; const span = 15 * 24 * 3600;
    const r = await P.plex('get', '/status/sessions/history/all', { 'viewedAt>': center - span, 'viewedAt<': center + span, librarySectionID: sectionOf(t), sort: 'viewedAt:desc', 'X-Plex-Container-Size': 500 }).catch(() => ({}));
    const count = new Map();
    for (const m of r.Metadata || []) {
      if (m.type !== 'track' || !m.ratingKey) continue;
      const c = count.get(String(m.ratingKey)) || { t: { id: String(m.ratingKey), title: m.title || '', artist: m.originalTitle || m.grandparentTitle || '', albumArtist: m.grandparentTitle || '', album: m.parentTitle || '', albumId: String(m.parentRatingKey || ''), art: String(m.parentRatingKey || m.ratingKey), duration: Math.round((Number(m.duration) || 0) / 1000) }, n: 0 };
      c.n++; count.set(String(m.ratingKey), c);
    }
    return { tracks: [...count.values()].sort((a, b) => b.n - a.n).slice(0, 20).map((c) => c.t) };
  });
}

/**
 * « Nouveautés de tes artistes » : les sorties récentes de TOUS les artistes de la bibliothèque, vérifiés en arrière-plan
 * (src/newReleases.js). Accueil : les 20 plus récentes. Page « Tout afficher » (full) : jusqu'à 2 ans, avec les styles
 * et l'avancée de la vérification (la page se complète pendant qu'elle tourne).
 */
async function newReleases(profileId, { full = false, slow = false } = {}) {
  const t = target(profileId); const ops = OPS[t.server]; const sec = sectionOf(t);
  const pid = profileId || ((libraryProfiles.current() || {}).id) || 'actif'; // même clé avec ou sans profil précisé
  const key = `${pid}|${t.server}|${sec}`;
  newReleasesStore.ensureScan(key, {
    async listArtists() {
      const out = [];
      for (let start = 0; start < 20000; start += 500) {
        const r = await ops.artists(sec, 'name', start, 500, '');
        out.push(...r.items);
        if (r.items.length < 500) break;
      }
      return out;
    },
    artistAlbums: async (id) => (await ops.artist(id)).albums || []
  }, { getArtistReleases: catalog.getArtistReleases, beatport: require('./beatport').apiReady() ? require('./beatport') : null }, log, { slow });
  const r = newReleasesStore.list(key);
  if (!full) return { albums: r.albums.slice(0, 20).map(({ usualStyles, ...a }) => a), scanning: r.scanning };
  const all = await catalog.getGenres().catch(() => ({}));
  // Styles : ceux de Deezer sont larges (Electro, Dance, Rap…), ceux de Beatport précis (Techno (Peak Time), Melodic House…).
  // Chaque sortie a ses styles (styles) : son genre Deezer, son genre Beatport (« bp:… ») et la famille large de ce dernier,
  // pour qu'un filtre « Electro » montre aussi les sorties Beatport. genres : id -> nom, pour les deux listes.
  const genres = {};
  const family = (name) => (/hip.?hop|trap|rap|grime|drill/i.test(name) ? 116 : /pop|dance|disco/i.test(name) && !/house|techno/i.test(name) ? 113 : /r&b|soul|funk/i.test(name) ? 165 : 106);
  r.albums = r.albums.map((a) => {
    const styles = [];
    if (a.genreId && all[a.genreId]) { styles.push(String(a.genreId)); genres[a.genreId] = all[a.genreId]; }
    if (a.genre) {
      styles.push(`bp:${a.genre}`); genres[`bp:${a.genre}`] = a.genre;
      // Sous-genre Beatport (comme le mode électro) : « bpsub:genre|sous-genre »
      if (a.subGenre) { const k = `bpsub:${a.genre}|${a.subGenre}`; styles.push(k); genres[k] = a.subGenre; }
      const fam = family(a.genre);
      if (all[fam] && !styles.includes(String(fam))) { styles.push(String(fam)); genres[fam] = all[fam]; }
    }
    // Sortie sans style précis (seulement sur Deezer) d'un artiste présent sur Beatport : elle prend TOUS ses styles
    // habituels (house ET techno s'il sort les deux), et remonte donc dans chacun. Seulement si Deezer la classe en
    // musique électronique / dance, ou ne la classe pas (un album pop ou rap du même artiste n'en hérite pas).
    if (!a.genre && a.usualStyles && (!a.genreId || [106, 113].includes(Number(a.genreId)))) {
      for (const u of a.usualStyles) {
        const add = (k, name) => { if (!styles.includes(k)) styles.push(k); genres[k] = name; };
        add(`bp:${u.genre}`, u.genre);
        if (u.subGenre) add(`bpsub:${u.genre}|${u.subGenre}`, u.subGenre);
        const fam = family(u.genre);
        if (all[fam]) add(String(fam), all[fam]);
      }
      const { usualStyles, ...rest } = a;
      return { ...rest, styles, usualGenres: [...new Set(usualStyles.map((u) => u.genre))] };
    }
    const { usualStyles, ...rest } = a;
    return { ...rest, styles }; // copies : le journal gardé n'est pas modifié
  });
  return { ...r, genres, beatport: require('./beatport').apiReady() };
}

/**
 * Vérification automatique des nouveautés, sans attendre une visite : chaque nuit vers 4 h (heure du serveur), et
 * 10 minutes après le démarrage, pour chaque profil de bibliothèque relié à un serveur. Seuls les artistes vus il y a
 * plus de 24 h sont revérifiés, lentement (un artiste toutes les 2,5 s) ; elle accélère si quelqu'un ouvre la page.
 */
/**
 * Analyse de fond pour le mélange : lit peu à peu les tags (genre, BPM, tonalité, année) de toute la bibliothèque, un
 * album toutes les 0,4 s, pour qu'ils soient déjà connus au moment de mélanger (sinon, sur une grande liste, une bonne
 * partie des titres serait placée sans rien savoir d'eux, et créerait des enchaînements qui détonnent).
 * 5 minutes après le démarrage, puis chaque nuit à 3 h ; un album analysé n'est relu qu'au bout de 30 jours.
 */
let indexing = false; let indexLast = null; // { at, albums } : dernier passage terminé
const indexFeatures = () => serverGate.background(readFeatures); // de fond : après les demandes de la personne
async function readFeatures() {
  if (indexing) return; indexing = true;
  let done = 0; const t0 = Date.now();
  try {
    for (const p of libraryProfiles.list()) {
      let t; try { t = target(p.id); } catch (e) { continue; }
      const ops = OPS[t.server]; const helpers = featureHelpers(t, p.id);
      for (let start = 0; start < 50000; start += 100) {
        let page; try { page = await ops.albums(sectionOf(t), 'recent', start, 100, ''); } catch (e) { break; }
        const items = ((page && page.items) || []).filter((al) => !trackFeatures.albumDone(t.server, al.id));
        // Genres, styles et ambiances de ces albums : 50 par requête (Plex)
        const metas = new Map();
        if (helpers.albumMetaMany) for (let j = 0; j < items.length; j += 50) { try { for (const [k, v] of await helpers.albumMetaMany(items.slice(j, j + 50).map((al) => al.id))) metas.set(k, v); } catch (e) { /* une autre fois */ } }
        for (const al of items) {
          try {
            const files = await helpers.filesOfAlbum(al.id);
            await trackFeatures.featuresOf(files.map((x) => ({ id: String(x.id), albumId: String(al.id), artist: al.artist || '' })), helpers, 20000);
            trackFeatures.enrichAlbum(t.server, files.map((x) => String(x.id)), metas.get(String(al.id))); // morceaux déjà lus avant
            trackFeatures.markAlbum(t.server, al.id); done++;
          } catch (e) { /* album illisible : une autre fois */ }
          await new Promise((r) => setTimeout(r, 400));
        }
        if (((page && page.items) || []).length < 100) break;
      }
    }
  } finally {
    indexing = false; indexLast = { at: Date.now(), albums: done };
    // Puis le pays des artistes (MusicBrainz, 1 par seconde), pour la playlist sur mesure
    try {
      const names = new Set();
      for (const p of libraryProfiles.list()) { let t; try { t = target(p.id); } catch (e) { continue; } for (const [, v] of trackFeatures.entries(t.server)) if (v.ar) names.add(v.ar); }
      artistCountry.fill([...names]).catch(() => {});
    } catch (e) { /* rien */ }
    if (done) log(`${i18n.t('log.analysis_for_shuffle_x_albums_read', done, Math.round((Date.now() - t0) / 60000))}`);
  }
}

/**
 * Pays des artistes : d'abord ceux que donne le serveur (Plex : balise « Country » des artistes, toute la
 * bibliothèque en quelques requêtes), puis MusicBrainz pour les autres, les artistes les plus présents d'abord.
 */
async function syncCountries() {
  for (const p of libraryProfiles.list()) {
    let t; try { t = target(p.id); } catch (e) { continue; }
    const names = [];
    if (t.server === 'plex') {
      let fromPlex = 0;
      for (let start = 0; start < 100000; start += 500) {
        let c; try { c = await P.plex('get', `/library/sections/${sectionOf(t)}/all`, { type: 8, 'X-Plex-Container-Start': start, 'X-Plex-Container-Size': 500 }); } catch (e) { break; }
        const items = c.Metadata || [];
        const pairs = [];
        for (const m of items) { if (m.title) names.push(m.title); const cc = (m.Country || [])[0]; if (cc && cc.tag) pairs.push([m.title, cc.tag]); }
        fromPlex += artistCountry.setMany(pairs, 'plex');
        if (items.length < 500) break;
      }
      if (fromPlex) log(`${i18n.t('log.artists_countries_x_given_by_plex', fromPlex)}`);
    }
    // MusicBrainz pour le reste : les artistes qui ont le plus de titres d'abord
    const count = new Map();
    for (const [, v] of trackFeatures.entries(t.server)) if (v.ar) { const k = v.ar.split(/\s+(?:feat\.?|ft\.?|featuring|&|\+|x)\s+|,\s*/i)[0].trim(); count.set(k, (count.get(k) || 0) + 1); }
    for (const n of names) if (!count.has(n)) count.set(n, 0);
    artistCountry.enqueue([...count.entries()].sort((a, b) => b[1] - a[1]).map(([n]) => n));
    // Artistes dont aucun morceau n'a de genre (ni tags, ni Plex) : leurs genres chez MusicBrainz, dans la même recherche
    const withG = new Map();
    for (const [, v] of trackFeatures.entries(t.server)) if (v.ar) { const k = artistCountry.mainName(v.ar); withG.set(k, (withG.get(k) || false) || Boolean(v.g && v.g.length)); }
    const noGenre = [...withG.entries()].filter(([, has]) => !has).map(([k]) => k);
    if (noGenre.length) artistCountry.enqueueGenres(noGenre);
  }
}

function startNewReleasesSchedule() {
  setTimeout(() => syncCountries().catch(() => {}), 60 * 1000).unref();
  setInterval(() => { if (new Date().getHours() === 5) syncCountries().catch(() => {}); }, 60 * 60 * 1000).unref();
  setTimeout(() => indexFeatures().catch(() => {}), 5 * 60 * 1000).unref();
  setInterval(() => { if (new Date().getHours() === 3) indexFeatures().catch(() => {}); }, 60 * 60 * 1000).unref();
  const run = () => {
    for (const p of libraryProfiles.list()) {
      newReleases(p.id, { slow: true }).catch(() => { /* profil sans serveur relié : rien à vérifier */ }); // sans presse
    }
  };
  setTimeout(run, 10 * 60 * 1000).unref();
  setInterval(() => { if (new Date().getHours() === 4) run(); }, 60 * 60 * 1000).unref();
}

/**
 * Titres populaires d'un artiste de la bibliothèque, comme la page artiste du site : les 10 titres les plus écoutés
 * sur Deezer (avec leur extrait), chacun relié au morceau de la bibliothèque s'il y est (lib), sinon à télécharger.
 * Morceaux de la bibliothèque : ceux de ses albums (30 au plus). Gardé 30 minutes.
 */
const topCache = new Map();
async function artistTop(id, profileId, fresh, byName = '') {
  const key = `${profileId || ''}|${byName ? `nom:${artistNames.fold(byName)}` : id}`;
  const hit = topCache.get(key);
  if (hit && !fresh && Date.now() - hit.at < 30 * 60 * 1000) {
    // Titres manquants gardés en cache : relus (un téléchargement a pu arriver depuis), sans relire tous les albums
    const want = (hit.data.tracks || []).filter((t) => !t.lib);
    if (want.length && hit.data.artistName && Date.now() - (hit.checked || hit.at) > 60000) {
      hit.checked = Date.now();
      const anywhere = await artistTracksAnywhere(hit.data.artistName, profileId).catch(() => []);
      const AM = require('./albumMissing');
      const shown = new Set(hit.data.tracks.map((t) => t.lib && t.lib.id).filter(Boolean));
      for (const t of want) { const lib = AM.findSame({ title: t.title, duration: t.duration }, anywhere); if (lib && shown.has(lib.id)) t.again = true; else { t.lib = lib || null; if (lib) shown.add(lib.id); } }
      hit.data.tracks = hit.data.tracks.filter((t) => !t.again);
    }
    return hit.data;
  }
  const d = byName ? { artist: { name: String(byName).slice(0, 200) }, albums: [] } : await artist(id, profileId); // byName : artiste sans fiche (compilations)
  if (artistNames.isVarious(d.artist.name)) return { tracks: [] };
  const prof = await catalog.getArtistProfileByName(d.artist.name).catch(() => null);
  const top = ((prof && prof.topTracks) || []).slice(0, 25);
  let data = { tracks: [] };
  if (top.length) {
    const lib = [];
    const albumsOf = (d.albums || []).slice(0, 30);
    for (let i = 0; i < albumsOf.length; i += 4) {
      await Promise.all(albumsOf.slice(i, i + 4).map((al) => album(al.id, profileId).then((r) => lib.push(...(r.tracks || []).map((t) => ({ ...t, album: t.album || al.title, albumId: t.albumId || al.id, art: t.art || al.art })))).catch(() => {})));
    }
    // Même titre : sans « feat. », sans ponctuation ; puis sans ce qui est entre parenthèses (« Remastered »…)
    const norm = (x) => String(x || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[([]\s*(feat|ft|featuring)\b[^)\]]*[)\]]/g, ' ').replace(/['’`]/g, '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
    const loose = (x) => norm(String(x || '').replace(/\s*[([][^)\]]*[)\]]/g, ' ').replace(/\s+-\s+.*$/, ''));
    const find = (t) => lib.find((x) => norm(x.title) === norm(t.title)) || lib.find((x) => loose(x.title) && loose(x.title) === loose(t.title));
    // Pas dans ses albums : peut-être rangé ailleurs (single, compilation, « feat. »), voir artistTracksAnywhere
    const AM = require('./albumMissing');
    let anywhere = null;
    const findAnywhere = async (t) => {
      anywhere = anywhere || await artistTracksAnywhere(d.artist.name, profileId);
      return AM.findSame({ title: t.title, duration: t.duration }, anywhere);
    };
    const tracks = [];
    const shown = new Set(); // Deezer classe parfois deux versions d'un titre (album, « radio edit ») : un seul fichier ici, une seule ligne
    for (const t of top) {
      if (tracks.length >= 10) break;
      const lib = find(t) || await findAnywhere(t);
      if (lib && shown.has(lib.id)) continue;
      if (lib) shown.add(lib.id);
      tracks.push({ title: t.title, featuring: t.featuring || '', duration: t.duration || 0, preview: t.preview || '', album: t.albumTitle || '', cover: t.cover || '', lib: lib || null });
    }
    data = { artist: (prof.artist && prof.artist.name) || d.artist.name, artistName: d.artist.name, tracks };
  }
  topCache.set(key, { at: Date.now(), data });
  if (topCache.size > 200) topCache.delete(topCache.keys().next().value);
  return data;
}

/**
 * La bibliothèque vient de changer (scan demandé après un import, voir src/postProcess.js) : les listes gardées en mémoire
 * sont oubliées pendant les minutes qui suivent, le temps que le serveur multimédia indexe les nouveaux fichiers. Les pages
 * du lecteur qui guettent un téléchargement voient ainsi l'album ou le titre arriver.
 */
let changeTimers = [];
function libraryChanged() {
  const forget = () => { filterCache.clear(); indexCache.clear(); anywhereCache.clear(); };
  forget(); libraryIndex.changed();
  changeTimers.forEach(clearTimeout);
  changeTimers = [20000, 60000, 150000, 300000].map((ms) => { const h = setTimeout(forget, ms); if (h.unref) h.unref(); return h; });
}

/** Index à jour de cette bibliothèque pour la page « Téléchargements » (src/playerDownloads.js), ou null (jamais plus de 1,5 s). */
const downloadsIndex = (profileId) => Promise.race([(async () => indexOf(target(profileId)))().catch(() => null), new Promise((r) => { const h = setTimeout(() => r(null), 1500); if (h.unref) h.unref(); })]);

/** Morceau de la bibliothèque dont voici le fichier (chemin vu par MusicAmp), ou null si le serveur ne le connaît pas. */
const BY_FILE = {
  async plex(file, sec) {
    const id = await plexPlaylists.findByFile(file, sec, new Map());
    const m = id && ((await P.plex('get', `/library/metadata/${id}`)).Metadata || [])[0];
    return m ? plexTrack(m) : null;
  },
  async jellyfin(file, sec, server = 'jellyfin') {
    const J = mbOps(server); const userId = await J.playlistUserId();
    const id = await (server === 'emby' ? emby : jellyfin).findByFile(file, sec, userId, new Map());
    const m = id && ((await J.jf('get', '/Items', { params: { userId, Ids: id } })).Items || [])[0];
    return m ? MB[server].track(m) : null;
  },
  emby(file, sec) { return this.jellyfin(file, sec, 'emby'); },
  async navidrome(file, sec) {
    const id = await require('./navidrome').findByFile(file, sec, new Map());
    const x = id && (await N.sub('getSong', { id })).song;
    return x ? ndTrack(x) : null;
  }
};
async function trackOfFile(file, profileId) {
  const t = target(profileId);
  return BY_FILE[t.server](file, sectionOf(t));
}
/** Fichier (vu par MusicAmp) d'un morceau de la bibliothèque, ou null. */
async function fileOfTrack(id, profileId) {
  const t = target(profileId); const prof = (profileId && libraryProfiles.byId(String(profileId))) || libraryProfiles.current();
  const items = await FILES[t.server]('track', String(ids([id])[0] || ''));
  return (items[0] ? items[0].files : []).map((f) => localFile(f, prof.musicDir)).find(Boolean) || null;
}

module.exports = { albumsIndex, artistsIndex, artistByName, artistElsewhere, discovery, discoveryHide, discoveryDrop, discoveryMore, latestReleases, plexHistory, startNightlyListening, compilationPreview, outOfCompilation, artistTracks, renameArtist, renameStatus, trackOfFile, fileOfTrack, downloadsIndex, startPlaylistWarmup, autoplayVaried, libraryChanged, editTags, wrongTrack, relocate, artistSuggest, _arrangeReco: arrangeReco, recommendedMeasure, trackDetails, pruneFeatures, startFeaturesCleanup, _keepPerGroup: keepPerGroup, albumDirs, autoMixCriteria, promptScore, _guessUnknown: guessUnknown, promptSuggest, promptParse, promptGenerate, stylesOf, recap, mixes, mix, featuresStatus, statsArtists, smartShuffle, artistTop, startNewReleasesSchedule, recommended, yearAgo, newReleases, deleteFiles, trackInfo, like, likedLookup, autoplay, home, albums, artists, tracks, tracksIndex, artist, album, albumMissing, playlist, played, coverStats, preloadCovers };
