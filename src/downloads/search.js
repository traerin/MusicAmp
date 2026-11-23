/**
 * Recherche Soulseek : liste noire des peers, construction du texte de recherche, création de la recherche chez slskd
 * et sondage de ses résultats.
 *
 * Partie du moteur de téléchargement (voir src/downloader.js pour la vue d'ensemble).
 */
const { log } = require('../logger');
const { plainSearchText, isUuid, sleep, escapeRegExp } = require('../helpers');
const { fetchAlbumDetails } = require('../catalog');
const settings = require('../settingsStore');
const activity = require('../activity'); // « Recherches en cours » de la page Téléchargements
const { SEARCH_POLL_ATTEMPTS, SEARCH_POLL_DELAY_MS, formatWait, peerBlacklist, slskdApi } = require('./core');
const { prepareSoulseekWork } = require('./soulseekConnection');

// LISTE NOIRE DES PEERS
// =============================================================================

/** Durée de la liste noire : Réglages › Téléchargements (30 min par défaut ; 0 = pas de liste noire). */
function blacklistPeer(username, reason) {
  if (!username) return;
  const seconds = settings.getBlacklistSettings().seconds;
  if (!seconds) { log(`⚠️ Source "${username}" en échec (${reason}) : liste noire désactivée dans les réglages.`); return; }
  peerBlacklist.set(username.toLowerCase(), Date.now() + seconds * 1000);
  log(`🚫 Utilisateur "${username}" ajouté à la liste noire temporaire (${formatWait(seconds)}). Motif : ${reason}`);
}

function isPeerBlacklisted(username) {
  if (!username) return false;
  const key = username.toLowerCase();
  const expiresAt = peerBlacklist.get(key);
  if (expiresAt === undefined) return false;
  if (Date.now() < expiresAt) return true;
  peerBlacklist.delete(key); // ban expiré
  return false;
}

const notBlacklisted = (response) => !isPeerBlacklisted(response.username);

// =============================================================================
// REQUÊTE DE RECHERCHE : construction et alias
// =============================================================================

/**
 * Texte à chercher sur Soulseek. Si le texte existant ne contient pas l'artiste
 * (ou est vide / un UUID), on le reconstruit en « artiste titre ».
 */
function buildSearchQuery(candidate, artist, title) {
  const query = candidate || '';
  const needsRebuild = !query || isUuid(query) || (artist && !query.toLowerCase().includes(artist.toLowerCase()));
  return needsRebuild && (artist || title) ? `${artist} ${title}`.trim() : query;
}

/** Le texte de recherche est stocké sous 3 noms (historique) : on les garde synchronisés. */
function setSearchQuery(target, query) {
  target.searchQuery = query;
  target.searchText = query;
  target.query = query;
}

/** Quand le titre n'est pas connu, on le déduit du texte de recherche en retirant l'artiste. */
function deriveTitle(searchText, artist) {
  if (artist && searchText.toLowerCase().includes(artist.toLowerCase())) {
    return searchText.replace(new RegExp(escapeRegExp(artist), 'gi'), '').trim();
  }
  return searchText;
}

/**
 * Liste des pistes officielles de l'album (nécessaire pour vérifier qu'un dossier
 * Soulseek est bien complet). Si elle manque, on la récupère chez Deezer/MusicBrainz
 * et on complète au passage `meta` (artiste, titre, année).
 */
const OFFICIAL_TRACKS_ATTEMPTS = 3;
const OFFICIAL_TRACKS_DELAY_MS = 3000;
/** Message quand la liste des pistes n'a pas pu être lue : nomme le service interrogé (Deezer, MusicBrainz ou SoundCloud). */
const tracksUnavailableMsg = (service = 'catalogue') => `Impossible de récupérer la liste des pistes (${service} ne répond pas), réessaie dans un instant`;

async function resolveOfficialTracks(source, meta, mode) {
  let tracks = source.officialTracks;
  if (!tracks?.length) tracks = meta.tracks || meta.officialTracks || source.tracks || [];

  if (mode === 'album' && !tracks.length) {
    const albumId = meta.id || meta.deezerId || source.albumId || source.id;
    if (albumId) {
      log(`ℹ️ officialTracks non fourni. Récupération des pistes officielles pour l'album ID ${albumId}...`);
      for (let attempt = 1; attempt <= OFFICIAL_TRACKS_ATTEMPTS; attempt++) {
        try {
          // Album SoundCloud : repli sur la liste officielle de Deezer si SoundCloud ne la donne pas ou la donne incomplète
          const details = /^sc_set_/.test(String(albumId))
            ? await require('../catalog').fetchSoundCloudAlbumWithFallback(albumId, { artist: meta.artist, title: meta.title || meta.album })
            : await fetchAlbumDetails(albumId);
          if (details?.fallback) log(`🔁 Album « ${meta.title || details.title} » : ${details.fallback} (« ${details.artist} - ${details.title} »).`);
          if (details?.tracks?.length) {
            tracks = details.tracks;
            meta.tracks = tracks;
            meta.artist = meta.artist || details.artist;
            meta.title = meta.title || details.title;
            meta.year = meta.year || details.year;
            log(`✅ ${tracks.length} piste(s) officielle(s) récupérée(s).`);
            break;
          }
          log(`⚠️ Aucune piste officielle renvoyée pour ID ${albumId} (essai ${attempt}/${OFFICIAL_TRACKS_ATTEMPTS}).`);
        } catch (err) {
          log(`⚠️ Impossible de récupérer les pistes officielles chez ${require('../catalog').albumDetailsSource(albumId)} pour ID ${albumId} (essai ${attempt}/${OFFICIAL_TRACKS_ATTEMPTS}): ${err.message}`);
          // Demande refusée (400 / 404) : inutile de réessayer, la réponse sera la même
          if ([400, 404].includes(err.response?.status)) break;
        }
        if (attempt < OFFICIAL_TRACKS_ATTEMPTS) await sleep(OFFICIAL_TRACKS_DELAY_MS);
      }
    }
  }
  return tracks;
}

// =============================================================================
// SONDAGE DES RÉSULTATS DE RECHERCHE SLSKD
// =============================================================================

/** Les réponses d'un peer peuvent s'appeler files / fileList / file_list selon la version de slskd. */
const getFiles = (response) => response.files || response.fileList || response.file_list || [];

async function fetchSearchResponses(searchId) {
  try {
    return (await slskdApi.get(`/api/v0/searches/${searchId}/responses`)).data || [];
  } catch (e) {
    // Anciennes versions de slskd : les réponses sont dans la recherche elle-même
    const { data } = await slskdApi.get(`/api/v0/searches/${searchId}`);
    return Array.isArray(data) ? data : (data?.responses || data?.Responses || []);
  }
}

const SEARCH_QUEUE_MAX_WAIT_MS = 30 * 60 * 1000; // attente maximale d'une recherche encore en file dans slskd
const SEARCH_QUEUE_LOG_MS = 60 * 1000;

/**
 * État d'une recherche dans slskd : « started » (en cours ou finie), « done » (finie : plus aucune réponse n'arrivera),
 * ou null si l'état est illisible (on fait alors comme avant : on compte le temps d'attente normalement).
 * slskd ne fait tourner que quelques recherches à la fois : les autres attendent leur tour (« Requested », « Queued »…),
 * sans aucun résultat. Il ne faut pas les compter comme « aucune source ».
 */
async function searchProgress(searchId) {
  try {
    const { data } = await slskdApi.get(`/api/v0/searches/${searchId}`, { timeout: 8000 });
    const state = typeof data?.state === 'string' ? data.state : null;
    if (state === null) return null;
    const done = data.isComplete === true || /Completed|TimedOut|Cancelled|Errored|LimitReached/i.test(state);
    return { started: done || /InProgress/i.test(state), done, state };
  } catch (e) {
    return null;
  }
}

/**
 * Attend que la recherche ait assez de réponses : au plus ~75 s de recherche EFFECTIVE (le temps passé en file d'attente dans
 * slskd ne compte pas, jusqu'à 30 min), et pas plus longtemps que la recherche elle-même (finie dans slskd = on s'arrête).
 * @param {{minPeers: number, minFiles: number}} enough seuils pour s'arrêter avant le délai max
 */
async function pollSearchResponses(searchId, { minPeers, minFiles, attempts = SEARCH_POLL_ATTEMPTS }) {
  let responses = [];
  const queuedSince = Date.now();
  let lastQueueLog = 0;

  for (let attempt = 1; attempt <= attempts; attempt++) {
    await sleep(SEARCH_POLL_DELAY_MS);
    activity.throwIfCancelled(); // « Arrêter » sur la page Téléchargements

    const progress = await searchProgress(searchId);
    if (progress && !progress.started) {
      // Pas encore démarrée par slskd : ce tour ne compte pas
      const waited = Date.now() - queuedSince;
      if (waited > SEARCH_QUEUE_MAX_WAIT_MS) {
        log(`⚠️ Recherche toujours en attente dans slskd après ${Math.round(waited / 60000)} min (état : ${progress.state}) : abandon de cet essai.`);
        activity.step({ key: `poll:${searchId}`, tone: 'warn', text: 'Recherche abandonnée', detail: `slskd ne l'a toujours pas lancée après ${Math.round(waited / 60000)} min.` });
        break;
      }
      if (Date.now() - lastQueueLog >= SEARCH_QUEUE_LOG_MS) {
        lastQueueLog = Date.now();
        log(`⏳ Recherche en file d'attente dans slskd (pas encore démarrée, état : ${progress.state}) : on attend son tour.`);
      }
      activity.step({ key: `poll:${searchId}`, tone: 'wait', text: 'En attente de slskd', detail: 'D\'autres recherches passent avant : celle-ci démarrera à son tour.' });
      attempt--;
      continue;
    }

    try {
      responses = await fetchSearchResponses(searchId);
    } catch (err) {
      log(`⚠️ Lecture des résultats de recherche impossible (essai ${attempt}) : ${err.message}`);
    }

    const totalFiles = responses.reduce((sum, r) => sum + getFiles(r).length, 0);
    log(`🔎 [Essai ${attempt}/${attempts}] ${totalFiles} fichier(s) trouvé(s) chez ${responses.length} pair(s)${progress?.done ? ' — recherche terminée dans slskd' : ''}`);
    activity.step({
      key: `poll:${searchId}`,
      tone: 'search',
      text: totalFiles ? `${totalFiles} fichier${totalFiles > 1 ? 's' : ''} trouvé${totalFiles > 1 ? 's' : ''} chez ${responses.length} source${responses.length > 1 ? 's' : ''}` : 'Aucun fichier pour l\'instant',
      detail: progress?.done ? 'Recherche terminée.' : 'Les réponses arrivent encore…'
    });

    if (responses.length >= minPeers || totalFiles >= minFiles) break;
    if (progress?.done) break; // slskd a fini : plus aucune réponse n'arrivera, inutile d'attendre
  }
  return responses;
}

const LATE_RECHECKS = 3;
const LATE_RECHECK_DELAY_MS = 8000;

/**
 * Le sondage s'arrête dès qu'il y a « assez » de réponses, mais la recherche slskd continue : des sources arrivent après.
 * Si rien ne convient, on relit les résultats (3 fois, à 8 s d'écart) tant que la recherche n'est pas terminée.
 * @param {(responses: Array) => *} pick renvoie une valeur « vraie » quand les réponses conviennent
 * @returns {Promise<{responses: Array, found: *}>}
 */
async function recheckWhileSearching(searchId, responses, pick) {
  let current = responses;
  let found = pick(current);
  for (let i = 1; i <= LATE_RECHECKS && !found; i++) {
    let running = false;
    try {
      running = /InProgress/i.test(String((await slskdApi.get(`/api/v0/searches/${searchId}`)).data?.state || ''));
    } catch (e) { /* état illisible : on considère la recherche terminée */ }
    if (!running) break;

    log(`⏳ Recherche Soulseek encore en cours, rien de convenable pour l'instant : nouvelle lecture des résultats dans ${LATE_RECHECK_DELAY_MS / 1000} s (${i}/${LATE_RECHECKS}).`);
    await sleep(LATE_RECHECK_DELAY_MS);
    try {
      current = (await fetchSearchResponses(searchId)).filter(notBlacklisted);
    } catch (e) {
      break;
    }
    const total = current.reduce((sum, r) => sum + getFiles(r).length, 0);
    log(`🔎 Relecture : ${total} fichier(s) chez ${current.length} pair(s)`);
    found = pick(current);
  }
  return { responses: current, found };
}

// =============================================================================
/** Lance une recherche slskd et renvoie son identifiant. */
async function startSlskdSearch(searchText, options = {}) {
  await prepareSoulseekWork();
  const rawText = String(searchText == null ? '' : searchText).trim();
  // Les recherches Soulseek classiques retirent la ponctuation. Pour le fallback wildcard,
  // transmettre le texte tel quel : l'astérisque ET tous les caractères suivants doivent parvenir à slskd.
  const query = options.preserveLeadingWildcard && rawText.startsWith('*')
    ? rawText
    : plainSearchText(rawText);
  if (options.preserveLeadingWildcard) {
    log(`🔎 Envoi du fallback wildcard à slskd : « ${query} »`);
  }
  const { data } = await slskdApi.post('/api/v0/searches', { searchText: query });
  return data.id;
}

module.exports = {
  startSlskdSearch,
  blacklistPeer,
  buildSearchQuery,
  deriveTitle,
  getFiles,
  isPeerBlacklisted,
  notBlacklisted,
  pollSearchResponses,
  recheckWhileSearching,
  resolveOfficialTracks,
  setSearchQuery,
  tracksUnavailableMsg
};
