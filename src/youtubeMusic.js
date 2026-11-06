/**
 * Source de recherche « YouTube Music » (morceaux ; en option, vidéos : clips, lives, remixes… voir Réglages).
 *
 * YouTube Music n'a pas d'API officielle : on utilise la bibliothèque non officielle « youtubei.js » (sans clé), qui parle à l'API
 * interne du site. Conséquences :
 *   - la bibliothèque est chargée À LA DEMANDE : si elle n'est pas installée, la source est simplement vide (un message dans les logs) ;
 *   - elle peut cesser de fonctionner si YouTube change son fonctionnement (mettre à jour : npm install youtubei.js@latest) ;
 *   - une erreur ou une lenteur de cette source ne bloque jamais les autres (délai maximum + liste vide).
 * Installation : docker exec music-automation npm install youtubei.js   (puis docker restart music-automation)
 */
const { log } = require('./logger');
const { getCachedCoverUrl } = require('./helpers');
const { cleanVideoNames } = require('./trackNames');

const SEARCH_TIMEOUT_MS = 7000;
const RETRY_AFTER_FAILURE_MS = 60 * 1000;

let clientPromise = null;
let failedAt = 0;
let warnedMissing = false;

/** Client youtubei.js (créé une seule fois ; après un échec, nouvelle tentative au bout d'une minute). */
function getClient() {
  if (clientPromise) return clientPromise;
  if (failedAt && Date.now() - failedAt < RETRY_AFTER_FAILURE_MS) return Promise.resolve(null);

  clientPromise = (async () => {
    let lib;
    try {
      lib = await import('youtubei.js'); // module ES : import() dynamique, valable dans ce code CommonJS
    } catch (err) {
      if (!warnedMissing) {
        warnedMissing = true;
        log('ℹ️ YouTube Music ignoré : la bibliothèque « youtubei.js » n\'est pas installée (docker exec music-automation npm install youtubei.js).');
      }
      failedAt = Date.now();
      clientPromise = null;
      return null;
    }
    try {
      const Innertube = lib.Innertube || lib.default?.Innertube || lib.default;
      return await Innertube.create({ retrieve_player: false }); // pas de lecture de vidéo : inutile de charger le lecteur
    } catch (err) {
      log(`⚠️ YouTube Music : initialisation impossible (${err.message})`);
      failedAt = Date.now();
      clientPromise = null;
      return null;
    }
  })();
  return clientPromise;
}

/** Miniature carrée en haute définition (les adresses googleusercontent acceptent une taille en suffixe). */
function bigCover(url) {
  if (!url) return null;
  return url.replace(/=w\d+-h\d+[^/]*$/, '=w544-h544-l90-rj').replace(/\/hqdefault\.jpg.*$/, '/hqdefault.jpg');
}

/** Une ligne de résultat youtubei.js -> fiche de morceau au format des autres sources. */
function toTrack(item) {
  if (!item || item.item_type !== 'song' || !item.id || !item.title) return null;
  const artists = (item.artists || []).map((a) => a.name).filter(Boolean);
  if (artists.length === 0) return null;

  const thumbs = item.thumbnails || [];
  const cover = bigCover(thumbs.length ? thumbs[thumbs.length - 1].url : null);
  return {
    id: `ytm_${item.id}`,
    type: 'track',
    source: 'youtubemusic',
    title: item.title,
    artist: artists[0],
    artistId: null, // pas d'identifiant commun avec Deezer / MusicBrainz : la fiche artiste est cherchée par nom
    album: item.album?.name || 'Single / Inconnu',
    year: null,
    cover: getCachedCoverUrl(cover),
    preview: null, // pas d'extrait lisible hors de YouTube
    featuring: artists.length > 1 ? artists.slice(1).join(', ') : null
  };
}

/**
 * Une ligne de résultat « vidéo » -> fiche de morceau. Le titre d'une vidéo est sale (« Artiste - Titre (Official Video) ») et le
 * nom de la chaîne n'est pas l'artiste : on le découpe comme pour les liens YouTube, et on IGNORE le nom de la chaîne
 * (artiste inconnu, non cliquable, non envoyé à Soulseek — comme pour un compte SoundCloud).
 */
function toVideoTrack(item) {
  if (!item || item.item_type !== 'video' || !item.id || !item.title) return null;
  const names = cleanVideoNames(item.title, '');
  const title = names.title || String(item.title).trim();
  if (!title) return null;

  const thumbs = item.thumbnails || [];
  const cover = bigCover(thumbs.length ? thumbs[thumbs.length - 1].url : null);
  return {
    id: `ytm_${item.id}`,
    type: 'track',
    source: 'youtubemusic',
    isVideo: true,
    title,
    artist: names.artist,
    artistIsAccount: !names.artist, // pas d'artiste dans le titre : on n'a que la chaîne, ignorée
    searchText: names.searchText,   // « Artiste Titre » nettoyé, pour la recherche Soulseek de repli
    artistId: null,
    album: 'Vidéo YouTube',
    year: null,
    cover: getCachedCoverUrl(cover),
    preview: null,
    featuring: null
  };
}

/** Lance une recherche filtrée, avec délai maximum. */
async function runSearch(yt, q, type) {
  const search = yt.music.search(q, { type });
  const timeout = new Promise((_, reject) => setTimeout(() => reject(new Error(`pas de réponse en ${SEARCH_TIMEOUT_MS / 1000} s`)), SEARCH_TIMEOUT_MS));
  return Promise.race([search, timeout]);
}

const shelfItems = (result, key) => {
  const shelf = result[key] || (key === 'songs' ? (result.contents || []).find((c) => Array.isArray(c?.contents)) : null);
  return shelf?.contents || [];
};

/**
 * @param {string} q       texte de recherche
 * @param {number} offset  seule la première page est disponible (offset > 0 : liste vide)
 * @param {{videos?: boolean}} options  videos : ajoute aussi les vidéos (Réglages > YouTube Music), après les morceaux
 * @returns {Promise<object[]>} morceaux puis vidéos (jamais d'erreur : liste vide si la source ne répond pas)
 */
async function searchYouTubeMusic(q, offset = 0, { videos = false } = {}) {
  if (offset > 0) return [];
  const yt = await getClient();
  if (!yt) return [];

  // Les deux recherches partent ensemble ; une erreur sur les vidéos ne fait pas perdre les morceaux
  const songsPromise = runSearch(yt, q, 'song');
  const videosPromise = videos ? runSearch(yt, q, 'video').catch((err) => { log(`⚠️ YouTube Music (vidéos) : ${err.message}`); return null; }) : Promise.resolve(null);
  const [songsResult, videosResult] = await Promise.all([songsPromise, videosPromise]);

  const songs = shelfItems(songsResult, 'songs').map(toTrack).filter(Boolean).slice(0, 15);
  if (!videosResult) return songs;

  const seen = new Set(songs.map((song) => song.id));
  const clips = shelfItems(videosResult, 'videos').map(toVideoTrack).filter((v) => v && !seen.has(v.id)).slice(0, 10);
  return [...songs, ...clips];
}

/** Pour les tests : remplace le client youtubei.js. */
const __setClientForTests = (client) => { clientPromise = Promise.resolve(client); };

module.exports = { searchYouTubeMusic, toTrack, toVideoTrack, getClient, __setClientForTests }; // getClient : aussi utilisé par importSources.js
