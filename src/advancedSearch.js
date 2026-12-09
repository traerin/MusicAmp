/**
 * Recherche avancée (page Accueil) : interroge MusicBrainz avec des champs précis
 * (artiste, album, titre, années, type, live, pays, label, genre, éditions officielles).
 *
 * MusicBrainz est la seule source qui sait faire ces recherches par champ : Deezer et SoundCloud
 * ne sont donc pas interrogés ici. Les résultats ont le même format que la recherche normale
 * (voir catalog.js) : { id, type, source, title, artist, artistId, album?, year, cover, preview }.
 */
const i18n = require('./i18n');
const axios = require('axios');
const config = require('./config');
const { log } = require('./logger');
const { yearOf, safeCleanTitle, getCachedCoverUrl } = require('./helpers');
const { searchResultFeaturing } = require('./credits');

const COVER_ART_ARCHIVE = 'https://coverartarchive.org';
const PAGE_SIZE = 25; // par type de résultat (albums / morceaux) ; pas de pagination en mode avancé
const KINDS = { album: 'Album', ep: 'EP', single: 'Single', compilation: 'Compilation' };

/** Valeur entre guillemets pour une requête Lucene (guillemets et antislashs protégés). */
const quoted = (value) => `"${String(value).replace(/(["\\])/g, '\\$1')}"`;

/** Nettoie les paramètres reçus : texte court, années à 4 chiffres, pays sur 2 lettres, listes de valeurs connues. */
function cleanCriteria(raw = {}) {
  const text = (v) => String(v || '').replace(/\s+/g, ' ').trim().slice(0, 100);
  const year = (v) => (/^\d{4}$/.test(String(v || '').trim()) ? String(v).trim() : '');
  const country = String(raw.country || '').trim().toUpperCase();

  const criteria = {
    artist: text(raw.artist),
    album: text(raw.album),
    title: text(raw.title),
    label: text(raw.label),
    tag: text(raw.tag),
    country: /^[A-Z]{2}$/.test(country) ? country : '',
    yearFrom: year(raw.yearFrom),
    yearTo: year(raw.yearTo),
    kind: Object.keys(KINDS).includes(raw.kind) ? raw.kind : '',
    live: ['only', 'exclude'].includes(raw.live) ? raw.live : '',
    official: raw.official !== '0' && raw.official !== false
  };
  if (criteria.yearFrom && criteria.yearTo && criteria.yearFrom > criteria.yearTo) {
    [criteria.yearFrom, criteria.yearTo] = [criteria.yearTo, criteria.yearFrom];
  }
  return criteria;
}

/** Au moins un critère de recherche (les options « type », « live » et « officielles » ne suffisent pas à elles seules). */
const hasSearchCriteria = (c) => Boolean(c.artist || c.album || c.title || c.label || c.tag || c.country || c.yearFrom || c.yearTo);

/**
 * Construit la requête Lucene de MusicBrainz.
 * @param {'release'|'recording'} index
 * @param {boolean} withDates mettre la fourchette d'années dans la requête (sinon on filtre ensuite côté serveur)
 */
function buildQuery(c, index, withDates = true) {
  const parts = [];
  if (c.artist) parts.push(`artist:${quoted(c.artist)}`);
  if (index === 'release' && c.album) parts.push(`release:${quoted(c.album)}`);
  if (index === 'recording') {
    if (c.title) parts.push(`recording:${quoted(c.title)}`);
    if (c.album) parts.push(`release:${quoted(c.album)}`);
  }
  if (c.tag) parts.push(`tag:${quoted(c.tag)}`);
  if (c.label && index === 'release') parts.push(`label:${quoted(c.label)}`);
  if (c.country) parts.push(`country:${c.country}`);
  if (c.official) parts.push('status:official');
  if (c.kind === 'compilation') parts.push('secondarytype:compilation');
  else if (c.kind) parts.push(`primarytype:${KINDS[c.kind]}`);

  if (withDates && (c.yearFrom || c.yearTo)) {
    // Les dates MusicBrainz sont « 2001 », « 2001-03 » ou « 2001-03-12 » : on prend large en fin de fourchette
    parts.push(`date:[${c.yearFrom || '0000'} TO ${c.yearTo ? `${c.yearTo}-12-31` : '9999'}]`);
  }
  if (c.live === 'only') parts.push('secondarytype:live');
  if (c.live === 'exclude') parts.push('NOT secondarytype:live');

  return parts.join(' AND ');
}

const creditName = (entity) => entity['artist-credit']?.[0]?.name || 'Artiste inconnu';
const creditArtistId = (entity) => entity['artist-credit']?.[0]?.artist?.id || null;

/** Une requête MusicBrainz. Si la fourchette d'années est refusée, on réessaie sans elle (filtrée ensuite). */
async function queryMusicBrainz(index, criteria) {
  const url = (withDates) =>
    `https://musicbrainz.org/ws/2/${index}/?query=${encodeURIComponent(buildQuery(criteria, index, withDates))}&fmt=json&limit=${PAGE_SIZE}`;
  const options = { headers: config.MUSICBRAINZ_HEADERS, timeout: 12000 };
  const hasDates = Boolean(criteria.yearFrom || criteria.yearTo);

  try {
    return (await axios.get(url(true), options)).data;
  } catch (err) {
    if (!hasDates || err.response?.status !== 400) throw err;
    log(i18n.t('log.year_range_refused_by_musicbrainz_trying'));
    return (await axios.get(url(false), options)).data;
  }
}

const releaseToItem = (rel) => ({
  id: rel.id,
  type: 'album',
  source: 'musicbrainz',
  title: rel.title || 'Album inconnu',
  artist: creditName(rel),
  featuring: searchResultFeaturing(rel, rel.title),
  artistId: creditArtistId(rel),
  year: yearOf(rel.date),
  cover: getCachedCoverUrl(`${COVER_ART_ARCHIVE}/release/${rel.id}/front-500`),
  preview: null,
  _score: rel.score || 0
});

const recordingToItem = (rec) => {
  const release = rec.releases?.[0];
  return {
    id: rec.id,
    type: 'track',
    source: 'musicbrainz',
    title: rec.title || 'Titre inconnu',
    artist: creditName(rec),
    featuring: searchResultFeaturing(rec, rec.title),
    artistId: creditArtistId(rec),
    album: release ? release.title : 'Single / Inconnu',
    albumId: release?.id || null, // page album (MusicBrainz)
    year: yearOf(release?.date),
    cover: release ? getCachedCoverUrl(`${COVER_ART_ARCHIVE}/release/${release.id}/front-500`) : null,
    preview: null,
    _score: rec.score || 0
  };
};

/** Garde le meilleur résultat par (type, artiste, titre) : un album a souvent des dizaines d'éditions. Année = la plus ancienne connue. */
function dedupe(items) {
  const groups = new Map();
  for (const item of items) {
    const key = `${item.type}|${safeCleanTitle(item.artist)}|${safeCleanTitle(item.title)}`;
    const kept = groups.get(key);
    if (!kept) {
      groups.set(key, item);
      continue;
    }
    const years = [kept.year, item.year].map((y) => parseInt(y, 10)).filter(Boolean);
    const best = item._score > kept._score ? item : kept;
    best.year = years.length ? String(Math.min(...years)) : best.year;
    groups.set(key, best);
  }
  return [...groups.values()];
}

/**
 * @param {object} rawCriteria paramètres de la requête (voir cleanCriteria)
 * @param {'all'|'album'|'track'} type
 */
async function searchAdvanced(rawCriteria, type = 'all') {
  const criteria = cleanCriteria(rawCriteria);
  if (!hasSearchCriteria(criteria)) return [];

  // Un titre de morceau ne s'applique qu'aux morceaux ; un label qu'aux albums (l'index des morceaux n'a pas ce champ)
  const wantAlbums = (type === 'all' || type === 'album') && !criteria.title;
  const wantTracks = (type === 'all' || type === 'track') && !criteria.label;

  log(`${i18n.t('log.musicbrainz_advanced_search_x_type_x', JSON.stringify(criteria), type)}`);

  const run = (label, task) => task.catch((err) => {
    log(`${i18n.t('log.advanced_search_error_x_x', label, err.message)}`);
    return null; // distingue « erreur » de « aucun résultat »
  });

  const [releases, recordings] = await Promise.all([
    wantAlbums ? run('albums', queryMusicBrainz('release', criteria)) : [],
    wantTracks ? run('morceaux', queryMusicBrainz('recording', criteria)) : []
  ]);

  // Les deux requêtes demandées ont échoué : on le signale plutôt que d'afficher « aucun résultat »
  const asked = [wantAlbums, wantTracks].filter(Boolean).length;
  const failed = [wantAlbums && releases === null, wantTracks && recordings === null].filter(Boolean).length;
  if (asked > 0 && failed === asked) throw new Error('MusicBrainz injoignable');

  let items = [
    ...((releases && releases.releases) || []).map(releaseToItem),
    ...((recordings && recordings.recordings) || []).map(recordingToItem)
  ];

  // Filet de sécurité sur la fourchette d'années (quand MusicBrainz ne l'a pas appliquée)
  const from = parseInt(criteria.yearFrom, 10);
  const to = parseInt(criteria.yearTo, 10);
  if (from || to) {
    items = items.filter((item) => {
      const year = parseInt(item.year, 10);
      if (!year) return true;
      return (!from || year >= from) && (!to || year <= to);
    });
  }

  return dedupe(items).sort((a, b) => b._score - a._score);
}

// =============================================================================
// LISTE DES GENRES (celle de MusicBrainz, pour la liste déroulante)
// =============================================================================

const GENRES_CACHE_MS = 24 * 60 * 60 * 1000;
const GENRE_PAGE = 100;
const FALLBACK_GENRES = ["rock", "pop", "hip hop", "electronic", "house", "techno", "drum and bass", "dance", "funk", "soul", "rhythm and blues", "reggae", "ska", "jazz", "blues", "classical", "soundtrack", "folk", "country", "heavy metal", "punk", "indie rock", "alternative rock", "chanson", "latin", "afrobeat", "world music", "ambient", "disco", "gospel", "trip hop", "dub", "children's music"];
let genresCache = { list: null, at: 0, loading: null };

/** Genres officiels de MusicBrainz : liste complète en texte (1 requête), sinon pages JSON de 100, sinon liste de secours. */
async function fetchGenres() {
  const options = { headers: config.MUSICBRAINZ_HEADERS, timeout: 15000 };

  try {
    const { data } = await axios.get('https://musicbrainz.org/ws/2/genre/all?fmt=txt', { ...options, responseType: 'text' });
    const names = String(data).split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
    if (names.length > 50) return names;
  } catch (err) {
    log(`${i18n.t('log.musicbrainz_genre_list_text_unavailable_x', err.message)}`);
  }

  try {
    const names = [];
    for (let offset = 0; offset < 5000; offset += GENRE_PAGE) {
      const { data } = await axios.get(`https://musicbrainz.org/ws/2/genre/all?fmt=json&limit=${GENRE_PAGE}&offset=${offset}`, options);
      const page = (data.genres || []).map((g) => g.name).filter(Boolean);
      names.push(...page);
      if (page.length < GENRE_PAGE || names.length >= (data['genre-count'] || Infinity)) break;
      await new Promise((resolve) => setTimeout(resolve, 1100)); // MusicBrainz : 1 requête par seconde
    }
    if (names.length > 50) return names;
  } catch (err) {
    log(`${i18n.t('log.musicbrainz_genre_list_json_unavailable_x', err.message)}`);
  }

  return null;
}

/** Genres triés, mémorisés 24 h. En cas d'échec : liste de secours (réessayée 10 min plus tard). */
async function getGenres() {
  const now = Date.now();
  if (genresCache.list && now - genresCache.at < genresCache.ttl) return genresCache.list;
  if (genresCache.loading) return genresCache.loading;

  genresCache.loading = (async () => {
    const fetched = await fetchGenres();
    const list = [...new Set(fetched || FALLBACK_GENRES)].sort((a, b) => a.localeCompare(b, 'en', { sensitivity: 'base' }));
    genresCache = { list, at: Date.now(), ttl: fetched ? GENRES_CACHE_MS : 10 * 60 * 1000, loading: null };
    log(fetched ? `${i18n.t('server.x_musicbrainz_genres_loaded', list.length)}` : i18n.t('server.musicbrainz_genres_unreachable_fallback_list_use'));
    return list;
  })().finally(() => { genresCache.loading = null; });
  return genresCache.loading;
}

module.exports = { getGenres, searchAdvanced, cleanCriteria, buildQuery, hasSearchCriteria };
