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
const navidrome = require('./navidrome');
const playlistManager = require('./playlistManager');
const libraryTrash = require('./libraryTrash');
const libraryProfiles = require('./libraryProfiles');
const fs = require('fs-extra');
const path = require('path');
const { log } = require('./logger');

const { target, ids, OPS: PM_OPS } = playlistManager._player;
const P = plexPlaylists._ops;
const J = jellyfin._ops;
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
const plexTrack = (m) => ({ id: String(m.ratingKey), title: m.title || '', artist: m.originalTitle || m.grandparentTitle || '', albumArtist: m.grandparentTitle || '', album: m.parentTitle || '', albumId: String(m.parentRatingKey || ''), art: String(m.parentRatingKey || m.ratingKey), disc: Number(m.parentIndex) || 1, no: Number(m.index) || 0, duration: Math.round((Number(m.duration) || 0) / 1000), added: Number(m.addedAt) || 0 });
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
    if (!m) throw new HttpError(404, 'Artiste introuvable');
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
    if (!m) throw new HttpError(404, 'Album introuvable');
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
const nid = jellyfin.normId;
const jfDate = (d) => (d ? Math.round(Date.parse(d) / 1000) || 0 : 0);
const jfAlbum = (m) => ({ id: nid(m.Id), title: m.Name || '', artist: m.AlbumArtist || (m.Artists || [])[0] || '', artistId: nid(((m.AlbumArtists || [])[0] || {}).Id || ''), year: yearOf(m.ProductionYear), count: Number(m.ChildCount) || null, art: nid(m.Id), added: jfDate(m.DateCreated), played: jfDate(m.UserData && m.UserData.LastPlayedDate) });
const jfTrack = (m) => ({ id: nid(m.Id), title: m.Name || '', artist: (m.Artists || [])[0] || m.AlbumArtist || '', albumArtist: m.AlbumArtist || '', album: m.Album || '', albumId: nid(m.AlbumId || ''), art: nid(m.AlbumId || m.Id), disc: Number(m.ParentIndexNumber) || 1, no: Number(m.IndexNumber) || 0, duration: Math.round((Number(m.RunTimeTicks) || 0) / 1e7), added: jfDate(m.DateCreated) });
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
    if (!a || !a.Id) throw new HttpError(404, 'Artiste introuvable');
    return { artist: { id: nid(a.Id), name: a.Name || '', art: a.ImageTags && a.ImageTags.Primary ? nid(a.Id) : '' }, albums: (d.Items || []).map(jfAlbum) };
  },
  async album(id) {
    const userId = await J.playlistUserId();
    const [a, d] = await Promise.all([
      J.jf('get', `/Items/${id}`, { params: { userId, Fields: 'ChildCount' } }),
      J.jf('get', '/Items', { params: { userId, ParentId: id, IncludeItemTypes: 'Audio', Recursive: true, SortBy: 'ParentIndexNumber,IndexNumber' } })]);
    if (!a || !a.Id) throw new HttpError(404, 'Album introuvable');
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

// ---------------------------------------------------------------------------
// Navidrome (API Subsonic)
// ---------------------------------------------------------------------------
const ndAlbum = (m) => ({ id: String(m.id), title: m.name || m.title || '', artist: m.artist || '', artistId: String(m.artistId || ''), year: yearOf(m.year), count: Number(m.songCount) || null, art: String(m.coverArt || m.id), added: m.created ? Math.round(Date.parse(m.created) / 1000) || 0 : 0, played: m.played ? Math.round(Date.parse(m.played) / 1000) || 0 : 0 });
const ndTrack = (m) => ({ id: String(m.id), title: m.title || '', artist: m.artist || '', albumArtist: m.albumArtist || m.displayAlbumArtist || '', album: m.album || '', albumId: String(m.albumId || ''), art: String(m.coverArt || m.albumId || ''), disc: Number(m.discNumber) || 1, no: Number(m.track) || 0, duration: Number(m.duration) || 0, added: m.created ? Math.round(Date.parse(m.created) / 1000) || 0 : 0 });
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
    if (!a) throw new HttpError(404, 'Artiste introuvable');
    const albums = N.list(a.album).map((m) => ({ ...ndAlbum(m), artist: m.artist || a.name || '', artistId: String(a.id) }))
      .sort((x, y) => (y.year || 0) - (x.year || 0));
    return { artist: { id: String(a.id), name: a.name || '', art: a.coverArt ? String(a.coverArt) : '' }, albums };
  },
  async album(id) {
    const a = (await N.sub('getAlbum', { id })).album;
    if (!a) throw new HttpError(404, 'Album introuvable');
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
async function filtered(t, kind, sort, q) {
  const key = `${t.server}|${t.profile || ''}|${sectionOf(t)}|${kind}|${sort}|${fold(q)}`;
  const hit = filterCache.get(key);
  if (hit && Date.now() - hit.at < FILTER_TTL) return hit.list;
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
const filteredPage = async (t, kind, sort, q, p) => {
  const list = await filtered(t, kind, sort, q);
  return { items: list.slice(p.start, p.start + p.size), total: list.length, sorted: true };
};

const OPS = { plex, jellyfin: jelly, navidrome: navi };

// ---------------------------------------------------------------------------
// Fonctions publiques
// ---------------------------------------------------------------------------
const sectionOf = (t) => (t.server === 'plex' ? (t.sectionId || config.PLEX_SECTION_ID) : t.sectionId);

/** Accueil : derniers ajouts, écoutés récemment, au hasard, et les playlists. Une rangée en échec reste vide. */
async function home(profileId) {
  const t = target(profileId); const ops = OPS[t.server]; const sec = sectionOf(t);
  const shelf = (sort) => ops.albums(sec, sort, 0, SHELF, '').then((r) => r.items).catch(() => []);
  // Playlists : la liste seule (pas leur contenu, long à lire quand il y en a beaucoup)
  const [recent, played, random, lists] = await Promise.all([shelf('recent'), shelf('played'), shelf('random'),
    playlistManager.titles(profileId).catch(() => [])]);
  return { server: t.server, label: t.label, recent, played, random, playlists: lists }; // déjà triées : modifiées dans Musicamp d'abord (playlistManager.titles)
}

const withMore = (r, p, server) => ({ ...r, server, sorted: r.sorted !== false, more: r.total != null ? p.start + r.items.length < r.total : r.items.length >= p.size });

/** Albums, par pages ; `q` : filtre (titre, artiste). */
async function albums(q) {
  const t = target(q.profile); const sort = SORTS.includes(q.sort) ? q.sort : 'recent'; const p = page(q.start, q.size);
  const f = filterOf(q.q);
  return withMore(f ? await filteredPage(t, 'albums', sort, f, p) : await OPS[t.server].albums(sectionOf(t), sort, p.start, p.size, ''), p, t.server);
}

/** Artistes, de A à Z ou de Z à A ; `q` : filtre sur le nom. */
async function artists(q) {
  const t = target(q.profile); const sort = ARTIST_SORTS.includes(q.sort) ? q.sort : 'name'; const p = page(q.start, q.size);
  return withMore(await OPS[t.server].artists(sectionOf(t), sort, p.start, p.size, filterOf(q.q)), p, t.server);
}

/** Tous les titres, par pages (titre A → Z par défaut) ; `q` : filtre (titre, artiste, album). Navidrome sans filtre : ordre du serveur. */
async function tracks(q) {
  const t = target(q.profile); const sort = TRACK_SORTS.includes(q.sort) ? q.sort : 'title'; const p = page(q.start, q.size, TRACKS_PAGE_MAX);
  const f = filterOf(q.q);
  return withMore(f ? await filteredPage(t, 'tracks', sort, f, p) : await OPS[t.server].tracks(sectionOf(t), sort, p.start, p.size, ''), p, t.server);
}

// --- Index alphabétique des titres (barre # A … Z) -----------------------------------------------------------
// Pour chaque lettre : combien de titres commencent par elle, et à quelle position de la liste triée par titre
// elle commence (A → Z ou Z → A). Plex le donne d'un coup (firstCharacter) ; Jellyfin : un comptage par lettre.
// Navidrome ne sait pas trier les titres : pas d'index. Gardé 10 minutes.
const LETTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ'.split('');
const indexCache = new Map();
async function letterCounts(t) {
  const sec = sectionOf(t); const key = `${t.server}|${sec}`;
  const hit = indexCache.get(key);
  if (hit && hit.until > Date.now()) return hit.counts;
  const counts = Object.fromEntries(['#', ...LETTERS].map((l) => [l, 0]));
  if (t.server === 'plex') {
    const c = await P.plex('get', `/library/sections/${sec}/firstCharacter`, { type: 10 });
    for (const d of c.Directory || []) {
      const k = String(d.key || d.title || '').toUpperCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
      counts[LETTERS.includes(k) ? k : '#'] += Number(d.size) || 0;
    }
  } else if (t.server === 'jellyfin') {
    const userId = await J.playlistUserId();
    const count = async (extra) => Number((await J.jf('get', '/Items', { params: { userId, IncludeItemTypes: 'Audio', Recursive: true, ParentId: sec || undefined, Limit: 0, ...extra } })).TotalRecordCount) || 0;
    const total = await count({});
    for (let i = 0; i < LETTERS.length; i += 6) {
      const part = LETTERS.slice(i, i + 6);
      (await Promise.all(part.map((l) => count({ NameStartsWith: l })))).forEach((n, k) => { counts[part[k]] = n; });
    }
    counts['#'] = Math.max(0, total - LETTERS.reduce((sum, l) => sum + counts[l], 0));
  } else return null;
  if (indexCache.size > 20) indexCache.clear();
  indexCache.set(key, { counts, until: Date.now() + 10 * 60 * 1000 });
  return counts;
}

/** Index de la liste des titres, pour le tri demandé (titre A → Z ou Z → A seulement, sans filtre). */
async function tracksIndex(q) {
  const t = target(q.profile); const sort = q.sort === 'title-desc' ? 'title-desc' : q.sort === 'title' || !q.sort ? 'title' : null;
  if (!sort || filterOf(q.q)) return { letters: null };
  const counts = await letterCounts(t);
  if (!counts) return { letters: null };
  const order = sort === 'title' ? ['#', ...LETTERS] : [...LETTERS].reverse().concat('#');
  let offset = 0;
  const letters = order.map((l) => { const item = { letter: l, offset, count: counts[l] }; offset += counts[l]; return item; });
  return { letters }; // dans l'ordre de la liste : # A … Z, ou Z … A #
}

async function artist(id, profileId) { const t = target(profileId); return OPS[t.server].artist(oneId(id, 'Artiste')); }

async function album(id, profileId) {
  const t = target(profileId); const r = await OPS[t.server].album(oneId(id, 'Album'));
  r.tracks.sort((a, b) => (a.disc - b.disc) || (a.no - b.no));
  return r;
}

/** Album avec ses morceaux manquants (liste officielle Deezer) : voir src/albumMissing.js. */
async function albumMissing(id, profileId) {
  const r = await album(id, profileId);
  const m = await require('./albumMissing').merge({ artist: r.album.artist, title: r.album.title }, r.tracks);
  return { album: r.album, ...m };
}

/** Contenu d'une playlist, au format des morceaux du lecteur. */
async function playlist(id, profileId) {
  const pid = oneId(id, 'Playlist');
  // Titre de la playlist : la liste seule (lire le contenu de toutes les playlists rendait la page très lente)
  const t = target(profileId);
  const [items, playlists] = await Promise.all([PM_OPS[t.server].entries(pid), playlistManager.titles(profileId)]);
  const info = playlists.find((p) => p.id === pid);
  if (!info) throw new HttpError(404, 'Playlist introuvable (supprimée sur le serveur ?)');
  return { playlist: { id: pid, title: info.title, count: items.length, art: info.art || '' }, tracks: items.map((e) => ({ id: e.key, entry: e.entry, title: e.title, artist: e.artist, album: e.album || '', albumId: e.albumId || '', art: e.art, disc: 1, no: 0, duration: e.duration })) };
}

/** Écoute terminée (plus de la moitié du morceau, ou 4 minutes) : le serveur compte une écoute. */
async function played(id, profileId) {
  const t = target(profileId);
  await OPS[t.server].played(oneId(id, 'Morceau'));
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
  })().catch((err) => { preload.error = err.message; log(`⚠️ Préchargement des pochettes : ${err.message}`); })
    .finally(() => {
      preload.running = false; preload.finishedAt = Date.now();
      log(`🖼️ Préchargement des pochettes ${preload.stop ? 'arrêté' : 'terminé'} : ${preload.fetched} pochettes prêtes, ${preload.missing} absentes.`);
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
    if (!m) throw new HttpError(404, 'Titre introuvable');
    const media = (m.Media || [])[0] || {};
    const st = (((media.Part || [])[0] || {}).Stream || []).find((x) => Number(x.streamType) === 2) || {};
    return { artistId: String(m.grandparentRatingKey || ''), quality: qualityOf({ codec: media.audioCodec || st.codec, bitrate: media.bitrate || st.bitrate, bitDepth: st.bitDepth, sampleRate: st.samplingRate }) };
  },
  async jellyfin(id) {
    const userId = await J.playlistUserId();
    const m = ((await J.jf('get', '/Items', { params: { userId, Ids: id, Fields: 'MediaStreams,MediaSources' } })).Items || [])[0];
    if (!m) throw new HttpError(404, 'Titre introuvable');
    const st = (m.MediaStreams || ((m.MediaSources || [])[0] || {}).MediaStreams || []).find((x) => x.Type === 'Audio') || {};
    const artistId = nid(((m.ArtistItems || [])[0] || (m.AlbumArtists || [])[0] || {}).Id || '');
    return { artistId, quality: qualityOf({ codec: st.Codec || m.Container, bitrate: st.BitRate ? st.BitRate / 1000 : null, bitDepth: st.BitDepth, sampleRate: st.SampleRate }) };
  },
  async navidrome(id) {
    const m = (await N.sub('getSong', { id })).song;
    if (!m) throw new HttpError(404, 'Titre introuvable');
    return { artistId: String(m.artistId || ''), quality: qualityOf({ codec: m.suffix, bitrate: m.bitRate, bitDepth: m.bitDepth, sampleRate: m.samplingRate }) };
  }
};
/** Qualité, artiste et « aimé » d'un titre (une requête au serveur au changement de titre ; Plex : liste des titres aimés en cache). */
async function trackInfo(id, profileId) {
  const t = target(profileId); const tid = oneId(id, 'Titre');
  const [info, liked] = await Promise.all([TRACK_INFO[t.server](tid), Liked.has(t, profileId, tid).catch(() => null)]);
  return { ...info, liked };
}

// --- Titres aimés (cœur du lecteur) ---------------------------------------------------------------------------------
// Jellyfin : ses favoris ; Navidrome : ses titres « étoilés » ; Plex n'a rien d'équivalent pour la musique : une playlist
// « Titres aimés », créée au premier cœur. Ses titres sont gardés en mémoire 2 minutes (évite de la relire à chaque titre).
const LIKED_TITLE = 'Titres aimés';
const Liked = {
  plexCache: new Map(), // profil → { pid, keys: Set, at }
  async plexList(profileId, fresh = false) {
    const key = profileId || '';
    const c = this.plexCache.get(key);
    if (c && !fresh && Date.now() - c.at < 120000) return c;
    const pl = (await playlistManager.titles(profileId)).find((p) => p.title.toLocaleLowerCase('fr') === LIKED_TITLE.toLocaleLowerCase('fr'));
    const keys = new Set(pl ? (await PM_OPS.plex.entries(pl.id)).map((e) => e.key) : []);
    const v = { pid: pl ? pl.id : null, keys, at: Date.now() };
    this.plexCache.set(key, v);
    return v;
  },
  async has(t, profileId, id) {
    if (t.server === 'plex') return (await this.plexList(profileId)).keys.has(id);
    if (t.server === 'jellyfin') {
      const userId = await J.playlistUserId();
      const m = ((await J.jf('get', '/Items', { params: { userId, Ids: id } })).Items || [])[0];
      return !!(m && m.UserData && m.UserData.IsFavorite);
    }
    const m = (await N.sub('getSong', { id })).song;
    return !!(m && m.starred);
  },
  async set(t, profileId, id, on) {
    if (t.server === 'jellyfin') {
      const userId = await J.playlistUserId();
      await J.jf(on ? 'post' : 'delete', `/Users/${userId}/FavoriteItems/${id}`);
    } else if (t.server === 'navidrome') {
      await N.sub(on ? 'star' : 'unstar', { id });
    } else {
      const cur = await this.plexList(profileId, true);
      if (cur.pid) await playlistManager.set({ playlistId: cur.pid, tracks: [id], on, profile: profileId });
      else if (on) await playlistManager.set({ title: LIKED_TITLE, tracks: [id], on: true, profile: profileId });
      this.plexCache.delete(profileId || '');
    }
    return { liked: on, where: t.server === 'plex' ? `playlist « ${LIKED_TITLE} »` : t.server === 'jellyfin' ? 'favoris Jellyfin' : 'titres étoilés Navidrome' };
  }
};
async function like(body) {
  const b = body || {}; const t = target(b.profile);
  return Liked.set(t, b.profile, oneId(b.id, 'Titre'), b.on !== false);
}

// --- Lecture automatique en fin de file ------------------------------------------------------------------------------
// Dans l'ordre : titres similaires donnés par le serveur (Jellyfin « Instant Mix », Navidrome « getSimilarSongs2 »,
// Plex : titres proches de l'analyse sonique, s'il l'a faite), puis titres du même artiste, puis albums au hasard.
// Jamais un titre déjà dans la file ou écouté récemment (exclude), jamais deux fois le même.
const shuffled = (a) => { const x = a.slice(); for (let i = x.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [x[i], x[j]] = [x[j], x[i]]; } return x; };
const SIMILAR = {
  async plex(id) { const c = await P.plex('get', `/library/metadata/${id}/nearest`, { limit: 30, maxDistance: 0.25 }); return (c.Metadata || []).map(plexTrack); },
  async jellyfin(id) { const userId = await J.playlistUserId(); const d = await J.jf('get', `/Items/${id}/InstantMix`, { params: { userId, Limit: 30 } }); return (d.Items || []).map(jfTrack); },
  async navidrome(id) { const b = await N.sub('getSimilarSongs2', { id, count: 30 }); return N.list((b.similarSongs2 || {}).song).map(ndTrack); }
};
async function autoplay(q) {
  const t = target(q.profile); const ops = OPS[t.server];
  const seed = ids([q.seed])[0] || null;
  const exclude = new Set(String(q.exclude || '').split(',').map((x) => x.trim()).filter(Boolean).slice(0, 2000));
  const want = Math.min(20, Math.max(1, Number(q.count) || 10));
  const out = []; const seen = new Set();
  const take = (list, max, how) => {
    for (const tr of list) {
      if (out.length >= want || max <= 0) break;
      if (!tr || !tr.id || exclude.has(tr.id) || seen.has(tr.id)) continue;
      seen.add(tr.id); out.push({ ...tr, auto: how }); max--;
    }
  };
  if (seed) {
    take(shuffled(await SIMILAR[t.server](seed).catch(() => [])), want, 'similaire');
    if (out.length < want) {
      try {
        const { artistId } = await TRACK_INFO[t.server](seed);
        if (artistId) {
          const albumsOf = shuffled((await ops.artist(artistId)).albums || []).slice(0, 3);
          const lists = await Promise.all(albumsOf.map((al) => ops.album(al.id).then((r) => r.tracks).catch(() => [])));
          take(shuffled(lists.flat()), Math.ceil(want / 2), 'même artiste');
        }
      } catch (e) { /* artiste introuvable : on passe au hasard */ }
    }
  }
  if (out.length < want) {
    const albumsRnd = ((await ops.albums(sectionOf(t), 'random', 0, 8, '').catch(() => ({ items: [] }))).items || []);
    const lists = await Promise.all(albumsRnd.map((al) => ops.album(al.id).then((r) => shuffled(r.tracks).slice(0, 2)).catch(() => [])));
    take(lists.flat(), want - out.length, 'au hasard');
  }
  return { server: t.server, tracks: out };
}

// --- Supprimer des fichiers (un titre ou un album entier) depuis le lecteur -------------------------------------------
// Le serveur donne le chemin de chaque fichier tel qu'IL le voit (ex. /data/music/Artiste/Album/01.flac) ; Musicamp le voit
// ailleurs (ex. /NAS/Musique/…). On retrouve le fichier par la fin de son chemin dans le dossier du profil, puis la
// suppression passe par la poubelle de la page Téléchargements (libraryTrash) : seulement des fichiers audio de la
// bibliothèque, entrée Beets retirée, dossier vidé supprimé, rescan du serveur.
const FILES = {
  async plex(kind, id) {
    const r = await P.plex('get', kind === 'album' ? `/library/metadata/${id}/children` : `/library/metadata/${id}`);
    return (r.Metadata || []).filter((m) => kind === 'album' || m.type === 'track' || m.Media)
      .map((m) => ({ id: String(m.ratingKey), title: m.title || '', files: (m.Media || []).flatMap((x) => (x.Part || []).map((pt) => pt.file)).filter(Boolean) }));
  },
  async jellyfin(kind, id) {
    const userId = await J.playlistUserId();
    const params = kind === 'album' ? { userId, ParentId: id, IncludeItemTypes: 'Audio', Recursive: true, Fields: 'Path,MediaSources' } : { userId, Ids: id, Fields: 'Path,MediaSources' };
    const r = await J.jf('get', '/Items', { params });
    return (r.Items || []).map((m) => ({ id: nid(m.Id), title: m.Name || '', files: [m.Path || ((m.MediaSources || [])[0] || {}).Path].filter(Boolean) }));
  },
  async navidrome(kind, id) {
    if (kind === 'album') return (((await N.sub('getAlbum', { id })).album || {}).song || []).map((x) => ({ id: String(x.id), title: x.title || '', files: [x.path].filter(Boolean) }));
    const x = (await N.sub('getSong', { id })).song;
    return x ? [{ id: String(x.id), title: x.title || '', files: [x.path].filter(Boolean) }] : [];
  }
};
/** Fichier du serveur → fichier vu par Musicamp, dans le dossier de musique du profil (ou null). */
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
async function deleteFiles({ kind, ids: list, profile }) {
  const what = kind === 'album' ? 'album' : 'track';
  const t = target(profile);
  const prof = (profile && libraryProfiles.byId(String(profile))) || libraryProfiles.current();
  const wanted = ids(Array.isArray(list) ? list : [list]).slice(0, 50);
  if (!wanted.length) throw new HttpError(400, what === 'album' ? 'Album inconnu' : 'Titre inconnu');
  const items = (await Promise.all(wanted.map((id) => FILES[t.server](what, id)))).flat();
  if (!items.length) throw new HttpError(404, 'Rien à supprimer : introuvable sur le serveur.');
  const files = []; const lost = [];
  for (const it of items) {
    const found = it.files.map((f) => localFile(f, prof.musicDir)).filter(Boolean);
    if (found.length) files.push(...found); else lost.push(it.title);
  }
  // Tout ou rien : on ne supprime pas la moitié d'un album parce qu'un chemin n'a pas été reconnu
  if (lost.length) throw new HttpError(409, `Fichier introuvable dans le dossier de musique de Musicamp (${prof.musicDir}) pour : ${lost.slice(0, 5).join(', ')}${lost.length > 5 ? '…' : ''}. Rien n'a été supprimé.`);
  const r = await libraryTrash.deleteLibraryFiles([...new Set(files)]);
  filterCache.clear(); indexCache.clear();
  // Plex garde un temps les titres supprimés « indisponibles » (albums, playlists, titres aimés) : on vide sa corbeille
  // après le scan déclenché par la suppression
  if (t.server === 'plex' && r.deleted) {
    for (const wait of [60000, 180000]) setTimeout(() => P.plex('put', `/library/sections/${sectionOf(t)}/emptyTrash`).catch(() => {}), wait).unref();
  }
  return { ids: items.map((x) => x.id), deleted: r.deleted, missing: r.missing, refused: r.refused, folders: r.foldersRemoved.length };
}

module.exports = { deleteFiles, trackInfo, like, autoplay, home, albums, artists, tracks, tracksIndex, artist, album, albumMissing, playlist, played, coverStats, preloadCovers };
