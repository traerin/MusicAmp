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
 *   docker exec musicamp node scripts/test-import-sources.js <lien>
 *
 * Format renvoyé :
 *   { kind: 'profile', service, title, cover, lists: [{ ref, title, count, cover, group: 'loved'|'own'|'followed'|'likes', owner }] }
 *   { kind: 'collection', service, title, subtitle, cover, tracks: [{ artist, title, album, duration }], warning? }
 *   { kind: 'set', service, title, cover, duration, source: 'description'|'comments'|'', tracks: [{ time, seconds, artist, title, label, unknown }],
 *     audio? : référence pour la reconnaissance audio (SoundCloud : « soundcloud:track:123 », voir setRecognition.js) }
 */
const i18n = require('./i18n');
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

// Rapprochement de deux lignes d'une même tracklist écrites différemment (casse, accents, « (Original Mix) », « feat. »)
const normKey = (x) => String(x || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '')
  .replace(/\((?:original|extended|radio|club)\s*(?:mix|edit|version)?\)/g, ' ').replace(/\b(feat|ft|featuring)\b.*$/, ' ')
  .replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, ' ').trim();
const sameTrack = (a, b) => {
  const ta = normKey(a.title); const tb = normKey(b.title);
  if (!ta || ta !== tb) return false;
  const aa = normKey(a.artist); const ab = normKey(b.artist);
  return !aa || !ab || aa === ab || aa.split(' ')[0] === ab.split(' ')[0] || aa.includes(ab) || ab.includes(aa);
};

/**
 * Fusionne plusieurs tracklists du même set (description, tracklists postées en commentaire, morceaux nommés dans des
 * commentaires placés dans le set) en une seule, la plus complète :
 *   - la plus longue sert de base ;
 *   - un morceau déjà présent n'est pas répété (son heure est complétée si elle manquait) ;
 *   - un morceau placé à l'heure d'une ligne « ID » (à 90 s près) remplace cet ID ;
 *   - les autres sont ajoutés (champ addedFrom), à leur place dans le set s'ils ont une heure, sinon à la fin.
 * @param {Array<{source: string, tracks: object[], extra?: object}>} lists `extra` : champs ajoutés aux lignes de cette liste
 * @returns {{ source: string, tracks: object[], added: number, filled: number }}
 */
function mergeTracklists(lists) {
  const usable = lists.filter((l) => l && Array.isArray(l.tracks) && l.tracks.length);
  if (!usable.length) return { source: '', tracks: [], added: 0, filled: 0 };
  const base = usable.reduce((a, b) => (b.tracks.length > a.tracks.length ? b : a));
  const out = base.tracks.map((t) => ({ ...t, ...(base.extra || {}) }));
  let added = 0; let filled = 0;
  for (const l of usable) {
    if (l === base) continue;
    for (const t0 of l.tracks) {
      if (t0.unknown) continue;
      const t = { ...t0, ...(l.extra || {}) };
      const same = out.find((x) => !x.unknown && sameTrack(x, t));
      if (same) { if (!Number.isFinite(same.seconds) && Number.isFinite(t.seconds)) { same.seconds = t.seconds; same.time = t.time; } continue; }
      const id = Number.isFinite(t.seconds) ? out.find((x) => x.unknown && Number.isFinite(x.seconds) && Math.abs(x.seconds - t.seconds) <= 90) : null;
      if (id) { Object.assign(id, { ...t, time: id.time || t.time, seconds: id.seconds, unknown: false, filledFrom: l.source }); filled++; continue; }
      out.push({ ...t, addedFrom: l.source }); added++;
    }
  }
  // Dans l'ordre du set : chaque ligne sans heure reste juste après la précédente ; les ajouts sans heure vont à la fin
  let last = -1;
  const keyed = out.map((t, k) => {
    if (Number.isFinite(t.seconds)) { last = t.seconds; return { t, key: t.seconds, k }; }
    return { t, key: t.addedFrom ? Infinity : last + 0.001 * (k + 1), k };
  });
  if (out.some((t) => Number.isFinite(t.seconds))) keyed.sort((a, b) => a.key - b.key || a.k - b.k);
  return { source: base.source, tracks: keyed.map((x) => x.t), added, filled };
}

/** Tracklist d'un set : description et commentaires fusionnés (voir mergeTracklists). */
function bestTracklist(description, comments = []) {
  return mergeTracklists([
    { source: 'description', tracks: parseTracklist(description) },
    ...comments.map((c) => ({ source: 'comments', tracks: parseTracklist(c) }))
  ]);
}

// =============================================================================
// DEEZER (API publique)
// =============================================================================

async function deezerGet(path, params) {
  const { data } = await axios.get(path.startsWith('http') ? path : `https://api.deezer.com/${path}`, { params, timeout: 20000 });
  if (data && data.error) {
    const e = new HttpError(data.error.code === 800 || data.error.code === 803 ? 404 : 400, data.error.message || data.error.type || i18n.t('server.deezer_error'));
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
  try { user = await deezerGet(`user/${encodeURIComponent(userId)}`); } catch (err) { throw new HttpError(404, i18n.t('server.deezer_profile_not_found_check_the')); }
  let lists = [];
  try { lists = await deezerAll(`user/${encodeURIComponent(userId)}/playlists`); } catch (err) {
    throw new HttpError(403, i18n.t('server.this_deezer_profile_s_playlists_are'));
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
  if (!m) throw new HttpError(400, i18n.t('server.deezer_link_not_recognized_paste_the'));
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
    if (err.response?.status === 404) throw new HttpError(404, i18n.t('server.soundcloud_link_not_found_deleted_private'));
    throw err;
  }
  if (!data || !data.kind) throw new HttpError(400, i18n.t('server.soundcloud_link_not_recognized'));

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
  throw new HttpError(400, i18n.t('server.soundcloud_link_not_supported_profile_playlist'));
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
/**
 * Commentaires d'un set SoundCloud : chacun est attaché à un instant du set (champ « timestamp », en ms ; absent pour un
 * commentaire général). Renvoie { long, timed, named } :
 *   - long  : textes longs ou sur plusieurs lignes (une tracklist complète postée en commentaire) ;
 *   - timed : commentaires courts placés dans le set ({ at, time, user, text }), affichés sous le morceau joué à ce moment ;
 *   - named : morceaux nommés dans un commentaire court (« Artiste - Titre » posté à 34:12), proposés pour une ligne « ID ».
 */
function scComments(list) {
  const long = []; const timed = []; const named = [];
  const clock = (s) => { const h = Math.floor(s / 3600); const m = Math.floor((s % 3600) / 60); const x = Math.floor(s % 60); return h ? `${h}:${String(m).padStart(2, '0')}:${String(x).padStart(2, '0')}` : `${m}:${String(x).padStart(2, '0')}`; };
  for (const c of Array.isArray(list) ? list : []) {
    const body = String((c && c.body) || '').trim();
    if (!body) continue;
    if (body.includes('\n') || body.length > 80) { long.push(body); continue; }
    if (c.timestamp == null || c.timestamp === '') continue; // commentaire général, sans instant
    const ms = Number(c.timestamp);
    if (!Number.isFinite(ms) || ms < 0) continue;
    const at = Math.round(ms / 1000);
    const item = { at, time: clock(at), user: clean(c.user && c.user.username).slice(0, 60), text: clean(body).slice(0, 200) };
    timed.push(item);
    // Un morceau nommé : « Artiste - Titre », pas une question (« ID ? », « c'est quoi ? »), pas une simple réaction
    if (/\?|^\s*@|\bid\b/i.test(body)) continue;
    const line = parseTracklistLine(body.replace(/^\s*(it'?s|c'?est|this is|track\s*:)\s*/i, '')
      .replace(/\s*(je crois|je pense|i think|i guess|maybe|peut-être|non\s*\?|!+|\s+(?:🔥|❤️|💥)+)\s*$/i, '').trim());
    const REACTION = /^(amazing|banger|tune|fire|love|wow|great|nice|sick|insane|merci|thanks?|top|incroyable|magnifique|g[ée]nial|trop bien|dingue|lourd)\b/i;
    if (line && (REACTION.test(line.artist || '') || REACTION.test(line.title || ''))) continue; // réaction, pas un morceau
    if (line && line.artist && line.title && !line.unknown && line.artist.length <= 60 && line.title.length <= 100) named.push({ at, time: item.time, user: item.user, artist: line.artist, title: line.title });
  }
  timed.sort((a, b) => a.at - b.at); named.sort((a, b) => a.at - b.at);
  return { long, timed: timed.slice(0, 400), named: named.slice(0, 200) };
}

async function scSet(track) {
  let cm = { long: [], timed: [], named: [] };
  try {
    cm = scComments(await scCollection(`tracks/${track.id}/comments`, { threaded: 0, filter_replies: 0, limit: 200 }));
  } catch (err) { /* commentaires illisibles : la description suffit souvent */ }
  // Description + tracklists postées en commentaire + morceaux nommés dans un commentaire placé dans le set (à vérifier : pas cochés)
  const named = cm.named.map((n) => ({ time: n.time, seconds: n.at, artist: n.artist, title: n.title, doubtful: true, fromComment: n.user || true }));
  let best = mergeTracklists([
    { source: 'description', tracks: parseTracklist(track.description || '') },
    ...cm.long.map((c) => ({ source: 'comments', tracks: parseTracklist(c) })),
    { source: 'timed_comments', tracks: named.length >= 2 || parseTracklist(track.description || '').length ? named : [] }
  ]);
  if (best.source === 'timed_comments' && named.length < 2) best = { source: '', tracks: [], added: 0, filled: 0 };
  return {
    kind: 'set', service: 'soundcloud', title: clean(track.title), subtitle: track.user?.username || '', cover: scCover(track),
    duration: track.duration ? Math.round(track.duration / 1000) : null, source: best.source, tracks: capped(best.tracks), added: best.added || 0, filled: best.filled || 0,
    comments: cm.timed, commentTracks: cm.named,
    single: best.tracks.length ? null : scTrack(track), // pas de tracklist : le morceau lui-même peut être importé
    audio: `soundcloud:track:${track.id}` // reconnaissance audio possible (voir setRecognition.js)
  };
}

// =============================================================================
// SPOTIFY (page publique « embed » : pas de compte)
// =============================================================================

async function spotifyFromUrl(url) {
  const m = url.match(/^spotify:(playlist|album|track):(\w+)/) || url.match(/spotify\.com\/(?:intl-[a-z]+\/)?(playlist|album|track|user)\/([\w.-]+)/);
  if (!m) throw new HttpError(400, i18n.t('server.spotify_link_not_recognized_paste_the'));
  const [, kind, id] = m;
  if (kind === 'user') {
    throw new HttpError(400, i18n.t('server.spotify_no_longer_allows_listing_a'));
  }
  const html = await fetchHtml(`https://open.spotify.com/embed/${kind}/${id}`);
  const raw = html.match(/<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/)?.[1];
  if (!raw) throw new HttpError(502, i18n.t('server.spotify_page_unreadable_its_layout_may'));
  const data = JSON.parse(raw);
  const entity = data?.props?.pageProps?.state?.data?.entity || deepFind(data, (o) => Array.isArray(o.trackList))[0] || null;
  if (!entity) throw new HttpError(502, i18n.t('server.spotify_page_unreadable_private_playlist_or'));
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
    if (!songs.length) throw new HttpError(404, i18n.t('server.apple_music_album_not_found_in'));
    return {
      kind: 'collection', service: 'apple', title: info.collectionName || '', subtitle: info.artistName || '', cover: (info.artworkUrl100 || '').replace('100x100', '300x300') || null,
      tracks: capped(songs.map((s) => ({ artist: s.artistName, title: s.trackName, album: s.collectionName, duration: s.trackTimeMillis ? Math.round(s.trackTimeMillis / 1000) : null })))
    };
  }
  if (!/\/playlist\//.test(u.pathname)) throw new HttpError(400, i18n.t('server.apple_music_link_not_recognized_paste'));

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
  if (!tracks.length) throw new HttpError(502, i18n.t('server.apple_music_playlist_unreadable_it_may'));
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
    } catch (err) { log(`${i18n.t('log.youtube_playlist_via_youtubei_js_can', err.message)}`); }
  }
  // Sans youtubei.js : la page de la playlist (les 100 premières vidéos)
  const html = await fetchHtml(`https://www.youtube.com/playlist?list=${encodeURIComponent(listId)}`, YT_COOKIE);
  const data = jsonAfter(html, 'ytInitialData');
  if (!data) throw new HttpError(502, i18n.t('server.youtube_playlist_unreadable_private_or_consent'));
  const videos = deepFind(data, (o) => o.playlistVideoRenderer).map((o) => o.playlistVideoRenderer);
  const title = textOf(deepFind(data, (o) => o.playlistMetadataRenderer)[0]?.playlistMetadataRenderer?.title) || clean((html.match(/<meta property="og:title" content="([^"]*)"/) || [])[1] || '');
  const tracks = videos.map((v) => ytVideoTrack(textOf(v.title), textOf(v.shortBylineText), Number(v.lengthSeconds) || null));
  if (!tracks.length) throw new HttpError(502, i18n.t('server.no_playable_video_in_this_youtube'));
  const result = { kind: 'collection', service: 'youtube', title, subtitle: '', cover: null, tracks: capped(tracks) };
  if (tracks.length >= 100) result.warning = 'Seules les 100 premières vidéos sont lues sans la bibliothèque youtubei.js (docker exec musicamp npm install youtubei.js).';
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
    if (!d) throw new HttpError(502, i18n.t('server.youtube_video_unreadable_private_deleted_or'));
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
  throw new HttpError(400, i18n.t('server.youtube_link_not_recognized_paste_the'));
}

// =============================================================================
// MIXCLOUD (set : mixcloud.com/<auteur>/<émission>/)
// =============================================================================
// Seulement la tracklist PUBLIÉE par Mixcloud (ou écrite dans la description). Pas d'écoute : Mixcloud chiffre son flux pour
// empêcher qu'on le récupère, et MusicAmp ne contourne pas cette protection (même règle que pour YouTube).

const MC_QUERY = `query($lookup: CloudcastLookup!) { cloudcast(lookup: $lookup) { name description audioLength
  picture { url } owner { displayName username }
  sections { __typename ... on TrackSection { artistName songName startSeconds } ... on ChapterSection { chapter startSeconds } } } }`;
const mcClock = (s) => { const h = Math.floor(s / 3600); const m = Math.floor((s % 3600) / 60); const x = Math.floor(s % 60); return h ? `${h}:${String(m).padStart(2, '0')}:${String(x).padStart(2, '0')}` : `${m}:${String(x).padStart(2, '0')}`; };
/** Tracklist Mixcloud (« sections ») → morceaux au format de la page ; un chapitre « Artiste - Titre » est lu comme une ligne. */
function mcTracks(sections) {
  const out = [];
  for (const sec of Array.isArray(sections) ? sections : []) {
    const at = Number.isFinite(Number(sec.startSeconds ?? sec.start_time)) ? Number(sec.startSeconds ?? sec.start_time) : null;
    const time = at == null ? '' : mcClock(at);
    const artist = clean(sec.artistName || sec.track?.artist?.name || '');
    const title = clean(sec.songName || sec.track?.name || '');
    if (artist || title) { out.push({ time, seconds: at, artist, title }); continue; }
    if (sec.chapter) { const line = parseTracklistLine(`${time} ${sec.chapter}`); if (line) out.push(line); }
  }
  return out;
}
async function mixcloudFromUrl(url) {
  const parts = new URL(url).pathname.split('/').filter(Boolean).map(decodeURIComponent);
  if (parts.length < 2 || ['discover', 'live', 'upload', 'select', 'dashboard'].includes(parts[0])) throw new HttpError(400, i18n.t('server.mixcloud_link_of_a_show_expected'));
  const [username, slug] = parts;
  let cc = null; let sections = null;
  try { // API publique de la page web (GraphQL) : tracklist comprise
    const { data } = await axios.post('https://app.mixcloud.com/graphql', { query: MC_QUERY, variables: { lookup: { username, slug } } }, { timeout: 15000, headers: { ...BROWSER_HEADERS, 'Content-Type': 'application/json', Origin: 'https://www.mixcloud.com', Referer: url } });
    cc = data && data.data && data.data.cloudcast; if (cc) sections = cc.sections;
  } catch (err) { /* API ci-dessous */ }
  let rest = null;
  if (!cc || !Array.isArray(sections) || !sections.length) {
    try { rest = (await axios.get(`https://api.mixcloud.com/${encodeURIComponent(username)}/${encodeURIComponent(slug)}/`, { timeout: 15000, headers: BROWSER_HEADERS })).data; } catch (err) {
      if (!cc) { if (err.response && err.response.status === 404) throw new HttpError(404, i18n.t('server.mixcloud_show_not_found')); throw err; }
    }
    if (rest && Array.isArray(rest.sections) && rest.sections.length) sections = rest.sections;
  }
  const title = clean((cc && cc.name) || (rest && rest.name) || slug);
  const description = String((cc && cc.description) || (rest && rest.description) || '');
  // Tracklist publiée par Mixcloud et tracklist écrite dans la description : fusionnées (la plus complète)
  const best = mergeTracklists([{ source: 'mixcloud', tracks: mcTracks(sections) }, { source: 'description', tracks: parseTracklist(description) }]);
  const tracks = best.tracks; const source = best.source;
  return {
    kind: 'set', service: 'mixcloud', title, subtitle: clean((cc && cc.owner && cc.owner.displayName) || (rest && rest.user && rest.user.name) || username),
    cover: (cc && cc.picture && cc.picture.url) || (rest && rest.pictures && (rest.pictures.extra_large || rest.pictures.large)) || null,
    duration: Number((cc && cc.audioLength) || (rest && rest.audio_length)) || null, source, tracks: capped(tracks), single: null, audio: null,
    note: tracks.length ? '' : i18n.t('server.mixcloud_no_tracklist')
  };
}

// =============================================================================
// LE MÊME SET AILLEURS (SoundCloud, YouTube, Mixcloud) : ses tracklists complètent celle du set ouvert
// =============================================================================
// Recherche par le nom du DJ et le titre ; un résultat n'est gardé que si sa durée est presque la même (2 %, ou 2 min au moins)
// et que son titre partage l'essentiel des mots. Chaque version trouvée est lue comme un lien collé (description, commentaires,
// tracklist publiée). Gardé 6 h. Le calage des heures n'est pas fait : la page compare simplement les morceaux (doublons retirés).

const RELATED_TTL = 6 * 3600 * 1000;
// Versions écartées par l'utilisateur (« Exclure ») : pour chaque set, les liens à ne plus proposer. data/related-excluded.json
const EXCLUDED_FILE = require('path').join(require('path').dirname(process.env.SETTINGS_FILE || require('path').join(__dirname, '..', 'data', 'settings.json')), 'related-excluded.json');
let excluded = null;
const loadExcluded = () => { if (!excluded) { try { excluded = JSON.parse(require('fs').readFileSync(EXCLUDED_FILE, 'utf8')) || {}; } catch (e) { excluded = {}; } } return excluded; };
function saveExcluded() {
  const fs = require('fs');
  fs.mkdirSync(require('path').dirname(EXCLUDED_FILE), { recursive: true });
  const tmp = `${EXCLUDED_FILE}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(loadExcluded())); fs.renameSync(tmp, EXCLUDED_FILE);
}
/** Clé d'un set pour ses exclusions : son lien (sans « https:// » ni « www. »), sinon son titre et sa durée. */
const originKey = (set) => (set.url ? normKey(String(set.url).replace(/^https?:\/\/(www\.)?/, '')) : `${normKey(set.title)}|${Math.round(Number(set.duration) || 0)}`);
/** Exclut (ou rétablit) une version trouvée pour ce set. `found` : { url, title, service }. */
function excludeRelated(set = {}, found = {}, on = true) {
  const url = String(found.url || '').slice(0, 1000);
  if (!/^https?:\/\//.test(url)) throw new HttpError(400, i18n.t('server.link_not_supported'));
  const all = loadExcluded(); const k = originKey(set);
  const list = (all[k] || []).filter((x) => x.url !== url);
  if (on) list.push({ url, title: clean(found.title).slice(0, 200), service: String(found.service || '').slice(0, 20), at: Date.now() });
  if (list.length) all[k] = list; else delete all[k];
  saveExcluded();
  return { excluded: list };
}
const relatedMemo = new Map();
const STOP = new Set(['the', 'and', 'live', 'set', 'mix', 'at', 'from', 'in', 'on', 'of', 'de', 'du', 'la', 'le', 'les', 'des', 'et', 'au', 'dj', 'b2b', 'x', 'vs', 'feat', 'ft', 'full', 'hd', 'official', 'video', 'audio', 'podcast', 'episode']);
const words = (x) => normKey(x).split(' ').filter((w) => w.length > 1 && !STOP.has(w) && !/^\d{1,2}$/.test(w));
/** Part des mots importants du titre d'origine qu'on retrouve dans l'autre (nom du DJ compris). */
function titleOverlap(origin, other) {
  const a = [...new Set(words(origin))]; if (!a.length) return 0;
  const b = new Set(words(other));
  return a.filter((w) => b.has(w)).length / a.length;
}
// Une version remise en ligne est souvent coupée au début ou à la fin : 4 % ou 5 min d'écart acceptés
const closeDuration = (a, b) => !a || !b || Math.abs(a - b) <= Math.max(300, 0.04 * Math.max(a, b));
/**
 * Lit un titre de set et en sépare les parties utiles à la recherche du même set ailleurs :
 *   « [Tribalism] Roulita (full recording) @ essaim, Paris / 15Mai2026 »
 *     → artistes « Roulita », lieu « essaim », ville « Paris », série « Tribalism », date 15/05/2026 ; le reste est jeté.
 *   « Spekki Webu & Woody92 at UFO II - Dekmantel Festival 2025 » → artistes « Spekki Webu & Woody92 », lieu « UFO II - Dekmantel Festival ».
 * Entre crochets : série, collectif ou label. Entre parenthèses : jeté si ce n'est que du remplissage (« full recording »,
 * « live », « HD »…), sinon lu comme le reste. La ville (après une virgule) n'est qu'un indice faible : elle ne suffit pas seule.
 * @returns {{ artists: string, place: string, city: string, series: string, date: string }}
 */
const MONTHS = 'jan(?:v|vier|uary)?|f[eé]v(?:rier)?|feb(?:ruary)?|mar(?:s|ch)?|avr(?:il)?|apr(?:il)?|mai|may|juin?|june|juil(?:let)?|july?|ao[uû]t?|aug(?:ust)?|sept?(?:embre|ember)?|oct(?:obre|ober)?|nov(?:embre|ember)?|d[eé]c(?:embre)?|dec(?:ember)?';
const FILLER = /^(?:full|complete|entire)?\s*(?:recording|recorded|record|set|dj\s*set|live\s*set|live|mix|hd|4k|hq|audio|video|official|extended|uncut|stream|livestream|replay|part\s*\d+|pt\.?\s*\d+|vol\.?\s*\d+|\d+\s*(?:h|hours?|heures?))$/i;
/**
 * Date lue dans un titre (« 15Mai2026 », « 15/05/2026 », « 12.03.2024 », « 2021-03-20 », « August 2019 », « 15.05.26 », « 2025 »)
 * → { y, m, d } (m et d absents si inconnus) ; null si rien. Jour avant le mois (habitude européenne) quand c'est ambigu.
 */
const MONTH_NUM = [/^jan/, /^f[eé]v|^feb/, /^mar/, /^avr|^apr/, /^mai|^may/, /^juin|^jun/, /^juil|^jul/, /^ao[uû]|^aug/, /^sep/, /^oct/, /^nov/, /^d[eé]c/];
function parseDate(text) {
  const x = String(text || '').toLowerCase();
  const year = (y) => { const n = Number(y); return n < 100 ? 2000 + n : n; };
  const monthOf = (w) => { const k = MONTH_NUM.findIndex((re) => re.test(w)); return k >= 0 ? k + 1 : 0; };
  let m = /(\d{4})[./-](\d{1,2})[./-](\d{1,2})/.exec(x);
  if (m) return { y: +m[1], m: +m[2], d: +m[3] };
  m = /\b(\d{1,2})[./-](\d{1,2})[./-](\d{2,4})\b/.exec(x);
  if (m) return { y: year(m[3]), m: +m[2], d: +m[1] };
  m = new RegExp(`\\b(\\d{1,2})(?:st|nd|rd|th|er)?[\\s./-]*(${MONTHS})\\.?[\\s./-]*(\\d{2,4})?`).exec(x);
  if (m && monthOf(m[2])) return { y: m[3] ? year(m[3]) : 0, m: monthOf(m[2]), d: +m[1] };
  m = new RegExp(`\\b(${MONTHS})\\.?\\s*(\\d{1,2})?(?:st|nd|rd|th)?,?\\s*(\\d{4})`).exec(x);
  if (m && monthOf(m[1])) return { y: +m[3], m: monthOf(m[1]), ...(m[2] ? { d: +m[2] } : {}) };
  m = /\b(19|20)\d{2}\b/.exec(x);
  return m ? { y: +m[0] } : null;
}
/** Deux dates de titre compatibles (même soirée) : même année, et si les deux ont un jour, 2 jours d'écart au plus. */
function sameDate(a, b) {
  if (!a || !b) return true;
  if (a.y && b.y && a.y !== b.y) return false;
  if (a.m && b.m && a.d && b.d && a.y && b.y) return Math.abs(Date.UTC(a.y, a.m - 1, a.d) - Date.UTC(b.y, b.m - 1, b.d)) <= 2 * 864e5;
  if (a.m && b.m && a.m !== b.m && !(a.d && b.d && Math.abs(a.m - b.m) === 1)) return false;
  return true;
}
function parseSetTitle(title) {
  let t = ` ${String(title || '')} `;
  const series = [];
  t = t.replace(/\[([^\]]{1,60})\]|\{([^}]{1,60})\}/g, (m, a, b) => { series.push((a || b).trim()); return ' '; });
  t = t.replace(/\(([^)]{1,80})\)/g, (m, a) => (FILLER.test(a.trim()) ? ' ' : ` ${a} `));
  // « Boiler Room: Peggy Gou », « Cercle: … », « Essential Mix: … » : série en tête, suivie d'un deux-points collé
  t = t.replace(/^\s*([^:|@\[\]()]{2,40}?):\s+(?=\S)/, (m, a) => { series.push(a.trim()); return ' '; });
  // Dates : 15Mai2026, 15 mai 2026, 15/05/2026, 2026-05-15, May 15th 2025 ; l'année seule est gardée à part
  let date = '';
  const dateRe = new RegExp(`\\b\\d{1,2}(?:st|nd|rd|th|er)?[\\s./-]*(?:${MONTHS})\\.?[\\s./-]*(?:\\d{2,4})?\\b|\\b(?:${MONTHS})\\.?\\s*\\d{1,2}(?:st|nd|rd|th)?,?\\s*(?:\\d{4})?\\b|\\b\\d{1,2}[./-]\\d{1,2}[./-]\\d{2,4}\\b|\\b\\d{4}[./-]\\d{1,2}[./-]\\d{1,2}\\b`, 'gi');
  t = t.replace(dateRe, (m) => { date = date || m.trim(); return ' '; });
  t = t.replace(/\b(19|20)\d{2}\b/g, (m) => { date = date || m; return ' '; });
  // Artistes | lieu : premier séparateur « @ », « at », « live at », « chez », « - », « | », « // », « / », « : »
  const sep = /\s+(?:live\s+(?:at|@|from|in)|recorded\s+(?:at|@)|at|@|chez|from|presents|pres\.?)\s+|\s*@\s*|\s+[-–—|:]+\s+|\s*\/\/+\s*|\s+\/\s+/i;
  const m = sep.exec(t);
  let artists = m ? t.slice(0, m.index) : t;
  let place = m ? t.slice(m.index + m[0].length) : '';
  let city = '';
  const comma = place.indexOf(',');
  if (comma >= 0) { city = place.slice(comma + 1); place = place.slice(0, comma); }
  const tidy = (x) => x.replace(/\s*[\/|,:–—-]+\s*$/g, '').replace(/^\s*[\/|,:–—-]+\s*/g, '').replace(/\s+/g, ' ').trim();
  artists = tidy(artists.split(/\s+(?:live|dj\s*set|set|mix)\s*$/i)[0]);
  place = tidy(place.replace(/\s+[\/|].*$/, '').replace(/^\s*(?:live|dj\s*set|set|mix)\s*(?:at|@|from|in)?\s+/i, ''));
  city = tidy(city.replace(/\s+[\/|].*$/, ''));
  return { artists, place, city, series: series.join(' '), date };
}

async function searchSoundCloudSets(q) {
  const data = await scGet('search/tracks', { q, limit: 20 });
  return (data.collection || []).filter((t) => t && t.permalink_url).map((t) => ({ service: 'soundcloud', url: t.permalink_url, title: clean(t.title), subtitle: t.user?.username || '', duration: t.duration ? Math.round(t.duration / 1000) : null, cover: scCover(t), uploadedAt: Date.parse(t.display_date || t.created_at || '') || 0 }));
}
async function searchMixcloudSets(q) {
  const { data } = await axios.get('https://api.mixcloud.com/search/', { params: { q, type: 'cloudcast', limit: 20 }, timeout: 15000, headers: BROWSER_HEADERS });
  return (data.data || []).filter((c) => c && c.url).map((c) => ({ service: 'mixcloud', url: c.url, title: clean(c.name), subtitle: clean(c.user && c.user.name), duration: Number(c.audio_length) || null, cover: (c.pictures && (c.pictures.large || c.pictures.medium)) || null, uploadedAt: Date.parse(c.created_time || '') || 0 }));
}
async function searchYouTubeSets(q) {
  const yt = await youtubeClient();
  if (!yt) return [];
  const r = await yt.search(q, { type: 'video' });
  const list = r.videos || r.results || [];
  return list.filter((v) => v && (v.id || v.video_id)).slice(0, 20).map((v) => {
    const id = v.id || v.video_id;
    return { service: 'youtube', url: `https://www.youtube.com/watch?v=${id}`, title: clean(textOf(v.title)), subtitle: clean(textOf(v.author && v.author.name) || ''), duration: Number(v.duration && v.duration.seconds) || null, cover: `https://i.ytimg.com/vi/${id}/hqdefault.jpg` };
  });
}

/**
 * Autres versions du même set. `set` : { service, url, title, subtitle, duration }. Renvoie { sets: [{ service, url, title,
 * subtitle, duration, cover, score, tracks }], failed: [service…] } (seulement les versions qui ont des morceaux à apporter
 * ou dont la correspondance est sûre).
 */
async function relatedSets(set = {}) {
  const title = clean(set.title).slice(0, 200);
  if (!title) return { sets: [], failed: [] };
  const key = `${normKey(set.url || '')}|${normKey(title)}|${set.duration || 0}`;
  // Versions exclues par l'utilisateur : retirées à chaque demande (même d'un résultat gardé en mémoire), et listées pour « Rétablir »
  const off = loadExcluded()[originKey(set)] || [];
  const withoutExcluded = (v) => ({ ...v, sets: v.sets.filter((x) => !off.some((o) => o.url === x.url)), excluded: off });
  const hit = relatedMemo.get(key);
  if (hit && Date.now() - hit.at < RELATED_TTL) return withoutExcluded(hit.value);
  const dj = clean(set.subtitle).slice(0, 80);
  const q = (normKey(title).includes(normKey(dj)) || !dj ? title : `${dj} ${title}`).slice(0, 150);
  const origin = `${dj} ${title}`;
  const djWords = words(dj);
  // Recherches de la plus large à la plus précise : les moteurs des plateformes veulent souvent TOUS les mots ; un titre complet
  // (« … at UFO II - Dekmantel Festival 2025 ») ne trouve alors pas « … b2b … @ Dekmantel »
  const parsed = parseSetTitle(title);
  const artists = words(parsed.artists).filter((w) => !FILLER.test(w));
  const venue = words(parsed.place).filter((w) => !/^[ivx]+$/.test(w));
  const series = words(parsed.series);
  const cityWords = words(parsed.city);
  const rest = [...venue, ...series];
  const shortTitle = [parsed.artists, parsed.place].filter(Boolean).join(' ');
  const queries = [...new Set([
    artists.length && venue.length ? `${artists.join(' ')} ${venue.slice(0, 2).join(' ')}` : '',
    artists.length && series.length ? `${artists.join(' ')} ${series[0]}` : '',
    artists.join(' '),
    shortTitle && shortTitle !== title ? shortTitle : '',
    q
  ].filter(Boolean))].slice(0, 4);
  const sameUrl = (u) => normKey(u).replace(/^https? /, '') === normKey(set.url || '').replace(/^https? /, '');
  // Par plateforme : erreur éventuelle (avec sa raison) et décompte à chaque étape, pour comprendre un « rien trouvé »
  const failed = []; const stats = {};
  const why = (e) => (e.response ? `HTTP ${e.response.status}` : (e.code || String(e.message || e).slice(0, 120)));
  const found = await Promise.all([['soundcloud', searchSoundCloudSets], ['youtube', searchYouTubeSets], ['mixcloud', searchMixcloudSets]].map(async ([svc, fn]) => {
    try {
      if (svc === 'youtube' && !(await youtubeClient())) { stats[svc] = { skipped: 'youtubei.js' }; return []; }
      // Toutes les recherches, résultats fusionnés (même lien = un seul) ; une recherche qui échoue après une autre réussie est ignorée
      const seen = new Map(); let ok = 0; let lastErr = null;
      for (const qq of queries) {
        try { for (const c of await fn(qq)) if (!seen.has(c.url)) seen.set(c.url, c); ok++; } catch (e) { lastErr = e; }
      }
      if (!ok && lastErr) throw lastErr;
      return [...seen.values()];
    } catch (e) { failed.push({ service: svc, error: why(e) }); log(i18n.t('log.related_sets_search_failed_x_x', svc, why(e))); return []; }
  }));
  // Même set : les artistes du titre s'y retrouvent (3 sur 4 au moins : « b2b », « & », orthographes) et quelques autres mots
  // en commun (lieu, événement) ; sans artistes repérés dans le titre : l'essentiel des mots, et le nom de la chaîne/du DJ
  const artistShare = (c) => { if (!artists.length) return 0; const w = new Set(words(`${c.subtitle} ${c.title}`)); return artists.filter((a) => w.has(a)).length / artists.length; };
  const titleOk = (c) => (artists.length ? artistShare(c) >= 0.75 : titleOverlap(origin, `${c.subtitle} ${c.title}`) >= 0.6);
  // Lieu / événement (« UFO », « Dekmantel ») : au moins un en commun, sinon c'est un autre set des mêmes artistes
  const GENERIC = new Set(['festival', 'stage', 'tent', 'night', 'edition', 'records', 'recordings', 'session', 'sessions', 'closing', 'opening']);
  const placeWords = [...new Set([...rest, ...djWords].filter((w) => !GENERIC.has(w) && !artists.includes(w) && !/^\d{4}$/.test(w) && !/^[ivx]+$/.test(w)))];
  const djOk = (c) => {
    const w = new Set(words(`${c.subtitle} ${c.title}`));
    // Un mot du lieu, de la série ou de la chaîne ; à défaut (rien de tout ça dans le titre), la ville suffit
    if (artists.length) return placeWords.length ? placeWords.some((p) => w.has(p)) : cityWords.length ? cityWords.some((p) => w.has(p)) : titleOverlap(origin, `${c.subtitle} ${c.title}`) >= 0.45;
    return !djWords.length || djWords.some((d) => w.has(d));
  };
  // Date de la soirée : un même artiste rejoue souvent la même soirée, des mois ou des années plus tard. Écartée : une version
  // datée d'un autre jour, ou mise en ligne avant la date du set d'origine (édition précédente). Sans date : gardée, signalée.
  const originDate = parseDate(parsed.date) || parseDate(title);
  const originDay = originDate && originDate.y && originDate.m && originDate.d ? Date.UTC(originDate.y, originDate.m - 1, originDate.d) : 0;
  const dateOk = (c) => {
    const d = parseDate(parseSetTitle(c.title).date || c.title);
    if (!sameDate(originDate, d)) return false;
    if (originDay && c.uploadedAt && c.uploadedAt < originDay - 2 * 864e5) return false;
    return true;
  };
  for (const [k, svc] of ['soundcloud', 'youtube', 'mixcloud'].entries()) {
    if (stats[svc] || failed.some((f) => f.service === svc)) continue;
    const list = found[k].filter((c) => !sameUrl(c.url));
    const dur = list.filter((c) => closeDuration(set.duration, c.duration));
    stats[svc] = { results: list.length, duration: dur.length, title: dur.filter(titleOk).length, dj: dur.filter((c) => titleOk(c) && djOk(c)).length, date: dur.filter((c) => titleOk(c) && djOk(c) && dateOk(c)).length };
  }
  const candidates = found.flat()
    .filter((c) => !sameUrl(c.url) && closeDuration(set.duration, c.duration) && dateOk(c))
    .map((c) => ({ ...c, score: titleOverlap(origin, `${c.subtitle} ${c.title}`) }))
    // Le nom du DJ (s'il est connu) doit apparaître dans le titre ou le nom de la chaîne : sinon, c'est un autre set du même lieu
    .filter((c) => titleOk(c) && djOk(c))
    .map((c) => ({ ...c, score: Math.max(c.score, artistShare(c)), ...(originDate && !parseDate(parseSetTitle(c.title).date || c.title) ? { dateUnknown: true } : {}) }))
    .sort((a, b) => b.score - a.score);
  // Deux au plus par plateforme ; chacune lue comme un lien collé (tracklists fusionnées)
  const per = {};
  const picked = candidates.filter((c) => (per[c.service] = (per[c.service] || 0) + 1) <= 2).slice(0, 6);
  const sets = [];
  for (const c of picked) {
    let tracks = [];
    try { const r = await inspect(c.url); if (r && r.kind === 'set') tracks = (r.tracks || []).filter((t) => !t.unknown); } catch (e) { /* version illisible : proposée quand même */ }
    sets.push({ ...c, score: Math.round(c.score * 100) / 100, tracks: tracks.map((t) => ({ artist: t.artist, title: t.title, ...(t.doubtful ? { doubtful: true } : {}) })) });
  }
  const value = { sets, failed, stats, query: queries.join(' · '), parsed };
  if (!failed.length) relatedMemo.set(key, { at: Date.now(), value }); // une plateforme en panne : on réessaiera à la prochaine ouverture
  if (relatedMemo.size > 200) relatedMemo.delete(relatedMemo.keys().next().value);
  return withoutExcluded(value);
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
  if (!text) throw new HttpError(400, i18n.t('server.paste_a_playlist_profile_or_set'));
  if (/^\d{3,15}$/.test(text)) return deezerProfile(text); // identifiant de profil Deezer seul
  if (/^spotify:/.test(text)) return spotifyFromUrl(text);
  let url;
  try { url = new URL(text); } catch (e) { throw new HttpError(400, i18n.t('server.this_is_not_a_link_paste')); }
  if (!/^https?:$/.test(url.protocol)) throw new HttpError(400, i18n.t('server.link_not_supported'));
  const href = url.href;
  try {
    if (isHost(href, 'deezer.com', 'deezer.page.link')) return await deezerFromUrl(href);
    if (isHost(href, 'soundcloud.com')) return await soundCloudFromUrl(href);
    if (isHost(href, 'spotify.com', 'spotify.link')) return await spotifyFromUrl(href);
    if (isHost(href, 'music.apple.com', 'itunes.apple.com')) return await appleFromUrl(href);
    if (isHost(href, 'youtube.com', 'youtu.be')) return await youtubeFromUrl(href);
    if (isHost(href, 'mixcloud.com')) return await mixcloudFromUrl(href);
  } catch (err) {
    if (err instanceof HttpError) throw err;
    log(`${i18n.t('log.playlists_and_sets_can_t_read', url.hostname, err.message)}`);
    throw new HttpError(502, `${i18n.t('server.unable_to_read_x', err.response ? `${i18n.t('server.response_x_from_x', err.response.status, url.hostname)}` : err.message)}`);
  }
  throw new HttpError(400, i18n.t('server.link_not_supported_accepted_links_deezer'));
}

/** Ouvre une liste d'un profil (référence « deezer:playlist:123 », « soundcloud:playlist:123 », « soundcloud:likes:123 »). */
async function open(ref) {
  const m = String(ref || '').match(/^(deezer|soundcloud):(playlist|likes):(\d+)$/);
  if (!m) throw new HttpError(400, i18n.t('server.unknown_list'));
  const [, service, kind, id] = m;
  try {
    if (service === 'deezer') return await deezerCollection('playlist', id);
    if (kind === 'likes') return await scLikes(id);
    return await scPlaylist(await scGet(`playlists/${id}`));
  } catch (err) {
    if (err instanceof HttpError) throw err;
    throw new HttpError(502, `${i18n.t('server.unable_to_read_x', err.message)}`);
  }
}

module.exports = { inspect, open, relatedSets, excludeRelated, parseTracklist, parseTracklistLine, bestTracklist, _test: { jsonAfter, deepFind, youtubeIds, mcTracks, scComments, mergeTracklists, sameTrack, titleOverlap, closeDuration, parseSetTitle, parseDate, sameDate } };
