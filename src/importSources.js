/**
 * Import par lot, onglet « Playlists et sets » (BÊTA) : lire une playlist, un profil ou la tracklist d'un set à partir d'un lien,
 * SANS compte ni connexion, pour en importer tout ou partie dans la liste de l'import par lot.
 *
 * Ce qui est pris en charge (un seul champ : le type est reconnu au lien) :
 *   - Deezer      profil (identifiant ou lien …/profile/123) : ses playlists publiques et ses coups de cœur (si publics) ;
 *                 playlist, album
 *   - SoundCloud  profil (soundcloud.com/nom) : ses playlists et ses « J'aime » ; playlist / album (…/sets/…) ;
 *                 morceau = set DJ : tracklist lue dans la description et les commentaires
 *   - Spotify     playlist, album (page publique « embed » : la page peut ne pas donner tous les morceaux des longues playlists)
 *   - YouTube     playlist (dont albums YouTube Music) ; vidéo = set DJ : tracklist lue dans la description (et les commentaires
 *                 si la bibliothèque youtubei.js est installée)
 *   - Apple Music album (API iTunes), playlist partagée (page publique)
 * Les likes et playlists privées Spotify / YouTube / Apple Music demanderaient une connexion au compte : pas dans cette version.
 *
 * Aucune donnée n'est enregistrée : tout est relu à chaque demande. Les pages publiques peuvent changer de forme : chaque lecteur
 * essaie plusieurs façons de lire, et renvoie un message clair s'il n'y arrive pas. Pour tester un lien depuis le serveur :
 *   docker exec music-automation node scripts/test-import-sources.js <lien>
 *
 * Format renvoyé :
 *   { kind: 'profile', service, title, cover, lists: [{ ref, title, count, cover, group: 'loved'|'own'|'followed'|'likes', owner }] }
 *   { kind: 'collection', service, title, subtitle, cover, tracks: [{ artist, title, album, duration }], warning? }
 *   { kind: 'set', service, title, cover, duration, source: 'description'|'comments'|'', tracks: [{ time, seconds, artist, title, label, unknown }],
 *     audio? : référence pour la reconnaissance audio (SoundCloud : « soundcloud:track:123 », voir setRecognition.js) }
 */
const axios = require('axios');
const config = require('./config');
const { log } = require('./logger');
const { safeGet } = require('./security');
const { HttpError, decodeHtmlEntities } = require('./helpers');
const { cleanVideoNames, cleanSoundCloudNames } = require('./trackNames');

const MAX_TRACKS = 3000;
const BROWSER_HEADERS = {
  'User-Agent': `${config.BROWSER_USER_AGENT} AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36`,
  'Accept-Language': 'fr-FR,fr;q=0.9,en;q=0.8'
};
const YT_COOKIE = { Cookie: 'CONSENT=YES+1; SOCS=CAI' }; // évite la page de consentement européenne

const hostOf = (url) => { try { return new URL(url).hostname.toLowerCase(); } catch (e) { return ''; } };
const isHost = (url, ...domains) => { const h = hostOf(url); return domains.some((d) => h === d || h.endsWith(`.${d}`)); };
const clean = (s) => decodeHtmlEntities(String(s == null ? '' : s)).replace(/\s+/g, ' ').trim();

async function fetchHtml(url, extra = {}) {
  const { data } = await safeGet(url, { headers: { ...BROWSER_HEADERS, ...extra }, timeout: 15000, maxContentLength: 8 * 1024 * 1024 });
  return typeof data === 'string' ? data : '';
}

/** Tous les objets d'un JSON (en profondeur) qui vérifient `test`. */
function deepFind(node, test, out = [], depth = 0) {
  if (!node || typeof node !== 'object' || depth > 40 || out.length > MAX_TRACKS * 2) return out;
  if (Array.isArray(node)) { for (const v of node) deepFind(v, test, out, depth + 1); return out; }
  if (test(node)) out.push(node);
  for (const v of Object.values(node)) if (v && typeof v === 'object') deepFind(v, test, out, depth + 1);
  return out;
}

/** JSON affecté à une variable dans une page (« var ytInitialData = {...}; »), lu en comptant les accolades. */
function jsonAfter(html, marker) {
  const at = html.indexOf(marker);
  if (at < 0) return null;
  const start = html.indexOf('{', at + marker.length);
  if (start < 0) return null;
  let depth = 0; let inStr = false; let esc = false;
  for (let i = start; i < html.length; i++) {
    const c = html[i];
    if (inStr) { if (esc) esc = false; else if (c === '\\') esc = true; else if (c === '"') inStr = false; continue; }
    if (c === '"') inStr = true;
    else if (c === '{') depth++;
    else if (c === '}') { depth--; if (depth === 0) { try { return JSON.parse(html.slice(start, i + 1)); } catch (e) { return null; } } }
  }
  return null;
}

const textOf = (t) => (t == null ? '' : typeof t === 'string' ? t : t.simpleText || (Array.isArray(t.runs) ? t.runs.map((r) => r.text).join('') : t.text || String(t)));

function capped(tracks) {
  return tracks.filter((t) => t && (t.title || t.artist)).slice(0, MAX_TRACKS);
}

// =============================================================================
// TRACKLIST D'UN SET : lignes « 00:00 Artiste - Titre » d'une description ou d'un commentaire
// =============================================================================

const DASH = '[-\\u2013\\u2014\\u2012\\u2212]';
const TIME = '(?:\\d{1,2}:)?\\d{1,2}:\\d{2}';
const LEAD_TIME = new RegExp(`^[\\[(]?(${TIME})[\\])]?\\s*(?:${DASH}|\\||\\.|:|>)?\\s*`);
const TRAIL_TIME = new RegExp(`\\s*[\\[(]?(${TIME})[\\])]?\\s*$`);
const LEAD_NUMBER = /^(?:#|no\.?\s*)?\d{1,3}\s*(?:[.)\]:]|-(?=\s)|\s(?=\D))\s*/i;
const BULLETS = /^[\s•*·▶►▸→>~+]+/;
const SEPARATOR = new RegExp(`\\s+${DASH}\\s+|\\s+${DASH}(?=\\S)|(?<=\\S)${DASH}\\s+`);

const secondsOf = (time) => (time ? time.split(':').map(Number).reduce((acc, n) => acc * 60 + n, 0) : null);

/** Une ligne de tracklist -> { time, seconds, artist, title, label, unknown } ; null si ce n'en est pas une. */
function parseTracklistLine(rawLine) {
  let line = String(rawLine || '').replace(/[​ ]/g, ' ').replace(BULLETS, '').trim();
  if (!line || line.length > 250 || /https?:\/\//i.test(line)) return null;
  if (/^(tracklist|track list|setlist|playlist|tl)\s*:?\s*$/i.test(line)) return null;
  let time = '';
  let m = line.match(LEAD_TIME);
  if (m) { time = m[1]; line = line.slice(m[0].length); }
  line = line.replace(LEAD_NUMBER, '');
  if (!time) { m = line.match(TRAIL_TIME); if (m) { time = m[1]; line = line.slice(0, m.index); } }
  if (!time) { m = line.match(LEAD_TIME); if (m) { time = m[1]; line = line.slice(m[0].length); } } // « 01. 00:00 Artiste - Titre »
  line = line.replace(BULLETS, '').trim();
  const parts = line.split(SEPARATOR).map((p) => p.trim()).filter(Boolean);
  if (parts.length < 2) return null;
  const artist = parts[0];
  let title = parts.slice(1).join(' - ');
  // Label entre crochets à la fin (« Titre [Label] ») : gardé à part, retiré du titre
  let label = '';
  const lab = title.match(/\s*\[([^\]]{2,60})\]\s*$/);
  if (lab && !/\b(remix|mix|edit|dub|vip|bootleg|rework|version)\b/i.test(lab[1])) { label = lab[1].trim(); title = title.slice(0, lab.index).trim(); }
  title = title.replace(/\s*\{[^}]*\}\s*$/, '').trim();
  if (!artist || !title || artist.length > 120 || title.length > 160) return null;
  const isId = (s) => /^(id|\?+|unknown|unreleased id|inconnu)$/i.test(s.replace(/[^\w?]/g, ' ').trim());
  return { time, seconds: secondsOf(time), artist, title, label, unknown: isId(artist) || isId(title) };
}

/** Tracklist d'un texte : les lignes reconnues, si elles sont assez nombreuses pour être une vraie liste. */
function parseTracklist(text) {
  const lines = String(text || '').split(/\r?\n/);
  const tracks = [];
  for (const l of lines) { const t = parseTracklistLine(l); if (t) tracks.push(t); }
  const timed = tracks.filter((t) => t.time).length;
  // Une description de clip contient souvent une ou deux lignes « Artiste - Titre » : ce n'est pas une tracklist
  if (tracks.length < 3 && !(tracks.length >= 2 && timed === tracks.length)) return [];
  return tracks;
}

/** Meilleure tracklist parmi la description et les commentaires : celle qui a le plus de morceaux. */
function bestTracklist(description, comments = []) {
  let best = { source: '', tracks: [] };
  const fromDesc = parseTracklist(description);
  if (fromDesc.length) best = { source: 'description', tracks: fromDesc };
  for (const c of comments) {
    const t = parseTracklist(c);
    if (t.length > best.tracks.length) best = { source: 'comments', tracks: t };
  }
  return best;
}

// =============================================================================
// DEEZER (API publique)
// =============================================================================

async function deezerGet(path, params) {
  const { data } = await axios.get(path.startsWith('http') ? path : `https://api.deezer.com/${path}`, { params, timeout: 20000 });
  if (data && data.error) {
    const e = new HttpError(data.error.code === 800 || data.error.code === 803 ? 404 : 400, data.error.message || data.error.type || 'Erreur Deezer');
    e.deezer = data.error;
    throw e;
  }
  return data;
}

async function deezerAll(path) {
  const out = [];
  let next = path.startsWith('http') ? path : `https://api.deezer.com/${path}`;
  let params = { limit: 100, index: 0 };
  for (let page = 0; next && page < 50 && out.length < MAX_TRACKS; page++) {
    const data = await deezerGet(next, params);
    out.push(...((data && data.data) || []));
    next = data && data.next ? data.next : null;
    params = undefined; // « next » contient déjà les paramètres
  }
  return out;
}

const deezerTrack = (t) => ({ artist: t.artist?.name || '', title: t.title || t.title_short || '', album: t.album?.title || '', duration: t.duration || null });

async function deezerProfile(userId) {
  let user;
  try { user = await deezerGet(`user/${encodeURIComponent(userId)}`); } catch (err) { throw new HttpError(404, 'Profil Deezer introuvable : vérifie l\'identifiant (le nombre à la fin du lien de ton profil).'); }
  let lists = [];
  try { lists = await deezerAll(`user/${encodeURIComponent(userId)}/playlists`); } catch (err) {
    throw new HttpError(403, 'Les playlists de ce profil Deezer ne sont pas lisibles : rends-les publiques (Deezer › Mon profil › Paramètres de confidentialité).');
  }
  return {
    kind: 'profile', service: 'deezer', title: user.name || `Profil ${userId}`, cover: user.picture_medium || null,
    lists: lists.map((p) => ({
      ref: `deezer:playlist:${p.id}`, title: p.title, count: p.nb_tracks || 0, cover: p.picture_medium || null,
      group: p.is_loved_track ? 'loved' : (p.creator && String(p.creator.id) !== String(userId) ? 'followed' : 'own'),
      owner: p.creator?.name || ''
    })).sort((a, b) => ['loved', 'own', 'followed'].indexOf(a.group) - ['loved', 'own', 'followed'].indexOf(b.group))
  };
}

async function deezerCollection(kind, id) {
  const info = await deezerGet(`${kind}/${id}`);
  const tracks = await deezerAll(`${kind}/${id}/tracks`);
  return {
    kind: 'collection', service: 'deezer', title: info.title || '', subtitle: kind === 'album' ? (info.artist?.name || '') : (info.creator?.name ? `par ${info.creator.name}` : ''),
    cover: info.picture_medium || info.cover_medium || null,
    tracks: capped(tracks.map((t) => ({ ...deezerTrack(t), album: t.album?.title || (kind === 'album' ? info.title : '') })))
  };
}

async function deezerFromUrl(url) {
  let full = url;
  if (isHost(url, 'deezer.page.link') || isHost(url, 'link.deezer.com')) {
    const res = await safeGet(url, { headers: BROWSER_HEADERS, timeout: 10000, validateStatus: () => true });
    full = res.request?.res?.responseUrl || url;
  }
  const m = full.match(/deezer\.com\/(?:[a-z]{2}(?:-[a-z]{2})?\/)?(playlist|album|profile|track)\/(\d+)/i);
  if (!m) throw new HttpError(400, 'Lien Deezer non reconnu : colle le lien d\'un profil, d\'une playlist ou d\'un album.');
  const [, kind, id] = m;
  if (kind === 'profile') return deezerProfile(id);
  if (kind === 'track') {
    const t = await deezerGet(`track/${id}`);
    return { kind: 'collection', service: 'deezer', title: t.title, subtitle: t.artist?.name || '', cover: t.album?.cover_medium || null, tracks: [deezerTrack(t)] };
  }
  return deezerCollection(kind, id);
}

// =============================================================================
// SOUNDCLOUD (API v2 du site, avec le client_id public récupéré automatiquement : voir catalog.js)
// =============================================================================

async function scGet(path, params = {}) {
  const catalog = require('./catalog');
  return catalog.withSoundCloudClientId(async (clientId) => {
    const { data } = await axios.get(path.startsWith('http') ? path : `https://api-v2.soundcloud.com/${path}`, { params: { ...params, client_id: clientId }, timeout: 20000 });
    return data;
  });
}

async function scCollection(path, params) {
  const out = [];
  let data = await scGet(path, { limit: 200, ...params });
  for (let page = 0; data && page < 20 && out.length < MAX_TRACKS; page++) {
    out.push(...(data.collection || []));
    if (!data.next_href) break;
    data = await scGet(data.next_href);
  }
  return out;
}

const scCover = (o) => (o?.artwork_url || o?.user?.avatar_url || null);
function scTrack(t) {
  const names = cleanSoundCloudNames(t);
  return { artist: names.artist || '', title: names.title || clean(t.title), album: t.publisher_metadata?.album_title || '', duration: t.duration ? Math.round(t.duration / 1000) : null };
}

/** Morceaux complets d'une playlist SoundCloud (l'API ne détaille que les premiers : les autres sont redemandés par paquets). */
async function scFullTracks(list) {
  const full = list.filter((t) => t && t.title);
  const missing = list.filter((t) => t && !t.title && t.id).map((t) => t.id);
  for (let i = 0; i < missing.length; i += 50) {
    const batch = await scGet('tracks', { ids: missing.slice(i, i + 50).join(',') });
    full.push(...(Array.isArray(batch) ? batch : []));
  }
  const order = new Map(list.map((t, i) => [t.id, i]));
  return full.sort((a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0));
}

async function soundCloudFromUrl(url) {
  const cleanUrl = url.replace(/[?#].*$/, '');
  let data;
  try { data = await scGet('resolve', { url: cleanUrl }); } catch (err) {
    if (err.response?.status === 404) throw new HttpError(404, 'Lien SoundCloud introuvable (supprimé, privé, ou mal copié).');
    throw err;
  }
  if (!data || !data.kind) throw new HttpError(400, 'Lien SoundCloud non reconnu.');

  if (data.kind === 'user') {
    const [playlists, likes] = await Promise.all([
      scCollection(`users/${data.id}/playlists_without_albums`).catch(() => []),
      scCollection(`users/${data.id}/likes`, { limit: 200 }).catch(() => null)
    ]);
    const albums = await scCollection(`users/${data.id}/albums`).catch(() => []);
    const lists = [];
    if (likes) lists.push({ ref: `soundcloud:likes:${data.id}`, title: 'J\'aime', count: likes.filter((l) => l.track).length, cover: scCover(data), group: 'likes', owner: data.username });
    for (const p of [...playlists, ...albums]) lists.push({ ref: `soundcloud:playlist:${p.id}`, title: p.title, count: p.track_count || 0, cover: scCover(p), group: p.user?.id === data.id ? 'own' : 'followed', owner: p.user?.username || '' });
    return { kind: 'profile', service: 'soundcloud', title: data.username || data.permalink, cover: data.avatar_url || null, lists };
  }
  if (data.kind === 'playlist') return scPlaylist(data);
  if (data.kind === 'track') return scSet(data);
  throw new HttpError(400, 'Lien SoundCloud non pris en charge (profil, playlist ou morceau attendu).');
}

async function scPlaylist(data) {
  const tracks = await scFullTracks(data.tracks || []);
  return { kind: 'collection', service: 'soundcloud', title: data.title || '', subtitle: data.user?.username ? `par ${data.user.username}` : '', cover: scCover(data), tracks: capped(tracks.map(scTrack)) };
}

async function scLikes(userId) {
  const likes = await scCollection(`users/${userId}/likes`, { limit: 200 });
  const tracks = likes.map((l) => l.track).filter(Boolean);
  return { kind: 'collection', service: 'soundcloud', title: 'J\'aime', subtitle: '', cover: null, tracks: capped(tracks.map(scTrack)) };
}

/** Morceau SoundCloud = set DJ : tracklist lue dans la description et les commentaires. */
async function scSet(track) {
  let comments = [];
  try {
    const list = await scCollection(`tracks/${track.id}/comments`, { threaded: 0, filter_replies: 1, limit: 200 });
    comments = list.map((c) => c.body || '').filter((b) => b.includes('\n') || b.length > 80);
  } catch (err) { /* commentaires illisibles : la description suffit souvent */ }
  const best = bestTracklist(track.description || '', comments);
  return {
    kind: 'set', service: 'soundcloud', title: clean(track.title), subtitle: track.user?.username || '', cover: scCover(track),
    duration: track.duration ? Math.round(track.duration / 1000) : null, source: best.source, tracks: capped(best.tracks),
    single: best.tracks.length ? null : scTrack(track), // pas de tracklist : le morceau lui-même peut être importé
    audio: `soundcloud:track:${track.id}` // reconnaissance audio possible (voir setRecognition.js)
  };
}

// =============================================================================
// SPOTIFY (page publique « embed » : pas de compte)
// =============================================================================

async function spotifyFromUrl(url) {
  const m = url.match(/^spotify:(playlist|album|track):(\w+)/) || url.match(/spotify\.com\/(?:intl-[a-z]+\/)?(playlist|album|track|user)\/([\w.-]+)/);
  if (!m) throw new HttpError(400, 'Lien Spotify non reconnu : colle le lien d\'une playlist ou d\'un album (Partager › Copier le lien).');
  const [, kind, id] = m;
  if (kind === 'user') {
    throw new HttpError(400, 'Spotify ne permet plus de lister les playlists d\'un profil sans connexion au compte. Colle plutôt le lien de chaque playlist (Partager › Copier le lien de la playlist).');
  }
  const html = await fetchHtml(`https://open.spotify.com/embed/${kind}/${id}`);
  const raw = html.match(/<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/)?.[1];
  if (!raw) throw new HttpError(502, 'Page Spotify illisible (sa forme a peut-être changé).');
  const data = JSON.parse(raw);
  const entity = data?.props?.pageProps?.state?.data?.entity || deepFind(data, (o) => Array.isArray(o.trackList))[0] || null;
  if (!entity) throw new HttpError(502, 'Page Spotify illisible (playlist privée, ou forme de page inconnue).');
  const list = Array.isArray(entity.trackList) ? entity.trackList : [];
  const albumTitle = kind === 'album' ? (entity.name || entity.title || '') : '';
  const tracks = kind === 'track'
    ? [{ artist: (entity.artists || []).map((a) => a.name)[0] || clean(entity.subtitle).split(',')[0], title: entity.name || entity.title, album: '', duration: entity.duration ? Math.round(entity.duration / 1000) : null }]
    : list.map((t) => ({
      artist: clean(t.subtitle).split(/,\s*/)[0] || '', title: clean(t.title), album: albumTitle,
      duration: t.duration ? Math.round(t.duration / 1000) : null
    }));
  const cover = entity.coverArt?.sources?.slice(-1)[0]?.url || entity.visualIdentity?.image?.slice(-1)[0]?.url || null;
  const result = { kind: 'collection', service: 'spotify', title: entity.name || entity.title || '', subtitle: clean(entity.subtitle), cover, tracks: capped(tracks) };
  if (kind === 'playlist' && list.length >= 100) result.warning = 'La page publique de Spotify ne donne peut-être pas tous les morceaux d\'une longue playlist : vérifie le nombre.';
  return result;
}

// =============================================================================
// APPLE MUSIC (API iTunes pour les albums ; page publique pour les playlists partagées)
// =============================================================================

async function appleFromUrl(url) {
  const u = new URL(url);
  const country = (u.pathname.match(/^\/([a-z]{2})\//) || [])[1] || 'fr';
  const album = u.pathname.match(/\/album\/(?:[^/]+\/)?(\d+)/);
  if (album) {
    const { data } = await axios.get('https://itunes.apple.com/lookup', { params: { id: album[1], entity: 'song', country, limit: 200 }, timeout: 15000 });
    const results = data?.results || [];
    const info = results.find((r) => r.wrapperType === 'collection') || {};
    const songs = results.filter((r) => r.wrapperType === 'track' && (!u.searchParams.get('i') || String(r.trackId) === u.searchParams.get('i')));
    if (!songs.length) throw new HttpError(404, 'Album Apple Music introuvable dans ce pays (essaie le lien de la boutique française).');
    return {
      kind: 'collection', service: 'apple', title: info.collectionName || '', subtitle: info.artistName || '', cover: (info.artworkUrl100 || '').replace('100x100', '300x300') || null,
      tracks: capped(songs.map((s) => ({ artist: s.artistName, title: s.trackName, album: s.collectionName, duration: s.trackTimeMillis ? Math.round(s.trackTimeMillis / 1000) : null })))
    };
  }
  if (!/\/playlist\//.test(u.pathname)) throw new HttpError(400, 'Lien Apple Music non reconnu : colle le lien d\'un album ou d\'une playlist partagée.');

  const html = await fetchHtml(url);
  const title = clean((html.match(/<meta[^>]+property="og:title"[^>]+content="([^"]*)"/) || [])[1] || '').replace(/\s*(?:sur|on)\s+Apple\s+Music\s*$/i, '');
  const cover = (html.match(/<meta[^>]+property="og:image"[^>]+content="([^"]*)"/) || [])[1] || null;
  let tracks = [];
  // 1. Données de la page (JSON « serialized-server-data ») : chaque morceau a un titre et un nom d'artiste
  const server = html.match(/<script[^>]+id="serialized-server-data"[^>]*>([\s\S]*?)<\/script>/)?.[1];
  if (server) {
    try {
      const found = deepFind(JSON.parse(server), (o) => typeof o.title === 'string' && (typeof o.artistName === 'string' || (Array.isArray(o.subtitleLinks) && o.subtitleLinks[0]?.title)) && (o.duration || o.contentDescriptor || o.trackNumber));
      tracks = found.map((o) => ({ artist: o.artistName || o.subtitleLinks[0].title, title: o.title, album: o.tertiaryLinks?.[0]?.title || o.albumName || '', duration: o.duration ? Math.round(o.duration / 1000) : null }));
    } catch (err) { /* forme inconnue : on essaie la suite */ }
  }
  // 2. Données schema.org (JSON-LD) de la page
  if (!tracks.length) {
    for (const m of html.matchAll(/<script[^>]+type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/g)) {
      try {
        const found = deepFind(JSON.parse(m[1]), (o) => o['@type'] === 'MusicRecording' && o.name);
        tracks.push(...found.map((o) => ({ artist: clean(o.byArtist?.name || (Array.isArray(o.byArtist) ? o.byArtist[0]?.name : '') || ''), title: clean(o.name), album: clean(o.inAlbum?.name || ''), duration: null })));
      } catch (err) { /* JSON illisible */ }
    }
  }
  if (!tracks.length) throw new HttpError(502, 'Playlist Apple Music illisible : elle est peut-être privée (Partager la playlist doit être activé), ou la page a changé de forme.');
  return { kind: 'collection', service: 'apple', title, subtitle: '', cover, tracks: capped(tracks) };
}

// =============================================================================
// YOUTUBE (playlists ; vidéo = set DJ)
// =============================================================================

async function youtubeClient() {
  try { return await require('./youtubeMusic').getClient(); } catch (e) { return null; }
}

function youtubeIds(url) {
  try {
    const u = new URL(url);
    const list = u.searchParams.get('list');
    let video = u.hostname === 'youtu.be' ? u.pathname.slice(1, 12) : (u.searchParams.get('v') || (u.pathname.match(/^\/(?:shorts|live|embed)\/([\w-]{11})/) || [])[1]);
    if (u.pathname.startsWith('/playlist')) video = null; // page de playlist : la playlist prime
    return { list, video: video && /^[\w-]{11}$/.test(video) ? video : null };
  } catch (e) { return { list: null, video: null }; }
}

const ytVideoTrack = (title, channel, seconds) => {
  const names = cleanVideoNames(clean(title), clean(channel));
  return { artist: names.artist || '', title: names.title || clean(title), album: '', duration: seconds || null };
};

async function youtubePlaylist(listId) {
  const yt = await youtubeClient();
  if (yt) {
    try {
      let pl = await yt.getPlaylist(listId);
      const title = textOf(pl.info?.title) || '';
      const items = [];
      for (let page = 0; pl && page < 40 && items.length < MAX_TRACKS; page++) {
        for (const v of (pl.items || pl.videos || [])) {
          if (!v) continue;
          items.push(ytVideoTrack(textOf(v.title), v.author?.name || textOf(v.short_byline_text), v.duration?.seconds));
        }
        if (!pl.has_continuation) break;
        pl = await pl.getContinuation();
      }
      if (items.length) return { kind: 'collection', service: 'youtube', title, subtitle: textOf(pl?.info?.author?.name) || '', cover: null, tracks: capped(items) };
    } catch (err) { log(`⚠️ Playlist YouTube via youtubei.js illisible (${err.message}) : lecture de la page.`); }
  }
  // Sans youtubei.js : la page de la playlist (les 100 premières vidéos)
  const html = await fetchHtml(`https://www.youtube.com/playlist?list=${encodeURIComponent(listId)}`, YT_COOKIE);
  const data = jsonAfter(html, 'ytInitialData');
  if (!data) throw new HttpError(502, 'Playlist YouTube illisible (privée, ou page de consentement).');
  const videos = deepFind(data, (o) => o.playlistVideoRenderer).map((o) => o.playlistVideoRenderer);
  const title = textOf(deepFind(data, (o) => o.playlistMetadataRenderer)[0]?.playlistMetadataRenderer?.title) || clean((html.match(/<meta property="og:title" content="([^"]*)"/) || [])[1] || '');
  const tracks = videos.map((v) => ytVideoTrack(textOf(v.title), textOf(v.shortBylineText), Number(v.lengthSeconds) || null));
  if (!tracks.length) throw new HttpError(502, 'Aucune vidéo lisible dans cette playlist YouTube (privée ?).');
  const result = { kind: 'collection', service: 'youtube', title, subtitle: '', cover: null, tracks: capped(tracks) };
  if (tracks.length >= 100) result.warning = 'Seules les 100 premières vidéos sont lues sans la bibliothèque youtubei.js (docker exec music-automation npm install youtubei.js).';
  return result;
}

/** Vidéo YouTube = set DJ : tracklist lue dans la description (et dans les commentaires si youtubei.js est installé). */
async function youtubeSet(videoId) {
  let title = ''; let channel = ''; let description = ''; let duration = null; let cover = `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`;
  const comments = [];
  const yt = await youtubeClient();
  if (yt) {
    try {
      const info = await yt.getBasicInfo(videoId);
      title = info.basic_info?.title || ''; channel = info.basic_info?.author || ''; description = info.basic_info?.short_description || ''; duration = info.basic_info?.duration || null;
    } catch (err) { /* lecture de la page ci-dessous */ }
    try {
      const thread = await yt.getComments(videoId);
      for (const c of (thread.contents || []).slice(0, 40)) {
        const text = textOf(c.comment?.content) || '';
        if (text) comments.push(text);
      }
    } catch (err) { /* commentaires indisponibles */ }
  }
  if (!description) {
    const html = await fetchHtml(`https://www.youtube.com/watch?v=${videoId}`, YT_COOKIE);
    const player = jsonAfter(html, 'ytInitialPlayerResponse');
    const d = player?.videoDetails;
    if (!d) throw new HttpError(502, 'Vidéo YouTube illisible (privée, supprimée, ou page de consentement).');
    title = d.title || title; channel = d.author || channel; description = d.shortDescription || ''; duration = Number(d.lengthSeconds) || duration;
  }
  const best = bestTracklist(description, comments);
  return {
    kind: 'set', service: 'youtube', title: clean(title), subtitle: clean(channel), cover, duration, source: best.source, tracks: capped(best.tracks),
    single: best.tracks.length ? null : ytVideoTrack(title, channel, duration),
    note: yt ? '' : 'Commentaires non lus : la bibliothèque youtubei.js n\'est pas installée (seule la description est lue).'
  };
}

async function youtubeFromUrl(url) {
  const { list, video } = youtubeIds(url);
  if (video) return youtubeSet(video);
  if (list) return youtubePlaylist(list);
  throw new HttpError(400, 'Lien YouTube non reconnu : colle le lien d\'une playlist ou d\'une vidéo (set).');
}

// =============================================================================
// ENTRÉE
// =============================================================================

/**
 * Lit un lien (ou un identifiant de profil Deezer) : profil, playlist / album, ou set.
 * @param {string} input
 */
async function inspect(input) {
  const text = String(input || '').trim();
  if (!text) throw new HttpError(400, 'Colle un lien de playlist, de profil ou de set.');
  if (/^\d{3,15}$/.test(text)) return deezerProfile(text); // identifiant de profil Deezer seul
  if (/^spotify:/.test(text)) return spotifyFromUrl(text);
  let url;
  try { url = new URL(text); } catch (e) { throw new HttpError(400, 'Ce n\'est pas un lien : colle une adresse complète qui commence par https:// (ou ton identifiant de profil Deezer).'); }
  if (!/^https?:$/.test(url.protocol)) throw new HttpError(400, 'Lien non pris en charge.');
  const href = url.href;
  try {
    if (isHost(href, 'deezer.com', 'deezer.page.link')) return await deezerFromUrl(href);
    if (isHost(href, 'soundcloud.com')) return await soundCloudFromUrl(href);
    if (isHost(href, 'spotify.com', 'spotify.link')) return await spotifyFromUrl(href);
    if (isHost(href, 'music.apple.com', 'itunes.apple.com')) return await appleFromUrl(href);
    if (isHost(href, 'youtube.com', 'youtu.be')) return await youtubeFromUrl(href);
  } catch (err) {
    if (err instanceof HttpError) throw err;
    log(`⚠️ Playlists et sets : lecture impossible de ${url.hostname} (${err.message}).`);
    throw new HttpError(502, `Lecture impossible (${err.response ? `réponse ${err.response.status} de ${url.hostname}` : err.message}).`);
  }
  throw new HttpError(400, 'Lien non pris en charge. Liens acceptés : Deezer, SoundCloud, Spotify, YouTube, Apple Music.');
}

/** Ouvre une liste d'un profil (référence « deezer:playlist:123 », « soundcloud:playlist:123 », « soundcloud:likes:123 »). */
async function open(ref) {
  const m = String(ref || '').match(/^(deezer|soundcloud):(playlist|likes):(\d+)$/);
  if (!m) throw new HttpError(400, 'Liste inconnue.');
  const [, service, kind, id] = m;
  try {
    if (service === 'deezer') return await deezerCollection('playlist', id);
    if (kind === 'likes') return await scLikes(id);
    return await scPlaylist(await scGet(`playlists/${id}`));
  } catch (err) {
    if (err instanceof HttpError) throw err;
    throw new HttpError(502, `Lecture impossible (${err.message}).`);
  }
}

module.exports = { inspect, open, parseTracklist, parseTracklistLine, bestTracklist, _test: { jsonAfter, deepFind, youtubeIds } };
