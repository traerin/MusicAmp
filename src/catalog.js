/**
 * Catalogues musicaux externes : MusicBrainz, Deezer, SoundCloud.
 *
 * Ce module contient tout ce qui interroge ces API pour :
 *  - la recherche unifiée (searchAllSources),
 *  - le détail d'un album (fetchAlbumDetails),
 *  - la fiche d'un artiste (getArtistProfile).
 *
 * Les résultats des différentes sources sont ramenés à un format commun :
 *   { id, type: 'track'|'album', source, title, artist, artistId, album?, year, cover, preview }
 */
const i18n = require('./i18n');
const axios = require('axios');
const fuzzball = require('fuzzball');
const config = require('./config');
const { log } = require('./logger');
const {
  isUuid, yearOf, safeCleanTitle, getCachedCoverUrl, proxyPreviewUrl, pickCover
} = require('./helpers');

const { creditNames, searchResultFeaturing, releaseTrackFeaturing, deezerTrackFeaturing } = require('./credits');
const { cleanSoundCloudNames, catalogVariants, norm } = require('./trackNames');
const { searchYouTubeMusic } = require('./youtubeMusic');
const { searchBandcamp } = require('./bandcamp');
const { searchBeatport } = require('./beatport');
const settings = require('./settingsStore');

const COVER_ART_ARCHIVE = 'https://coverartarchive.org';
const DEFAULT_SOURCES = ['musicbrainz', 'soundcloud', 'deezer', 'youtubemusic', 'bandcamp', 'beatport'];

/** Exécute une recherche ; en cas d'erreur, la journalise et renvoie une liste vide. */
const orEmpty = (label, promise) =>
  promise.catch((err) => {
    log(`${i18n.t('log.error_x_x', label, err.message)}`);
    return [];
  });

/** Délai dépassé (axios, ou message d'une bibliothèque) ? */
const isTimeout = (err) => err && (err.code === 'ECONNABORTED' || err.code === 'ETIMEDOUT' || /timeout|délai/i.test(String(err.message || '')));

/**
 * Comme orEmpty, en mesurant la source (durée, nombre de résultats, erreur ou délai dépassé) dans `perf.sources`.
 * Sert au diagnostic des lenteurs : une ligne de log par recherche, et le détail renvoyé à la page.
 */
function timedSource(label, promise, perf) {
  const started = Date.now();
  const entry = { label, ms: 0, count: 0, error: '' };
  if (perf) perf.sources.push(entry);
  return promise
    .then((list) => { entry.count = Array.isArray(list) ? list.length : 0; return list; })
    .catch((err) => {
      entry.error = isTimeout(err) ? 'délai dépassé' : (err.response ? `HTTP ${err.response.status}` : (err.code || 'erreur'));
      log(`${i18n.t('log.error_x_x', label, err.message)}`);
      return [];
    })
    .finally(() => { entry.ms = Date.now() - started; });
}

// =============================================================================
// SOUNDCLOUD : récupération automatique du client_id
// =============================================================================

const CLIENT_ID_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const CLIENT_ID_RETRY_AFTER_FAILURE_MS = 10 * 60 * 1000; // si la récupération échoue, on réessaie 10 min plus tard
const MAX_SCRIPTS_TO_SCAN = 15;

let soundCloudClientId = config.SOUNDCLOUD_CLIENT_ID;
let lastClientIdFetch = 0;
let clientIdRefresh = null; // récupération en cours (partagée entre les recherches simultanées)

/**
 * Adresses des scripts de la page d'accueil SoundCloud, dans l'ordre où on doit les lire.
 * Le client_id se trouve dans l'un des scripts « a-v2.sndcdn.com/assets/... », en général
 * le dernier chargé. Leurs noms changent (ils ne contiennent plus forcément « app- » ou
 * « vendor- ») : on les lit donc tous, en commençant par la fin.
 */
function soundCloudScriptUrls(html) {
  const urls = [...new Set(html.match(/https?:\/\/[^"'\s<>]+\.js/g) || [])];
  const assets = urls.filter((url) => url.includes('sndcdn.com'));
  return (assets.length > 0 ? assets : urls.filter((url) => url.includes('app-') || url.includes('vendor-')))
    .reverse()
    .slice(0, MAX_SCRIPTS_TO_SCAN);
}

async function fetchSoundCloudClientId() {
  log(i18n.t('log.automatically_fetching_the_soundcloud_client_id'));
  const home = await axios.get('https://soundcloud.com', {
    headers: { 'User-Agent': config.BROWSER_USER_AGENT },
    timeout: 10000
  });

  for (const scriptUrl of soundCloudScriptUrls(home.data)) {
    try {
      const script = await axios.get(scriptUrl, { timeout: 5000 });
      const match = script.data.match(/client_id[:=]\s*["']([a-zA-Z0-9]{32})["']/);
      if (match && match[1]) return match[1];
    } catch (e) {
      // Ce script est illisible : on essaie le suivant
    }
  }
  return null;
}

/**
 * SoundCloud n'offre pas d'API publique : on lit le client_id dans les scripts
 * de leur site. Il est mis en cache 24 h ; en cas d'échec on garde l'ancien.
 * `force` ignore le cache (utilisé quand SoundCloud répond 401 : client_id périmé).
 */
async function getSoundCloudClientId(force = false) {
  const now = Date.now();
  if (!force && soundCloudClientId && now - lastClientIdFetch < CLIENT_ID_MAX_AGE_MS) {
    return soundCloudClientId;
  }

  if (!clientIdRefresh) {
    clientIdRefresh = fetchSoundCloudClientId()
      .then((id) => {
        if (id) {
          soundCloudClientId = id;
          lastClientIdFetch = Date.now();
          log(`${i18n.t('log.new_soundcloud_client_id_found_x', id)}`);
        } else {
          log(i18n.t('log.soundcloud_client_id_not_found_in'));
          // On ne retentera pas à chaque recherche : seulement dans 10 minutes
          lastClientIdFetch = Date.now() - CLIENT_ID_MAX_AGE_MS + CLIENT_ID_RETRY_AFTER_FAILURE_MS;
        }
      })
      .catch((err) => {
        log(`${i18n.t('log.can_t_dynamically_fetch_the_soundcloud', err.message)}`);
        lastClientIdFetch = Date.now() - CLIENT_ID_MAX_AGE_MS + CLIENT_ID_RETRY_AFTER_FAILURE_MS;
      })
      .finally(() => { clientIdRefresh = null; });
  }
  await clientIdRefresh;

  return soundCloudClientId || null; // aucun identifiant écrit en dur : sans client_id trouvé (ni SOUNDCLOUD_CLIENT_ID), SoundCloud est ignoré
}

/**
 * Lance une requête SoundCloud ; si elle répond 401 (client_id refusé, ou autre code de `retryStatuses`), on récupère
 * un client_id neuf et on réessaie une fois.
 */
async function withSoundCloudClientId(search, retryStatuses = [401]) {
  const clientId = await getSoundCloudClientId();
  if (!clientId) throw new Error('client_id SoundCloud indisponible (récupération automatique impossible ; SOUNDCLOUD_CLIENT_ID permet d\'en fournir un)');
  try {
    return await search(clientId);
  } catch (err) {
    if (!retryStatuses.includes(err.response?.status)) throw err;
    const freshId = await getSoundCloudClientId(true);
    if (!freshId || freshId === clientId) throw err;
    return search(freshId);
  }
}

// =============================================================================
// MUSICBRAINZ
// =============================================================================

const creditName = (entity) => entity['artist-credit']?.[0]?.name || 'Artiste inconnu';
const creditArtistId = (entity) => entity['artist-credit']?.[0]?.artist?.id || null;

/** Recherche d'albums (releases) et/ou de morceaux (recordings) sur MusicBrainz. */
async function searchMusicBrainz(query, type = 'all') {
  const headers = config.MUSICBRAINZ_HEADERS;
  const q = encodeURIComponent(query);
  const tasks = [];

  if (type === 'all' || type === 'album') {
    tasks.push(orEmpty('MusicBrainz (Album)',
      axios.get(`https://musicbrainz.org/ws/2/release/?query=${q}&fmt=json&limit=15`, { headers, timeout: 12000 })
        .then((res) => (res.data.releases || []).map((rel) => ({
          id: rel.id,
          type: 'album',
          source: 'musicbrainz',
          title: rel.title || 'Album inconnu',
          artist: creditName(rel),
          featuring: searchResultFeaturing(rel, rel.title), // autres artistes crédités sur l'album
          artistId: creditArtistId(rel),
          year: yearOf(rel.date),
          cover: getCachedCoverUrl(`${COVER_ART_ARCHIVE}/release/${rel.id}/front-500`),
          preview: null
        })))
    ));
  }

  if (type === 'all' || type === 'track') {
    tasks.push(orEmpty('MusicBrainz (Track)',
      axios.get(`https://musicbrainz.org/ws/2/recording/?query=${q}&fmt=json&limit=15`, { headers, timeout: 5000 })
        .then((res) => (res.data.recordings || []).map((rec) => {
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
            preview: null
          };
        }))
    ));
  }

  return (await Promise.all(tasks)).flat();
}

// =============================================================================
// SOUNDCLOUD : recherche
// =============================================================================

const soundCloudCover = (item) =>
  item.artwork_url ? item.artwork_url.replace('-large', '-t500x500') : (item.user?.avatar_url || null);

/**
 * Artiste + titre d'une piste / playlist SoundCloud : le vrai nom d'artiste (« Artiste - Titre » dans le titre, ou renseigné par
 * l'auteur), sans le nom de label / de sortie, plutôt que le nom du compte qui a posté (`artistIsAccount` = repli sur le compte).
 */
const soundCloudNames = (item) => {
  const names = cleanSoundCloudNames(item);
  return {
    title: names.title || item.title || 'Titre inconnu',
    artist: names.artist,
    artistIsAccount: names.artistIsAccount,
    searchText: names.searchText, // « Artiste Titre » nettoyé, pour la recherche Soulseek de repli
    artistId: null // l'id SoundCloud n'existe pas chez Deezer/MusicBrainz : la vue artiste cherche par nom
  };
};

/** Ajoute le jeton `track_authorization` (s'il existe) à l'adresse d'un flux. */
const withTrackAuthorization = (url, token) =>
  token ? `${url}${url.includes('?') ? '&' : '?'}track_authorization=${encodeURIComponent(token)}` : url;

/** Morceaux SoundCloud (2 appels : recherche, puis détail pour obtenir les flux audio). */
async function searchSoundCloudTracks(q, clientId, offset) {
  const search = await axios.get('https://api-v2.soundcloud.com/search/tracks', {
    params: { q, client_id: clientId, limit: 15, offset },
    timeout: 5000
  });

  const trackIds = (search.data?.collection || []).map((item) => item.id).filter(Boolean);
  if (trackIds.length === 0) return [];

  const details = await axios.get('https://api-v2.soundcloud.com/tracks', {
    params: { ids: trackIds.join(','), client_id: clientId },
    timeout: 5000
  });

  return (details.data || []).map((item) => {
    // On préfère le flux « progressive » (MP3 direct), puis « hls » simple. Les flux chiffrés
    // (ctr-/cbc-encrypted-hls) sont inutilisables dans un navigateur : on les écarte.
    const transcodings = item.media?.transcodings || [];
    const byProtocol = (protocol) => transcodings.find((t) => t.format?.protocol === protocol);
    const stream = byProtocol('progressive') || byProtocol('hls');

    return {
      id: `sc_${item.id}`,
      type: 'track',
      source: 'soundcloud',
      ...soundCloudNames(item),
      album: 'SoundCloud Single',
      year: yearOf(item.created_at),
      cover: getCachedCoverUrl(soundCloudCover(item)),
      // track_authorization : jeton propre au titre, que SoundCloud exige pour résoudre le flux
      preview: stream?.url ? `/api/soundcloud/preview?mediaUrl=${encodeURIComponent(withTrackAuthorization(stream.url, item.track_authorization))}` : null
    };
  });
}

/**
 * Noms d'un set (album ou playlist) SoundCloud. Les albums sont souvent titrés « Titre - Artiste » (et non « Artiste -
 * Titre » comme les morceaux) : si la partie droite correspond au compte qui publie (ou à l'artiste déclaré) et pas la
 * gauche, les deux sont inversées. Ex. « HEAVY IS THE CROWN - Anderson .Paak & Cordae » publié par « Anderson .Paak ».
 */
function soundCloudSetNames(item) {
  const names = soundCloudNames({ ...item, title: item.title || 'Playlist inconnue' });
  const owners = [item.user?.username, item.user?.full_name, item.publisher_metadata?.artist].map(norm).filter((o) => o && o.length >= 3);
  const holds = (text) => {
    const words = new Set(norm(text).split(' '));
    return owners.some((o) => o.split(' ').every((w) => words.has(w)));
  };
  if (names.artist && names.title && holds(names.title) && !holds(names.artist)) {
    return { ...names, artist: names.title, title: names.artist };
  }
  return names;
}

/** Playlists SoundCloud (présentées comme des « albums »). */
async function searchSoundCloudSets(q, clientId, offset) {
  const res = await axios.get('https://api-v2.soundcloud.com/search/playlists', {
    params: { q, client_id: clientId, limit: 15, offset },
    timeout: 5000
  });

  return (res.data?.collection || []).map((item) => ({
    id: `sc_set_${item.id}`,
    type: 'album',
    source: 'soundcloud',
    ...soundCloudSetNames(item),
    year: yearOf(item.created_at),
    cover: getCachedCoverUrl(soundCloudCover(item)),
    preview: null
  }));
}

// =============================================================================
// DEEZER : recherche
// =============================================================================

const deezerArtist = (item) => ({
  artist: item.artist ? item.artist.name : 'Artiste inconnu',
  artistId: item.artist ? String(item.artist.id) : null
});

async function searchDeezerTracks(q, offset) {
  const res = await axios.get('https://api.deezer.com/search/track', {
    params: { q, limit: 15, index: offset },
    timeout: 4000
  });

  const tracks = (res.data?.data || []).map((item) => ({
    id: String(item.id),
    type: 'track',
    source: 'deezer',
    title: item.title || 'Titre inconnu',
    ...deezerArtist(item),
    album: item.album ? item.album.title : 'Single / Inconnu',
    albumId: item.album?.id ? String(item.album.id) : null, // page album (Deezer)
    year: null,
    cover: getCachedCoverUrl(pickCover(item.album)),
    preview: proxyPreviewUrl(item.preview)
  }));

  // La recherche Deezer ne donne que l'artiste principal : les invités s'obtiennent titre par titre
  await Promise.all(tracks.map(async (track) => { track.featuring = await deezerFeaturingOf(track.id, track.title); }));
  return tracks;
}

// Invités des titres Deezer déjà consultés (id -> texte ou null) : évite de redemander les mêmes titres à chaque recherche
const featuringCache = new Map();
const FEATURING_CACHE_MAX = 3000;

/** « feat. X » d'un titre Deezer, ou null (aussi en cas d'erreur : l'affichage reste possible sans). */
async function deezerFeaturingOf(trackId, title) {
  if (featuringCache.has(trackId)) return featuringCache.get(trackId);
  try {
    const { data } = await axios.get(`https://api.deezer.com/track/${trackId}`, { timeout: 2500 });
    if (data?.error) return null;
    const featuring = deezerTrackFeaturing(data, data.artist?.name, title);
    if (featuringCache.size >= FEATURING_CACHE_MAX) featuringCache.delete(featuringCache.keys().next().value);
    featuringCache.set(trackId, featuring);
    return featuring;
  } catch (err) {
    return null; // on ne mémorise pas un échec : le titre sera redemandé la prochaine fois
  }
}

async function searchDeezerAlbums(q, offset) {
  const res = await axios.get('https://api.deezer.com/search/album', {
    params: { q, limit: 10, index: offset },
    timeout: 4000
  });

  return (res.data?.data || []).map((item) => ({
    id: String(item.id),
    type: 'album',
    source: 'deezer',
    title: item.title || 'Album inconnu',
    ...deezerArtist(item),
    year: null,
    cover: getCachedCoverUrl(pickCover(item)),
    preview: null
  }));
}

// =============================================================================
// RECHERCHE UNIFIÉE
// =============================================================================

/**
 * Score de pertinence d'un résultat par rapport à la recherche de l'utilisateur
 * (plus il est haut, mieux le résultat est classé).
 */
function calculateScore(item, query) {
  const cleanQuery = safeCleanTitle(query);
  if (!cleanQuery) return 0;

  const cleanArtist = safeCleanTitle(item.artist || '');
  const cleanTarget = safeCleanTitle(`${cleanArtist} ${safeCleanTitle(item.title || item.album || '')}`);
  if (!cleanTarget) return 0;

  let score = 0;

  // 1. Correspondance avec l'artiste
  if (cleanArtist === cleanQuery) score += 40000;
  else if (cleanArtist.startsWith(cleanQuery)) score += 20000;
  else if (cleanArtist && cleanQuery.includes(cleanArtist)) score += 10000;

  // 2. Correspondance globale « artiste + titre »
  if (cleanTarget === cleanQuery) score += 30000;

  const queryWords = cleanQuery.split(/\s+/).filter((w) => w.length > 1);
  if (queryWords.length > 0 && queryWords.every((word) => cleanTarget.includes(word))) {
    score += 15000;
  }

  // 3. Similarité floue, puis pénalité si la longueur est très différente
  score += fuzzball.token_set_ratio(cleanQuery, cleanTarget) * 100;
  score -= Math.abs(cleanTarget.length - cleanQuery.length) * 5;

  return score;
}

/**
 * Regroupe les résultats identiques venant de plusieurs sources (même type,
 * même artiste, même titre) en un seul, puis les trie par pertinence.
 */
function mergeAndRank(rawResults, query) {
  const queries = Array.isArray(query) ? query : [query]; // le score retient la meilleure des requêtes (saisie ou version nettoyée)
  const groups = new Map();

  for (const item of rawResults) {
    const artistKey = safeCleanTitle(item.artist);
    let titleKey = safeCleanTitle(item.title);

    // Certains titres SoundCloud commencent par l'artiste (« Eminem - Soldier »)
    if (artistKey && titleKey.startsWith(artistKey)) {
      titleKey = titleKey.slice(artistKey.length).replace(/^[-_\s]+/, '').trim();
    }

    const key = `${item.type}_${artistKey}_${titleKey}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(item);
  }

  const merged = Array.from(groups.values()).map((group) => {
    const fromSource = (name) => group.find((i) => i.source === name);
    const deezer = fromSource('deezer');
    const musicbrainz = fromSource('musicbrainz');
    const soundcloud = fromSource('soundcloud');

    // Métadonnées officielles (Deezer > MusicBrainz) de préférence à SoundCloud
    const youtubemusic = fromSource('youtubemusic');
    const bandcamp = fromSource('bandcamp');
    const beatport = fromSource('beatport');
    const main = deezer || musicbrainz || beatport || bandcamp || youtubemusic || group[0];

    // Lien vers la fiche artiste
    let artistRef = null;
    if (deezer?.artistId) artistRef = { id: deezer.artistId, source: 'deezer' };
    else if (musicbrainz?.artistId) artistRef = { id: musicbrainz.artistId, source: 'musicbrainz' };

    let score = Math.max(...queries.map((candidate) => calculateScore(main, candidate)));
    // Sources au titre « sale » : vidéos, puis SoundCloud en dernier (à pertinence égale, toute autre source passe avant)
    if (main.source === 'soundcloud') score *= 0.75;
    else if (main.isVideo) score *= 0.8;

    // Album du morceau, pour le lien vers sa page : celui de la source retenue ; sinon celui de Deezer ou MusicBrainz
    // s'il porte le même nom (Beatport, Bandcamp… n'ont pas de page album ici)
    const sameAlbum = (other) => other?.albumId && safeCleanTitle(other.album) === safeCleanTitle(main.album);
    const albumId = main.albumId || (sameAlbum(deezer) ? deezer.albumId : sameAlbum(musicbrainz) ? musicbrainz.albumId : null);

    return {
      ...main,
      albumId,
      preview: soundcloud?.preview || deezer?.preview || group.find((i) => i.preview)?.preview || null, // Beatport fournit aussi un extrait
      // Version Deezer en secours si l'extrait SoundCloud ne se lit pas
      previewFallback: soundcloud?.preview && deezer?.preview ? deezer.preview : null,
      // Invités : ceux de la source retenue, sinon ceux de MusicBrainz (Deezer les met déjà dans le titre)
      featuring: main.featuring || musicbrainz?.featuring || null,
      artistRef,
      _score: score
    };
  });

  return merged.sort((a, b) => b._score - a._score);
}

/** Même artiste, en souplesse (« Daft Punk » / « Daft Punk feat. … ») ; un artiste vide passe. */
function sameArtistLoose(x, y) {
  const a = safeCleanTitle(x || ''); const b = safeCleanTitle(y || '');
  return !a || !b || a === b || a.includes(b) || b.includes(a);
}

/**
 * Lien d'album des morceaux : un morceau sans identifiant d'album (YouTube Music, Bandcamp, Beatport, ou Deezer / MusicBrainz
 * d'une autre édition) reprend celui d'un autre résultat de la même recherche, même album et même artiste : un album
 * Deezer ou MusicBrainz trouvé, ou un morceau qui a l'identifiant.
 */
function shareAlbumIds(results) {
  const known = []; // { album, artist, id }
  for (const r of results) {
    if (r.type === 'album' && r.id && (r.source === 'deezer' || r.source === 'musicbrainz')) known.push({ album: safeCleanTitle(r.title), artist: r.artist, id: String(r.id) });
    else if (r.type !== 'album' && r.albumId && r.album) known.push({ album: safeCleanTitle(r.album), artist: r.artist, id: String(r.albumId) });
  }
  if (!known.length) return results;
  return results.map((r) => {
    if (r.type === 'album' || r.albumId || !r.album) return r;
    const t = safeCleanTitle(r.album);
    const hit = t && known.find((k) => k.album === t && sameArtistLoose(k.artist, r.artist));
    return hit ? { ...r, albumId: hit.id } : r;
  });
}

/**
 * Interroge les sources demandées en parallèle et renvoie les résultats BRUTS (non regroupés).
 * `queries` : texte de recherche, avec si besoin une syntaxe propre à Deezer / MusicBrainz ({ text, deezer?, musicbrainz? }).
 */
async function collectRaw(queries, { type = 'all', offset = 0, sources, perf } = {}) {
  const q = typeof queries === 'string' ? { text: queries } : queries;
  const index = parseInt(offset, 10) || 0;
  const allowed = sources
    ? sources.split(',').map((s) => s.trim().toLowerCase())
    : DEFAULT_SOURCES;
  const wantTracks = type === 'all' || type === 'track';
  const wantAlbums = type === 'all' || type === 'album';

  log(`${i18n.t('log.unified_search_for_x_sources_x', q.text, allowed.join(', '), type)}`);

  const tasks = [];
  // Mesure de chaque source (perf : un « tour » de recherche, voir smartSearch) ; sans perf, comportement d'origine
  const round = perf ? { text: q.text, sources: [], ms: 0 } : null;
  if (perf) perf.rounds.push(round);
  const roundStart = Date.now();
  const timed = (label, promise) => (round ? timedSource(label, promise, round) : orEmpty(label, promise));

  if (allowed.includes('musicbrainz')) {
    tasks.push(timed('MusicBrainz', searchMusicBrainz(q.musicbrainz || q.text, type)));
  }

  if (allowed.includes('soundcloud')) {
    if (wantTracks) tasks.push(timed('SoundCloud (Track)', withSoundCloudClientId((id) => searchSoundCloudTracks(q.text, id, index))));
    if (wantAlbums) tasks.push(timed('SoundCloud (Sets)', withSoundCloudClientId((id) => searchSoundCloudSets(q.text, id, index))));
  }

  // YouTube Music : morceaux (+ vidéos si activées dans les Réglages), première page seulement (voir youtubeMusic.js)
  if (allowed.includes('youtubemusic') && wantTracks) {
    tasks.push(timed('YouTube Music', searchYouTubeMusic(q.text, index, settings.getYoutubeSettings())));
  }

  // Bandcamp et Beatport : pas d'API, pages du site lues (voir bandcamp.js / beatport.js) ; désactivables dans les Réglages
  const searchSources = settings.getSearchSources();
  if (allowed.includes('bandcamp') && searchSources.bandcamp && wantTracks) tasks.push(timed('Bandcamp', searchBandcamp(q.text, index)));
  if (allowed.includes('beatport') && searchSources.beatport && wantTracks) tasks.push(timed('Beatport', searchBeatport(q.text, index)));

  if (allowed.includes('deezer')) {
    if (wantTracks) tasks.push(timed('Deezer (Track)', searchDeezerTracks(q.deezer || q.text, index)));
    if (wantAlbums) tasks.push(timed('Deezer (Album)', searchDeezerAlbums(q.deezer || q.text, index)));
  }

  const out = (await Promise.all(tasks)).flat().filter(Boolean);
  if (round) round.ms = Date.now() - roundStart;
  return out;
}

/** Recherche unifiée simple : toutes les sources demandées, résultats regroupés et triés. */
async function searchAllSources(q, options = {}) {
  return mergeAndRank(await collectRaw(q, options), q);
}

/**
 * Indice artiste / titre tiré des fiches SoundCloud : la première dont l'artiste (réel, pas le nom du compte) et le titre
 * sont chacun entièrement retrouvés dans le texte tapé. Sert quand rien n'est trouvé chez Deezer / MusicBrainz
 * (ex. « Muster Men London & tina » -> « London & Tina » / « Muster Men »).
 */
function hintFromSoundCloud(q, raw) {
  const words = new Set(norm(q).split(' ').filter(Boolean));
  const inQuery = (text) => {
    const parts = norm(text).split(' ').filter(Boolean);
    return parts.length > 0 && parts.every((word) => words.has(word));
  };
  const item = raw.find((r) => r.source === 'soundcloud' && r.type === 'track' && !r.artistIsAccount
    && r.artist && r.title && inQuery(r.artist) && inQuery(r.title));
  return item ? { artist: item.artist, title: item.title } : {};
}

/**
 * Recherche unifiée « intelligente » : si Deezer / MusicBrainz ne donnent RIEN pour le texte saisi (typiquement quand la saisie est
 * sale : « Muster Men London & tina », « Artiste - Titre (Official Video) »…) alors que SoundCloud répond, on relance
 * automatiquement ces deux sources sur des versions nettoyées du texte (voir catalogVariants), en s'arrêtant à la première qui
 * donne des résultats. Leurs fiches (noms officiels) sont alors regroupées avec celles de SoundCloud.
 *
 * `hint` = { artist, title } quand on les connaît déjà (lien analysé par le site ou par le bot).
 * @returns {Promise<{results: object[], info: null | {original: string, used: string, why: string}}>}
 *   `info` est renseigné seulement quand une version nettoyée a été utilisée : l'interface le signale à l'utilisateur.
 */
async function smartSearch(q, { type = 'all', offset = 0, sources, hint = {} } = {}) {
  const started = Date.now();
  const perf = { rounds: [] }; // mesures : chaque tour de recherche (sources, durées), puis le regroupement
  const raw = await collectRaw(q, { type, offset, sources, perf });

  const allowed = sources ? sources.split(',').map((s) => s.trim().toLowerCase()) : DEFAULT_SOURCES;
  const official = allowed.filter((name) => name !== 'soundcloud');
  const firstPage = (parseInt(offset, 10) || 0) === 0;
  let info = null;

  // « Rien chez Deezer / MusicBrainz » (YouTube Music et SoundCloud ne comptent pas : leurs noms sont moins fiables)
  const curated = allowed.filter((name) => name === 'deezer' || name === 'musicbrainz');
  if (firstPage && curated.length > 0 && !raw.some((item) => item.source === 'deezer' || item.source === 'musicbrainz')) {
    const effectiveHint = hint.artist && hint.title ? hint : hintFromSoundCloud(q, raw);
    for (const variant of catalogVariants(q, effectiveHint)) {
      const extra = await collectRaw(variant, { type, offset: 0, sources: official.join(','), perf });
      if (extra.length > 0) {
        raw.push(...extra);
        // Même texte que la saisie (seule la syntaxe de recherche change) : rien à signaler à l'utilisateur
        const same = String(variant.text).trim().toLowerCase() === String(q).trim().toLowerCase();
        info = same ? null : { original: q, used: variant.text, why: variant.why };
        log(`${i18n.t('log.no_deezer_musicbrainz_result_for_x', q, variant.text, variant.why, extra.length)}`);
        break;
      }
    }
  }

  const sourcesMs = Date.now() - started;
  const mergeStart = Date.now();
  const results = shareAlbumIds(mergeAndRank(raw, info ? [q, info.used] : [q]));
  perf.mergeMs = Date.now() - mergeStart;
  perf.sourcesMs = sourcesMs;
  perf.serverMs = Date.now() - started;
  perf.rawCount = raw.length;
  perf.dns = require('./perfLog').dnsSince(started); // résolutions DNS pendant cette recherche (diagnostic)
  return { results, info, perf };
}

// =============================================================================
// DÉTAIL D'UN ALBUM
// =============================================================================

const getMusicBrainzRelease = (releaseId) => axios.get(
  `https://musicbrainz.org/ws/2/release/${releaseId}?inc=recordings+artist-credits&fmt=json`,
  { headers: config.MUSICBRAINZ_HEADERS }
);

/** Choisit l'édition à afficher pour un release-group : officielle de préférence, la plus ancienne. */
async function pickReleaseOfGroup(groupId) {
  const { data } = await axios.get(
    `https://musicbrainz.org/ws/2/release-group/${groupId}?inc=releases&fmt=json`,
    { headers: config.MUSICBRAINZ_HEADERS }
  );
  const releases = [...(data.releases || [])].sort((a, b) =>
    (b.status === 'Official') - (a.status === 'Official') ||
    (a.date || '9999').localeCompare(b.date || '9999'));
  if (!releases.length) throw new Error('Aucune édition trouvée pour cet album MusicBrainz');
  return releases[0].id;
}

/**
 * Détails d'un album et de ses pistes.
 * Un id numérique vient de Deezer, un UUID de MusicBrainz.
 */
async function fetchAlbumDetails(id) {
  const set = /^sc_set_(\d+)$/.exec(String(id));
  if (set) return fetchSoundCloudSetDetails(set[1]);
  if (/^\d+$/.test(id)) {
    const { data } = await axios.get(`https://api.deezer.com/album/${id}`);
    if (data.error) throw new Error('Album introuvable sur Deezer');

    return {
      id: String(id),
      title: data.title,
      artist: data.artist?.name || 'Artiste inconnu',
      artistId: data.artist?.id ? String(data.artist.id) : null,
      recordType: data.record_type || '', // album, ep, single
      year: data.release_date ? data.release_date.split('-')[0] : 'N/A',
      cover: getCachedCoverUrl(pickCover(data)),
      tracks: data.tracks?.data?.map((t, idx) => ({
        index: idx + 1,
        dzId: String(t.id || ''), // le lecteur met en évidence le titre recommandé d'où l'on vient
        title: t.title,
        featuring: deezerTrackFeaturing(t, data.artist?.name, t.title),
        duration: t.duration,
        preview: proxyPreviewUrl(t.preview)
      })) || []
    };
  }

  // L'id peut être celui d'une « release » (édition précise) ou d'un « release-group » (l'album en général,
  // c'est ce que renvoie la discographie d'un artiste) : on essaie l'un puis l'autre.
  let releaseId = id;
  let coverPath = `release/${id}`;
  let data;
  try {
    ({ data } = await getMusicBrainzRelease(id));
  } catch (err) {
    if (![400, 404].includes(err.response?.status)) throw err;
    releaseId = await pickReleaseOfGroup(id);
    coverPath = `release-group/${id}`;
    ({ data } = await getMusicBrainzRelease(releaseId));
  }

  return {
    id: data.id,
    title: data.title,
    artist: creditName(data),
    artistId: creditArtistId(data),
    year: data.date ? data.date.split('-')[0] : 'N/A',
    cover: getCachedCoverUrl(`${COVER_ART_ARCHIVE}/${coverPath}/front-500`),
    tracks: data.media?.[0]?.tracks?.map((t, idx) => ({
      index: t.position || idx + 1,
      title: t.title,
      featuring: releaseTrackFeaturing(t, creditNames(data), t.title), // artistes de la piste qui ne sont pas ceux de l'album
      duration: t.length ? Math.round(t.length / 1000) : null,
      preview: null
    })) || []
  };
}

/**
 * Album / playlist SoundCloud et ses pistes (un « album » des résultats dont l'id commence par sc_set_). L'API ne détaille
 * que les premières pistes d'un set : les autres sont redemandées par paquets de 50.
 */
async function fetchSoundCloudSetDetails(setId) {
  return withSoundCloudClientId(async (clientId) => {
    const get = (url, params = {}) => axios.get(url, { params: { ...params, client_id: clientId }, timeout: 15000 }).then((r) => r.data);
    const data = await get(`https://api-v2.soundcloud.com/playlists/${setId}`);
    const list = Array.isArray(data?.tracks) ? data.tracks : [];
    const full = new Map(list.filter((t) => t && t.title).map((t) => [t.id, t]));
    const missing = list.filter((t) => t && !t.title && t.id).map((t) => t.id);
    for (let i = 0; i < missing.length; i += 50) {
      const batch = await get('https://api-v2.soundcloud.com/tracks', { ids: missing.slice(i, i + 50).join(',') });
      (Array.isArray(batch) ? batch : []).forEach((t) => full.set(t.id, t));
    }
    const names = soundCloudSetNames(data || {});
    return {
      id: `sc_set_${setId}`,
      title: names.title,
      artist: names.artist || 'Artiste inconnu',
      artistId: null,
      year: yearOf(data?.release_date || data?.created_at) || 'N/A',
      cover: getCachedCoverUrl(soundCloudCover(data || {})),
      tracks: list.map((t) => full.get(t.id)).filter(Boolean).map((t, idx) => ({
        index: idx + 1,
        title: soundCloudNames(t).title,
        duration: t.duration ? Math.round(t.duration / 1000) : null,
        preview: null
      }))
    };
  }, [401, 403]);
}

/**
 * Albums Deezer qui correspondent nettement à cet artiste et ce titre (essayés dans les deux ordres : sur SoundCloud, un album
 * est parfois titré « Titre - Artiste »). Titre quasi identique ET même artiste : « Heavy Is The Crown » de Daughtry n'est pas
 * celui de Sylosis. Les éditions (Deluxe, Remaster…) sont toutes gardées : le choix se fait ensuite (pickDeezerEdition).
 * @returns {Promise<{id: number, score: number, exact: number, nbTracks: number}[]>} vide si aucun
 */
async function findDeezerAlbumCandidates(artist, title) {
  const clean = (v) => String(v || '').replace(/"/g, '').trim();
  const strip = (v) => norm(String(v || '').replace(/\s*[([](?:deluxe|expanded|remaster(?:ed)?|edition|explicit|bonus)[^)\]]*[)\]]/gi, ''));
  const pairs = [[artist, title], [title, artist]].filter(([a, t]) => clean(a) && clean(t));
  for (const [a, t] of pairs) {
    for (const q of [`artist:"${clean(a)}" album:"${clean(t)}"`, `${clean(a)} ${clean(t)}`]) {
      let list = [];
      try { ({ data: { data: list = [] } = {} } = await axios.get('https://api.deezer.com/search/album', { params: { q, limit: 10 }, timeout: 8000 })); } catch (e) { continue; }
      const found = [];
      for (const d of list || []) {
        const sTitle = fuzzball.token_sort_ratio(strip(d.title), strip(t));
        const sArtist = fuzzball.token_set_ratio(norm(d.artist?.name), norm(a));
        if (sTitle < 90 || sArtist < 85 || found.some((f) => f.id === d.id)) continue;
        // exact : titre complet, édition comprise (l'édition « standard » l'emporte à égalité)
        found.push({ id: d.id, score: sTitle + sArtist, exact: fuzzball.token_sort_ratio(norm(d.title), norm(t)), nbTracks: d.nb_tracks || 0 });
      }
      if (found.length) return found;
    }
  }
  return [];
}

/**
 * Édition à prendre parmi les candidats : celle dont le nombre de pistes est le plus proche de la liste SoundCloud, sans être
 * plus courte (pas une Deluxe à 20 pistes pour un album de 9) ; sans liste SoundCloud, la meilleure correspondance.
 */
function pickDeezerEdition(cands, target) {
  const byMatch = (x, y) => (y.score - x.score) || (y.exact - x.exact);
  if (!target) return [...cands].sort(byMatch)[0] || null;
  const enough = cands.filter((c) => c.nbTracks >= target);
  const pool = enough.length ? enough : cands;
  return [...pool].sort((x, y) => (Math.abs(x.nbTracks - target) - Math.abs(y.nbTracks - target)) || byMatch(x, y))[0] || null;
}

/**
 * Liste des pistes d'un album publié sur SoundCloud. SoundCloud passe APRÈS Deezer : un « album » SoundCloud est une playlist
 * du compte qui le publie (pistes manquantes, ordre et titres approximatifs). Règle :
 *   - le même album existe nettement sur Deezer avec au moins autant de pistes : liste officielle de Deezer ;
 *   - sinon (absent de Deezer, ou version SoundCloud plus longue : bonus, inédits) : liste SoundCloud ;
 *   - SoundCloud ne répond pas : Deezer s'il correspond, sinon l'erreur de SoundCloud.
 * Le choix est noté dans `details.fallback` (pour le log).
 */
async function fetchSoundCloudAlbumWithFallback(id, { artist, title } = {}) {
  let scError = null;
  const scP = fetchAlbumDetails(id).catch((err) => { scError = err; return null; });
  // Recherche Deezer en même temps quand l'artiste et le titre sont connus (sinon, ceux lus chez SoundCloud)
  const early = artist && title ? findDeezerAlbumCandidates(artist, title) : null;
  const sc = await scP;
  const a = artist || sc?.artist || '';
  const t = title || sc?.title || '';
  const cands = early ? await early : (a && t ? await findDeezerAlbumCandidates(a, t) : []);
  const scCount = sc?.tracks?.length || 0;
  const best = pickDeezerEdition(cands, scCount);
  let dz = null;
  if (best && (!scCount || best.nbTracks >= scCount || !best.nbTracks)) {
    try { dz = await fetchAlbumDetails(String(best.id)); } catch (e) { dz = null; }
  }
  if (dz?.tracks?.length && dz.tracks.length >= scCount) {
    const why = !scCount ? 'liste SoundCloud indisponible : liste officielle de Deezer'
      : dz.tracks.length > scCount ? `liste SoundCloud incomplète (${scCount} piste(s)) : liste officielle de Deezer (${dz.tracks.length})`
        : `liste officielle de Deezer préférée à celle de SoundCloud (${scCount} pistes)`;
    return { ...dz, fallback: why };
  }
  if (sc) {
    return best && scCount
      ? { ...sc, fallback: `liste SoundCloud gardée (${scCount} pistes) : l'album Deezer en a moins, autre édition` }
      : sc;
  }
  throw scError || new Error('Album introuvable');
}

/** Service qui fournit la liste des pistes d'un album, selon son identifiant (pour les messages). */
const albumDetailsSource = (id) => (/^sc_set_/.test(String(id)) ? 'SoundCloud' : /^\d+$/.test(String(id)) ? 'Deezer' : 'MusicBrainz');

// =============================================================================
// FICHE ARTISTE
// =============================================================================

/**
 * Fiche d'un artiste (infos, titres populaires, albums).
 * @returns {Promise<object|null>} null si l'artiste n'existe pas chez Deezer.
 */
async function getArtistProfile(id) {
  // --- MusicBrainz : pas de photo ni de top titres, uniquement la discographie ---
  if (isUuid(id)) {
    const { data: artist } = await axios.get(
      `https://musicbrainz.org/ws/2/artist/${id}?inc=release-groups&fmt=json`,
      { headers: config.MUSICBRAINZ_HEADERS }
    );

    const albums = (artist['release-groups'] || [])
      .filter((rg) => !rg['primary-type'] || ['Album', 'EP'].includes(rg['primary-type']))
      .map((rg) => ({
        id: rg.id,
        mbid: rg.id,
        title: rg.title,
        cover: `${COVER_ART_ARCHIVE}/release-group/${rg.id}/front-250`,
        release_date: rg['first-release-date'] || ''
      }));

    return {
      provider: 'musicbrainz',
      artist: {
        id: artist.id,
        mbid: artist.id,
        name: artist.name,
        picture: '/assets/placeholder.svg',
        nb_album: albums.length
      },
      topTracks: [],
      albums
    };
  }

  // --- Deezer ---
  const { data: artist } = await axios.get(`https://api.deezer.com/artist/${id}`);
  if (artist.error) return null;

  const [albumsRes, topRes] = await Promise.allSettled([
    axios.get(`https://api.deezer.com/artist/${id}/albums`),
    axios.get(`https://api.deezer.com/artist/${id}/top?limit=25`)
  ]);
  const albums = albumsRes.status === 'fulfilled' ? (albumsRes.value.data?.data || []) : [];
  const topTracks = topRes.status === 'fulfilled' ? (topRes.value.data?.data || []) : [];

  return {
    provider: 'deezer',
    artist: {
      id: artist.id,
      name: artist.name,
      picture: getCachedCoverUrl(artist.picture_xl || artist.picture_big),
      nb_album: artist.nb_album,
      nb_fan: artist.nb_fan
    },
    topTracks: topTracks.map((track) => ({
      id: track.id,
      title: track.title,
      featuring: deezerTrackFeaturing(track, artist.name, track.title),
      duration: track.duration,
      preview: proxyPreviewUrl(track.preview),
      albumTitle: track.album ? track.album.title : '',
      cover: track.album ? getCachedCoverUrl(pickCover(track.album, ['cover_medium', 'cover_small'])) : null
    })),
    albums: albums.map((album) => ({
      id: album.id,
      title: album.title,
      cover: getCachedCoverUrl(pickCover(album)),
      release_date: album.release_date,
      type: album.record_type || 'album', // album, ep, single, compile (lecteur : discographie absente de la bibliothèque)
      genreId: Number(album.genre_id) > 0 ? Number(album.genre_id) : null // style (Deezer), voir getGenres
    }))
  };
}

/** Styles de Deezer (id -> nom), gardés une semaine : filtre « Style » des nouveautés du lecteur. */
let genresCache = null;
async function getGenres() {
  if (genresCache && Date.now() - genresCache.at < 7 * 24 * 3600 * 1000) return genresCache.map;
  try {
    const { data } = await axios.get('https://api.deezer.com/genre', { timeout: 10000 });
    const map = {}; for (const g of data?.data || []) if (g.id > 0 && g.name) map[g.id] = g.name;
    genresCache = { at: Date.now(), map };
    return map;
  } catch (e) { return genresCache ? genresCache.map : {}; }
}

/** Minuscules, sans accents ni ponctuation : pour comparer deux noms d'artiste. */
const normalizeName = (name) => String(name || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').normalize('NFC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

/**
 * Retrouve l'artiste Deezer correspondant à un nom (cartes SoundCloud, qui n'ont pas d'id utilisable).
 * 1. Si le titre du morceau est connu : l'artiste du résultat Deezer « artiste + titre » portant le même nom.
 * 2. Sinon : parmi les artistes au nom identique, le plus suivi (évite les homonymes confidentiels).
 * 3. À défaut : le premier résultat de la recherche.
 */
async function findDeezerArtistId(name, title) {
  const wanted = normalizeName(name);

  if (title) {
    try {
      const { data } = await axios.get('https://api.deezer.com/search', {
        params: { q: `artist:"${name}" track:"${title}"`, limit: 5 }, timeout: 5000
      });
      const match = (data?.data || []).find((t) => normalizeName(t.artist?.name) === wanted);
      if (match) return String(match.artist.id);
    } catch (err) { /* on retombe sur la recherche par nom */ }
  }

  const { data } = await axios.get('https://api.deezer.com/search/artist', { params: { q: name, limit: 10 }, timeout: 5000 });
  const artists = data?.data || [];
  const exact = artists.filter((a) => normalizeName(a.name) === wanted).sort((a, b) => (b.nb_fan || 0) - (a.nb_fan || 0));
  const found = exact[0] || artists[0];
  return found ? String(found.id) : null;
}

/** Fiche d'un artiste trouvé par son nom (et, si possible, un de ses titres pour lever les homonymes). */
/**
 * Sorties d'un artiste au catalogue (Deezer), pour « Nouveautés de tes artistes » : 2 requêtes (artiste, albums), ou 1 si
 * l'identifiant Deezer est déjà connu. Seulement un artiste au nom identique (pas d'homonyme approximatif).
 * @returns {Promise<{id: string, name: string, albums: Array}|null>}
 */
async function getArtistReleases(name, knownId) {
  let id = knownId; let dzName = name;
  if (!id) {
    const wanted = normalizeName(name);
    const { data } = await axios.get('https://api.deezer.com/search/artist', { params: { q: name, limit: 10 }, timeout: 8000 });
    const exact = (data?.data || []).filter((a) => normalizeName(a.name) === wanted).sort((a, b) => (b.nb_fan || 0) - (a.nb_fan || 0));
    if (!exact.length) return null;
    id = String(exact[0].id); dzName = exact[0].name;
  }
  const { data } = await axios.get(`https://api.deezer.com/artist/${id}/albums`, { params: { limit: 60 }, timeout: 8000 });
  if (data && data.error) throw new Error(data.error.message || 'Deezer');
  return {
    id: String(id), name: dzName,
    albums: (data?.data || []).map((al) => ({ id: String(al.id), title: al.title, cover: getCachedCoverUrl(pickCover(al)), release_date: al.release_date, type: al.record_type || 'album', genreId: Number(al.genre_id) > 0 ? Number(al.genre_id) : null }))
  };
}

async function getArtistProfileByName(name, title) {
  const id = await findDeezerArtistId(name, title);
  return id ? getArtistProfile(id) : null;
}

/**
 * Retrouve un album du catalogue d'après son artiste et son titre (lien « album » d'un morceau trouvé sur une source sans
 * page album : YouTube Music, Bandcamp, Beatport). Deezer d'abord, puis MusicBrainz (groupe de sorties).
 * Titre identique (après nettoyage) de préférence, sinon un titre qui commence pareil (« Discovery (Deluxe) »).
 * @returns {Promise<string|null>} identifiant pour /album?mbid=…
 */
const albumIdCache = new Map(); // « artiste|titre » -> identifiant ou null (liens d'album des résultats)
/**
 * Identifiants de plusieurs albums d'après leur nom, pour les liens d'album des résultats de recherche : Deezer seulement
 * (rapide, sans la limite d'une requête par seconde de MusicBrainz), 4 à la fois, mémorisés. Ce qui n'est pas trouvé garde
 * son lien par nom : la page album cherchera aussi dans MusicBrainz.
 */
const albumKey = (artist, title) => `${safeCleanTitle(artist || '')}|${safeCleanTitle(title || '')}`;
async function findAlbumIds(pairs) {
  const out = {};
  const todo = [];
  for (const { artist = '', title = '' } of pairs) {
    const key = albumKey(artist, title);
    if (!safeCleanTitle(title) || key in out) continue;
    if (albumIdCache.has(key)) out[key] = albumIdCache.get(key); else { out[key] = null; todo.push({ key, artist, title }); }
  }
  for (let i = 0; i < todo.length; i += 4) {
    await Promise.all(todo.slice(i, i + 4).map(async ({ key, artist, title }) => {
      const id = await findAlbumId(artist, title, { deezerOnly: true }).catch(() => null);
      out[key] = id;
      if (albumIdCache.size > 5000) albumIdCache.delete(albumIdCache.keys().next().value);
      albumIdCache.set(key, id);
    }));
  }
  return out;
}

async function findAlbumId(artist, title, { deezerOnly = false } = {}) {
  const a = safeCleanTitle(artist);
  const t = safeCleanTitle(title);
  if (!t) return null;
  // Meilleur candidat : titre exact avant titre qui commence pareil, artiste exact avant artiste approchant,
  // album avant single / EP / compilation (« Human After All » existe aussi en single chez Daft Punk).
  const pick = (list) => {
    let best = null; let bestScore = -1;
    for (const x of list) {
      const xa = safeCleanTitle(x.artist); const xt = safeCleanTitle(x.title);
      if (a && xa && xa !== a && !xa.includes(a) && !a.includes(xa)) continue;
      const title = xt === t ? 4 : (xt && (xt.startsWith(t) || t.startsWith(xt)) ? 1 : 0);
      if (!title) continue;
      const score = title + (a && xa === a ? 2 : 0) + (x.isAlbum ? 1 : 0);
      if (score > bestScore) { best = x; bestScore = score; }
    }
    return best;
  };
  // Deezer : recherche simple « artiste titre » (la syntaxe artist:"…" album:"…" n'est pas fiable sur la recherche d'albums),
  // puis le titre seul si rien ne correspond
  const deezer = async (q) => {
    const { data } = await axios.get('https://api.deezer.com/search/album', { params: { q, limit: 25 }, timeout: 5000 });
    return pick((data?.data || []).map((x) => ({ id: String(x.id), title: x.title, artist: x.artist?.name, isAlbum: x.record_type === 'album' })));
  };
  try {
    const found = (artist ? await deezer(`${artist} ${title}`) : null) || await deezer(title);
    if (found) return found.id;
  } catch (err) { /* MusicBrainz ensuite */ }
  if (deezerOnly) return null;
  try {
    const query = `releasegroup:"${String(title).replace(/"/g, '')}"${artist ? ` AND artist:"${String(artist).replace(/"/g, '')}"` : ''}`;
    const { data } = await axios.get('https://musicbrainz.org/ws/2/release-group/', { params: { query, fmt: 'json', limit: 25 }, headers: config.MUSICBRAINZ_HEADERS, timeout: 8000 });
    const found = pick((data?.['release-groups'] || []).map((x) => ({ id: x.id, title: x.title, artist: creditName(x), isAlbum: x['primary-type'] === 'Album' && !(x['secondary-types'] || []).length })));
    if (found) return found.id;
  } catch (err) { /* introuvable */ }
  return null;
}

module.exports = {
  getGenres,
  getArtistReleases,
  smartSearch,
  findAlbumId,
  findAlbumIds,
  albumKey,
  _shareAlbumIds: shareAlbumIds,
  getSoundCloudClientId,
  withSoundCloudClientId,
  getArtistProfileByName,
  searchAllSources,
  fetchAlbumDetails,
  fetchSoundCloudAlbumWithFallback,
  albumDetailsSource,
  getArtistProfile,
  _findDeezerAlbumCandidates: findDeezerAlbumCandidates, // lecteur : morceaux manquants d'un album (src/albumMissing.js)
  _pickDeezerEdition: pickDeezerEdition
};
