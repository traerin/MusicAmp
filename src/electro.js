/**
 * Mode de recherche « électro » (page Accueil) : label, BPM, genre / style et tonalité.
 *
 * Aucune source gratuite ne donne tout ; on en interroge donc plusieurs en parallèle et on FUSIONNE les résultats morceau par morceau :
 *   - Beatport (lecture de ses pages, voir beatport.js) : BPM, tonalité, genres, label, nom du mix. La plus riche, mais aussi la plus
 *     fragile : si le site refuse la requête ou change sa page, elle est simplement absente (les autres sources continuent) ;
 *   - Deezer : filtres « label » et « BPM » faits par Deezer lui-même, puis BPM, label et genres lus sur la fiche du morceau / de l'album ;
 *   - MusicBrainz : albums d'un label, genres (tags) ; ni BPM ni tonalité.
 * Une information que personne n'a donnée reste vide (null). Avec « masquer les morceaux dont l'info est inconnue » (par défaut),
 * un morceau dont le BPM / la tonalité / le genre / le label n'est pas connu est écarté dès qu'on filtre dessus ; le nombre d'écartés est renvoyé.
 */
const i18n = require('./i18n');
const axios = require('axios');
const config = require('./config');
const { log } = require('./logger');
const { safeCleanTitle, getCachedCoverUrl, proxyPreviewUrl, yearOf } = require('./helpers');
const { searchBeatport, searchBeatportFiltered, apiReady: beatportApiReady } = require('./beatport');

const MAX_TRACKS = 60;
const MAX_ALBUMS = 25;
const DEEZER_DETAIL_CONCURRENCY = 5;
const MAX_VALUES = 8;            // labels / genres acceptés par recherche
const DEEZER_MAX_VARIANTS = 4;   // requêtes Deezer en parallèle (une par label)
const DETAIL_CACHE_MAX = 3000;

// =============================================================================
// TONALITÉS : « A minor », « F#m », « 8A »… -> code Camelot (8A) ; sert à comparer et à trier
// =============================================================================

// Pour chaque note (do = 0 … si = 11) : numéro Camelot en mineur (lettre A) et en majeur (lettre B)
const CAMELOT_MINOR = [5, 12, 7, 2, 9, 4, 11, 6, 1, 8, 3, 10];
const CAMELOT_MAJOR = [8, 3, 10, 5, 12, 7, 2, 9, 4, 11, 6, 1];
const NOTE_INDEX = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 };
const NOTE_NAMES = ['C', 'C♯', 'D', 'E♭', 'E', 'F', 'F♯', 'G', 'A♭', 'A', 'B♭', 'B'];

/** « 8A » (ou « 8a », « 08 A ») -> « 8A » ; « A minor », « F#m », « Bb major », « Ebm » -> code Camelot ; sinon null. */
function toCamelot(value) {
  const text = String(value || '').replace(/[♯]/g, '#').replace(/[♭]/g, 'b').trim();
  if (!text) return null;

  const camelot = text.match(/^0?([1-9]|1[0-2])\s*([AB])$/i);
  if (camelot) return `${Number(camelot[1])}${camelot[2].toUpperCase()}`;

  const note = text.match(/^([A-G])\s*([#b]?)\s*[- ]?\s*(m|min|minor|mineur|maj|major|majeur)?$/i);
  if (!note) return null;
  let index = NOTE_INDEX[note[1].toUpperCase()];
  if (note[2] === '#') index += 1;
  if (note[2] === 'b') index -= 1; // « b » minuscule = bémol (« Bb », « Ebm ») ; la note si s'écrit « B » en majuscule
  index = (index + 12) % 12;
  // « Bm » est un si mineur ; « B » seul ou « Bmaj » un si majeur ; « Bb » (si bémol) est lu avant le « m » éventuel
  const mode = (note[3] || '').toLowerCase();
  const minor = mode === 'm' || mode.startsWith('min');
  return minor ? `${CAMELOT_MINOR[index]}A` : `${CAMELOT_MAJOR[index]}B`;
}

/** « 8A » -> « La mineur » (affichage). */
function camelotToName(code) {
  const match = /^(\d{1,2})([AB])$/.exec(code || '');
  if (!match) return null;
  const table = match[2] === 'A' ? CAMELOT_MINOR : CAMELOT_MAJOR;
  const index = table.indexOf(Number(match[1]));
  return index < 0 ? null : `${NOTE_NAMES[index]} ${match[2] === 'A' ? 'min' : 'maj'}`;
}

/** Tonalités qui se mixent bien : la même, la même avec l'autre lettre (A↔B) et ±1 sur la roue. */
function compatibleKeys(code) {
  const match = /^(\d{1,2})([AB])$/.exec(code || '');
  if (!match) return [];
  const n = Number(match[1]);
  const wrap = (x) => ((x - 1 + 12) % 12) + 1;
  const other = match[2] === 'A' ? 'B' : 'A';
  return [`${n}${match[2]}`, `${n}${other}`, `${wrap(n - 1)}${match[2]}`, `${wrap(n + 1)}${match[2]}`];
}

// =============================================================================
// CRITÈRES
// =============================================================================

/** Nettoie les paramètres reçus (texte court, BPM entre 40 et 250, tonalités reconnues). Label, genre et tonalité peuvent être plusieurs (OU). */
function cleanElectro(raw = {}) {
  const text = (v) => String(v || '').replace(/["\\]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 100);
  const bpm = (v) => { const n = parseInt(v, 10); return Number.isFinite(n) && n >= 40 && n <= 250 ? n : null; };
  // Une valeur seule ou une liste (paramètre répété) -> liste sans doublon (insensible à la casse), au plus `max` valeurs
  const list = (v, convert, max) => {
    const out = [];
    const seen = new Set();
    for (const entry of [].concat(v === undefined || v === null ? [] : v)) {
      const value = convert(entry);
      if (!value || seen.has(value.toLowerCase())) continue;
      seen.add(value.toLowerCase());
      out.push(value);
      if (out.length >= max) break;
    }
    return out;
  };

  const criteria = {
    q: text(Array.isArray(raw.q) ? raw.q[0] : raw.q),
    labels: list(raw.label, text, MAX_VALUES),
    genres: list(raw.genre, text, MAX_VALUES),
    bpmMin: bpm(raw.bpmMin),
    bpmMax: bpm(raw.bpmMax),
    keys: list(raw.key, (v) => toCamelot(v) || '', 24),
    keyCompatible: raw.keyCompatible === '1' || raw.keyCompatible === true,
    strict: raw.strict !== '0' && raw.strict !== false
  };
  if (criteria.bpmMin && criteria.bpmMax && criteria.bpmMin > criteria.bpmMax) [criteria.bpmMin, criteria.bpmMax] = [criteria.bpmMax, criteria.bpmMin];
  return criteria;
}

/** Tonalités acceptées (codes Camelot) : celles choisies, plus leurs voisines si « compatibles » est coché. */
const acceptedKeys = (c) => [...new Set(c.keys.flatMap((k) => (c.keyCompatible ? compatibleKeys(k) : [k])))];

const hasCriteria = (c) => Boolean(c.q || c.labels.length || c.genres.length || c.bpmMin || c.bpmMax || c.keys.length);

const norm = (value) => safeCleanTitle(String(value || '')).replace(/\s+/g, ' ');

// =============================================================================
// DEEZER
// =============================================================================

const detailCache = new Map(); // « track:id » / « album:id » -> données utiles (évite de redemander les mêmes fiches)
const remember = (key, value) => {
  if (detailCache.size >= DETAIL_CACHE_MAX) detailCache.delete(detailCache.keys().next().value);
  detailCache.set(key, value);
  return value;
};

async function deezerJson(url, params, timeout = 4000) {
  const { data } = await axios.get(url, { params, timeout });
  if (data && data.error) throw new Error(data.error.message || 'Deezer a répondu une erreur');
  return data;
}

/** Exécute `fn` sur chaque élément, `limit` à la fois. */
async function inBatches(list, limit, fn) {
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, list.length) }, async () => {
    while (next < list.length) { const i = next++; await fn(list[i], i); }
  });
  await Promise.all(workers);
}

async function trackDetail(id) {
  const key = `track:${id}`;
  if (detailCache.has(key)) return detailCache.get(key);
  try {
    const d = await deezerJson(`https://api.deezer.com/track/${id}`, undefined, 3000);
    return remember(key, { bpm: Number(d.bpm) > 0 ? Math.round(Number(d.bpm)) : null, year: yearOf(d.release_date), albumId: d.album?.id ? String(d.album.id) : null });
  } catch (err) {
    return { bpm: null, year: null, albumId: null }; // un échec n'est pas mémorisé
  }
}

async function albumDetail(id) {
  if (!id) return { label: null, genres: [] };
  const key = `album:${id}`;
  if (detailCache.has(key)) return detailCache.get(key);
  try {
    const d = await deezerJson(`https://api.deezer.com/album/${id}`, undefined, 3000);
    return remember(key, { label: String(d.label || '').trim() || null, genres: (d.genres?.data || []).map((g) => g.name).filter(Boolean) });
  } catch (err) {
    return { label: null, genres: [] };
  }
}

/**
 * Morceaux Deezer : les filtres « label » et « BPM » sont envoyés à Deezer, puis chaque fiche donne BPM, année, label et genres.
 * Plusieurs labels (ou, sans autre critère, plusieurs genres) = une requête par valeur, résultats réunis (OU).
 */
async function searchDeezer(c) {
  const base = [];
  if (c.q) base.push(c.q);
  if (c.bpmMin) base.push(`bpm_min:"${c.bpmMin}"`);
  if (c.bpmMax) base.push(`bpm_max:"${c.bpmMax}"`);

  let variants;
  if (c.labels.length) variants = c.labels.slice(0, DEEZER_MAX_VARIANTS).map((label) => [...base, `label:"${label}"`]);
  else if (base.length) variants = [base];
  else variants = c.genres.slice(0, DEEZER_MAX_VARIANTS).map((genre) => [genre]); // le genre seul : Deezer le cherche comme du texte
  if (!variants.length) return [];

  const limit = variants.length > 1 ? 15 : 25;
  const responses = await Promise.allSettled(variants.map((parts) => deezerJson('https://api.deezer.com/search/track', { q: parts.join(' '), limit }, 5000)));
  const answered = responses.filter((r) => r.status === 'fulfilled');
  if (!answered.length) throw responses[0].reason;
  const seenIds = new Set();
  const found = answered.flatMap((r) => r.value.data || []).filter((item) => (seenIds.has(item.id) ? false : seenIds.add(item.id)));
  const tracks = found.map((item) => ({
    id: String(item.id),
    type: 'track',
    source: 'deezer',
    title: item.title || 'Titre inconnu',
    artist: item.artist ? item.artist.name : 'Artiste inconnu',
    artistId: item.artist ? String(item.artist.id) : null,
    album: item.album ? item.album.title : 'Single / Inconnu',
    albumId: item.album?.id ? String(item.album.id) : null, // page album (Deezer)
    year: null,
    cover: getCachedCoverUrl(item.album?.cover_xl || item.album?.cover_big || item.album?.cover_medium || item.album?.cover || null),
    preview: item.preview ? proxyPreviewUrl(item.preview) : null,
    bpm: null,
    keyName: null,
    genres: [],
    label: null,
    _albumId: item.album?.id ? String(item.album.id) : null
  }));

  await inBatches(tracks, DEEZER_DETAIL_CONCURRENCY, async (track) => {
    const detail = await trackDetail(track.id);
    track.bpm = detail.bpm;
    track.year = detail.year;
    const album = await albumDetail(detail.albumId || track._albumId);
    track.label = album.label;
    track.genres = album.genres;
  });
  tracks.forEach((t) => { delete t._albumId; });
  return tracks;
}

// =============================================================================
// MUSICBRAINZ : albums d'un label / d'un genre, morceaux d'un genre
// =============================================================================

const quoted = (value) => `"${String(value).replace(/(["\\])/g, '\\$1')}"`;

async function queryMusicBrainz(index, query) {
  const { data } = await axios.get(`https://musicbrainz.org/ws/2/${index}/`, {
    params: { query, fmt: 'json', limit: MAX_ALBUMS },
    headers: config.MUSICBRAINZ_HEADERS,
    timeout: 12000
  });
  return data;
}

const tagsOf = (entity) => (entity.tags || []).filter((t) => t && t.name).sort((a, b) => (b.count || 0) - (a.count || 0)).map((t) => t.name);
const creditName = (entity) => entity['artist-credit']?.[0]?.name || 'Artiste inconnu';
const creditArtistId = (entity) => entity['artist-credit']?.[0]?.artist?.id || null;

async function searchMusicBrainz(c, type) {
  // Ni BPM ni tonalité chez MusicBrainz : inutile de l'interroger quand on en demande
  if (c.bpmMin || c.bpmMax || c.keys.length) return [];
  const out = [];

  const anyOf = (field, values) => (values.length === 1 ? `${field}:${quoted(values[0])}` : `${field}:(${values.map(quoted).join(' OR ')})`);

  if (type !== 'track' && (c.q || c.labels.length || c.genres.length)) {
    const parts = [];
    if (c.q) parts.push(`(${quoted(c.q)})`);
    if (c.labels.length) parts.push(anyOf('label', c.labels));
    if (c.genres.length) parts.push(anyOf('tag', c.genres));
    parts.push('status:official');
    const data = await queryMusicBrainz('release', parts.join(' AND '));
    for (const rel of data.releases || []) {
      out.push({
        id: rel.id,
        type: 'album',
        source: 'musicbrainz',
        title: rel.title || 'Album inconnu',
        artist: creditName(rel),
        artistId: creditArtistId(rel),
        year: yearOf(rel.date),
        cover: getCachedCoverUrl(`https://coverartarchive.org/release/${rel.id}/front-500`),
        preview: null,
        bpm: null,
        keyName: null,
        genres: tagsOf(rel),
        label: rel['label-info']?.[0]?.label?.name || null,
        _score: rel.score || 0
      });
    }
  }

  if (type !== 'album' && !c.labels.length && (c.q || c.genres.length)) {
    const parts = [];
    if (c.q) parts.push(`(${quoted(c.q)})`);
    if (c.genres.length) parts.push(anyOf('tag', c.genres));
    const data = await queryMusicBrainz('recording', parts.join(' AND '));
    for (const rec of data.recordings || []) {
      const release = rec.releases?.[0];
      out.push({
        id: rec.id,
        type: 'track',
        source: 'musicbrainz',
        title: rec.title || 'Titre inconnu',
        artist: creditName(rec),
        artistId: creditArtistId(rec),
        album: release ? release.title : 'Single / Inconnu',
        year: yearOf(release?.date),
        cover: release ? getCachedCoverUrl(`https://coverartarchive.org/release/${release.id}/front-500`) : null,
        preview: null,
        bpm: null,
        keyName: null,
        genres: tagsOf(rec),
        label: null,
        _score: rec.score || 0
      });
    }
  }
  return out;
}

// =============================================================================
// FUSION, FILTRES, TRI
// =============================================================================

/** Clé de fusion d'un morceau : artiste + titre (le nom du mix reste dans le titre : deux mixes différents restent deux lignes). */
const mergeKey = (item) => `${item.type}|${norm(item.artist)}|${norm(item.title)}`;

const PRIORITY = { deezer: 0, beatport: 1, musicbrainz: 2 }; // fiche de base : Deezer (page d'album, pochette), puis Beatport

/** Regroupe les mêmes morceaux venus de plusieurs sources : la fiche de base est complétée par les infos des autres. */
function mergeItems(lists) {
  const groups = new Map();
  for (const item of lists.flat()) {
    const key = mergeKey(item);
    const group = groups.get(key);
    if (!group) { groups.set(key, [item]); continue; }
    group.push(item);
  }

  return [...groups.values()].map((group) => {
    group.sort((a, b) => (PRIORITY[a.source] ?? 9) - (PRIORITY[b.source] ?? 9));
    const base = { ...group[0] };
    base.sources = [...new Set(group.map((g) => g.source))];
    for (const other of group.slice(1)) {
      if (base.bpm == null && other.bpm != null) base.bpm = other.bpm;
      if (!base.keyName && other.keyName) base.keyName = other.keyName;
      if (!base.label && other.label) base.label = other.label;
      if (!base.preview && other.preview) base.preview = other.preview;
      if (!base.year && other.year) base.year = other.year;
      base.genres = [...new Set([...(base.genres || []), ...(other.genres || [])])];
      if (!base.sourceUrl && other.sourceUrl) base.sourceUrl = other.sourceUrl;
    }
    // Le BPM de Beatport est en général plus fiable que celui de Deezer (analyse du DJ) : il l'emporte quand les deux existent
    const beatport = group.find((g) => g.source === 'beatport');
    if (beatport && beatport.bpm != null) base.bpm = beatport.bpm;
    base.key = toCamelot(base.keyName);
    if (!base.keyName && base.key) base.keyName = camelotToName(base.key);
    return base;
  });
}

/** Un morceau passe-t-il les filtres ? Renvoie null (oui) ou le critère qui l'écarte ('bpm', 'key', 'genre', 'label') + si c'est « info inconnue ». */
function failedFilter(item, c) {
  const unknown = (name) => (c.strict ? { name, unknown: true } : null);

  if (c.bpmMin || c.bpmMax) {
    if (item.bpm == null) { const u = unknown('bpm'); if (u) return u; }
    else if ((c.bpmMin && item.bpm < c.bpmMin) || (c.bpmMax && item.bpm > c.bpmMax)) return { name: 'bpm', unknown: false };
  }
  if (c.keys.length) {
    if (!item.key) { const u = unknown('key'); if (u) return u; }
    else if (!acceptedKeys(c).includes(item.key)) return { name: 'key', unknown: false };
  }
  if (c.genres.length) {
    const wanted = c.genres.map(norm);
    if (!item.genres || !item.genres.length) { const u = unknown('genre'); if (u) return u; }
    else if (!item.genres.some((g) => wanted.some((w) => norm(g).includes(w) || w.includes(norm(g))))) return { name: 'genre', unknown: false };
  }
  if (c.labels.length) {
    const wanted = c.labels.map(norm);
    if (!item.label) { const u = unknown('label'); if (u) return u; }
    else if (!wanted.some((w) => norm(item.label).includes(w) || w.includes(norm(item.label)))) return { name: 'label', unknown: false };
  }
  return null;
}

/** Plus de sources d'accord = plus fiable ; puis ordre d'arrivée (Deezer, Beatport, MusicBrainz). */
function rank(items) {
  return items.map((item, i) => ({ item, i })).sort((a, b) => (b.item.sources.length - a.item.sources.length) || (a.i - b.i)).map((x) => x.item);
}

// =============================================================================
// RECHERCHE
// =============================================================================

/**
 * @param {object} raw paramètres de la requête (voir cleanElectro)
 * @param {'all'|'album'|'track'} type
 * @returns {Promise<{results: object[], info: object}>}
 */
async function searchElectro(raw, type = 'all') {
  const c = cleanElectro(raw);
  if (!hasCriteria(c)) return { results: [], info: { sources: {}, hidden: {} } };
  log(`${i18n.t('log.electronic_search_x_type_x', JSON.stringify(c), type)}`);

  const wantTracks = type !== 'album';
  const status = {};
  const run = async (name, task) => {
    try {
      const items = await task();
      status[name] = { ok: true, count: items.length };
      return items;
    } catch (err) {
      log(`${i18n.t('log.electronic_search_x_x', name, err.message)}`);
      status[name] = { ok: false, error: err.message };
      return [];
    }
  };

  // Beatport cherche par texte : on lui donne tout ce qu'on sait (texte libre, label, genre) puis les filtres s'appliquent ici
  const beatportFilters = Boolean(c.bpmMin || c.bpmMax || c.keys.length || c.labels.length || c.genres.length); // l'API Beatport filtre elle-même (sinon : texte)
  const beatportQuery = [c.q, c.labels[0], c.genres[0]].filter(Boolean).join(' ');
  const [deezer, beatport, musicbrainz] = await Promise.all([
    wantTracks ? run('deezer', () => searchDeezer(c)) : [],
    wantTracks && beatportQuery ? run('beatport', () => (beatportFilters && beatportApiReady()
      ? searchBeatportFiltered(c, acceptedKeys(c))
      : searchBeatport(beatportQuery))) : [],
    run('musicbrainz', () => searchMusicBrainz(c, type))
  ]);

  const asked = Object.keys(status);
  if (asked.length && asked.every((name) => !status[name].ok)) throw new Error('Aucune source n\'a répondu');

  const merged = rank(mergeItems([deezer, beatport, musicbrainz])).filter((item) => (type === 'all' ? true : item.type === type));

  const hidden = {};
  const kept = [];
  for (const item of merged) {
    const failed = failedFilter(item, c);
    if (!failed) { kept.push(item); continue; }
    const bucket = hidden[failed.name] || (hidden[failed.name] = { unknown: 0, mismatch: 0 });
    bucket[failed.unknown ? 'unknown' : 'mismatch'] += 1;
  }

  const albums = kept.filter((i) => i.type === 'album').slice(0, MAX_ALBUMS);
  const tracks = kept.filter((i) => i.type === 'track').slice(0, MAX_TRACKS);
  const results = [...tracks, ...albums].map((item) => { const { _score, ...rest } = item; return rest; });
  return { results, info: { sources: status, hidden } };
}

module.exports = { searchElectro, cleanElectro, toCamelot, camelotToName, compatibleKeys, mergeItems, failedFilter };
