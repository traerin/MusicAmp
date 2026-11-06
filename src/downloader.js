/**
 * Moteur de téléchargement Soulseek (via slskd).
 *
 * Vue d'ensemble du cycle de vie d'un téléchargement :
 *
 *   1. RECHERCHE   : on crée une recherche slskd et on attend les réponses des peers.
 *   2. SÉLECTION   : on choisit le meilleur morceau / album (qualité, vitesse, file d'attente…).
 *   3. TRANSFERT   : on demande les fichiers à slskd et on les inscrit dans le TRACKER.
 *   4. SURVEILLANCE: toutes les 5 s, `checkDownloads` compare le tracker à l'état de slskd :
 *        - succès  -> import Beets (postProcess.js) puis purge du tracker 1 h plus tard ;
 *        - échec / blocage -> peer mis en liste noire, nettoyage, puis la demande retourne dans « Échecs »
 *          (réessayée plus tard comme tout échec). Une demande déjà dans « Échecs » y reste (« téléchargement
 *          en cours ») jusqu'à la FIN du téléchargement.
 *
 * Deux points d'entrée « recherche + sélection » :
 *   - performAutoDownload       : première demande (depuis le site web ou Telegram) ;
 *   - executeAutoDownloadSearch : ancienne relance en boucle après un échec de transfert (n'est plus appelée : voir « Échecs »).
 * Ils partagent le même code de sélection et d'enregistrement ; seuls le sondage des
 * résultats et la façon de gérer « rien trouvé » diffèrent.
 */
const axios = require('axios');
const path = require('path');
const fs = require('fs-extra');
const fuzzball = require('fuzzball');
const config = require('./config');
const { log } = require('./logger');
const {
  plainSearchText, isUuid, sleep, normalizePath, escapeRegExp, sanitizeTitleForMatching, titleMatchKey, fileMatchKey, cleanTrackTitle, simplifyTitle, simplifyArtist, HttpError
} = require('./helpers');
const { fetchAlbumDetails } = require('./catalog');
const { processWithBeets } = require('./postProcess');
const libraryProfiles = require('./libraryProfiles'); // profil de bibliothèque (Plex + dossier) figé à la demande
const history = require('./downloadHistory');
const { sendTelegramMessage } = require('./telegramBot');
const settings = require('./settingsStore');
const failures = require('./failedStore');
const activity = require('./activity'); // « Recherches en cours » de la page Téléchargements
const { soulseekVariants, norm } = require('./trackNames');

const MB = 1024 * 1024;
// Formats sans perte (acceptés par PlexAmp) : FLAC, WAV, AIFF, et ALAC (voir iterateAudioFiles). Ils comptent comme « > 320 kbps ».
// WAV / AIFF sont ajoutés aux extensions de config.js (qui ne connaît que mp3, flac, m4a, aac, ogg).
const LOSSLESS_EXTENSIONS = new Set(['.flac', '.wav', '.aiff', '.aif']);
const AUDIO_EXTENSIONS = new Set([...config.AUDIO_EXTENSIONS, ...LOSSLESS_EXTENSIONS]);
const SEARCH_POLL_ATTEMPTS = 15;
const SEARCH_POLL_DELAY_MS = 5000;
const PURGE_DELAY_MS = 60 * 60 * 1000;     // un téléchargement terminé reste visible 1 h
const FAILURE_RETRY_DELAY_MS = 3000;       // pause avant de relancer après un échec de transfert

/** Client HTTP de l'API slskd. */
const slskdApi = axios.create({
  baseURL: config.SLSKD_URL,
  headers: { 'X-API-KEY': config.SLSKD_API_KEY, 'Content-Type': 'application/json' },
  timeout: 10000
});
// Adresse et clé relues à chaque requête : elles peuvent changer à chaud (assistant d'installation, sans redémarrage)
slskdApi.interceptors.request.use((cfg) => {
  cfg.baseURL = config.SLSKD_URL;
  if (cfg.headers && typeof cfg.headers.set === 'function') cfg.headers.set('X-API-KEY', config.SLSKD_API_KEY);
  else cfg.headers = { ...(cfg.headers || {}), 'X-API-KEY': config.SLSKD_API_KEY };
  return cfg;
});
// Chaque recherche créée ici est notée, puis supprimée de slskd 6 h plus tard (sinon sa base search.db grossit sans fin)
require('./slskdSearchCleanup').attach(slskdApi);

/**
 * TRACKER : tous les fichiers en cours de téléchargement ou récemment terminés.
 * Clé = `${username}:${cheminDistantDuFichier}`.
 */
const activeDownloadsTracker = new Map();
// Fin d'un téléchargement lancé (terminé, transfert échoué, annulé) : écouté par l'import par lot pour mettre ses lignes à jour.
// Clé = « failureKey » de la demande (renvoyée par autoDownloadWithFallback quand le téléchargement démarre).
const downloadEvents = new (require('events').EventEmitter)();
downloadEvents.setMaxListeners(50);
const emitDownloadEvent = (type, key, extra = {}) => { if (key) { try { downloadEvents.emit(type, { key, ...extra }); } catch (e) { /* un écouteur fautif ne bloque rien */ } } };

/** Peers bannis temporairement : Map<username en minuscules, timestamp d'expiration>. */
const peerBlacklist = new Map();

let io = null; // serveur Socket.IO, injecté au démarrage

/** Branche le serveur Socket.IO pour pouvoir prévenir les navigateurs. */
function setSocketServer(server) {
  io = server;
  activity.setSocketServer(server);
  // Historique modifié (nouveau téléchargement terminé, suppression…) : les pages ouvertes se remettent à jour
  history.onChange(() => { if (io) io.emit('history_updated'); });
  // Liste des échecs modifiée : la page Téléchargements (onglet « Échecs ») se remet à jour
  failures.onChange(() => { if (io) io.emit('failures_updated', { count: failures.count() }); });
}

/** Envoie l'état des téléchargements à tous les navigateurs connectés. */
function emitProgress() {
  if (io) io.emit('download_progress', getFormattedDownloadsState());
}

// =============================================================================
// CONNEXION SLSKD
// =============================================================================

/** Lit les options de slskd (sert de test de connexion). */
const fetchSlskdOptions = (timeout) =>
  slskdApi.get('/api/v0/options', { timeout, headers: { Accept: 'application/json' } });

/** Vérifie au démarrage que slskd répond, et journalise le résultat. */
async function checkSlskdConnection() {
  try {
    log(`🔄 Tentative de connexion à Slskd sur ${config.SLSKD_URL.replace(/\/$/, '')}/api/v0/options...`);
    const response = await fetchSlskdOptions(5000);
    log(`✅ Connexion à Slskd réussie ! (Instance : ${response.data.instanceName || 'default'})`);
    return true;
  } catch (error) {
    log(error.response
      ? `❌ Échec Slskd : Status ${error.response.status} sur ${error.config.url}`
      : `❌ Échec Slskd : ${error.message}`);
    return false;
  }
}

// =============================================================================
// VEILLE SOULSEEK (déconnecter slskd du réseau pour ne plus uploader 24 h/24)
// =============================================================================

let soulseekAsleep = false; // veille demandée depuis l'interface (en mémoire : un redémarrage de l'appli l'oublie)
let sleepWatchdog = null;

const hasFlag = (state, flag) => String(state || '').split(',').map((v) => v.trim()).includes(flag);

/** État de la connexion de slskd au réseau Soulseek. */
async function getSoulseekState(timeout = 4000) {
  const { data } = await slskdApi.get('/api/v0/server', { timeout, headers: { Accept: 'application/json' } });
  const state = String(data.state || '');
  return {
    state,
    connected: typeof data.isConnected === 'boolean' ? data.isConnected : hasFlag(state, 'Connected'),
    loggedIn: typeof data.isLoggedIn === 'boolean' ? data.isLoggedIn : hasFlag(state, 'LoggedIn'),
    transitioning: /Connecting|LoggingIn|Disconnecting/.test(state),
    asleep: soulseekAsleep
  };
}

const isSoulseekOnline = (s) => s.connected && s.loggedIn;

/** Nombre de fichiers en cours de téléchargement (une mise en veille les interromprait). */
const countActiveTransfers = () => Array.from(activeDownloadsTracker.values()).filter((t) => t.status === 'downloading').length;

/**
 * Pendant la veille, si slskd se reconnecte tout seul on le déconnecte de nouveau (vérification toutes les 30 s).
 * Arrêté dès que la veille est levée.
 */
function startSleepWatchdog() {
  if (sleepWatchdog) return;
  sleepWatchdog = setInterval(async () => {
    if (!soulseekAsleep) return stopSleepWatchdog();
    try {
      const state = await getSoulseekState();
      if (state.connected && !state.transitioning) {
        log('😴 Slskd s\'est reconnecté pendant la veille : nouvelle déconnexion.');
        await slskdApi.delete('/api/v0/server', { data: JSON.stringify('Veille') });
      }
    } catch (err) { /* slskd injoignable : on réessaiera */ }
  }, 30000);
  sleepWatchdog.unref();
}

function stopSleepWatchdog() {
  if (sleepWatchdog) clearInterval(sleepWatchdog);
  sleepWatchdog = null;
}

/**
 * Met slskd en veille (déconnexion du réseau Soulseek) ou le réactive.
 * @param {'sleep'|'wake'} action
 * @param {{ force?: boolean }} options  force : mettre en veille même si des téléchargements sont en cours
 * @throws {HttpError} 409 si des téléchargements sont en cours et que `force` n'est pas demandé
 * @returns {Promise<object>} l'état après l'action
 */
async function setSoulseekConnection(action, { force = false, auto = false } = {}) {
  if (action !== 'sleep' && action !== 'wake') throw new HttpError(400, 'Action inconnue (sleep ou wake).');
  if (!auto) autoSlept = false; // un geste manuel (bouton Veille) reprend la main : le retour sur le site ne réveillera pas slskd tout seul

  if (action === 'sleep') {
    const active = countActiveTransfers();
    if (active > 0 && !force) {
      const err = new HttpError(409, `${active} téléchargement(s) en cours seraient interrompus.`);
      err.activeDownloads = active;
      throw err;
    }
    await slskdApi.delete('/api/v0/server', { data: JSON.stringify('Veille') });
    soulseekAsleep = true;
    startSleepWatchdog();
    log('😴 Slskd mis en veille : déconnecté du réseau Soulseek.');
  } else {
    soulseekAsleep = false;
    stopSleepWatchdog();
    await slskdApi.put('/api/v0/server');
    log('☀️ Slskd réactivé : reconnexion au réseau Soulseek.');
  }

  // La reconnexion prend quelques secondes : on attend un état stable (6 s au plus) pour répondre avec le bon indicateur
  let state = await getSoulseekState();
  for (let i = 0; i < 12 && state.transitioning; i += 1) {
    await sleep(500);
    state = await getSoulseekState();
  }
  return state;
}

// -----------------------------------------------------------------------------
// VEILLE AUTOMATIQUE (Réglages > Téléchargements) : quand plus aucun navigateur n'est connecté au site, slskd est déconnecté de
// Soulseek ; il est reconnecté dès qu'un navigateur revient (ou qu'une recherche / un téléchargement est demandé, ex. Telegram).
// « Quelqu'un est sur le site » = au moins une connexion Socket.IO ouverte (chaque page en ouvre une). Ne touche ni au bouton
// Veille ni à la pastille : elle réutilise la même veille (setSoulseekConnection) ; une veille posée à la main n'est jamais levée.
// -----------------------------------------------------------------------------

const AUTO_SLEEP_GRACE_MS = Number(process.env.SLSKD_AUTOSLEEP_GRACE_MS) || 3 * 60 * 1000; // délai sans personne avant la veille (recharger une page ne la déclenche pas)
let autoSlept = false;      // la veille en cours a été posée automatiquement (et sera donc levée automatiquement)
let autoSleepTimer = null;
let wakeInFlight = null;
let autoSleepDeps = { countClients: () => 1, isEnabled: () => false };

function configureAutoSleep(deps) {
  autoSleepDeps = { ...autoSleepDeps, ...deps };
  scheduleAutoSleep(); // au démarrage, personne n'est encore connecté
}

function clearAutoSleepTimer() {
  if (autoSleepTimer) clearTimeout(autoSleepTimer);
  autoSleepTimer = null;
}

function scheduleAutoSleep(delay = AUTO_SLEEP_GRACE_MS) {
  clearAutoSleepTimer();
  if (!autoSleepDeps.isEnabled() || autoSleepDeps.countClients() > 0 || soulseekAsleep) return;
  autoSleepTimer = setTimeout(tryAutoSleep, delay);
  autoSleepTimer.unref();
}

async function tryAutoSleep() {
  autoSleepTimer = null;
  if (!autoSleepDeps.isEnabled() || autoSleepDeps.countClients() > 0 || soulseekAsleep) return;
  if (countActiveTransfers() > 0) return scheduleAutoSleep(60 * 1000); // jamais pendant un téléchargement : on réessaie dans 1 min
  try {
    const state = await getSoulseekState();
    if (!state.connected && !state.transitioning) return; // déjà déconnecté (par autre chose) : rien à faire, rien à rétablir
    await setSoulseekConnection('sleep', { auto: true });
    autoSlept = true;
    log('😴 Veille automatique : plus personne sur le site, Slskd est déconnecté de Soulseek.');
  } catch (err) {
    scheduleAutoSleep(5 * 60 * 1000); // slskd injoignable ou autre souci : on réessaie plus tard
  }
}

/** Réveille slskd si c'est la veille automatique qui l'a endormi (sans effet sinon). */
async function wakeIfAutoSlept() {
  if (!autoSlept && !wakeInFlight) return;
  if (!wakeInFlight) {
    wakeInFlight = setSoulseekConnection('wake', { auto: true })
      .then(() => log('☀️ Slskd réactivé automatiquement (retour sur le site ou recherche demandée).'))
      .catch((err) => log(`⚠️ Réactivation automatique de Slskd impossible : ${err.message}`))
      .finally(() => { wakeInFlight = null; });
    autoSlept = false;
  }
  await wakeInFlight;
}

/** Un navigateur se connecte au site. */
function autoSleepClientConnected() {
  clearAutoSleepTimer();
  wakeIfAutoSlept();
}

/** Un navigateur se déconnecte : si c'était le dernier, la veille se prépare. */
function autoSleepClientDisconnected() {
  scheduleAutoSleep();
}

/** Appelée après l'enregistrement du réglage : on arme la veille, ou on réveille slskd si l'option vient d'être décochée. */
function autoSleepSettingChanged() {
  if (autoSleepDeps.isEnabled()) scheduleAutoSleep();
  else { clearAutoSleepTimer(); wakeIfAutoSlept(); }
}

/** À appeler avant toute recherche / tout téléchargement Soulseek : réveille slskd s'il dort à cause de la veille automatique, et repousse la veille. */
async function prepareSoulseekWork() {
  await wakeIfAutoSlept();
  scheduleAutoSleep();
}

// =============================================================================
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
            ? await require('./catalog').fetchSoundCloudAlbumWithFallback(albumId, { artist: meta.artist, title: meta.title || meta.album })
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
          log(`⚠️ Impossible de récupérer les pistes officielles chez ${require('./catalog').albumDetailsSource(albumId)} pour ID ${albumId} (essai ${attempt}/${OFFICIAL_TRACKS_ATTEMPTS}): ${err.message}`);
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
// SÉLECTION DU MEILLEUR MORCEAU / ALBUM
// =============================================================================

/**
 * Vérifie qu'un fichier correspond à la qualité demandée.
 *   greater : lossless (FLAC)   exact : MP3 320 kbps   lower : lossy < 320 kbps
 */
function checkQualityMatch(qualityMode, isLossless, rawBitrate, codec = '', formats = null) {
  const bitrate = rawBitrate > 2000 ? Math.round(rawBitrate / 1000) : rawBitrate; // certains peers donnent des bits/s
  // Sans perte : seulement les formats acceptés par le profil (Réglages › Bibliothèque › formats sans perte)
  if (qualityMode === 'greater') return isLossless && (!formats || formats.includes(String(codec).toLowerCase()));
  if (qualityMode === 'exact') return !isLossless && bitrate === 320;
  if (qualityMode === 'lower') return !isLossless && bitrate < 320;
  return true;
}

/**
 * Note d'un peer/fichier : plus c'est haut, mieux c'est. (Valeurs entre parenthèses = réglages par défaut, modifiables dans Réglages > Téléchargements.)
 *   + slot libre (+20000)
 *   + vitesse d'upload (+1000 par Mo/s, plafonnée à 10 Mo/s : au-delà, ça ne change plus rien)
 *   - file d'attente : dès qu'il y a une file, pénalité fixe (15000) puis (2000) par place.
 *     Un peer avec file d'attente va faire patienter (parfois très longtemps) : sa vitesse ne compte
 *     qu'une fois le téléchargement démarré. Il ne doit donc passer devant un peer sans file que si
 *     celui-ci est vraiment très inférieur (ex. : file de 14 = -43000, plus que tout ce que la vitesse peut rattraper).
 *   + FLAC (+5000) ou débit en kbps, et (pour les morceaux) un titre proche du titre voulu.
 * Nos propres demandes pas encore reçues chez ce peer (ownPending) comptent comme des places dans sa file, et il n'a plus de slot
 * libre pour nous : sans ça, un peer bien noté recevait TOUTES les demandes d'une série (relances, import par lot) et les mettait
 * en file d'attente les unes derrière les autres, au lieu de les répartir entre les sources.
 */
function scorePeer({ hasFreeSlot, uploadSpeed, queueLength, isLossless, ownPending = 0 }, { bitrate = 0, lenDiff = 0 } = {}) {
  let score = 50000;
  queueLength = (Number(queueLength) || 0) + ownPending;
  if (hasFreeSlot && !ownPending) score += 20000;
  const { queueBasePenalty, queuePerPlacePenalty, speedCapMBs } = settings.getPeerSettings(); // réglables dans la page Réglages
  score += Math.round(Math.min(uploadSpeed / MB, speedCapMBs) * 1000);
  if (queueLength > 0) score -= queueBasePenalty + queueLength * queuePerPlacePenalty;
  if (isLossless) score += 5000;
  else if (bitrate) score += bitrate;
  return score - lenDiff * 10;
}

/** Nombre de nos téléchargements pas encore terminés chez ce peer (en file d'attente chez lui ou en cours). */
function pendingAt(username) {
  const user = String(username || '').toLowerCase();
  if (!user) return 0;
  let n = 0;
  for (const t of activeDownloadsTracker.values()) {
    if (!t.virtual && t.status === 'downloading' && String(t.username || '').toLowerCase() === user) n++;
  }
  return n;
}

/**
 * Parcourt les réponses des peers et ne renvoie que les fichiers audio
 * (en ignorant les peers dont la file d'attente est trop longue).
 */
function* iterateAudioFiles(responses, maxQueue = config.MAX_PEER_QUEUE) {
  for (const resp of responses) {
    const queueLength = resp.queueLength || 0;
    if (queueLength > maxQueue) continue;

    const peer = {
      username: resp.username,
      queueLength,
      hasFreeSlot: resp.hasFreeUploadSlot || false,
      uploadSpeed: resp.uploadSpeed || 0,
      ownPending: pendingAt(resp.username) // nos demandes encore en cours chez lui (voir scorePeer)
    };

    for (const file of getFiles(resp)) {
      const rawPath = file.filename || file.name || file.path || '';
      if (!rawPath) continue;

      const normalizedPath = normalizePath(rawPath);
      const ext = path.extname(normalizedPath).toLowerCase();
      if (!AUDIO_EXTENSIONS.has(ext)) continue;

      const bitrate = file.bitRate || file.bitrate || file.bit_rate || file.BitRate || 0;
      // ALAC (sans perte) est dans un .m4a comme l'AAC (avec perte) : on le reconnaît à la profondeur de bits indiquée (16/24 bits)
      // ou à un débit très élevé ; un AAC n'a ni l'un ni l'autre (320 kbps au plus).
      const bitDepth = file.bitDepth || file.bitdepth || file.BitDepth || 0;
      const isAlac = ext === '.m4a' && (bitDepth > 0 || bitrate >= 500);
      yield {
        peer,
        rawPath,
        normalizedPath,
        isLossless: LOSSLESS_EXTENSIONS.has(ext) || isAlac,
        codec: isAlac ? 'ALAC' : (ext === '.aif' ? 'AIFF' : ext.slice(1).toUpperCase()),
        bitrate,
        size: file.size || file.length || 0
      };
    }
  }
}

const formatSpeed = (bytesPerSec) => `${(bytesPerSec / MB).toFixed(2)} MB/s`;
const formatQuality = ({ isLossless, bitrate, codec }) => (isLossless ? (codec || 'FLAC') : `${bitrate || '?'} kbps`);
/** Qualité du fichier obtenu, pour le résumé par mail (certains peers donnent le débit en bits/s). */
const obtainedQuality = (best) => formatQuality({ ...best, bitrate: best.bitrate > 2000 ? Math.round(best.bitrate / 1000) : best.bitrate });
/** Pastilles d'une source pour « Recherches en cours » (page Téléchargements) : format, file d'attente, vitesse. */
function sourceFacts(c) {
  const facts = [obtainedQuality(c)];
  if (c.queueLength != null) { // inconnu pour certaines sources d'album
    const queue = Number(c.queueLength) || 0;
    facts.push(queue > 0 ? `${queue} en attente chez elle` : (c.hasFreeSlot ? 'place libre' : 'pas d\'attente'));
  }
  if (c.uploadSpeed > 0) {
    const mb = c.uploadSpeed / MB;
    facts.push(mb >= 1 ? `${mb.toLocaleString('fr-FR', { maximumFractionDigits: 1 })} Mo/s` : `${Math.max(1, Math.round(c.uploadSpeed / 1024))} Ko/s`);
  }
  return facts;
}
const QUALITY_LABELS = { greater: 'Lossless', exact: 'MP3 320', lower: 'MP3 < 320' };

/** Affiche le tableau des meilleurs candidats dans la console / les logs. */
function reportCandidates(noun, total, rows) {
  log(`📊 ${total} ${noun} candidat(s) trouvé(s) (Affichage des ${rows.length} meilleurs) :`);
  console.log('\n'); // ligne vide : décale le tableau sous l'horodatage
  console.table(rows);
}

/** Vrai si le nom de fichier ressemble assez au titre voulu (déjà normalisés). */
const titlesMatch = (target, fileTitle) =>
  fuzzball.token_set_ratio(target, fileTitle) >= 65 || fileTitle.includes(target) || target.includes(fileTitle);

const WORD_STOP = new Set(['and', 'the', 'feat', 'ft', 'with', 'et', 'de']);

/** Mots à retrouver dans le nom d'un fichier : ceux d'un texte de recherche (sans « & », « feat. »…). */
const wordsOf = (text) => norm(text).split(' ').filter((w) => w && !WORD_STOP.has(w) && (w.length >= 2 || /\d/.test(w) || /[^\x00-\x7f]/.test(w))); // un seul caractère suffit pour les écritures non latines (爱…)

/** Tous les mots sont dans le nom du fichier ou de son dossier, quel que soit l'ordre (« Titre - Artiste » comme « Artiste - Titre »). */
function hasAllWords(words, filePath) {
  const parts = String(filePath || '').split('/').slice(-3).join(' '); // fichier + 2 dossiers (« Artiste/Album/01 Titre »)
  const haystack = norm(parts.replace(/\.[a-z0-9]{2,4}$/i, ''));
  return words.length > 0 && words.every((word) => haystack.includes(word));
}

/**
 * MODE MORCEAU : choisit le meilleur fichier unique.
 * @returns {{best: object}|{code: 'NO_TRACK'}}
 */
function selectBestTrack(responses, options) {
  return withQueueFallback('morceau', (maxQueue) => selectBestTrackPass(responses, { ...options, maxQueue }), options.queueKind);
}

/**
 * Files d'attente acceptées (Réglages › Peers › « File d'attente des sources »).
 *   auto (défaut) : deux passes, d'abord les sources dont la file est raisonnable (MAX_PEER_QUEUE), puis, SEULEMENT si rien n'a été
 *                   trouvé, celles dont la file est plus longue (FALLBACK_PEER_QUEUE) : mieux vaut un téléchargement lent qu'aucun.
 *   all           : pareil, mais la seconde passe accepte n'importe quelle file.
 *   limit         : une seule passe, jamais de source dont la file dépasse le maximum réglé.
 * Deux réglages (`kind`) : 'direct' = premier essai d'une demande faite à la main ; 'retry' = relances des échecs et import par lot
 * (voir queueKindOf).
 */
function queueLimits(kind = 'direct') {
  const q = settings.getQueueLimitSettings(kind);
  if (q.mode === 'limit') return { strict: q.max, relaxed: null, hardLimit: q.max };
  if (q.mode === 'all') return { strict: config.MAX_PEER_QUEUE, relaxed: Infinity, hardLimit: Infinity };
  return { strict: config.MAX_PEER_QUEUE, relaxed: config.FALLBACK_PEER_QUEUE, hardLimit: config.FALLBACK_PEER_QUEUE };
}

/** Réglage de file d'attente d'une demande : relance d'un échec ou import par lot -> 'retry', sinon 'direct'. */
const queueKindOf = (payload = {}) => (payload.queueKind === 'retry' || payload.retryOf ? 'retry' : 'direct');

function withQueueFallback(label, run, kind = 'direct') {
  const limits = queueLimits(kind);
  const strict = run(limits.strict);
  if (strict.best) return strict;
  if (limits.relaxed === null) return strict; // limite réglée : pas de source plus chargée
  const relaxed = run(limits.relaxed);
  if (relaxed.best) {
    const upTo = limits.relaxed === Infinity ? 'sans limite' : `jusqu'à ${limits.relaxed}`;
    log(`⚠️ Aucune source avec moins de ${config.MAX_PEER_QUEUE} fichiers en attente pour ce ${label} : choix parmi les sources plus chargées (${upTo}${Number.isFinite(relaxed.best.queueLength) ? `, file de ${relaxed.best.queueLength}` : ''}), le début peut être long.`);
    activity.step({ tone: 'warn', text: 'Toutes les sources ont une longue file d\'attente', detail: `Aucune n'a moins de ${config.MAX_PEER_QUEUE} fichiers en attente : choix parmi les plus chargées (${upTo}), le début peut être long.` });
    return relaxed;
  }
  return strict;
}

/**
 * Version demandée dans un titre : « Machine Life (Roman Flügel Remix) » -> ['roman', 'flugel'].
 * Sert à refuser la version de base (ou un autre remix) quand un remix précis est demandé.
 * Sans nom propre (« Radio Edit », « Live », « Original Mix »), rien n'est exigé : les noms de fichiers varient trop.
 */
const VERSION_GENERIC = new Set(['remix', 'mix', 'edit', 'dub', 'vip', 'bootleg', 'rework', 'refix', 'flip', 'version', 'remaster', 'remastered', 'extended', 'club', 'radio', 'original', 'live', 'acoustic', 'instrumental', 'cover', 'session']);
function versionWordsOf(title) {
  const text = String(title || '');
  const groups = [...text.matchAll(/[(\[]([^()\[\]]+)[)\]]/g)].map((m) => m[1]);
  const dash = text.split(/\s+[-\u2013\u2014]\s+/).slice(1);
  const versionGroups = [...groups, ...dash].filter((g) => VERSION_WORDS.test(g) && !/^\s*original\s*(mix|version)\s*$/i.test(g));
  if (versionGroups.length === 0) return [];
  return versionGroups.flatMap((g) => wordsOf(g)).filter((w) => !VERSION_GENERIC.has(w));
}

/** Le fichier correspond-il au morceau voulu (nom, artiste imposé) ? Sans tenir compte de la qualité ni de la file d'attente. */
function trackNameMatches(f, { cleanTargetTitle, matchWords, requireWords, versionWords }) {
  const cleanFileTitle = fileMatchKey(path.parse(path.basename(f.normalizedPath)).name);
  if (requireWords?.length && !hasAllWords(requireWords, f.normalizedPath)) return false;
  if (versionWords?.length && !hasAllWords(versionWords, f.normalizedPath)) return false;
  if (matchWords) return hasAllWords(matchWords, f.normalizedPath);
  return !(cleanTargetTitle && !titlesMatch(cleanTargetTitle, cleanFileTitle));
}

/**
 * Pourquoi aucun morceau n'a été retenu, quand des fichiers au bon nom existent : mauvaise qualité, ou files d'attente trop longues.
 * @returns {string|null} un message précis, ou null s'il n'y a aucun fichier au bon nom
 */
function explainNoTrack(responses, { cleanTargetTitle, qualityMode, matchWords = null, requireWords = null, versionWords = null, formats = null, queueKind = 'direct' }) {
  const found = new Set();
  let named = 0;
  let rightQuality = 0;
  for (const f of iterateAudioFiles(responses, Infinity)) {
    if (!trackNameMatches(f, { cleanTargetTitle, matchWords, requireWords, versionWords })) continue;
    named++;
    const bitrate = f.bitrate > 2000 ? Math.round(f.bitrate / 1000) : f.bitrate;
    found.add(f.isLossless ? f.codec : bitrate === 320 ? 'MP3 320k' : 'MP3 < 320k');
    if (checkQualityMatch(qualityMode, f.isLossless, f.bitrate, f.codec, formats)) rightQuality++;
  }
  if (named === 0) return null;
  if (rightQuality > 0) {
    const { hardLimit, relaxed } = queueLimits(queueKind);
    return `Le morceau existe dans la qualité demandée mais seulement chez des sources dont la file d'attente dépasse ${hardLimit}${relaxed === null ? ` (limite réglée dans Réglages › Téléchargements › File d'attente des sources, « ${queueKind === 'retry' ? 'Relances et import par lot' : 'Recherche'} »)` : ''}.`;
  }
  const lossless = formats ? formats.map((f) => f.toUpperCase()).join(' / ') : 'FLAC';
  const wanted = { greater: lossless, exact: '320k', lower: '< 320k' }[qualityMode] || qualityMode;
  const note = qualityMode === 'greater' && formats && [...found].some((c) => /^(FLAC|ALAC|WAV|AIFF)$/.test(c))
    ? ' (formats sans perte acceptés : Réglages › Bibliothèque)' : '';
  return `Le morceau existe mais pas en ${wanted}${note} : disponible en ${[...found].join(', ')}. Essaie l'autre bouton de qualité.`;
}

/**
 * Qualités réellement disponibles pour un morceau : parmi les fichiers au bon nom (quelle que soit la file d'attente), lesquels
 * sont en Lossless accepté par le profil (greater), en MP3 320 (exact), ou en dessous (lower). Un débit inconnu compte comme
 * « lower » : c'est ainsi que le traite le choix du fichier (checkQualityMatch), jamais comme du 320 ni du Lossless. Un fichier
 * sans perte dans un format refusé par le profil n'est pas compté (il ne serait jamais téléchargé).
 * Sert aux filtres de la page Échecs (« qualité supérieure / inférieure disponible »).
 * @returns {string[]} sous-ensemble ordonné de ['greater', 'exact', 'lower']
 */
function availableQualities(responses, { cleanTargetTitle, matchWords = null, requireWords = null, versionWords = null, formats = null }) {
  const found = new Set();
  for (const f of iterateAudioFiles(responses, Infinity)) {
    if (!trackNameMatches(f, { cleanTargetTitle, matchWords, requireWords, versionWords })) continue;
    const bitrate = f.bitrate > 2000 ? Math.round(f.bitrate / 1000) : f.bitrate;
    if (f.isLossless) { if (!formats || formats.includes(String(f.codec).toLowerCase())) found.add('greater'); } else found.add(bitrate === 320 ? 'exact' : 'lower');
  }
  return ['greater', 'exact', 'lower'].filter((q) => found.has(q));
}

/** Qualités à essayer pour une demande : la qualité demandée, puis le repli réglé dans son profil (voir libraryProfiles.qualityChainFor). */
const qualityChainOf = (payload, requested) => libraryProfiles.qualityChainFor(payload.profileId, requested);

/** Note un repli de qualité dans les logs et dans « Recherches en cours ». */
function noteQualityFallback(requested, used, what) {
  log(`↘️ Rien en ${QUALITY_LABELS[requested] || requested} : ${what} pris en ${QUALITY_LABELS[used] || used} (repli de qualité du profil, sans nouvelle recherche).`);
  activity.step({ tone: 'info', text: `Repli de qualité : ${QUALITY_LABELS[used] || used}`, detail: `Rien en ${QUALITY_LABELS[requested] || requested} ; repli réglé dans le profil de bibliothèque.` });
}

function selectBestTrackPass(responses, { cleanTargetTitle, qualityMode, matchWords = null, requireWords = null, versionWords = null, maxQueue, formats = null }) {
  const candidates = [];

  for (const f of iterateAudioFiles(responses, maxQueue)) {
    const cleanFilename = path.basename(f.normalizedPath);
    const cleanFileTitle = fileMatchKey(path.parse(cleanFilename).name);

    // Artiste imposé (recherche de repli sans l'artiste) : son nom doit être dans le chemin, sinon c'est un autre morceau du même titre
    if (requireWords?.length && !hasAllWords(requireWords, f.normalizedPath)) continue;
    // Remix précis demandé (« Roman Flügel Remix ») : la version de base ou un autre remix n'est pas le bon fichier
    if (versionWords?.length && !hasAllWords(versionWords, f.normalizedPath)) continue;

    if (matchWords) {
      if (!hasAllWords(matchWords, f.normalizedPath)) continue;
    } else if (cleanTargetTitle && !titlesMatch(cleanTargetTitle, cleanFileTitle)) continue;
    if (!checkQualityMatch(qualityMode, f.isLossless, f.bitrate, f.codec, formats)) continue;

    const lenDiff = Math.abs(cleanFileTitle.length - cleanTargetTitle.length);

    candidates.push({
      ...f.peer,
      rawFilename: f.rawPath,
      cleanFilename,
      parentDir: path.basename(path.dirname(f.normalizedPath)) || 'SingleTracks',
      size: f.size,
      bitrate: f.bitrate,
      isLossless: f.isLossless,
      codec: f.codec,
      score: scorePeer({ ...f.peer, isLossless: f.isLossless }, { bitrate: f.bitrate, lenDiff })
    });
  }

  if (candidates.length === 0) return { code: 'NO_TRACK' };

  candidates.sort((a, b) => b.score - a.score);

  reportCandidates('morceau(x)', candidates.length, candidates.slice(0, 10).map((c) => ({
    ' ': '          ', // colonne vide : aligne le tableau sous l'heure
    User: c.username,
    FreeSlot: c.hasFreeSlot,
    Queue: c.queueLength,
    Speed: formatSpeed(c.uploadSpeed),
    Format: formatQuality(c),
    Score: c.score,
    File: c.cleanFilename
  })));

  return { best: candidates[0], alternatives: nextSources(candidates) };
}

const MAX_ALTERNATIVES = 5; // sources de secours gardées au moment du choix (une par personne)

/**
 * Sources de secours : les suivantes du classement, une seule par personne (si la première échoue chez quelqu'un, une autre de
 * ses copies a peu de chances de mieux marcher), sans celle déjà choisie.
 */
function nextSources(ranked, max = MAX_ALTERNATIVES) {
  const seen = new Set([String(ranked[0]?.username || '').toLowerCase()]);
  const out = [];
  for (const c of ranked.slice(1)) {
    const user = String(c.username || '').toLowerCase();
    if (!user || seen.has(user)) continue;
    seen.add(user);
    out.push(c);
    if (out.length >= max) break;
  }
  return out;
}

/** Titre nettoyé pour la comparaison piste officielle <-> fichier : sans accents, « - » et « _ » traités comme des espaces des deux côtés. */
const cleanForCompare = (text) => cleanTrackTitle(String(text || '').replace(/[-_]+/g, ' ')).replace(/\s+/g, ' ').trim();

/**
 * Associe chaque piste officielle d'un album à UN fichier distant, en comparant
 * numéro de piste et titre (algorithme glouton : les meilleures paires d'abord).
 * @returns {Array|null} les fichiers dans l'ordre des pistes, ou null si l'album n'est pas complet
 */
function matchAlbumFiles(officialTracks, remoteFiles) {
  if (!officialTracks || !officialTracks.length) return null;
  if (remoteFiles.length < officialTracks.length) return null;

  // 1. Noter toutes les paires (piste officielle, fichier distant) plausibles
  const pairs = [];

  officialTracks.forEach((official, trackIndex) => {
    const trackNum = official.index || (trackIndex + 1);
    const officialTitle = cleanForCompare(official.title);
    const numberRegex = new RegExp(`(^|[^0-9])0?${trackNum}([^0-9]|$)`);

    remoteFiles.forEach((remote, fileIndex) => {
      const filename = (remote.filename || remote.cleanName || remote.path || '').split(/[/\\]/).pop();
      const remoteTitle = cleanForCompare(filename);

      const similarity = fuzzball.token_set_ratio(officialTitle, remoteTitle) / 100;
      const lengthPenalty = Math.abs(remoteTitle.length - officialTitle.length) * 0.03;
      const score = similarity - lengthPenalty + (numberRegex.test(filename) ? 0.4 : 0);

      if (score >= 0.4) pairs.push({ trackIndex, fileIndex, remote, score });
    });
  });

  // 2. Attribuer les meilleures paires en premier, sans réutiliser ni piste ni fichier
  pairs.sort((a, b) => b.score - a.score);

  const fileForTrack = new Map();
  const usedFiles = new Set();

  for (const pair of pairs) {
    if (fileForTrack.has(pair.trackIndex) || usedFiles.has(pair.fileIndex)) continue;
    fileForTrack.set(pair.trackIndex, pair.remote);
    usedFiles.add(pair.fileIndex);
    if (fileForTrack.size === officialTracks.length) break;
  }

  // 3. Toutes les pistes doivent avoir leur fichier
  if (fileForTrack.size !== officialTracks.length) return null;
  return officialTracks.map((_, i) => fileForTrack.get(i));
}

/** Regroupe les fichiers audio de la bonne qualité par (peer, dossier distant). */
function groupAlbumFolders(responses, qualityMode, maxQueue, formats = null) {
  const groups = new Map();

  for (const f of iterateAudioFiles(responses, maxQueue)) {
    if (!checkQualityMatch(qualityMode, f.isLossless, f.bitrate, f.codec, formats)) continue;

    const parentDir = path.dirname(f.normalizedPath);
    const groupKey = `${f.peer.username}::${parentDir}`;

    if (!groups.has(groupKey)) {
      groups.set(groupKey, { ...f.peer, parentDir, files: [], isLossless: f.isLossless, codec: f.codec, bitrate: f.bitrate });
    }
    groups.get(groupKey).files.push({
      filename: f.rawPath,
      cleanName: path.basename(f.normalizedPath),
      size: f.size
    });
  }
  return groups;
}

/**
 * ALBUM SANS LISTE OFFICIELLE (texte libre saisi par l'utilisateur) : on ne peut pas vérifier que le dossier est complet.
 * Un dossier est retenu s'il contient au moins 2 morceaux et si les mots du texte se retrouvent dans son nom ou celui de son
 * dossier parent (tous les mots jusqu'à 3 mots, sinon 75 %). Parmi eux : d'abord ceux dont le nombre de morceaux est le plus
 * courant chez les autres sources (probablement l'album complet), puis le meilleur taux de mots, puis le meilleur peer.
 */
function selectBestAlbumByWords(responses, options) {
  return withQueueFallback('album', (maxQueue) => selectBestAlbumByWordsPass(responses, { ...options, maxQueue }), options.queueKind);
}

function selectBestAlbumByWordsPass(responses, { qualityMode, words, maxQueue, formats = null }) {
  const groups = groupAlbumFolders(responses, qualityMode, maxQueue, formats);
  if (groups.size === 0) return { code: 'NO_ALBUM_FOLDER' };
  if (!words?.length) return { code: 'NO_ALBUM_MATCH' };

  const needed = words.length <= 3 ? words.length : Math.ceil(words.length * 0.75);
  const valid = [];
  for (const candidate of groups.values()) {
    if (candidate.files.length < 2) continue;
    const hay = norm(`${path.basename(path.dirname(candidate.parentDir))} ${path.basename(candidate.parentDir)}`);
    const found = words.filter((w) => hay.includes(w)).length;
    if (found >= needed) valid.push({ candidate, ratio: found / words.length });
  }
  if (valid.length === 0) return { code: 'NO_ALBUM_MATCH' };

  // Nombre de morceaux le plus répandu parmi les candidats (à égalité : le plus grand)
  const counts = new Map();
  valid.forEach(({ candidate }) => counts.set(candidate.files.length, (counts.get(candidate.files.length) || 0) + 1));
  const usual = [...counts.entries()].sort((a, b) => b[1] - a[1] || b[0] - a[0])[0][0];

  valid.forEach((v) => { v.score = scorePeer(v.candidate); v.usual = v.candidate.files.length === usual ? 1 : 0; });
  valid.sort((a, b) => b.usual - a.usual || b.ratio - a.ratio || b.score - a.score);

  reportCandidates('album(s) (sans liste officielle)', valid.length, valid.slice(0, 5).map(({ candidate: c, ratio, score }) => ({
    ' ': '          ',
    User: c.username,
    Folder: path.basename(c.parentDir),
    FreeSlot: c.hasFreeSlot,
    Queue: c.queueLength,
    Speed: formatSpeed(c.uploadSpeed),
    Format: formatQuality(c),
    Tracks: c.files.length,
    Words: `${Math.round(ratio * 100)}%`,
    Score: score
  })));

  const asBest = ({ candidate, score }) => {
    const folderName = path.basename(candidate.parentDir);
    const matchedFiles = candidate.files.slice().sort((a, b) => a.cleanName.localeCompare(b.cleanName, undefined, { numeric: true }));
    return { username: candidate.username, folderName, albumId: `${candidate.username}_${folderName}`, matchedFiles, score, isLossless: candidate.isLossless, codec: candidate.codec, bitrate: candidate.bitrate };
  };
  const ranked = valid.map(asBest);
  return { best: ranked[0], alternatives: nextSources(ranked) };
}

/**
 * MODE ALBUM : regroupe les fichiers par (peer, dossier) et garde le meilleur
 * dossier dont les fichiers correspondent à TOUTES les pistes officielles.
 * @param {(candidate: object) => void} [options.onMismatch] appelé pour chaque dossier rejeté
 * @returns {{best: object}|{code: 'NO_ALBUM_FOLDER'|'NO_ALBUM_MATCH'}}
 */
function selectBestAlbum(responses, options) {
  return withQueueFallback('album', (maxQueue) => selectBestAlbumPass(responses, { ...options, maxQueue }), options.queueKind);
}

function selectBestAlbumPass(responses, { qualityMode, officialTracks, onMismatch, maxQueue, formats = null }) {
  const groups = groupAlbumFolders(responses, qualityMode, maxQueue, formats);

  if (groups.size === 0) return { code: 'NO_ALBUM_FOLDER' };

  const valid = [];
  for (const candidate of groups.values()) {
    const matchedFiles = matchAlbumFiles(officialTracks, candidate.files);
    if (matchedFiles && matchedFiles.length > 0) {
      valid.push({ candidate, matchedFiles, score: scorePeer(candidate) });
    } else if (onMismatch) {
      onMismatch(candidate);
    }
  }

  if (valid.length === 0) return { code: 'NO_ALBUM_MATCH' };

  valid.sort((a, b) => b.score - a.score);

  reportCandidates('album(s)', valid.length, valid.slice(0, 5).map(({ candidate: c, matchedFiles, score }) => ({
    ' ': '          ',
    User: c.username,
    Folder: path.basename(c.parentDir),
    FreeSlot: c.hasFreeSlot,
    Queue: c.queueLength,
    Speed: formatSpeed(c.uploadSpeed),
    Format: formatQuality(c),
    Tracks: matchedFiles.length,
    Score: score
  })));

  const ranked = valid.map(({ candidate, matchedFiles, score }) => {
    const folderName = path.basename(candidate.parentDir);
    return { username: candidate.username, folderName, albumId: `${candidate.username}_${folderName}`, matchedFiles, score, isLossless: candidate.isLossless, codec: candidate.codec, bitrate: candidate.bitrate };
  });
  return { best: ranked[0], alternatives: nextSources(ranked) };
}

// =============================================================================
// DÉMARRAGE DES TRANSFERTS
// =============================================================================

/** Crée l'entrée du tracker pour un fichier (avec les valeurs de départ communes). */
function createTrackedDownload(fields) {
  const now = Date.now();
  return {
    status: 'downloading',
    beetsProcessed: false,
    startTime: now,
    lastBytesTransferred: 0,
    lastProgressTime: now,
    ...fields
  };
}

/**
 * Demande les fichiers à slskd puis les inscrit dans le tracker.
 * @param {Array} files   corps de la requête slskd : [{ filename, size }]
 * @param {Array} entries un objet par fichier (même ordre), avec au moins `rawFilename`
 */
async function enqueueTransfers(username, files, entries) {
  await prepareSoulseekWork();
  // Pseudo encodé : un pseudo Soulseek peut contenir « / », « ? », « # », des espaces… (sinon slskd répond 405 ou 500)
  await slskdApi.post(`/api/v0/transfers/downloads/${encodeURIComponent(username)}`, files);

  entries.forEach((entry, i) => {
    // expectedBytes : taille annoncée par le peer, pour calculer l'avancement en octets avant même le début du transfert
    const expectedBytes = Number(files[i]?.size) > 0 ? Number(files[i].size) : 0;
    activeDownloadsTracker.set(`${username}:${entry.rawFilename}`, createTrackedDownload({ username, expectedBytes, ...entry }));
  });
  emitProgress();
}

/**
 * Lance le téléchargement d'un morceau sélectionné.
 * `base` = meta, qualityMode, searchQuery, albumMetadata (+ `parentDir` optionnel : voir executeAutoDownloadSearch).
 */
async function startTrackDownload(best, base) {
  log(`🎯 Morceau sélectionné chez ${best.username} (${best.isLossless ? (best.codec || 'FLAC') : (best.bitrate || 'ND') + ' kbps'}) : "${best.cleanFilename}" (Score: ${best.score})`);

  await enqueueTransfers(best.username, [{ filename: best.rawFilename, size: best.size }], [{
    rawFilename: best.rawFilename,
    filename: best.cleanFilename,
    mode: 'track',
    obtainedQuality: obtainedQuality(best),
    ...base
  }]);
}

/** Lance le téléchargement d'un album sélectionné. `base` = meta, qualityMode, searchQuery, albumMetadata. */
async function startAlbumDownload(best, base) {
  const { username, folderName, albumId, matchedFiles } = best;
  log(`🎯 Album sélectionné chez ${username} : "${folderName}" (${matchedFiles.length} pistes, Score: ${best.score})`);

  await enqueueTransfers(
    username,
    matchedFiles.map((f) => ({ filename: f.filename, size: f.size })),
    matchedFiles.map((f) => ({
      rawFilename: f.filename,
      filename: f.cleanName,
      mode: 'album',
      albumId,
      parentDir: folderName,
      obtainedQuality: obtainedQuality(best),
      ...base
    }))
  );
}

/**
 * Lance le téléchargement chez `first`, ou, si slskd / la source le refuse tout de suite, chez la source de secours suivante
 * (albumMetadata.alternatives). Les sources de secours restantes sont mémorisées dans albumMetadata (pour un échec plus tard).
 * @param {'track'|'album'} kind
 * @returns {Promise<object>} la source réellement utilisée
 */
async function launchWithAlternatives(kind, first, base) {
  const albumMetadata = base.albumMetadata;
  const queue = [first, ...(albumMetadata.alternatives || [])];
  let lastError = null;
  while (queue.length) {
    const candidate = queue.shift();
    if (isPeerBlacklisted(candidate.username)) continue;
    albumMetadata.alternatives = queue.slice(); // ce qui reste si celle-ci échoue plus tard
    albumMetadata.sourcesTried = (albumMetadata.sourcesTried || 0) + 1;
    if (kind === 'album') { albumMetadata.parentDir = candidate.folderName; albumMetadata.albumId = candidate.albumId; }
    try {
      if (kind === 'album') await startAlbumDownload(candidate, base);
      else await startTrackDownload(candidate, base);
      return candidate;
    } catch (err) {
      if (!err.response) throw err; // slskd injoignable (pas un refus de la source) : inutile d'essayer les autres, ni de bannir qui que ce soit
      lastError = err;
      const why = err.response?.data?.message || err.response?.statusText || err.message;
      blacklistPeer(candidate.username, `refus au lancement du téléchargement (${why})`);
      if (queue.length) log(`↪️ Lancement refusé chez ${candidate.username} : essai avec la source suivante (${queue.length} restante${queue.length > 1 ? 's' : ''}).`);
      activity.step({ tone: 'warn', text: `${candidate.username} a refusé le téléchargement`, detail: queue.length ? `Essai avec la source suivante (${queue.length} restante${queue.length > 1 ? 's' : ''}).` : 'Plus aucune source de secours.' });
    }
  }
  throw lastError || new Error('Aucune source disponible (toutes en liste noire).');
}

/**
 * Après l'échec d'un transfert (90 s sans progression, refus, source partie…) : on passe tout de suite à la source de secours
 * suivante gardée au moment du choix, SANS nouvelle recherche. Renvoie true si un nouveau téléchargement a démarré.
 */
async function switchToNextSource(failedUser, albumMetadata, reason) {
  const remaining = (albumMetadata.alternatives || []).filter((c) => !isPeerBlacklisted(c.username)
    && String(c.username).toLowerCase() !== String(failedUser).toLowerCase());
  if (!remaining.length) return false;

  const kind = albumMetadata.mode === 'album' ? 'album' : 'track';
  // Nouvel objet : les entrées de l'ancien transfert (déjà retirées du suivi) ne le partagent pas
  const next = { ...albumMetadata, alternatives: remaining.slice(1) };
  const base = { meta: next.meta || {}, qualityMode: next.qualityMode || 'greater', searchQuery: next.searchQuery || next.query || '', albumMetadata: next };
  let used;
  try {
    used = await launchWithAlternatives(kind, remaining[0], base);
  } catch (err) {
    log(`⚠️ Aucune source de secours n'a accepté le téléchargement : ${err.message}`);
    return false;
  }
  const left = next.alternatives.length;
  log(`↪️ Source ${failedUser} en échec (${reason}) : téléchargement relancé chez ${used.username}, sans nouvelle recherche (${left} source${left > 1 ? 's' : ''} de secours restante${left > 1 ? 's' : ''}).`);
  const meta = next.meta || {};
  if (io) {
    io.emit('download_source_switch', {
      query: next.searchQuery || next.query || '',
      meta: { ...meta, artist: meta.artist || '', title: meta.title || '' },
      from: failedUser,
      to: used.username,
      left
    });
  }
  return true;
}

// =============================================================================
// ALBUMS SUIVIS PISTE PAR PISTE (albums avec liste officielle des pistes)
// =============================================================================
//
// Un album dont on connaît la liste officielle des pistes est suivi piste par piste (« job ») :
//   - choix : un dossier complet chez une source ; sinon, si le réglage le permet (Réglages › Téléchargements › Albums), l'album
//     est réuni à partir de plusieurs sources (au plus N, parmi les 5 meilleures pour cet album, même format) ;
//   - une piste qui échoue est seule retéléchargée : d'abord chez une autre des 5 meilleures sources, sinon par une recherche de
//     cette seule piste ; les pistes déjà reçues sont gardées ;
//   - fin : toutes les pistes là -> rangement (Beets). Album réuni / pistes remplacées / pistes d'un essai précédent : les fichiers
//     sont d'abord réunis dans downloads/_import/<id>/ avec les tags d'album de la liste officielle ;
//   - une piste reste introuvable : « attendre » (défaut) -> l'album va dans « Échecs », les pistes reçues sont gardées pour la
//     relance (data/partial-albums.json) ; « ranger » -> l'album est rangé sans elle, elle va seule dans « Échecs ».
// Les albums cherchés en texte libre (pas de liste officielle) gardent le fonctionnement d'avant (tout ou rien).

const crypto = require('crypto');
const POOL_SIZE = 5;
const PARTIAL_FILE = process.env.PARTIAL_ALBUMS_FILE
  || path.join(path.dirname(process.env.SETTINGS_FILE || path.join(__dirname, '..', 'data', 'settings.json')), 'partial-albums.json');

// --- Pistes déjà reçues d'un album resté incomplet (gardées pour la relance) ---
function readPartials() {
  try { return JSON.parse(fs.readFileSync(PARTIAL_FILE, 'utf8')) || {}; } catch (e) { return {}; }
}
function writePartials(all) {
  try {
    fs.mkdirSync(path.dirname(PARTIAL_FILE), { recursive: true });
    const tmp = `${PARTIAL_FILE}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(all, null, 2));
    fs.renameSync(tmp, PARTIAL_FILE);
  } catch (err) {
    log(`⚠️ Pistes gardées : enregistrement impossible (${err.message})`);
  }
}
function savePartial(key, job) {
  if (!key) return;
  const all = readPartials();
  all[key] = {
    title: job.meta?.title || '',
    files: job.slots.map((s, i) => (s.status === 'completed' && s.localPath && !s.fromLibrary ? { slot: i, index: s.index, path: s.localPath, username: s.username || '' } : null)).filter(Boolean),
    codec: job.codec || '',
    tracks: (job.officialTracks || []).map((t, i) => ({ index: t.index || i + 1, title: t.title })), // la relance n'a pas besoin de Deezer
    updatedAt: new Date().toISOString()
  };
  writePartials(all);
}
function dropPartial(key) {
  if (!key) return;
  const all = readPartials();
  if (all[key]) { delete all[key]; writePartials(all); }
}
/** Pistes gardées d'un essai précédent, encore présentes sur le disque : Map(n° de piste dans la liste -> chemin). */
async function loadPartial(key, trackCount) {
  const entry = key ? readPartials()[key] : null;
  const have = new Map();
  const haveUsers = new Map(); // n° de piste -> source qui l'avait envoyée (pour l'historique)
  if (!entry || !Array.isArray(entry.files)) return { have, haveUsers, codec: '' };
  for (const f of entry.files) {
    if (Number.isInteger(f.slot) && f.slot >= 0 && f.slot < trackCount && f.path && await fs.pathExists(f.path)) {
      have.set(f.slot, f.path);
      haveUsers.set(f.slot, String(f.username || ''));
    }
  }
  return { have, haveUsers, codec: entry.codec || '' };
}

/** Pistes officielles <-> fichiers d'un dossier, sans exiger qu'il soit complet : Map(n° de piste -> fichier). */
function matchAlbumTracks(officialTracks, remoteFiles) {
  const pairs = [];
  officialTracks.forEach((official, trackIndex) => {
    const trackNum = official.index || (trackIndex + 1);
    const officialTitle = cleanForCompare(official.title);
    const numberRegex = new RegExp(`(^|[^0-9])0?${trackNum}([^0-9]|$)`);
    remoteFiles.forEach((remote, fileIndex) => {
      const filename = (remote.filename || remote.cleanName || remote.path || '').split(/[/\\]/).pop();
      const remoteTitle = cleanForCompare(filename);
      const similarity = fuzzball.token_set_ratio(officialTitle, remoteTitle) / 100;
      const lengthPenalty = Math.abs(remoteTitle.length - officialTitle.length) * 0.03;
      const score = similarity - lengthPenalty + (numberRegex.test(filename) ? 0.4 : 0);
      if (score >= 0.4) pairs.push({ trackIndex, fileIndex, remote, score, similarity });
    });
  });
  pairs.sort((a, b) => b.score - a.score);
  const out = new Map();
  const used = new Set();
  for (const p of pairs) {
    if (out.has(p.trackIndex) || used.has(p.fileIndex)) continue;
    out.set(p.trackIndex, p);
    used.add(p.fileIndex);
  }
  return out;
}

/** Pour réunir un album : une piste prise dans un dossier incomplet doit vraiment porter le bon titre (pas seulement le bon numéro). */
const ASSEMBLY_MIN_SIMILARITY = 0.7;

/**
 * Plan de téléchargement d'un album : quelles pistes chez quelle source.
 * @param {Set<number>} have pistes déjà présentes (essai précédent) : rien à télécharger pour elles
 * @returns {{best: object, pool: Array}|{code: string}} best = { parts: [{ username, folderName, codec, ..., tracks: [{ slot, file }] }] }
 */
function planAlbumPass(responses, { qualityMode, officialTracks, maxQueue, formats = null, have = new Set(), maxSources = 1, codec = '' }) {
  const groups = groupAlbumFolders(responses, qualityMode, maxQueue, formats);
  if (groups.size === 0) return { code: 'NO_ALBUM_FOLDER' };
  const needed = officialTracks.map((_, i) => i).filter((i) => !have.has(i));
  const sameCodec = (c) => qualityMode !== 'greater' || !codec || String(c.codec).toUpperCase() === String(codec).toUpperCase();

  const folders = [];
  for (const g of groups.values()) {
    if (!sameCodec(g)) continue;
    const pairs = matchAlbumTracks(officialTracks, g.files);
    const isComplete = needed.every((i) => pairs.has(i));
    // Dossier complet : mêmes règles qu'avant. Dossier incomplet (assemblage) : seulement les pistes au titre bien reconnu
    const matched = new Map([...pairs].filter(([, p]) => isComplete || p.similarity >= ASSEMBLY_MIN_SIMILARITY).map(([i, p]) => [i, p.remote]));
    const covers = needed.filter((i) => matched.has(i));
    if (covers.length) folders.push({ g, matched, covers, score: scorePeer(g) });
  }
  if (!folders.length) return { code: 'NO_ALBUM_MATCH' };

  // Les 5 meilleures sources pour cet album : d'abord celles qui ont le plus de pistes manquantes, puis la meilleure note
  folders.sort((a, b) => b.covers.length - a.covers.length || b.score - a.score);
  const pool = folders.slice(0, POOL_SIZE);
  const asPart = (f, slots) => ({
    username: f.g.username, folderName: path.basename(f.g.parentDir), parentDir: f.g.parentDir, codec: f.g.codec, isLossless: f.g.isLossless,
    bitrate: f.g.bitrate, score: f.score, queueLength: f.g.queueLength, hasFreeSlot: f.g.hasFreeSlot, uploadSpeed: f.g.uploadSpeed,
    tracks: slots.map((slot) => ({ slot, file: f.matched.get(slot) }))
  });

  // 1. Une source a tout ce qui manque : la mieux notée d'entre elles (comme avant)
  const complete = folders.filter((f) => f.covers.length === needed.length).sort((a, b) => b.score - a.score);
  let parts = null;
  if (complete.length) {
    parts = [asPart(complete[0], needed)];
  } else if (maxSources > 1) {
    // 2. Sinon : réunir l'album à partir des 5 meilleures, au plus maxSources, même format que la première
    let left = new Set(needed);
    parts = [];
    const used = new Set();
    let firstCodec = codec;
    while (left.size && parts.length < maxSources) {
      let bestF = null;
      let gain = 0;
      for (const f of pool) {
        if (used.has(f)) continue;
        if (qualityMode === 'greater' && firstCodec && String(f.g.codec).toUpperCase() !== String(firstCodec).toUpperCase()) continue;
        const g = f.covers.filter((i) => left.has(i)).length;
        if (g > gain || (g === gain && g > 0 && f.score > bestF.score)) { bestF = f; gain = g; }
      }
      if (!bestF || gain === 0) break;
      used.add(bestF);
      firstCodec = firstCodec || bestF.g.codec;
      const slots = bestF.covers.filter((i) => left.has(i));
      parts.push(asPart(bestF, slots));
      left = new Set([...left].filter((i) => !slots.includes(i)));
    }
    if (left.size) parts = null;
  }
  if (!parts) return { code: 'NO_ALBUM_MATCH', missing: needed.length };

  const poolOut = pool.map((f) => ({
    username: f.g.username, folderName: path.basename(f.g.parentDir), codec: f.g.codec, isLossless: f.g.isLossless, bitrate: f.g.bitrate, score: f.score,
    files: Object.fromEntries([...f.matched.entries()].map(([i, file]) => [i, { filename: file.filename, cleanName: file.cleanName, size: file.size }]))
  }));
  const rows = parts.map((p) => ({
    ' ': '          ', User: p.username, Folder: p.folderName, FreeSlot: p.hasFreeSlot, Queue: p.queueLength, Speed: formatSpeed(p.uploadSpeed),
    Format: formatQuality(p), Tracks: p.tracks.length, Score: p.score
  }));
  if (parts.length > 1) {
    log(`🧩 Personne n'a l'album en entier : il sera réuni à partir de ${parts.length} sources (parmi les ${pool.length} meilleures) :`);
    console.log('\n');
    console.table(rows);
  } else {
    reportCandidates('album(s)', complete.length || 1, rows);
  }
  return { best: { parts, codec: parts[0].codec }, pool: poolOut };
}

function planAlbum(responses, options) {
  return withQueueFallback('album', (maxQueue) => planAlbumPass(responses, { ...options, maxQueue }), options.queueKind);
}

// --- Le job ---
const jobChains = new WeakMap(); // job -> promesse : les remplacements d'un même album se font un par un

function jobLabel(job) {
  const m = job.meta || {};
  return `${m.artist ? `${m.artist} - ` : ''}${m.title || job.searchQuery || 'album'}`;
}

/** Entrée « remplacement en cours » (pas de transfert slskd) : l'album reste « en cours » tant qu'elle existe. */
function setPlaceholder(job, i, text) {
  const key = `job:${job.jobId}:${i}`;
  const slot = job.slots[i];
  activeDownloadsTracker.set(key, createTrackedDownload({
    virtual: true, status: 'searching', username: '', rawFilename: key, filename: text || `${String(slot.index).padStart(2, '0')} - ${slot.title} (essai avec une autre source…)`,
    mode: 'album', albumId: job.jobId, parentDir: job.parentDir, slot: i, meta: job.meta, qualityMode: job.qualityMode,
    searchQuery: job.searchQuery, albumMetadata: job
  }));
}
function clearPlaceholder(job, i) {
  activeDownloadsTracker.delete(`job:${job.jobId}:${i}`);
}

/** Demande les pistes d'une source ; refus de la source -> elle passe en liste noire et ses pistes sont remplacées. */
async function launchPart(job, part) {
  const entries = part.tracks.map(({ slot, file }) => {
    const s = job.slots[slot];
    Object.assign(s, { status: 'downloading', username: part.username, rawFilename: file.filename, folderName: part.folderName });
    if (!s.tried.includes(part.username.toLowerCase())) s.tried.push(part.username.toLowerCase());
    clearPlaceholder(job, slot);
    return {
      rawFilename: file.filename, filename: file.cleanName, mode: 'album', albumId: job.jobId, parentDir: part.folderName, slot,
      obtainedQuality: obtainedQuality(part), meta: job.meta, qualityMode: job.qualityMode, searchQuery: job.searchQuery, albumMetadata: job
    };
  });
  try {
    await enqueueTransfers(part.username, part.tracks.map(({ file }) => ({ filename: file.filename, size: file.size })), entries);
    return true;
  } catch (err) {
    if (!err.response) throw err; // slskd injoignable
    const why = err.response?.data?.message || err.response?.statusText || err.message;
    blacklistPeer(part.username, `refus au lancement du téléchargement (${why})`);
    for (const { slot } of part.tracks) scheduleReplacement(job, slot, `refus de ${part.username}`);
    return false;
  }
}

/** Démarre un album suivi piste par piste. `have` = pistes déjà présentes (essai précédent). */
async function startAlbumJob({ plan, pool, officialTracks, meta, qualityMode, searchQuery, payload, have, haveUsers = new Map(), codec, fromLibrary = new Set() }) {
  const job = {
    job: true,
    mode: 'album',
    jobId: `album_${crypto.randomBytes(5).toString('hex')}`,
    meta: { ...meta, tracks: officialTracks },
    officialTracks,
    qualityMode,
    failureKey: payload.failureKey,
    profileId: payload.profileId,
    queueKind: queueKindOf(payload),
    telegramChatId: meta.telegramChatId || payload.telegramChatId,
    origin: payload.origin,
    pool,
    codec: plan.codec || codec || '',
    parentDir: plan.parts[0]?.folderName || '',
    multiSource: plan.parts.length > 1 || have.size > 0,
    slots: officialTracks.map((t, i) => ({ index: t.index || i + 1, title: t.title, status: 'pending', tried: [], localPath: null }))
  };
  job.albumId = job.jobId;
  setSearchQuery(job, searchQuery);
  for (const [i, p] of have) Object.assign(job.slots[i], { status: 'completed', localPath: p, preloaded: true, username: haveUsers.get(i) || '', fromLibrary: fromLibrary.has(i) });

  let launched = 0;
  for (const part of plan.parts) if (await launchPart(job, part)) launched++;
  const sources = plan.parts.map((p) => p.username).join(', ');
  if (plan.parts.length) log(`🚀 Album « ${jobLabel(job)} » : ${officialTracks.length - have.size} piste(s) demandée(s) chez ${sources}${have.size - fromLibrary.size ? ` (${have.size - fromLibrary.size} déjà reçue(s) lors d'un essai précédent)` : ''}${fromLibrary.size ? ` (${fromLibrary.size} déjà dans la bibliothèque)` : ''}${plan.parts.length > 1 ? ` — album réuni à partir de ${plan.parts.length} sources` : ''}.`);
  if (plan.parts.length) {
    const plural = (n) => `${n} piste${n > 1 ? 's' : ''}`;
    activity.step(plan.parts.length > 1
      ? { tone: 'info', text: `Album réuni à partir de ${plan.parts.length} sources`, detail: plan.parts.map((p) => `${p.username} : ${plural(p.tracks.length)}`).join(' · '), facts: [obtainedQuality(plan.parts[0])] }
      : { tone: 'info', text: `Source choisie : ${plan.parts[0].username}`, detail: plan.parts[0].folderName, facts: [...sourceFacts(plan.parts[0]), plural(plan.parts[0].tracks.length)] });
  }
  if (plan.parts.length && !launched && !job.slots.some((s) => s.status === 'replacing')) throw new Error('Aucune source n\'a accepté le téléchargement.');
  emitProgress();
  return job;
}

function scheduleReplacement(job, i, reason) {
  const slot = job.slots[i];
  slot.status = 'replacing';
  job.multiSource = true;
  setPlaceholder(job, i);
  const chain = (jobChains.get(job) || Promise.resolve())
    .then(() => activity.run({ label: `${jobLabel(job)} — piste ${slot.index} (${slot.title})`, labelFixed: true, kind: 'Piste d\'album', mode: 'track' },
      () => replaceSlot(job, i, reason)))
    .catch((err) => { log(`⚠️ Remplacement de la piste ${slot.index} impossible : ${err.message}`); markMissing(job, i); });
  jobChains.set(job, chain);
}

/** Une piste a échoué : elle seule est remplacée (les autres continuent). */
async function handleJobTrackFailure(key, tracked, reason) {
  const job = tracked.albumMetadata;
  const i = tracked.slot;
  activeDownloadsTracker.delete(key);
  if (job.cancelled || job.finished || !job.slots[i]) return;
  if (!isPeerBlacklisted(tracked.username)) blacklistPeer(tracked.username, reason);
  log(`⚠️ Album « ${jobLabel(job)} » : la piste ${job.slots[i].index} (« ${job.slots[i].title} ») a échoué chez ${tracked.username} (${reason}) ; les autres pistes continuent.`);
  // Le transfert et son fichier partiel sont retirés en arrière-plan (sans bloquer la surveillance)
  (async () => {
    try { await cancelSlskdTransfers(tracked.username, [tracked]); await sleep(1500); await removeTemporaryFiles([tracked]); } catch (e) { /* sans importance */ }
  })();
  scheduleReplacement(job, i, reason);
  if (io) {
    const left = (job.pool || []).filter((c) => c.files[i] && !isPeerBlacklisted(c.username) && !job.slots[i].tried.includes(String(c.username).toLowerCase())).length;
    io.emit('download_source_switch', { query: job.searchQuery || '', meta: { ...job.meta, artist: job.meta?.artist || '', title: job.meta?.title || '' }, from: tracked.username, to: '', left });
  }
  emitProgress();
}

/** Formats acceptés pour remplacer une piste : ceux du profil, et le même format que le reste de l'album en sans perte. */
function replacementFormats(job) {
  const formats = libraryProfiles.losslessFormatsFor(job.profileId);
  if (job.qualityMode !== 'greater' || !job.codec) return formats;
  const c = String(job.codec).toLowerCase();
  return formats.includes(c) ? [c] : formats;
}

async function replaceSlot(job, i, reason) {
  if (job.cancelled || job.finished) return { success: false, message: 'Album annulé ou déjà terminé.' };
  const slot = job.slots[i];
  const tried = new Set(slot.tried);
  const formats = replacementFormats(job);
  activity.step({ tone: 'warn', text: `Piste ${slot.index} à reprendre ailleurs`, detail: reason ? `Motif : ${reason}.` : '' });

  // 1. Une autre des 5 meilleures sources de l'album a cette piste : sans nouvelle recherche
  const fromPool = (job.pool || [])
    .filter((c) => c.files[i] && !tried.has(String(c.username).toLowerCase()) && !isPeerBlacklisted(c.username)
      && (job.qualityMode !== 'greater' || !job.codec || String(c.codec).toUpperCase() === String(job.codec).toUpperCase()))
    .sort((a, b) => b.score - a.score);
  for (const c of fromPool) {
    if (job.cancelled || job.finished) return { success: false, message: 'Album annulé ou déjà terminé.' };
    const part = { username: c.username, folderName: c.folderName, codec: c.codec, isLossless: c.isLossless, bitrate: c.bitrate, tracks: [{ slot: i, file: c.files[i] }] };
    log(`↪️ Piste ${slot.index} (« ${slot.title} ») : essai chez ${c.username}, sans nouvelle recherche.`);
    activity.step({ tone: 'info', text: `Essai chez ${c.username}`, detail: 'Une autre source de l\'album a cette piste : pas besoin de nouvelle recherche.', facts: [obtainedQuality(c)] });
    if (await launchPart(job, part)) return { success: true, message: `Piste ${slot.index} relancée chez ${c.username}, sans nouvelle recherche.` };
    tried.add(String(c.username).toLowerCase());
  }

  // 2. Recherche de cette seule piste
  const artist = job.meta?.artist || '';
  const query = `${/^(various|divers|va)\b/i.test(artist) ? '' : artist} ${slot.title}`.trim();
  log(`🔎 Piste ${slot.index} (« ${slot.title} ») de « ${jobLabel(job)} » : recherche de cette seule piste (« ${query} »).`);
  activity.step({ tone: 'search', text: 'Recherche de cette seule piste', detail: `« ${query} »` });
  setPlaceholder(job, i, `${String(slot.index).padStart(2, '0')} - ${slot.title} (recherche d'une autre source…)`);
  emitProgress();
  const searchId = await startSlskdSearch(query);
  const responses = (await pollSearchResponses(searchId, { minPeers: 3, minFiles: 5 }))
    .filter(notBlacklisted).filter((r) => !tried.has(String(r.username || '').toLowerCase()));
  if (job.cancelled || job.finished) return { success: false, message: 'Album annulé ou déjà terminé.' };
  const artistWords = artist && !/^(various|divers|va)\b/i.test(artist) ? wordsOf(simplifyArtist(artist) || artist) : null;
  const { best, alternatives = [] } = selectBestTrack(responses, {
    cleanTargetTitle: titleMatchKey(slot.title), qualityMode: job.qualityMode, requireWords: artistWords, versionWords: versionWordsOf(slot.title), formats, queueKind: job.queueKind
  });
  for (const c of best ? [best, ...alternatives] : []) {
    if (job.cancelled || job.finished) return { success: false, message: 'Album annulé ou déjà terminé.' };
    const part = { username: c.username, folderName: c.parentDir, codec: c.codec, isLossless: c.isLossless, bitrate: c.bitrate,
      tracks: [{ slot: i, file: { filename: c.rawFilename, cleanName: c.cleanFilename, size: c.size } }] };
    log(`↪️ Piste ${slot.index} (« ${slot.title} ») trouvée chez ${c.username} : téléchargement.`);
    activity.step({ tone: 'info', text: `Source choisie : ${c.username}`, detail: c.cleanFilename, facts: sourceFacts(c) });
    if (await launchPart(job, part)) return { success: true, message: `Piste ${slot.index} trouvée chez ${c.username} : téléchargement lancé.` };
  }
  log(`❌ Piste ${slot.index} (« ${slot.title} ») de « ${jobLabel(job)} » introuvable ailleurs.`);
  markMissing(job, i);
  return { success: false, message: `Piste ${slot.index} introuvable ailleurs.`, finalText: 'Piste introuvable' };
}

function markMissing(job, i) {
  job.slots[i].status = 'missing';
  clearPlaceholder(job, i);
  emitProgress();
  checkJobState(job).catch((err) => log(`⚠️ Album « ${jobLabel(job)} » : ${err.message}`));
}

/** Entrées du tracker de cet album (sans les entrées de remplacement en cours). */
const jobEntries = (job) => Array.from(activeDownloadsTracker.entries()).filter(([, t]) => t.albumMetadata === job && !t.virtual);

/** Après chaque changement : tout est là -> rangement ; une piste introuvable et le reste fini -> selon le réglage. */
async function checkJobState(job) {
  if (job.finished || job.cancelled || job.finalizing) return;
  const slots = job.slots;
  if (slots.some((s) => ['pending', 'downloading', 'replacing'].includes(s.status))) return;
  const missing = slots.map((s, i) => (s.status === 'missing' ? i : -1)).filter((i) => i >= 0);
  job.finalizing = true;
  try {
    if (!missing.length) return await finalizeJob(job, []);
    if (settings.getAlbumSettings().incomplete === 'import' && missing.length < slots.length) return await finalizeJob(job, missing);
    return await failIncompleteJob(job, missing);
  } finally {
    job.finalizing = false;
  }
}

/** Range l'album (toutes ses pistes, ou sans les manquantes selon le réglage). */
async function finalizeJob(job, missing) {
  job.finished = true;
  const entries = jobEntries(job);
  const tracks = entries.map(([, t]) => t);
  tracks.forEach((t) => { t.beetsProcessed = true; t.beetsProcessing = true; });
  emitProgress();

  // Où sont les fichiers reçus ?
  const post = require('./postProcess');
  for (const [, t] of entries) {
    const s = job.slots[t.slot];
    if (s && s.status === 'completed' && !s.localPath) s.localPath = await post.locateDownloaded(t.rawFilename);
  }
  const present = job.slots.map((s, i) => ({ s, i })).filter(({ s }) => s.status === 'completed' && s.localPath);
  const lost = job.slots.filter((s) => s.status === 'completed' && !s.localPath);
  if (lost.length) log(`⚠️ Album « ${jobLabel(job)} » : ${lost.length} piste(s) terminée(s) introuvable(s) dans le dossier de téléchargement.`);

  let imported;
  const first = tracks[0] || { mode: 'album', meta: job.meta, albumMetadata: job, parentDir: job.parentDir };
  const singleFolder = new Set(present.map(({ s }) => path.dirname(s.localPath))).size === 1;
  if (!job.multiSource && !missing.length && !lost.length && singleFolder) {
    // Cas habituel : tout vient d'un même dossier chez une même source -> comme avant (le dossier est rangé tel quel)
    log(`💿 Tous les morceaux de l'album (${job.parentDir}) sont téléchargés ! Lancement de Beets...`);
    imported = await processWithBeets({ ...first, parentDir: path.basename(path.dirname(present[0].s.localPath)) });
  } else {
    // Album réuni / pistes remplacées / pistes gardées d'un essai précédent : un seul dossier, tags d'album officiels
    const staging = path.join(config.DOWNLOADS_DIR, post.STAGING_DIR, job.jobId);
    await fs.ensureDir(staging);
    const { applyAlbumTags } = require('./trackTags');
    const sourceDirs = new Set();
    const used = new Set();
    for (const { s } of present) {
      let name = path.basename(s.localPath);
      if (used.has(name.toLowerCase())) name = `${String(s.index).padStart(2, '0')} - ${name}`;
      used.add(name.toLowerCase());
      const dest = path.join(staging, name);
      try {
        if (s.fromLibrary) {
          // Piste déjà dans la bibliothèque : déplacée avec les autres (pas copiée : rangée au même endroit, Beets en ferait un
          // « .1 ») ; remise à sa place si l'album ne peut pas être rangé
          s.libraryOriginal = s.localPath;
          await fs.move(s.localPath, dest, { overwrite: false });
          s.localPath = dest;
          applyAlbumTags(dest, { album: job.meta?.title, albumArtist: job.meta?.artist, year: job.meta?.year, track: s.index, trackCount: job.slots.length, title: s.title, artist: job.meta?.artist });
          continue;
        }
        sourceDirs.add(path.dirname(s.localPath));
        await fs.move(s.localPath, dest, { overwrite: true });
        s.localPath = dest;
        applyAlbumTags(dest, { album: job.meta?.title, albumArtist: job.meta?.artist, year: job.meta?.year, track: s.index, trackCount: job.slots.length, title: s.title, artist: job.meta?.artist });
      } catch (err) {
        log(`⚠️ Album « ${jobLabel(job)} » : fichier ${s.localPath} non déplacé (${err.message}).`);
      }
    }
    log(`💿 Album « ${jobLabel(job)} » réuni (${present.length}/${job.slots.length} pistes${missing.length ? `, ${missing.length} manquante(s)` : ''}) : tags d'album alignés sur la liste officielle, lancement de Beets...`);
    // Pistes venues de la bibliothèque : leurs lignes Beets sont retirées d'abord (sinon Beets prendrait l'album pour un doublon)
    const originals = job.slots.filter((s) => s.fromLibrary && s.libraryOriginal).map((s) => s.libraryOriginal);
    const albumProfile = libraryProfiles.byId(job.profileId) || libraryProfiles.current();
    if (originals.length) await post.runBeetsExclusive(() => require('./libraryLookup').forgetInBeets(originals, albumProfile));
    imported = await processWithBeets({ ...first, mode: 'album', parentDir: path.join(post.STAGING_DIR, job.jobId), album: job.meta?.title || '', meta: { ...job.meta, album: job.meta?.title || '' } });
    for (const dir of sourceDirs) await post.removeIfNoAudioLeft(dir);
    if (originals.length) {
      const lookup = require('./libraryLookup');
      if (imported?.imported) {
        log(`📚 Album « ${jobLabel(job)} » : ${originals.length} piste(s) qui étai(en)t déjà dans la bibliothèque l'ont rejoint (pas de doublon).`);
        for (const file of originals) await lookup.cleanupOldFolder(file, albumProfile).catch(() => {});
      } else {
        // Album non rangé : chaque piste venue de la bibliothèque retrouve sa place d'origine
        for (const s of job.slots.filter((x) => x.fromLibrary && x.libraryOriginal)) {
          if (await fs.pathExists(s.localPath) && !(await fs.pathExists(s.libraryOriginal))) {
            await fs.move(s.localPath, s.libraryOriginal).catch((err) => log(`⚠️ ${s.libraryOriginal} non remis en place : ${err.message} (fichier dans ${s.localPath}).`));
          }
        }
        log(`⚠️ Album « ${jobLabel(job)} » non rangé : les ${originals.length} piste(s) qui étai(en)t déjà dans la bibliothèque y sont remises (absentes de la base de Beets jusqu'au prochain import).`);
      }
    }
  }

  tracks.forEach((t) => { t.beetsProcessing = false; t.libraryFiles = t === tracks[0] ? (imported?.files || []) : []; });
  dropPartial(job.failureKey);
  // Historique : les pistes de ce téléchargement + celles gardées d'un essai précédent
  const kept = job.slots.filter((s) => s.preloaded && s.status === 'completed')
    .map((s, k) => [`kept:${job.jobId}:${k}`, { mode: 'album', meta: job.meta, filename: path.basename(s.localPath || s.title), username: s.username || '', albumMetadata: job, obtainedQuality: '' }]);
  recordInHistory([...entries, ...kept], imported);
  schedulePurge(`de l'album ${job.jobId}`, (k, t) => t.albumMetadata === job);

  // Réglage « ranger tout de suite » : chaque piste manquante va seule dans « Échecs », avec la place qu'elle doit prendre
  if (missing.length) {
    const albumDir = imported?.imported ? imported.destination : '';
    for (const i of missing) {
      const s = job.slots[i];
      const artist = job.meta?.artist || '';
      const meta = { artist, title: s.title, album: job.meta?.title || '', year: job.meta?.year || null,
        albumSlot: { album: job.meta?.title || '', albumArtist: artist, year: job.meta?.year || null, track: s.index, trackCount: job.slots.length, albumDir } };
      const request = describeRequest({ mode: 'track', qualityMode: job.qualityMode, profileId: job.profileId, origin: job.origin, meta }, `${artist} ${s.title}`.trim());
      failures.record(request, { message: `Piste ${s.index} manquante de l'album « ${job.meta?.title || ''} » (rangé sans elle) : introuvable chez les autres sources.`, code: 'ALBUM_TRACK_MISSING' });
    }
    log(`📋 Album « ${jobLabel(job)} » rangé sans ${missing.length} piste(s) : elle(s) attend(ent) dans « Échecs ».`);
  }
  emitProgress();
}

/** Réglage « attendre l'album complet » : l'album va dans « Échecs », les pistes reçues restent pour la relance. */
async function failIncompleteJob(job, missing) {
  job.finished = true;
  const post = require('./postProcess');
  const entries = jobEntries(job);
  for (const [, t] of entries) {
    const s = job.slots[t.slot];
    if (s && s.status === 'completed' && !s.localPath) s.localPath = await post.locateDownloaded(t.rawFilename);
  }
  savePartial(job.failureKey, job);
  for (const [key] of entries) activeDownloadsTracker.delete(key);
  job.slots.forEach((_, i) => clearPlaceholder(job, i));

  const names = missing.map((i) => `${job.slots[i].index}. ${job.slots[i].title}`);
  const kept = job.slots.filter((s) => s.status === 'completed' && s.localPath).length;
  const message = `Piste(s) introuvable(s) : ${names.join(', ')}. ${kept} piste(s) déjà reçue(s) gardée(s) : la relance ne cherchera que ce qui manque.`;
  log(`📋 Album « ${jobLabel(job)} » incomplet : ${message}`);

  const meta = job.meta || {};
  const request = describeRequest({ mode: 'album', qualityMode: job.qualityMode, profileId: job.profileId, origin: job.origin, telegramChatId: job.telegramChatId,
    meta: { ...meta, album: meta.album || meta.title || '' } }, job.searchQuery || `${meta.artist || ''} ${meta.title || ''}`.trim());
  const existing = failures.findByKey(job.failureKey || failures.keyOf(request));
  failures.record(request, { message, code: 'ALBUM_INCOMPLETE', retryOf: existing ? existing.id : null });
  emitDownloadEvent('failed', job.failureKey, { reason: message });
  if (job.telegramChatId) {
    sendTelegramMessage(job.telegramChatId, `❌ Album incomplet : *${jobLabel(job)}*. ${message}\n📋 Il est dans la liste des échecs.`).catch(() => {});
  }
  if (io) {
    io.emit('download_failed_researching', { albumId: job.jobId, title: meta.title || job.searchQuery, artist: meta.artist || '', meta, query: job.searchQuery || '', mode: 'album', qualityMode: job.qualityMode, officialTracks: job.officialTracks || [], background: isBackgroundDownload({ albumMetadata: job }) });
  }
  emitProgress();
}

/** Téléchargement de fichiers choisis à la main par le client (route /api/slskd/download). */
async function startManualDownload({ username, files, mode = 'album', meta = {}, qualityMode = 'greater', officialTracks = [] }) {
  const folderName = path.basename(path.dirname(normalizePath(files[0].filename)));
  const albumOrTitle = meta.title || meta.album || folderName;
  const artist = meta.artist || '';
  const searchQuery = artist && !albumOrTitle.toLowerCase().includes(artist.toLowerCase())
    ? `${artist} ${albumOrTitle}`.trim()
    : albumOrTitle;

  await enqueueTransfers(username, files, files.map((f) => ({
    rawFilename: f.filename,
    filename: path.basename(normalizePath(f.filename)),
    mode,
    albumId: `${username}_${folderName}`,
    parentDir: folderName,
    meta: { ...meta, tracks: meta.tracks || officialTracks },
    qualityMode,
    searchQuery,
    profileId: libraryProfiles.current().id // profil de bibliothèque figé au moment de la demande
  })));
}

// =============================================================================
// PREMIÈRE DEMANDE : performAutoDownload
// =============================================================================

/**
 * Sélectionne et lance le meilleur téléchargement pour une recherche slskd DÉJÀ créée.
 * Utilisé par le site web (/api/slskd/search/:id/auto-download) et par le bot Telegram.
 * Ne relance PAS tout seul : si rien n'est trouvé, il renvoie `{ success: false, message }`.
 *
 * @param {string} searchId id de la recherche slskd
 * @param {object} payload { mode, qualityMode, meta, officialTracks, searchText?, ... }
 * @returns {Promise<{success: boolean, message: string}>}
 */
async function performAutoDownload(searchId, payload = {}) {
  const { mode = 'track', qualityMode = 'greater' } = payload;
  const meta = payload.meta || {};

  if (mode !== 'track' && mode !== 'album') {
    return { success: false, message: `Mode de téléchargement inconnu : ${mode}` };
  }

  // Album resté incomplet : la liste des pistes a été gardée avec les pistes reçues (pas besoin de Deezer pour la relance)
  if (mode === 'album' && !payload.rawAlbum && !payload.officialTracks?.length && !meta.tracks?.length && payload.failureKey) {
    const kept = readPartials()[payload.failureKey];
    if (kept && Array.isArray(kept.tracks) && kept.tracks.length) payload.officialTracks = kept.tracks;
  }
  const officialTracks = await resolveOfficialTracks(payload, meta, mode);

  const rawAlbum = mode === 'album' && Boolean(payload.rawAlbum); // texte libre : pas de liste officielle des pistes
  if (mode === 'album' && !officialTracks.length && !rawAlbum) {
    const msg = tracksUnavailableMsg(require('./catalog').albumDetailsSource(meta.id || meta.deezerId || payload.albumId || payload.id || ''));
    log(`❌ ${msg}`);
    return { success: false, message: msg };
  }

  log(`⬇️ Analyse et sélection Soulseek (${mode.toUpperCase()}, qualité: ${qualityMode}) pour l'ID : ${searchId}`);

  let responses = (await pollSearchResponses(searchId, { minPeers: 3, minFiles: 10, attempts: payload.pollAttempts })).filter(notBlacklisted);

  if (responses.length === 0) {
    log('⚠️ Aucun résultat disponible pour cette recherche.');
    activity.step({ key: `poll:${searchId}`, tone: 'warn', text: 'Aucun résultat sur Soulseek' });
    if (io && !payload.silent) io.emit('download_no_results', { query: payload.query, meta });
    return { success: false, code: 'NO_RESULTS', message: 'Aucun résultat disponible pour cette recherche.' };
  }

  const artist = meta.artist || payload.artist || '';
  const losslessFormats = libraryProfiles.losslessFormatsFor(payload.profileId); // formats sans perte acceptés par le profil de la demande
  const queueKind = queueKindOf(payload); // réglage de file d'attente : recherche (premier essai) ou relances / import par lot
  const typedQuery = payload.searchText || payload.query || payload.searchQuery || payload.searchTerm || payload.term || '';

  // --- MORCEAU -----------------------------------------------------------------
  if (mode === 'track') {
    let inputQuery = typedQuery;
    if (!inputQuery) {
      try {
        inputQuery = (await slskdApi.get(`/api/v0/searches/${searchId}`)).data?.searchText || '';
      } catch (e) {
        log(`⚠️ Impossible de récupérer le texte de recherche depuis l'API Slskd : ${e.message}`);
      }
    }

    const title = meta.title || payload.title || deriveTitle(inputQuery, artist);
    // matchTitle : titre à retrouver dans les noms de fichiers quand on cherche avec une variante (voir autoDownloadWithFallback)
    // Artiste inconnu (fiche SoundCloud seule) : on cherche les MOTS du texte de recherche, dans n'importe quel ordre
    // matchWordsText : texte d'origine quand une variante plus courte a été cherchée (les mots de la saisie restent exigés)
    const searchWords = payload.matchByWords ? wordsOf(payload.matchWordsText || inputQuery) : [];
    const requireWords = Array.isArray(payload.requireWords) ? payload.requireWords : [];
    const cleanTargetTitle = titleMatchKey(payload.matchTitle || title);

    log(`🎯 Recherche de correspondance pour Artiste: "${artist}" | Titre: "${title}" (Clef Titre: "${cleanTargetTitle}")`);

    if (!cleanTargetTitle && searchWords.length === 0) {
      log('❌ Erreur : Impossible d\'identifier le titre recherché (aucun texte de recherche trouvé).');
      return { success: false, message: 'Titre de la chanson indéterminé.' };
    }

    const versionWords = versionWordsOf(payload.matchTitle || title);
    const trackOptions = { cleanTargetTitle, qualityMode, matchWords: searchWords.length ? searchWords : null, requireWords, versionWords, formats: losslessFormats, queueKind };
    // Un seul classement (et un seul tableau des candidats dans les logs) : la source choisie ET ses sources de secours
    const checked = await recheckWhileSearching(searchId, responses, (r) => { const sel = selectBestTrack(r, trackOptions); return sel.best ? sel : null; });
    responses = checked.responses;
    let selection = checked.found;
    // Repli de qualité (réglé par profil) : mêmes réponses de la même recherche, qualités suivantes de la chaîne, une seule fois
    let usedQuality = qualityMode;
    if (!(selection && selection.best)) {
      for (const q of qualityChainOf(payload, qualityMode).slice(1)) {
        const sel = selectBestTrack(responses, { ...trackOptions, qualityMode: q });
        if (sel.best) { selection = sel; usedQuality = q; noteQualityFallback(qualityMode, q, 'morceau'); break; }
      }
    }
    const best = selection && selection.best;
    if (!best) {
      const why = explainNoTrack(responses, trackOptions);
      const available = availableQualities(responses, trackOptions);
      const chain = qualityChainOf(payload, qualityMode);
      const triedNote = chain.length > 1 ? ` (repli essayé : ${chain.map((q) => QUALITY_LABELS[q] || q).join(' → ')})` : '';
      log(`❌ Aucun fichier ne contient "${title}"${requireWords.length ? ` de « ${artist} »` : ''} dans son nom avec la qualité "${qualityMode}"${triedNote}.${why ? ` ${why}` : ''}`);
      activity.step({ tone: 'warn', text: 'Aucun fichier ne convient', detail: why || `Aucun nom de fichier ne contient « ${title} »${requireWords.length ? ` de « ${artist} »` : ''} en ${QUALITY_LABELS[qualityMode] || qualityMode}.` });
      return { success: false, code: 'NO_MATCH', message: why || `Aucun morceau correspondant à "${title}" trouvé.`, explained: Boolean(why), available };
    }

    const trackMeta = {
      artist,
      title,
      album: meta.album || '',
      telegramChatId: meta.telegramChatId || payload.telegramChatId,
      ...(meta.albumSlot ? { albumSlot: meta.albumSlot } : {}) // piste manquante d'un album déjà rangé : voir finalizeJob
    };
    const searchQuery = inputQuery || (artist && title ? `${artist} ${title}` : title);
    // matchWords / requireWords : mémorisés pour qu'une nouvelle recherche après un échec de transfert applique les mêmes exigences
    // alternatives : sources de secours (mêmes réponses, même classement), utilisées tout de suite si celle-ci échoue
    const { alternatives = [] } = selection;
    const albumMetadata = {
      mode: 'track', meta: trackMeta, qualityMode: usedQuality, matchWords: searchWords, requireWords, versionWords, failureKey: payload.failureKey, profileId: payload.profileId, queueKind,
      ...(usedQuality !== qualityMode ? { requestedQuality: qualityMode } : {}), // repli : qualité demandée au départ
      alternatives: alternatives.filter((c) => String(c.username).toLowerCase() !== String(best.username).toLowerCase())
    };
    setSearchQuery(albumMetadata, searchQuery);

    const used = await launchWithAlternatives('track', best, { meta: trackMeta, qualityMode: usedQuality, searchQuery, albumMetadata });

    log(`🚀 Téléchargement démarré pour : ${used.cleanFilename}${albumMetadata.alternatives.length ? ` (${albumMetadata.alternatives.length} source(s) de secours en réserve)` : ''}`);
    const spare = albumMetadata.alternatives.length;
    activity.step({ tone: 'info', text: `Source choisie : ${used.username}`, detail: used.cleanFilename, facts: [...sourceFacts(used), spare ? `${spare} de secours` : ''] });
    return { success: true, message: `Téléchargement lancé : ${used.cleanFilename}` };
  }

  // --- ALBUM AVEC LISTE OFFICIELLE : suivi piste par piste (assemblage, reprise des pistes manquantes) ---
  if (!rawAlbum && officialTracks.length) {
    const { have, haveUsers, codec: keptCodec } = await loadPartial(payload.failureKey, officialTracks.length);
    // Pistes déjà dans la bibliothèque (ex. un morceau de l'album téléchargé seul avant) : pas retéléchargées, elles
    // rejoindront l'album au rangement (voir finalizeJob et libraryLookup.js)
    const fromLibrary = new Set();
    try {
      const profile = libraryProfiles.byId(payload.profileId) || libraryProfiles.current();
      const lookup = require('./libraryLookup');
      const { found, weaker } = await lookup.albumTracksInLibrary({ artist: meta.artist || artist, album: meta.title || '',
        tracks: officialTracks.filter((_, i) => !have.has(i)).map((t) => t), qualityMode, profile });
      // (found est indexé sur la liste filtrée : on revient aux numéros de la liste complète)
      const free = officialTracks.map((_, i) => i).filter((i) => !have.has(i));
      for (const [k, file] of found) { have.set(free[k], file); haveUsers.set(free[k], 'bibliothèque'); fromLibrary.add(free[k]); }
      if (fromLibrary.size) {
        const titles = [...fromLibrary].map((i) => officialTracks[i].title);
        log(`📚 ${fromLibrary.size} piste(s) de cet album déjà dans la bibliothèque, pas retéléchargée(s) : ${titles.join(', ')}.`);
        activity.step({ tone: 'info', text: `${fromLibrary.size} piste${fromLibrary.size > 1 ? 's' : ''} déjà dans la bibliothèque`, detail: `${titles.join(', ')} : ${fromLibrary.size > 1 ? 'elles rejoindront' : 'elle rejoindra'} l'album, sans être retéléchargée${fromLibrary.size > 1 ? 's' : ''}.` });
      }
      if (weaker.length) log(`ℹ️ Déjà dans la bibliothèque, mais dans une qualité inférieure à celle demandée (téléchargée(s) quand même ; l'ancien exemplaire reste) : ${weaker.join(', ')}.`);
    } catch (err) { log(`⚠️ Pistes déjà dans la bibliothèque : ${err.message}`); }
    if (fromLibrary.size === officialTracks.length) {
      // Tout l'album est déjà là : rien à télécharger, rien à déplacer
      log(`📚 Album « ${meta.title || ''} » : toutes ses pistes sont déjà dans la bibliothèque. Rien à télécharger.`);
      activity.step({ tone: 'ok', text: 'Album déjà complet dans la bibliothèque', detail: 'Rien à télécharger.' });
      const entry = payload.failureKey ? failures.findByKey(payload.failureKey) : null;
      if (entry) failures.resolve({ id: entry.id });
      return { success: true, message: 'Toutes les pistes de cet album sont déjà dans la bibliothèque : rien à télécharger.' };
    }
    if (have.size === officialTracks.length) {
      // Toutes les pistes avaient déjà été reçues (ex. une piste manquante arrivée entre-temps) : rangement direct
      const job = await startAlbumJob({ plan: { parts: [], codec: keptCodec }, pool: [], officialTracks, meta, qualityMode, searchQuery: typedQuery || meta.title || '', payload, have, haveUsers, codec: keptCodec, fromLibrary });
      await checkJobState(job);
      return { success: true, message: 'Album complet avec les pistes déjà reçues : rangement.', albumId: job.jobId };
    }
    const keptBefore = have.size - fromLibrary.size; // pistes reçues lors d'un essai précédent (hors bibliothèque)
    if (keptBefore) log(`♻️ ${keptBefore} piste(s) de cet album déjà reçue(s) lors d'un essai précédent : seules les ${officialTracks.length - have.size} autre(s) seront cherchées.`);
    if (keptBefore) activity.step({ tone: 'info', text: `${keptBefore} piste${keptBefore > 1 ? 's' : ''} déjà reçue${keptBefore > 1 ? 's' : ''} lors d'un essai précédent`, detail: `Seules les ${officialTracks.length - have.size} autres sont cherchées.` });
    const planOptions = { qualityMode, officialTracks, formats: losslessFormats, have: new Set(have.keys()), maxSources: settings.getAlbumSettings().maxSources, codec: keptCodec, queueKind };
    const checkedPlan = await recheckWhileSearching(searchId, responses, (r) => planAlbum(r, planOptions).best);
    responses = checkedPlan.responses;
    let planned = planAlbum(responses, planOptions);
    // Repli de qualité (réglé par profil), seulement si aucune piste n'a encore été reçue : jamais un album à moitié Lossless, à moitié MP3
    let usedQuality = qualityMode;
    if (!planned.best && have.size === 0) {
      for (const q of qualityChainOf(payload, qualityMode).slice(1)) {
        const p2 = planAlbum(responses, { ...planOptions, qualityMode: q });
        if (p2.best) { planned = p2; usedQuality = q; noteQualityFallback(qualityMode, q, 'album'); break; }
      }
    }
    if (planned.code === 'NO_ALBUM_FOLDER') {
      log('❌ Aucun dossier d\'album ne correspond aux critères de qualité.');
      activity.step({ tone: 'warn', text: 'Aucun dossier d\'album dans la qualité demandée', detail: QUALITY_LABELS[qualityMode] || qualityMode });
      return { success: false, code: 'NO_MATCH', message: 'Aucun album disponible respectant la qualité.' };
    }
    if (!planned.best) {
      const maxSources = planOptions.maxSources;
      log(maxSources > 1
        ? `⚠️ Album introuvable en entier, même en réunissant jusqu'à ${maxSources} sources.`
        : '⚠️ Aucun dossier d\'album ne concorde à 100% avec les pistes demandées.');
      activity.step({ tone: 'warn', text: 'Album incomplet chez toutes les sources', detail: maxSources > 1 ? `Même en réunissant jusqu'à ${maxSources} sources, il manque des pistes.` : 'Aucun dossier n\'a toutes les pistes attendues.' });
      return { success: false, code: 'NO_MATCH', explained: true, message: maxSources > 1
        ? `Album introuvable en entier, même en réunissant jusqu'à ${maxSources} sources.`
        : 'Aucun album ne correspond exactement à toutes les pistes attendues.' };
    }
    const albumTitle = meta.title || payload.title || planned.best.parts[0].folderName;
    const searchQuery = typedQuery || (artist ? `${artist} ${albumTitle}`.trim() : albumTitle);
    const job = await startAlbumJob({ plan: planned.best, pool: planned.pool, officialTracks, meta, qualityMode: usedQuality, searchQuery, payload, have, haveUsers, codec: keptCodec, fromLibrary });
    const users = [...new Set(planned.best.parts.map((p) => p.username))];
    const already = fromLibrary.size ? ` (${officialTracks.length - have.size} piste${officialTracks.length - have.size > 1 ? 's' : ''} sur ${officialTracks.length} : ${fromLibrary.size} déjà dans la bibliothèque)` : '';
    return { success: true, message: `${users.length > 1 ? `Album réuni à partir de ${users.length} sources, en cours de téléchargement` : `Album en cours de téléchargement chez ${users[0]}`}${already}`, albumId: job.jobId };
  }

  // --- ALBUM (texte libre, ou liste officielle absente) : tout ou rien, comme avant ---
  const pickAlbum = (r, q = qualityMode) => (rawAlbum
    ? selectBestAlbumByWords(r, { qualityMode: q, words: wordsOf(typedQuery), formats: losslessFormats, queueKind })
    : selectBestAlbum(r, { qualityMode: q, officialTracks, formats: losslessFormats, queueKind }));
  const checkedAlbum = await recheckWhileSearching(searchId, responses, (r) => pickAlbum(r).best);
  responses = checkedAlbum.responses;
  let selection = pickAlbum(responses);
  let usedAlbumQuality = qualityMode;
  if (!selection.best) {
    for (const q of qualityChainOf(payload, qualityMode).slice(1)) {
      const sel = pickAlbum(responses, q);
      if (sel.best) { selection = sel; usedAlbumQuality = q; noteQualityFallback(qualityMode, q, 'album'); break; }
    }
  }

  if (selection.code === 'NO_ALBUM_FOLDER') {
    log('❌ Aucun dossier d\'album ne correspond aux critères de qualité.');
    activity.step({ tone: 'warn', text: 'Aucun dossier d\'album dans la qualité demandée', detail: QUALITY_LABELS[qualityMode] || qualityMode });
    return { success: false, code: 'NO_MATCH', message: 'Aucun album disponible respectant la qualité.' };
  }
  if (selection.code === 'NO_ALBUM_MATCH') {
    log(rawAlbum
      ? '⚠️ Aucun dossier d\'album ne contient les mots recherchés.'
      : '⚠️ Aucun dossier d\'album ne concorde à 100% avec les pistes demandées.');
    activity.step({ tone: 'warn', text: 'Aucun dossier d\'album ne convient', detail: rawAlbum ? 'Aucun ne contient les mots recherchés.' : 'Aucun n\'a toutes les pistes attendues.' });
    return { success: false, code: 'NO_MATCH', message: rawAlbum
      ? 'Aucun dossier d\'album ne correspond au texte recherché.'
      : 'Aucun album ne correspond exactement à toutes les pistes attendues.' };
  }

  const { best } = selection;
  const albumTitle = meta.title || payload.title || best.folderName;
  const searchQuery = typedQuery || (artist ? `${artist} ${albumTitle}`.trim() : albumTitle);

  const albumMeta = { ...meta, tracks: officialTracks };
  const albumMetadata = {
    mode: 'album',
    meta: albumMeta,
    officialTracks,
    qualityMode: usedAlbumQuality,
    ...(usedAlbumQuality !== qualityMode ? { requestedQuality: qualityMode } : {}),
    parentDir: best.folderName,
    albumId: best.albumId,
    failureKey: payload.failureKey,
    profileId: payload.profileId,
    queueKind,
    alternatives: selection.alternatives || [],
    ...(rawAlbum ? { rawAlbum: true } : {})
  };
  setSearchQuery(albumMetadata, searchQuery);

  const used = await launchWithAlternatives('album', best, { meta: albumMeta, qualityMode: usedAlbumQuality, searchQuery, albumMetadata });

  log(`🚀 Téléchargement de l'album démarré (${used.matchedFiles.length} pistes)${albumMetadata.alternatives.length ? ` (${albumMetadata.alternatives.length} source(s) de secours en réserve)` : ''}.`);
  const spareAlbums = albumMetadata.alternatives.length;
  activity.step({ tone: 'info', text: `Source choisie : ${used.username}`, detail: used.folderName, facts: [...sourceFacts(used), `${used.matchedFiles.length} pistes`, spareAlbums ? `${spareAlbums} de secours` : ''] });
  return { success: true, message: `Album en cours de téléchargement chez ${used.username}` };
}

// =============================================================================
// RECHERCHES AVEC REPLI, ÉCHECS ET RELANCES PLUS TARD
// =============================================================================

const RETRYABLE_CODES = new Set(['NO_RESULTS', 'NO_MATCH']);
const MAX_VARIANTS = 3; // 2 + la variante « sans accents » quand le texte en contient
const VERSION_WORDS = /\b(remix|mix|edit|dub|vip|live|acoustic|instrumental|version|cover|bootleg|rework)\b/i;
const SCHEDULER_INTERVAL_MS = 60 * 1000;

/** Titre à retrouver dans les noms de fichiers : on garde la version (remix, edit…) si elle est précisée, sinon titre épuré. */
const titleToMatch = (title) => (VERSION_WORDS.test(title || '') ? title : (simplifyTitle(title || '') || title || ''));

/** Demande décrite à partir du corps de la requête d'auto-téléchargement. */
function describeRequest(payload, query) {
  const meta = payload.meta || {};
  const chatId = meta.telegramChatId || payload.telegramChatId || null;
  return {
    mode: payload.mode || 'track',
    rawAlbum: Boolean(payload.rawAlbum),
    qualityMode: payload.qualityMode || 'greater',
    artist: meta.artist || payload.artist || '',
    title: meta.title || payload.title || '',
    album: meta.album || payload.album || '',
    query,
    meta,
    origin: payload.origin || (chatId ? 'telegram' : 'web'),
    telegramChatId: chatId,
    profileId: payload.profileId || null
  };
}

/** Lance une recherche slskd et renvoie son identifiant. */
async function startSlskdSearch(searchText) {
  await prepareSoulseekWork();
  const { data } = await slskdApi.post('/api/v0/searches', { searchText: plainSearchText(searchText) });
  return data.id;
}

/**
 * Téléchargement automatique AVEC REPLI :
 *   1. essai avec le texte d'origine ;
 *   2. si rien (aucun résultat ou aucun fichier correspondant), on relance seul avec des textes plus propres (voir soulseekVariants) ;
 *   3. si toujours rien, la demande est gardée dans la liste « Échecs » pour être réessayée plus tard.
 * Une relance depuis « Échecs » fait exactement la même chose (texte enregistré, puis les mêmes recherches de repli).
 * `payload.onRetry(texte)` (optionnel) est appelé quand une variante est lancée.
 */
/**
 * Chaque demande est suivie dans « Recherches en cours » (page Téléchargements) avec ses lignes de log, jusqu'au lancement du
 * téléchargement ou jusqu'à « Échecs » : voir activity.js.
 */
function activityKindOf(payload = {}) {
  if (payload.retryOf) return 'Relance';
  if (payload.queueKind === 'retry') return 'Import par lot';
  if (payload.origin === 'telegram') return 'Telegram';
  if (payload.origin === 'api') return 'Application externe';
  return 'Recherche';
}
function activityLabelOf(payload = {}) {
  const m = payload.meta || {};
  const name = payload.mode === 'album' ? (m.title || m.album) : (m.title || '');
  return (m.artist && name ? `${m.artist} – ${name}` : '') || payload.searchText || payload.query || payload.searchQuery || name || 'Demande';
}
function autoDownloadWithFallback(searchId, rawPayload = {}) {
  return activity.run({ label: activityLabelOf(rawPayload), kind: activityKindOf(rawPayload), mode: rawPayload.mode },
    () => autoDownloadWithFallbackNow(searchId, rawPayload));
}

async function autoDownloadWithFallbackNow(searchId, rawPayload = {}) {
  // Indications du navigateur (voir home.html) : textes de repli et « fiche SoundCloud seule » ; elles ne vont pas dans les métadonnées
  const { fallbackQueries, scOnly, rawAlbum: rawAlbumHint, ...cleanMeta } = rawPayload.meta || {};
  const payload = { ...rawPayload, meta: cleanMeta, rawAlbum: Boolean(rawAlbumHint || rawPayload.rawAlbum) };
  const byWords = Boolean(scOnly || payload.matchByWords);
  const clientQueries = (Array.isArray(fallbackQueries) ? fallbackQueries : [])
    .filter((text) => typeof text === 'string' && text.trim() && text.length <= 200).slice(0, 3)
    .map((text) => ({ text: text.replace(/\s+/g, ' ').trim(), why: 'autre formulation' }));

  let original = payload.searchText || payload.query || payload.searchQuery || '';
  if (!original) {
    try { original = (await slskdApi.get(`/api/v0/searches/${searchId}`)).data?.searchText || ''; } catch (e) { /* le texte sera déduit plus loin */ }
  }
  if (activityLabelOf(rawPayload) === 'Demande' && original) activity.setLabel(original);
  log(`🔎 ${payload.mode === 'album' ? 'Album' : 'Morceau'} demandé : « ${original || activityLabelOf(rawPayload)} » (${{ greater: 'sans perte', exact: 'MP3 320', lower: 'MP3 < 320' }[payload.qualityMode] || payload.qualityMode || 'sans perte'}).`);
  activity.step({ tone: 'search', text: 'Recherche sur Soulseek', detail: `« ${original || activityLabelOf(rawPayload)} »`, facts: [payload.mode === 'album' ? 'album' : 'morceau', QUALITY_LABELS[payload.qualityMode] || payload.qualityMode || 'sans perte'] });
  const base = { ...payload, silent: true, matchByWords: byWords };
  if (original) Object.assign(base, { searchText: original, query: original, searchQuery: original });

  const request = { ...describeRequest(payload, original), byWords };
  const mode = request.mode;
  request.rawAlbum = mode === 'album' && payload.rawAlbum; // album cherché par texte libre (conservé pour les relances)
  // Identité de la demande dans « Échecs » : mémorisée avec le téléchargement, pour que l'entrée ne disparaisse qu'à la FIN du téléchargement
  base.failureKey = failures.keyOf(request);
  // Profil de bibliothèque : celui de l'entrée « Échecs » qu'on relance, sinon le profil actif À CET INSTANT (figé avec la demande)
  const profileId = (libraryProfiles.byId(payload.profileId) || libraryProfiles.current()).id;
  base.profileId = profileId;
  request.profileId = profileId;
  let last = await performAutoDownload(searchId, base);
  let usedQuery = original;
  // Qualités vues pour ce morceau sur toutes les recherches (texte d'origine et variantes) : gardées avec l'échec (filtres)
  const seenQualities = new Set(last.available || []);
  let explained = last.explained ? last.message : ''; // explication précise d'un essai (« existe mais pas en FLAC ») à garder si les essais suivants ne trouvent rien

  if (!last.success && RETRYABLE_CODES.has(last.code) && (mode === 'track' || mode === 'album')) {
    const automatic = soulseekVariants({ artist: request.artist, title: request.title, album: request.album, mode, query: original });
    // Fiche SoundCloud seule (noms peu fiables) : d'abord le texte nettoyé de la fiche puis la saisie ; sinon les versions épurées d'abord
    const ordered = scOnly ? [...clientQueries, ...automatic] : [...automatic, ...clientQueries];
    const seen = new Set([plainSearchText(original).toLowerCase()]); // deux textes qui ne diffèrent que par la ponctuation = même recherche
    const variants = ordered.filter((v) => {
      const key = plainSearchText(v.text).toLowerCase();
      if (!key || seen.has(key)) return false;
      seen.add(key);
      return true;
    }).slice(0, MAX_VARIANTS);
    for (const variant of variants) {
      if (!isSoulseekOnline(await getSoulseekState())) break;
      log(`🔁 Nouvelle recherche Soulseek (${variant.why}) : « ${variant.text} »`);
      activity.step({ tone: 'search', text: `Nouvelle recherche : ${variant.why}`, detail: `« ${variant.text} »` });
      if (io) io.emit('download_search_retry', { query: original, meta: request.meta, newQuery: variant.text });
      if (typeof payload.onRetry === 'function') {
        try { await payload.onRetry(variant.text); } catch (e) { /* un message Telegram raté ne doit pas arrêter la recherche */ }
      }
      try {
        const id = await startSlskdSearch(variant.text);
        last = await performAutoDownload(id, {
          ...base,
          searchText: variant.text, query: variant.text, searchQuery: variant.text,
          matchTitle: mode === 'track' ? titleToMatch(request.title) : undefined,
          // Une variante peut perdre l'artiste (« titre seul ») ou des mots : on exige toujours l'artiste et les mots d'origine,
          // sinon n'importe quel morceau du même titre serait retenu (« Rat Race » de Phil Collins pour « DJ JM Rat Race »)
          requireWords: mode === 'track' && request.artist ? wordsOf(simplifyArtist(request.artist) || request.artist) : undefined,
          matchWordsText: mode === 'track' && byWords && !request.artist ? original : undefined
        });
        usedQuery = variant.text;
        (last.available || []).forEach((q) => seenQualities.add(q));
        if (last.explained && !explained) explained = last.message;
        if (last.success) break;
      } catch (err) {
        log(`⚠️ Recherche de repli impossible : ${err.response?.data?.message || err.message}`);
        activity.step({ tone: 'warn', text: 'Nouvelle recherche impossible', detail: err.response?.data?.message || err.message });
        break;
      }
      if (!RETRYABLE_CODES.has(last.code)) break;
    }
  }

  if (last.success) {
    // La demande reste dans « Échecs » (état « téléchargement en cours ») : elle en sort à la fin du téléchargement (recordInHistory)
    failures.markDownloading({ id: payload.retryOf, key: base.failureKey });
    return { ...last, usedQuery, downloadKey: base.failureKey };
  }

  if (explained && RETRYABLE_CODES.has(last.code)) last = { ...last, code: 'NO_MATCH', message: explained };

  if (RETRYABLE_CODES.has(last.code)) {
    // available : qualités trouvées (morceaux seulement ; null = inconnu, ex. album) ; aucun résultat Soulseek = liste vide
    const available = last.code === 'NO_RESULTS' && !seenQualities.size ? [] : (mode === 'track' ? ['greater', 'exact', 'lower'].filter((q) => seenQualities.has(q)) : null);
    const entry = failures.record(request, { message: last.message, code: last.code, retryOf: payload.retryOf || null, available });
    if (io && last.code === 'NO_RESULTS') io.emit('download_no_results', { query: original, meta: request.meta });
    return { ...last, failureId: entry.id, attempts: entry.attempts, nextAttemptAt: failures.nextAttemptAt(entry) };
  }
  return last;
}

/** Réessaie une entrée de la liste « Échecs » avec son texte de recherche actuel. */
async function retryFailure(id) {
  const entry = failures.get(id);
  if (!entry) return { success: false, message: 'Entrée introuvable.' };
  if (entry.status === 'retrying') return { success: false, message: 'Un essai est déjà en cours.' };
  if (entry.status === 'downloading') return { success: false, message: 'Le téléchargement est déjà en cours.' };
  if (!isSoulseekOnline(await getSoulseekState())) {
    return { success: false, message: 'Soulseek n\'est pas connecté : réessaie quand il le sera.' };
  }

  failures.setStatus(id, 'retrying');
  try {
    const query = entry.query || `${entry.artist} ${entry.title}`.trim();
    const searchId = await startSlskdSearch(query);
    const meta = { ...entry.meta, artist: entry.artist || entry.meta?.artist, title: entry.title || entry.meta?.title, album: entry.album || entry.meta?.album };
    if (entry.telegramChatId) meta.telegramChatId = entry.telegramChatId;
    log(`🔁 Relance d'un échec (essai ${entry.attempts + 1}) : « ${query} »`);
    const result = await autoDownloadWithFallback(searchId, {
      mode: entry.mode, qualityMode: entry.qualityMode, meta, searchText: query, retryOf: id, origin: entry.origin, matchByWords: Boolean(entry.byWords), rawAlbum: Boolean(entry.rawAlbum), profileId: entry.profileId || undefined
    });
    if (!result.success && !result.failureId) {
      // Échec d'un autre type (ex. liste des pistes indisponible) : l'essai compte quand même
      failures.record(describeRequest({ ...entry, meta }, query), { message: result.message, code: result.code || 'ERROR', retryOf: id });
    }
    if (result.success && entry.telegramChatId) {
      sendTelegramMessage(entry.telegramChatId, `✅ Source trouvée pour *${entry.artist} - ${entry.title || entry.album}*, le téléchargement est lancé.`)
        .catch(() => {});
    }
    return result;
  } catch (err) {
    const message = err.response?.data?.message || err.message;
    log(`❌ Relance d'un échec impossible : ${message}`);
    // L'essai compte quand même, pour ne pas boucler indéfiniment sur une erreur
    failures.record(describeRequest({ ...entry, meta: entry.meta }, entry.query), { message, code: 'ERROR', retryOf: id });
    return { success: false, message };
  } finally {
    if (failures.get(id)?.status === 'retrying') failures.setStatus(id, 'waiting'); // « downloading » (source trouvée) reste tel quel
  }
}

let retryTimer = null;
let retryRunning = false;

/**
 * Pause des relances (bouton de la page Échecs) : plus aucune relance automatique ni groupée ne démarre ; celles déjà lancées
 * se terminent, et les téléchargements en cours continuent. Gardée dans data/retry-pause.json : la pause tient après un
 * redémarrage (le but : mettre à jour l'application sans relances qui repartent, puis reprendre).
 */
const RETRY_PAUSE_FILE = path.join(path.dirname(process.env.SETTINGS_FILE || path.join(__dirname, '..', 'data', 'settings.json')), 'retry-pause.json');
let retryPause = (() => {
  try { const d = JSON.parse(fs.readFileSync(RETRY_PAUSE_FILE, 'utf8')); return d && d.paused ? { paused: true, since: Number(d.since) || Date.now() } : null; } catch (e) { return null; }
})();
const retriesPaused = () => Boolean(retryPause);
function setRetriesPaused(paused) {
  retryPause = paused ? { paused: true, since: retryPause ? retryPause.since : Date.now() } : null;
  try {
    if (retryPause) fs.writeFileSync(RETRY_PAUSE_FILE, JSON.stringify(retryPause)); else fs.rmSync(RETRY_PAUSE_FILE, { force: true });
  } catch (err) { log(`⚠️ Pause des relances : état impossible à enregistrer (${err.message}).`); }
  if (paused) pendingBulk = null; // relance mise en file : abandonnée
  log(paused ? '⏸️ Relances des échecs en pause : celles en cours se terminent, aucune nouvelle ne démarre (les téléchargements continuent).' : '▶️ Relances des échecs reprises.');
  if (io) io.emit('failures_updated', { count: failures.count() });
  return getRetryPauseState();
}
const getRetryPauseState = () => ({ paused: Boolean(retryPause), since: retryPause ? retryPause.since : null });

/** Nombre de relances menées en même temps : le réglage « Recherches en parallèle » de l'import par lot (3 par défaut). */
const retryConcurrency = () => Math.max(1, Math.min(5, settings.getBatchSettings().concurrency || 1));

/**
 * Réessaie les entrées `ids`, plusieurs à la fois (retryConcurrency), dans l'ordre de la liste.
 * @param {string[]} ids
 * @param {(id: string, result: object|null) => void} [onDone]  appelé après chaque entrée
 * @returns {Promise<{found: number, stoppedOffline: boolean}>}
 */
async function runRetryPool(ids, onDone = () => {}) {
  let next = 0;
  let found = 0;
  let stoppedOffline = false;
  const worker = async () => {
    while (!stoppedOffline && next < ids.length) {
      if (retriesPaused()) break; // pause demandée : les essais déjà lancés se terminent, les autres attendent la reprise
      const id = ids[next++];
      let result = null;
      try {
        if (failures.get(id)?.status === 'waiting') { // retirée, ou déjà relancée à la main entre-temps : on passe
          if (!isSoulseekOnline(await getSoulseekState())) { stoppedOffline = true; break; }
          result = await retryFailure(id);
          if (result?.success) found++;
        }
      } catch (err) {
        log(`⚠️ Relance d'un échec : ${err.message}`);
      }
      onDone(id, result);
    }
  };
  await Promise.all(Array.from({ length: Math.min(retryConcurrency(), ids.length) }, worker));
  return { found, stoppedOffline };
}

/** Toutes les minutes : réessaie les entrées dont le délai est écoulé (si la relance est activée), plusieurs à la fois. */
/**
 * Filet de sécurité de la liste « Échecs » : une entrée « téléchargement en cours » dont le téléchargement n'est plus suivi
 * (aucune ligne du suivi des téléchargements avec sa clé, hors téléchargements déjà terminés et rangés) repasse « en attente ».
 * Sans cela, une fin de téléchargement non signalée la laissait « en cours » jusqu'au prochain redémarrage, sans relance.
 * Délai de grâce de 10 minutes après le lancement. Appelé régulièrement et à chaque affichage de la liste.
 */
const STUCK_DOWNLOAD_GRACE_MS = 10 * 60 * 1000;
// Absent du suivi pendant au moins 3 minutes d'affilée : laisse le temps à une nouvelle recherche après un transfert échoué
// (les lignes du transfert échoué sont retirées, celles de la nouvelle source pas encore créées)
const STUCK_MISSING_FOR_MS = 3 * 60 * 1000;
const stuckMissingSince = new Map(); // clé -> première fois vue sans téléchargement
function releaseStuckFailures() {
  const alive = new Set();
  for (const t of activeDownloadsTracker.values()) {
    const key = t.albumMetadata && t.albumMetadata.failureKey;
    if (key && !t.archived) alive.add(key);
  }
  const now = Date.now();
  const seen = new Set();
  const released = failures.releaseStuckDownloads((entry) => {
    const key = entry.downloadKey || entry.key;
    seen.add(key);
    if (alive.has(key)) { stuckMissingSince.delete(key); return true; }
    if (!stuckMissingSince.has(key)) { stuckMissingSince.set(key, now); return true; }
    return now - stuckMissingSince.get(key) < STUCK_MISSING_FOR_MS;
  }, STUCK_DOWNLOAD_GRACE_MS);
  released.forEach((e) => stuckMissingSince.delete(e.downloadKey || e.key));
  for (const key of stuckMissingSince.keys()) if (!seen.has(key)) stuckMissingSince.delete(key); // entrée terminée ou retirée entre-temps
  if (released.length) {
    log(`🔄 Échecs : ${released.length} demande${released.length > 1 ? 's' : ''} affichée${released.length > 1 ? 's' : ''} « téléchargement en cours » sans téléchargement réel, remise${released.length > 1 ? 's' : ''} en attente (${released.slice(0, 3).map((e) => `« ${[e.artist, e.title || e.album].filter(Boolean).join(' - ') || e.query} »`).join(', ')}${released.length > 3 ? '…' : ''}).`);
  }
  return released.length;
}

function startFailureRetries() {
  if (retryTimer) return;
  retryTimer = setInterval(async () => {
    try { releaseStuckFailures(); } catch (err) { log(`⚠️ Vérification des échecs « en cours » : ${err.message}`); }
    if (retryRunning || retriesPaused()) return;
    const due = failures.due().map((e) => e.id);
    if (!due.length) return;
    retryRunning = true;
    try {
      if (isSoulseekOnline(await getSoulseekState())) await runRetryPool(due);
    } catch (err) {
      log(`⚠️ Relance automatique des échecs : ${err.message}`);
    } finally {
      retryRunning = false;
      startPendingBulk().catch(() => {}); // relance demandée depuis la page pendant celle-ci
    }
  }, SCHEDULER_INTERVAL_MS);
  if (retryTimer.unref) retryTimer.unref();
}

/** Relance demandée depuis la page (« Tout relancer » / cochées) : null, ou { ids, done, total } pendant qu'elle tourne. */
let bulkRetry = null;
const isBulkRetryRunning = () => Boolean(bulkRetry);
/** État pour la page : avancement et place de chaque entrée encore en file. */
function getBulkRetryState() {
  if (!bulkRetry) return null;
  const queued = bulkRetry.ids.filter((id) => !bulkRetry.finished.has(id) && failures.get(id)?.status === 'waiting');
  return { total: bulkRetry.ids.length, done: bulkRetry.finished.size, concurrency: retryConcurrency(), queue: queued };
}

/**
 * Relance des échecs en tâche de fond, plusieurs à la fois (réglage « Recherches en parallèle »).
 * Partage le verrou de la relance automatique : les deux ne tournent jamais en même temps.
 * @param {string[]|null} onlyIds  les entrées à relancer (cochées dans la page) ; null = toutes
 * @param {{ attempts?: number }} opts  attempts : « Relancer pour X essais » (voir failedStore.allowMoreAttempts)
 * @returns {Promise<{started: boolean, count?: number, message?: string}>}
 */
async function retryFailures(onlyIds = null, { attempts = 0 } = {}) {
  if (retriesPaused()) return { started: false, message: 'Les relances sont en pause : clique sur « Reprendre les relances » d\'abord.' };
  const wanted = onlyIds ? new Set(onlyIds) : null;
  const all = failures.list();
  const pool = all.filter((f) => !wanted || wanted.has(f.id));
  // Pour le résumé affiché : ce qui est laissé de côté, et pourquoi (rien n'est deviné : état réel de chaque demande)
  const planned = new Set([
    ...(bulkRetry ? bulkRetry.ids.filter((id) => !bulkRetry.finished.has(id)) : []),
    ...(pendingBulk ? pendingBulk.ids : [])
  ]);
  const skipped = {
    trying: pool.filter((f) => f.status === 'retrying').length,         // essai en cours
    downloading: pool.filter((f) => f.status === 'downloading').length, // source trouvée, téléchargement en cours
    planned: pool.filter((f) => f.status === 'waiting' && planned.has(f.id)).length, // déjà prévue (relance en cours ou en file)
    missing: wanted ? [...wanted].filter((id) => !all.some((f) => f.id === id)).length : 0 // retirée entre-temps
  };
  const ids = pool.filter((f) => f.status === 'waiting' && !planned.has(f.id)).map((f) => f.id);
  if (ids.length === 0) return { started: false, skipped, message: onlyIds ? 'Aucune des demandes sélectionnées ne peut être relancée maintenant.' : 'Aucun échec à relancer.' };
  // Essais accordés TOUT DE SUITE, même si la relance ne peut pas partir maintenant : ces demandes ne sont plus « épuisées »
  // (avant, un refus « relance automatique en cours » laissait tout tel quel, sans que rien ne change)
  if (attempts) ids.forEach((id) => failures.allowMoreAttempts(id, attempts));
  const forEach = attempts ? ` (${attempts} essai${attempts > 1 ? 's' : ''}${ids.length > 1 ? ' chacune' : ''})` : '';

  // Une relance tourne déjà (automatique, ou lancée depuis la page) : celle-ci est mise en file et partira juste après
  if (bulkRetry || retryRunning) {
    pendingBulk = { ids: [...new Set([...(pendingBulk ? pendingBulk.ids : []), ...ids])], all: !onlyIds && (!pendingBulk || pendingBulk.all) };
    log(`🔁 Relance de ${ids.length} échec(s)${forEach} mise en file : elle partira dès que la relance en cours sera terminée.`);
    if (io) io.emit('failures_updated', { count: failures.count() });
    return { started: true, queued: true, count: ids.length, skipped, message: `${ids.length} demande${ids.length > 1 ? 's' : ''}${forEach} : relance mise en file, elle partira dès que la relance en cours sera terminée.` };
  }
  let online = false;
  try { online = isSoulseekOnline(await getSoulseekState()); } catch (err) { online = false; } // slskd injoignable = déconnecté
  if (!online) {
    if (io) io.emit('failures_updated', { count: failures.count() });
    return attempts
      ? { started: false, applied: true, count: ids.length, skipped, message: `Essais accordés à ${ids.length} demande${ids.length > 1 ? 's' : ''}${forEach}, mais Soulseek n'est pas connecté : elle${ids.length > 1 ? 's' : ''} ser${ids.length > 1 ? 'ont' : 'a'} relancée${ids.length > 1 ? 's' : ''} automatiquement quand il le sera.` }
      : { started: false, skipped, message: 'Soulseek n\'est pas connecté : réessaie quand il le sera.' };
  }
  launchBulk(ids, { label: onlyIds ? 'des échecs cochés' : 'de tous les échecs', attempts });
  return { started: true, count: ids.length, skipped };
}

/** Relance demandée pendant qu'une autre tournait : { ids, all } ou null. */
let pendingBulk = null;

/** Lance la relance en tâche de fond (plusieurs à la fois), puis celle mise en file s'il y en a une. */
function launchBulk(ids, { label, attempts = 0 }) {
  retryRunning = true;
  bulkRetry = { ids, finished: new Set() };
  if (io) io.emit('failures_updated', { count: failures.count() });
  log(`🔁 Relance ${label} (${ids.length}${attempts ? `, pour ${attempts} essai${attempts > 1 ? 's' : ''} chacun` : ''}), ${retryConcurrency()} à la fois.`);
  (async () => {
    let found = 0;
    try {
      const out = await runRetryPool(ids, (id) => {
        bulkRetry?.finished.add(id);
        if (io) io.emit('failures_updated', { count: failures.count() });
      });
      found = out.found;
      if (out.stoppedOffline) log('⚠️ Soulseek déconnecté : relance interrompue.');
    } catch (err) {
      log(`⚠️ Relance des échecs : ${err.message}`);
    } finally {
      retryRunning = false;
      bulkRetry = null;
      log(`✅ Relance terminée : ${found} source(s) trouvée(s) sur ${ids.length}.`);
      if (io) io.emit('failures_updated', { count: failures.count() });
      startPendingBulk();
    }
  })();
}

/** Lance la relance mise en file (appelé quand la relance automatique ou celle de la page se termine). */
async function startPendingBulk() {
  if (!pendingBulk || bulkRetry || retryRunning || retriesPaused()) return;
  const { ids: wanted, all } = pendingBulk;
  pendingBulk = null;
  const ids = wanted.filter((id) => failures.get(id)?.status === 'waiting');
  if (!ids.length) return;
  try {
    if (!isSoulseekOnline(await getSoulseekState())) { log('⚠️ Relance mise en file abandonnée : Soulseek n\'est pas connecté (la relance automatique prendra le relais).'); return; }
  } catch (err) { return; }
  if (bulkRetry || retryRunning) { pendingBulk = { ids, all }; return; }
  launchBulk(ids, { label: all ? 'de tous les échecs (mise en file)' : 'des échecs cochés (mise en file)' });
}

/** « Tout relancer » : réessaie tous les échecs en attente. */
const retryAllFailures = () => retryFailures(null);

// =============================================================================
// RELANCE AUTOMATIQUE : executeAutoDownloadSearch
// =============================================================================

/** Reprogramme la même recherche dans quelques secondes. */
function scheduleRetry(albumMetadata, delayMs = config.RETRY_DELAY_MS) {
  setTimeout(() => executeAutoDownloadSearch({ ...albumMetadata }), delayMs);
}

/**
 * Crée une NOUVELLE recherche Soulseek avec les mêmes critères qu'un téléchargement
 * échoué, sélectionne le meilleur résultat (hors peers bannis) et le lance.
 * Si rien ne convient, se reprogramme toute seule dans 10 s (jusqu'au succès).
 *
 * @param {object} albumMetadata { mode, qualityMode, meta, officialTracks, searchText, ... }
 */
async function executeAutoDownloadSearch(albumMetadata = {}) {
  const meta = albumMetadata.meta || {};
  const artist = meta.artist || albumMetadata.artist || '';
  const title = meta.title || albumMetadata.title || '';

  const searchText = buildSearchQuery(
    albumMetadata.searchText || albumMetadata.searchQuery || albumMetadata.query, artist, title
  );
  if (!searchText || isUuid(searchText)) {
    log('⚠️ Impossible de relancer la recherche : aucun terme de recherche valide disponible.');
    return;
  }

  const { mode = 'track', qualityMode = 'greater' } = albumMetadata;
  const losslessFormats = libraryProfiles.losslessFormatsFor(albumMetadata.profileId); // formats sans perte acceptés par le profil de la demande
  const rawAlbum = mode === 'album' && Boolean(albumMetadata.rawAlbum); // texte libre : pas de liste officielle des pistes
  const officialTracks = rawAlbum ? [] : await resolveOfficialTracks(albumMetadata, meta, mode);

  setSearchQuery(albumMetadata, searchText);
  albumMetadata.meta = meta;
  albumMetadata.officialTracks = officialTracks;

  /** Journalise le motif puis retente dans 10 s. */
  const retryLater = (reason) => {
    log(`${reason} Nouvel essai dans ${config.RETRY_DELAY_MS / 1000}s...`);
    scheduleRetry(albumMetadata);
  };

  if (mode === 'album' && !officialTracks.length && !rawAlbum) {
    return retryLater(`⚠️ ${tracksUnavailableMsg(require('./catalog').albumDetailsSource(albumMetadata.meta?.id || albumMetadata.meta?.deezerId || ''))}.`);
  }

  try {
    log(`🔍 Lancement de la recherche Soulseek pour : "${plainSearchText(searchText)}"`);
    await prepareSoulseekWork();
    const { data: search } = await slskdApi.post('/api/v0/searches', { searchText: plainSearchText(searchText) });

    log(`⬇️ Analyse des résultats Soulseek (${mode}, qualité: ${qualityMode}) pour : "${searchText}"`);
    const responses = (await pollSearchResponses(search.id, { minPeers: 2, minFiles: 5 })).filter(notBlacklisted);

    if (responses.length === 0) {
      return retryLater(`⚠️ Aucun résultat (hors liste noire) pour "${searchText}".`);
    }

    // --- MORCEAU ---
    if (mode === 'track') {
      const cleanTargetTitle = titleMatchKey(title || deriveTitle(searchText, artist));
      const matchWords = Array.isArray(albumMetadata.matchWords) && albumMetadata.matchWords.length ? albumMetadata.matchWords : null;
      const requireWords = artist ? wordsOf(simplifyArtist(artist) || artist) : null; // l'artiste doit être dans le chemin du fichier
      const versionWords = Array.isArray(albumMetadata.versionWords) ? albumMetadata.versionWords : versionWordsOf(title);
      const { best } = selectBestTrack(responses, { cleanTargetTitle, qualityMode, matchWords, requireWords, versionWords, formats: losslessFormats, queueKind: albumMetadata.queueKind });
      if (!best) return retryLater(`❌ Aucun fichier audio compatible pour "${searchText}".`);

      // NB : lors d'une relance, on mémorise aussi le dossier distant du morceau (`parentDir`).
      // Ce n'est pas le cas à la première demande (performAutoDownload) : comportement historique conservé.
      await startTrackDownload(best, {
        meta, qualityMode, searchQuery: searchText, parentDir: best.parentDir, albumMetadata: { ...albumMetadata }
      });
      return;
    }

    // --- ALBUM ---
    if (mode === 'album') {
      const selection = rawAlbum
        ? selectBestAlbumByWords(responses, { qualityMode, words: wordsOf(searchText), formats: losslessFormats, queueKind: albumMetadata.queueKind })
        : selectBestAlbum(responses, {
          qualityMode,
          officialTracks,
          formats: losslessFormats,
          queueKind: albumMetadata.queueKind,
          // Un dossier qui ne correspond pas aux pistes ne sera pas retenu aux prochains essais
          onMismatch: (candidate) => blacklistPeer(candidate.username, 'Matching 3 étapes / nombre de pistes échoué')
        });

      if (selection.code === 'NO_ALBUM_FOLDER') return retryLater(`❌ Aucun dossier d'album trouvé pour "${searchText}".`);
      if (selection.code === 'NO_ALBUM_MATCH') return retryLater(`⚠️ Aucun candidat n'a validé le matching pour "${searchText}".`);

      const { best } = selection;
      await startAlbumDownload(best, {
        meta: { ...meta, tracks: officialTracks },
        qualityMode,
        searchQuery: searchText,
        // On mémorise le dossier/album CHOISI cette fois-ci pour un éventuel nouvel échec
        albumMetadata: { ...albumMetadata, parentDir: best.folderName, albumId: best.albumId }
      });
    }
  } catch (err) {
    log(`💥 Erreur lors de la recherche automatique : ${err.message}`);
    scheduleRetry(albumMetadata);
  }
}

// =============================================================================
// GESTION D'UN ÉCHEC DE TÉLÉCHARGEMENT
// =============================================================================

/** Annule côté slskd (et retire du tracker) les transferts du peer fautif liés à ce téléchargement. */
async function cancelPeerTransfers(username, albumMetadata) {
  try {
    const wanted = username.toLowerCase();
    const toCancel = Array.from(activeDownloadsTracker.entries()).filter(([, t]) =>
      t.username?.toLowerCase() === wanted &&
      ((albumMetadata.albumId && t.albumId === albumMetadata.albumId) ||
       (albumMetadata.parentDir && t.parentDir === albumMetadata.parentDir) ||
       t.mode === 'track')
    );

    for (const [key, tracked] of toCancel) {
      activeDownloadsTracker.delete(key);
      if (!tracked.transferId) continue;
      try {
        await slskdApi.delete(`/api/v0/transfers/downloads/${encodeURIComponent(username)}/${encodeURIComponent(tracked.transferId)}`);
        log(`[Slskd] Ancien transfert ${tracked.transferId} de ${username} annulé et supprimé.`);
      } catch (e) {
        log(`[Slskd] Note : Impossible d'annuler le transfert ${tracked.transferId} sur Slskd : ${e.message}`);
      }
    }

    // Rien de précis à annuler : on annule tous les transferts de ce peer
    if (toCancel.length === 0) {
      try {
        await slskdApi.delete(`/api/v0/transfers/downloads/${encodeURIComponent(username)}`);
        log(`[Slskd] Annulation globale appliquée pour l'utilisateur ${username}.`);
      } catch (e) {
        // Déjà annulé ou inconnu de slskd : sans importance
      }
    }
  } catch (err) {
    log(`⚠️ Erreur lors du nettoyage de l'ancien transfert Slskd : ${err.message}`);
  }
}

/**
 * Appelé quand un transfert échoue : bannit le peer, nettoie, prévient
 * l'utilisateur (Telegram + navigateurs) et relance une recherche.
 *
 * @param {string} username peer fautif
 * @param {object} albumMetadata critères de recherche à conserver
 * @param {string} reason motif affiché dans les logs / Telegram
 */
async function handleAlbumDownloadFailure(username, albumMetadata = {}, reason) {
  const meta = albumMetadata.meta || {};
  const artist = meta.artist || albumMetadata.artist || '';
  const title = meta.title || albumMetadata.title || '';

  const exactQuery = buildSearchQuery(
    albumMetadata.searchQuery || albumMetadata.searchText || albumMetadata.query, artist, title
  ) || albumMetadata.parentDir || 'Titre inconnu';
  setSearchQuery(albumMetadata, exactQuery);

  log(`⚠️ Traitement d'échec pour "${exactQuery}" chez ${username}. Motif : ${reason}`);

  blacklistPeer(username, reason);
  await cancelPeerTransfers(username, albumMetadata);

  // Dossier temporaire incomplet
  if (albumMetadata.parentDir) {
    const tempFolder = path.join(config.DOWNLOADS_DIR, albumMetadata.parentDir);
    try {
      if (await fs.pathExists(tempFolder) && tempFolder !== config.DOWNLOADS_DIR) {
        await fs.remove(tempFolder);
        log(`🧹 Dossier temporaire incomplet nettoyé : ${tempFolder}`);
      }
    } catch (err) {
      log(`⚠️ Erreur lors du nettoyage du dossier ${tempFolder}: ${err.message}`);
    }
  }

  // Sources de secours gardées au moment du choix : on passe tout de suite à la suivante (pas de nouvelle recherche)
  if (await switchToNextSource(username, albumMetadata, reason)) return;

  const tried = albumMetadata.sourcesTried || 1;
  const triedText = tried > 1 ? ` (${tried} sources essayées)` : '';
  const telegramChatId = albumMetadata.telegramChatId || meta.telegramChatId;
  if (telegramChatId) {
    await sendTelegramMessage(
      telegramChatId,
      `❌ Échec du téléchargement pour *${exactQuery}*${triedText} (dernière source : ${username}). Motif : ${reason}\n📋 La demande est dans la liste des échecs : elle sera réessayée plus tard.`
    );
  }

  if (io) {
    io.emit('download_failed_researching', {
      albumId: albumMetadata.albumId || albumMetadata.id,
      title: title || exactQuery,
      artist,
      meta: { ...meta, artist, title },
      query: exactQuery,
      mode: albumMetadata.mode || 'album',
      qualityMode: albumMetadata.qualityMode || 'greater',
      officialTracks: albumMetadata.officialTracks || [],
      background: isBackgroundDownload({ albumMetadata })
    });
    emitProgress();
  }

  // La demande retourne dans « Échecs » : elle y sera réessayée comme n'importe quel échec (recherche + replis, délai et nombre d'essais
  // réglés dans les Réglages) ou à la main. Plus de boucle de recherches : un échec de transfert compte comme un essai.
  const request = describeRequest({
    mode: albumMetadata.mode,
    qualityMode: albumMetadata.qualityMode,
    rawAlbum: albumMetadata.rawAlbum,
    origin: albumMetadata.origin,
    profileId: albumMetadata.profileId,
    telegramChatId: telegramChatId,
    meta: { ...meta, artist: artist || meta.artist, title: title || meta.title, album: meta.album || albumMetadata.album || '' }
  }, exactQuery);
  request.byWords = Array.isArray(albumMetadata.matchWords) && albumMetadata.matchWords.length > 0;
  const existing = failures.findByKey(albumMetadata.failureKey || failures.keyOf(request));
  const entry = failures.record(request, {
    message: `Transfert échoué chez ${username} (${reason})${tried > 1 ? ` — ${tried} sources essayées` : ''}.`,
    code: 'TRANSFER_FAILED',
    retryOf: existing ? existing.id : null // déjà dans la liste (relance) : l'essai compte en plus
  });
  emitDownloadEvent('failed', albumMetadata.failureKey, { reason: `Transfert échoué chez ${username} (${reason})` });
  log(`📋 « ${exactQuery} » replacée dans « Échecs » (essai ${entry.attempts}/${failures.list().find((f) => f.id === entry.id)?.maxAttempts ?? '?'}).`);
}

// =============================================================================
// SURVEILLANCE DES TRANSFERTS (boucle de 5 s)
// =============================================================================

/**
 * Un fichier progresse : on « rafraîchit » aussi les fichiers frères (même peer et même dossier). Leur attente en file chez la source
 * repart aussi de zéro : un album téléchargé piste par piste chez la même personne n'est pas abandonné tant qu'il avance.
 */
function updateGroupProgressTime(tracked, now) {
  tracked.lastProgressTime = now;
  tracked.queuedSince = 0;
  for (const sibling of activeDownloadsTracker.values()) {
    if (
      sibling.username?.toLowerCase() === tracked.username?.toLowerCase() &&
      ((tracked.albumId && sibling.albumId === tracked.albumId) ||
       (tracked.parentDir && sibling.parentDir === tracked.parentDir) ||
       tracked.mode === 'track')
    ) {
      sibling.lastProgressTime = now;
      sibling.queuedSince = 0;
    }
  }
}

/** 90 -> « 90 s » ; 300 -> « 5 min » ; 86400 -> « 24 h » ; 5400 -> « 1 h 30 min ». */
function formatWait(seconds) {
  const s = Math.round(seconds);
  if (s < 120 && s % 60) return `${s} s`;
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const rest = s % 60;
  return [h ? `${h} h` : '', m ? `${m} min` : '', rest ? `${rest} s` : ''].filter(Boolean).join(' ') || `${s} s`;
}

/**
 * Compare le tracker à l'état réel des transferts slskd.
 * @returns {{failures: Array, completions: Array}} fichiers en échec / terminés
 */
function scanTransfers(downloads, now) {
  const failures = [];
  const completions = [];
  const isStalled = (tracked) => now - tracked.lastProgressTime > config.DOWNLOAD_TIMEOUT_MS;
  const timeoutSeconds = config.DOWNLOAD_TIMEOUT_MS / 1000;

  for (const [key, tracked] of activeDownloadsTracker.entries()) {
    if (tracked.status === 'completed' || tracked.status === 'failed' || tracked.virtual) continue;

    const fail = (reason) => failures.push({ key, tracked, reason });

    // 1. Le peer n'apparaît plus dans slskd
    const userTransfer = downloads.find((u) => u.username?.toLowerCase() === tracked.username.toLowerCase());
    if (!userTransfer) {
      if (isStalled(tracked)) {
        log(`⏱️ Peer ${tracked.username} introuvable depuis plus de ${timeoutSeconds}s. Annulation de ${tracked.filename}`);
        fail('Peer non répondant / Timeout');
      }
      continue;
    }

    // 2. Le fichier n'apparaît plus chez ce peer
    const wantedPath = normalizePath(tracked.rawFilename);
    const fileTransfer = (userTransfer.directories || [])
      .flatMap((d) => d.files || [])
      .find((f) => normalizePath(f.filename) === wantedPath);

    if (!fileTransfer) {
      if (isStalled(tracked)) {
        log(`⏱️ Fichier ${tracked.filename} disparu de la liste Slskd de ${tracked.username}`);
        fail('Fichier introuvable en cours de transfert');
      }
      continue;
    }

    tracked.transferId = fileTransfer.id;

    // 3. Le transfert avance-t-il ?
    const state = fileTransfer.state || '';
    const bytesTransferred = fileTransfer.bytesTransferred || 0;
    if (bytesTransferred > tracked.lastBytesTransferred) {
      tracked.lastBytesTransferred = bytesTransferred;
      updateGroupProgressTime(tracked, now);
    }

    // Avancement en octets pour l'affichage (la vitesse est calculée par groupe : voir sampleGroupSpeeds)
    if (Number(fileTransfer.size) > 0) tracked.totalBytes = Number(fileTransfer.size);
    tracked.bytes = state.startsWith('Completed, Succeeded') ? (tracked.totalBytes || bytesTransferred) : bytesTransferred;
    noteTransferState(tracked, fileTransfer);
    if (String(state).startsWith('Queued')) askQueuePlace(tracked, fileTransfer, now);

    // En file d'attente chez la source (« Queued ») : on patiente jusqu'au délai réglé (Réglages › Téléchargements, 90 s par défaut,
    // comme avant), puis source suivante. Les 90 s sans progression ne comptent qu'une fois le téléchargement démarré.
    if (state.startsWith('Queued')) {
      const waitMs = settings.getQueueLimitSettings(tracked.albumMetadata?.queueKind || tracked.queueKind || 'direct').maxWaitSeconds * 1000; // 0 = illimitée
      const patience = formatWait(waitMs / 1000);
      if (!tracked.queuedSince) {
        tracked.queuedSince = tracked.lastProgressTime || now; // depuis le lancement, ou la dernière progression (du fichier ou d'un frère)
        if ((waitMs === 0 || waitMs > config.DOWNLOAD_TIMEOUT_MS) && !tracked.queueLogged) {
          tracked.queueLogged = true;
          log(`⏳ ${tracked.filename} : en file d'attente chez ${tracked.username}${Number.isFinite(fileTransfer.placeInQueue) ? ` (place ${fileTransfer.placeInQueue})` : ''}, ${waitMs ? `patience jusqu'à ${patience}` : 'patience illimitée'}.`);
        }
      }
      if (waitMs === 0 || now - tracked.queuedSince < waitMs) {
        tracked.lastProgressTime = now;
        continue;
      }
      log(`⏱️ ${tracked.filename} toujours en file d'attente chez ${tracked.username} après ${patience} : abandon de cette source.`);
      fail(`Toujours en file d'attente chez la source après ${patience}`);
      continue;
    }

    if (state === 'Completed, Succeeded' || fileTransfer.isSucceeded) {
      log(`🎉 Téléchargement Slskd réussi : ${tracked.filename}`);
      updateGroupProgressTime(tracked, now);
      completions.push({ key, tracked });
    } else if (['Rejected', 'Cancelled', 'Errored', 'Aborted'].some((s) => state.includes(s))) {
      log(`❌ Téléchargement rejeté/échoué pour ${tracked.filename} (État : ${state})`);
      fail(`Échec du téléchargement (${state})`);
    } else if (isStalled(tracked)) {
      log(`⏱️ Timeout de téléchargement détecté pour ${tracked.filename} chez ${tracked.username}`);
      fail(`Téléchargement bloqué / Timeout (${timeoutSeconds}s sans progression)`);
    }
  }

  return { failures, completions };
}

/**
 * État du transfert chez slskd, pour la page Téléchargements : « en file d'attente chez la source » (Queued, rien reçu) ou
 * « en cours ». La place dans la file (placeInQueue) n'est gardée que si slskd la donne : jamais devinée.
 */
function noteTransferState(tracked, file) {
  const state = String(file.state || '');
  tracked.transferQueued = state.startsWith('Queued');
  const place = Number(file.placeInQueue);
  if (Number.isFinite(place) && place > 0) tracked.knownPlace = place;
  tracked.placeInQueue = tracked.transferQueued && tracked.knownPlace > 0 ? tracked.knownPlace : null;
}

/**
 * slskd ne connaît la place dans la file que si on la demande à la source (message « PlaceInQueue » du protocole Soulseek,
 * comme le fait Nicotine+) : GET /transfers/downloads/{user}/{id}/position. Demandée à l'entrée dans la file, puis toutes les
 * 2 minutes (5 minutes si la source n'a pas répondu), jamais plus de 3 demandes à la fois. Sans réponse : « En file », sans place.
 */
const QUEUE_PLACE_EVERY_MS = 2 * 60 * 1000;
const QUEUE_PLACE_RETRY_MS = 5 * 60 * 1000;
let queuePlaceInFlight = 0;
function askQueuePlace(tracked, file, now = Date.now()) {
  if (!file?.id || !tracked.username || queuePlaceInFlight >= 3) return;
  if (tracked.queuePlaceNextAt && now < tracked.queuePlaceNextAt) return;
  tracked.queuePlaceNextAt = now + QUEUE_PLACE_EVERY_MS;
  queuePlaceInFlight += 1;
  slskdApi.get(`/api/v0/transfers/downloads/${encodeURIComponent(tracked.username)}/${encodeURIComponent(file.id)}/position`, { timeout: 30000 })
    .then(({ data }) => {
      const place = Number(typeof data === 'object' && data !== null ? data.placeInQueue : data);
      if (!Number.isFinite(place) || place <= 0) return;
      if (!tracked.knownPlace) log(`📍 ${tracked.filename} : place ${place} dans la file de ${tracked.username}.`);
      tracked.knownPlace = place;
      if (tracked.transferQueued) tracked.placeInQueue = place;
    })
    .catch(() => { tracked.queuePlaceNextAt = Date.now() + QUEUE_PLACE_RETRY_MS; }) // source qui ne répond pas : on réessaie plus tard
    .finally(() => { queuePlaceInFlight -= 1; });
}

/** Traite les échecs : un seul traitement par album / morceau en échec. */
async function processFailures(failures) {
  const handled = new Set();

  for (const { key, tracked, reason } of failures) {
    if (tracked.cancelled) continue; // annulé par l'utilisateur entre-temps : pas de relance
    if (tracked.albumMetadata?.job) { await handleJobTrackFailure(key, tracked, reason || 'Échec du transfert'); continue; }
    const failureKey = `${tracked.username}:${tracked.albumId || tracked.parentDir || tracked.filename}`;
    if (handled.has(failureKey)) continue;
    handled.add(failureKey);

    const artist = tracked.meta?.artist || '';
    const title = tracked.meta?.title || '';

    // Critères de recherche : ceux mémorisés à la sélection, ou reconstruits depuis l'entrée du tracker
    const albumMeta = tracked.albumMetadata || {
      mode: tracked.mode,
      meta: tracked.meta,
      officialTracks: tracked.meta?.tracks || [],
      qualityMode: tracked.qualityMode || 'greater',
      parentDir: tracked.parentDir,
      albumId: tracked.albumId
    };

    const query = buildSearchQuery(
      tracked.searchQuery || albumMeta.searchQuery || albumMeta.query, artist, title
    );
    if (query) setSearchQuery(albumMeta, query);

    await handleAlbumDownloadFailure(tracked.username, albumMeta, reason || 'Échec d un morceau en cours de téléchargement');
  }
}

/**
 * Inscrit un téléchargement terminé dans l'historique (fichier JSON) et le marque `archived` :
 * la page le retire du bloc « Téléchargements » pour le montrer dans « Historique ».
 * Le tracker, lui, ne change pas (même purge après 1 h qu'avant) : les notifications (toasts) reçoivent donc
 * exactement les mêmes états qu'avant, y compris « terminé ».
 * Ne lève jamais d'exception.
 * @param {Array<[string, object]>} entries paires [clé, entrée du tracker] du téléchargement
 */
/** Sources d'un téléchargement, avec leur nombre de pistes, la plus fournie d'abord (une seule pour un téléchargement habituel). */
function sourcesOf(entries) {
  const counts = new Map();
  for (const [, t] of entries) counts.set(t.username || '', (counts.get(t.username || '') || 0) + 1);
  return [...counts.entries()].map(([username, tracks]) => ({ username, tracks })).sort((a, b) => b.tracks - a.tracks);
}

function recordInHistory(entries, imported) {
  try {
    const first = entries[0][1];
    const meta = first.meta || {};
    const isAlbum = first.mode === 'album';
    history.add({
      mode: isAlbum ? 'album' : 'track',
      title: isAlbum ? (meta.title || meta.album || first.parentDir) : (meta.title || cleanTrackTitle(first.filename || '')),
      artist: meta.artist || first.artist || '',
      album: meta.album || (isAlbum ? (meta.title || '') : ''),
      year: meta.year || '',
      trackCount: entries.length,
      tracks: entries.map(([, t]) => t.filename),
      username: sourcesOf(entries)[0]?.username || first.username, // la source qui a fourni le plus de pistes
      sources: sourcesOf(entries),
      completedAt: new Date().toISOString(),
      destination: imported?.destination || null,
      libraryFiles: imported?.files || [],
      imported: Boolean(imported?.imported)
    });
    entries.forEach(([, t]) => { t.archived = true; }); // la page Téléchargements ne l'affiche plus dans « en cours »
    // Téléchargé en entier : la demande peut enfin sortir de la liste « Échecs » (si elle y était)
    failures.finishDownloading(first.albumMetadata?.failureKey, { done: true, quality: first.obtainedQuality || '' });
    emitDownloadEvent('finished', first.albumMetadata?.failureKey, { quality: first.obtainedQuality || '', imported: Boolean(imported?.imported) });
    return true;
  } catch (err) {
    log(`⚠️ Historique des téléchargements : enregistrement impossible (${err.message})`);
    return false;
  }
}

/** Programme la suppression d'entrées du tracker une heure après la fin du téléchargement. */
function schedulePurge(label, shouldPurge) {
  setTimeout(() => {
    let purged = 0;
    for (const [key, tracked] of activeDownloadsTracker.entries()) {
      if (shouldPurge(key, tracked)) {
        activeDownloadsTracker.delete(key);
        purged++;
      }
    }
    if (purged > 0) {
      emitProgress();
      log(`🧹 Purge automatique ${label} après 1h.`);
    }
  }, PURGE_DELAY_MS);
}

/** Traite les téléchargements terminés : import Beets du morceau, ou de l'album quand TOUTES ses pistes sont là. */
async function processCompletions(completions) {
  completions = completions.filter(({ tracked }) => !tracked.cancelled); // annulé par l'utilisateur entre-temps
  for (const { tracked } of completions) tracked.status = 'completed';

  const processedAlbums = new Set();
  const jobsToCheck = new Set();

  for (const { key, tracked } of completions) {
    // --- Morceau seul : import immédiat ---
    if (tracked.mode === 'track') {
      if (!tracked.beetsProcessed) {
        tracked.beetsProcessed = true;
        const imported = await processWithBeets(tracked);
        tracked.libraryFiles = imported?.files || [];
        recordInHistory([[key, tracked]], imported); // le morceau passe dans l'historique
        // On retient CETTE entrée : si le même fichier est retéléchargé entre-temps (même clé), le nouvel élément ne sera pas purgé
        schedulePurge(`du track ${key}`, (k, t) => t === tracked);
      }
      continue;
    }

    // --- Album suivi piste par piste : la piste est notée, le rangement se décide dans checkJobState ---
    if (tracked.albumMetadata?.job) {
      const job = tracked.albumMetadata;
      const slot = job.slots[tracked.slot];
      if (slot && slot.status === 'downloading') slot.status = 'completed';
      jobsToCheck.add(job);
      continue;
    }

    // --- Album : on attend que toutes les pistes soient terminées ---
    if (tracked.mode !== 'album' || processedAlbums.has(tracked.albumId)) continue;
    processedAlbums.add(tracked.albumId);

    const albumTracks = Array.from(activeDownloadsTracker.values())
      .filter((t) => t.mode === 'album' && t.albumId === tracked.albumId);

    if (albumTracks.some((t) => t.status === 'failed')) {
      log(`🛑 Beets annulé pour l'album (${tracked.parentDir}) : Au moins une piste a échoué.`);
      continue;
    }

    const remaining = albumTracks.filter((t) => t.status !== 'completed');
    if (remaining.length > 0) {
      log(`⏳ Album (${tracked.parentDir}) en cours : encore ${remaining.length} morceau(x) en attente...`);
      continue;
    }

    if (albumTracks[0] && !albumTracks[0].beetsProcessed) {
      albumTracks.forEach((t) => {
        t.beetsProcessed = true;
        t.beetsProcessing = true; // l'interface affiche « Traitement Beets »
      });
      emitProgress();

      log(`💿 Tous les morceaux de l'album (${tracked.parentDir}) sont téléchargés ! Lancement de Beets...`);
      const imported = await processWithBeets(tracked);

      albumTracks.forEach((t) => {
        t.beetsProcessing = false;
        t.libraryFiles = t === albumTracks[0] ? (imported?.files || []) : []; // la liste est portée par une seule piste
      });
      // L'album passe dans l'historique
      recordInHistory(Array.from(activeDownloadsTracker.entries()).filter(([, t]) => albumTracks.includes(t)), imported);
      // Seules les pistes de CE téléchargement sont purgées (pas celles d'une relance du même album)
      schedulePurge(`de l'album ${tracked.albumId}`, (k, t) => albumTracks.includes(t));
    }
  }
  for (const job of jobsToCheck) await checkJobState(job);
}

// =============================================================================
// VITESSE ET AVANCEMENT EN TEMPS RÉEL
// =============================================================================

// slskd ne donne la vitesse (averageSpeed) d'un fichier qu'une fois terminé, et un fichier de 30 Mo chez un peer rapide
// se termine en 1 à 2 s. On calcule donc le débit réel de chaque téléchargement : octets reçus (fichiers terminés compris)
// sur une fenêtre glissante de 15 s.
const SPEED_WINDOW_MS = 15000;
const speedSamples = new Map(); // groupId -> [{ t, bytes }]
const groupSpeeds = new Map();  // groupId -> octets/s

/** Octets déjà reçus d'un fichier suivi. */
const receivedBytes = (t) => {
  const size = t.totalBytes || t.expectedBytes || 0;
  return t.status === 'completed' ? size : Math.min(t.bytes || 0, size || Infinity);
};

function sampleGroupSpeeds(now) {
  const totals = new Map();
  for (const [key, tracked] of activeDownloadsTracker.entries()) {
    const id = groupIdOf(key, tracked);
    totals.set(id, (totals.get(id) || 0) + receivedBytes(tracked));
  }

  for (const [id, bytes] of totals) {
    const samples = speedSamples.get(id) || [];
    samples.push({ t: now, bytes });
    while (samples.length > 2 && now - samples[1].t >= SPEED_WINDOW_MS) samples.shift(); // on garde l'échantillon le plus ancien de la fenêtre
    speedSamples.set(id, samples);

    const oldest = samples[0];
    const seconds = (now - oldest.t) / 1000;
    if (seconds >= 1) groupSpeeds.set(id, Math.max(0, Math.round((bytes - oldest.bytes) / seconds)));
    else if (!groupSpeeds.has(id)) groupSpeeds.set(id, 0);
  }

  for (const id of Array.from(speedSamples.keys())) {
    if (!totals.has(id)) { speedSamples.delete(id); groupSpeeds.delete(id); }
  }
}

/** Relevé rapide : met à jour les octets reçus et la vitesse sans toucher à la logique de fin / d'échec. */
let refreshingProgress = false;
async function refreshProgress() {
  if (refreshingProgress) return;
  if (!Array.from(activeDownloadsTracker.values()).some((t) => t.status === 'downloading')) return;

  refreshingProgress = true;
  try {
    const { data } = await slskdApi.get('/api/v0/transfers/downloads', { timeout: 4000 });
    const now = Date.now();

    // transferts slskd indexés par peer + fichier (un transfert encore actif prime sur un ancien terminé)
    const byFile = new Map();
    for (const user of data || []) {
      for (const dir of user.directories || []) {
        for (const file of dir.files || []) {
          const key = `${String(user.username || '').toLowerCase()}:${normalizePath(file.filename)}`;
          const known = byFile.get(key);
          if (!known || (String(known.state).startsWith('Completed') && !String(file.state).startsWith('Completed'))) byFile.set(key, file);
        }
      }
    }

    for (const tracked of activeDownloadsTracker.values()) {
      if (tracked.status !== 'downloading') continue;
      const file = byFile.get(`${tracked.username.toLowerCase()}:${normalizePath(tracked.rawFilename)}`);
      if (!file) continue;
      if (Number(file.size) > 0) tracked.totalBytes = Number(file.size);
      const done = String(file.state).startsWith('Completed, Succeeded');
      tracked.bytes = done ? (tracked.totalBytes || file.bytesTransferred || 0) : (file.bytesTransferred || 0);
      noteTransferState(tracked, file);
    }

    sampleGroupSpeeds(now);
    emitProgress();
  } catch (err) { /* slskd injoignable : le tour de surveillance normal s'en occupe */ }
  finally { refreshingProgress = false; }
}

/** Un « tour » de surveillance. */
async function checkDownloads() {
  if (activeDownloadsTracker.size === 0) return;

  try {
    const { data } = await slskdApi.get('/api/v0/transfers/downloads');
    const { failures, completions } = scanTransfers(data || [], Date.now());

    if (failures.length > 0) {
      // Priorité aux échecs : les succès seront traités au tour suivant
      await processFailures(failures);
    } else {
      await processCompletions(completions);
    }
    sampleGroupSpeeds(Date.now());
    emitProgress();
  } catch (err) {
    log(`❌ Erreur tracker : ${err.stack || err.message}`);
  }
}

/** Démarre la surveillance périodique des transferts. */
function startDownloadWatcher() {
  setInterval(checkDownloads, config.WATCHER_INTERVAL_MS);
  setInterval(refreshProgress, 1500).unref(); // avancement et vitesse plus fluides (les fichiers rapides se terminent entre deux tours)
}

// =============================================================================
// ÉTAT ENVOYÉ À L'INTERFACE
// =============================================================================

/** Identifiant du « téléchargement » (album ou morceau seul) auquel appartient une entrée du tracker. */
function groupIdOf(key, track) {
  return track.albumId || (track.mode === 'track' ? key : track.parentDir) || 'Singles';
}

/**
 * Annule dans slskd les transferts d'un peer (annulation puis retrait de la liste de slskd).
 * @param {Array} trackedList entrées du tracker de CE peer
 */
async function cancelSlskdTransfers(username, trackedList) {
  let remoteFiles = [];
  try {
    const { data } = await slskdApi.get(`/api/v0/transfers/downloads/${encodeURIComponent(username)}`);
    remoteFiles = (data?.directories || []).flatMap((d) => d.files || []);
  } catch (e) {
    // Peer inconnu de slskd (transfert pas encore créé) : on se rabat sur les ids déjà connus
  }

  for (const tracked of trackedList) {
    const wanted = normalizePath(tracked.rawFilename);
    const id = tracked.transferId || remoteFiles.find((f) => normalizePath(f.filename) === wanted)?.id;
    if (!id) continue;

    const url = `/api/v0/transfers/downloads/${encodeURIComponent(username)}/${id}`;
    try {
      await slskdApi.delete(url);                       // 1er appel : annule le transfert en cours
    } catch (e) {
      log(`[Slskd] Note : annulation du transfert ${id} de ${username} impossible : ${e.message}`);
    }
    try {
      await slskdApi.delete(url, { params: { remove: true } }); // 2e appel : le retire de la liste de slskd
    } catch (e) {
      // Déjà retiré : sans importance
    }
  }
  log(`[Slskd] ${trackedList.length} transfert(s) de ${username} annulé(s).`);
}

/**
 * Supprime les fichiers (même partiels) déjà déposés par slskd dans le dossier de téléchargement,
 * puis le dossier lui-même s'il est vide. Ne touche jamais à un fichier d'un autre téléchargement en cours.
 */
async function removeTemporaryFiles(trackedList) {
  const root = path.resolve(config.DOWNLOADS_DIR);
  const nfc = (s) => s.normalize('NFC');
  const stillUsed = new Set(Array.from(activeDownloadsTracker.values()).map((t) => nfc(normalizePath(t.rawFilename))));
  const folders = new Set();

  for (const tracked of trackedList) {
    const remote = normalizePath(tracked.rawFilename);
    const folderName = path.basename(path.dirname(remote));
    const fileName = path.basename(remote);
    if (!folderName || folderName === '.' || !fileName) continue;

    const folder = path.resolve(root, folderName);
    if (folder === root || !folder.startsWith(root + path.sep)) continue; // jamais en dehors du dossier de téléchargement
    if (stillUsed.has(nfc(remote))) continue;                              // même fichier redemandé depuis : on n'y touche pas

    let names;
    try {
      names = await fs.readdir(folder);
    } catch (e) {
      continue; // dossier pas encore créé : rien à nettoyer
    }
    folders.add(folder);

    // Le fichier lui-même, et ses variantes partielles éventuelles (« nom.flac.incomplete »…)
    for (const name of names.filter((n) => nfc(n) === nfc(fileName) || nfc(n).startsWith(`${nfc(fileName)}.`))) {
      try {
        await fs.remove(path.join(folder, name));
        log(`🧹 Fichier temporaire supprimé : ${path.join(folder, name)}`);
      } catch (e) {
        log(`⚠️ Impossible de supprimer ${path.join(folder, name)} : ${e.message}`);
      }
    }
  }

  for (const folder of folders) {
    try {
      if ((await fs.readdir(folder)).length === 0) {
        await fs.rmdir(folder);
        log(`🧹 Dossier temporaire vide supprimé : ${folder}`);
      }
    } catch (e) {
      // dossier non vide (fichiers d'un autre téléchargement) ou déjà supprimé : on le laisse
    }
  }
}

/**
 * Arrête un téléchargement en cours : retire du tracker (donc de la page Téléchargements), annule dans slskd,
 * supprime les fichiers temporaires et prévient les navigateurs (toasts).
 * @throws {HttpError} 404 inconnu, 409 déjà terminé / en cours d'import
 */
async function cancelDownloadGroup(groupId) {
  const entries = Array.from(activeDownloadsTracker.entries()).filter(([key, t]) => groupIdOf(key, t) === String(groupId));
  if (entries.length === 0) throw new HttpError(404, 'Téléchargement introuvable (peut-être déjà terminé ou retiré)');
  if (entries.some(([, t]) => t.beetsProcessing)) throw new HttpError(409, 'Import en cours : impossible d\'annuler maintenant');
  if (entries.every(([, t]) => t.status === 'completed')) throw new HttpError(409, 'Le téléchargement est déjà terminé');

  // Tout de suite, sans attente : le moteur de surveillance ne doit plus ni relancer ni importer ces fichiers
  const trackedList = entries.map(([, t]) => t);
  trackedList.forEach((t) => { t.cancelled = true; if (t.albumMetadata?.job) t.albumMetadata.cancelled = true; }); // plus aucun remplacement de piste
  for (const [key] of entries) activeDownloadsTracker.delete(key);

  const first = trackedList[0];
  failures.finishDownloading(first.albumMetadata?.failureKey, { done: false }); // annulé à la main : la demande redevient « en attente » dans Échecs
  emitDownloadEvent('cancelled', first.albumMetadata?.failureKey);
  const meta = first.meta || {};
  const artist = meta.artist || first.artist || '';
  const title = meta.title || first.parentDir || first.filename || '';
  log(`⛔ Téléchargement annulé par l'utilisateur : "${artist ? `${artist} - ` : ''}${title}" (${trackedList.length} fichier(s))`);

  emitProgress();
  if (io) {
    io.emit('download_cancelled', {
      id: String(groupId),
      meta,
      artist,
      title,
      parentDir: first.parentDir || '',
      query: first.searchQuery || ''
    });
  }

  // Annulation côté slskd, par peer
  const byPeer = new Map();
  for (const t of trackedList) {
    if (t.virtual) continue; // remplacement en cours : pas de transfert slskd
    if (!byPeer.has(t.username)) byPeer.set(t.username, []);
    byPeer.get(t.username).push(t);
  }
  for (const [username, list] of byPeer) {
    try {
      await cancelSlskdTransfers(username, list);
    } catch (err) {
      log(`⚠️ Erreur lors de l'annulation Slskd pour ${username} : ${err.message}`);
    }
  }

  // Laisse à slskd le temps de relâcher les fichiers avant de les supprimer
  await sleep(1500);
  try {
    await removeTemporaryFiles(trackedList);
  } catch (err) {
    log(`⚠️ Erreur lors du nettoyage des fichiers temporaires : ${err.message}`);
  }
  return { success: true };
}

/**
 * Supprime de la bibliothèque les fichiers d'un téléchargement terminé (et le dossier de l'album s'il est vide),
 * puis le retire de la liste des téléchargements.
 * @throws {HttpError} 404 inconnu, 409 pas terminé / emplacement inconnu
 */
async function deleteDownloadedGroup(groupId) {
  const entries = Array.from(activeDownloadsTracker.entries()).filter(([key, t]) => groupIdOf(key, t) === String(groupId));
  if (entries.length === 0) throw new HttpError(404, 'Téléchargement introuvable (peut-être déjà retiré de la liste)');
  if (entries.some(([, t]) => t.status !== 'completed' || t.beetsProcessing)) {
    throw new HttpError(409, 'Le téléchargement n\'est pas terminé');
  }

  const files = entries.flatMap(([, t]) => t.libraryFiles || []);
  if (files.length === 0) throw new HttpError(409, 'Emplacement des fichiers inconnu : suppression impossible');

  const result = await require('./libraryTrash').deleteLibraryFiles(files);
  if (result.deleted === 0 && result.missing === 0) throw new HttpError(500, 'Aucun fichier supprimé');

  for (const [key] of entries) activeDownloadsTracker.delete(key);
  emitProgress();
  log(`🗑️ Téléchargement supprimé de la bibliothèque : ${result.deleted} fichier(s)${result.foldersRemoved.length ? ', dossier retiré' : ''}.`);
  return result;
}

/** Fichiers rangés dans la bibliothèque pour un téléchargement terminé (playlist Plex…). */
function getLibraryFilesOfGroup(groupId) {
  const entries = Array.from(activeDownloadsTracker.entries()).filter(([key, t]) => groupIdOf(key, t) === String(groupId));
  if (entries.length === 0) throw new HttpError(404, 'Téléchargement introuvable (peut-être déjà retiré de la liste)');
  if (entries.some(([, t]) => t.status !== 'completed' || t.beetsProcessing)) {
    throw new HttpError(409, 'Le téléchargement n\'est pas terminé');
  }
  const files = entries.flatMap(([, t]) => t.libraryFiles || []);
  if (files.length === 0) throw new HttpError(409, 'Emplacement des fichiers inconnu');
  return files;
}

/**
 * Regroupe les fichiers du tracker en « téléchargements » (un album = un groupe,
 * un morceau seul = un groupe) avec leur progression et leur statut global.
 */
/** Téléchargement lancé en arrière-plan : relance d'un échec (automatique ou à la main) ou ligne d'un import par lot. */
function isBackgroundDownload(tracked) {
  const m = tracked && tracked.albumMetadata;
  return Boolean(m && (m.queueKind === 'retry' || m.background));
}

function getFormattedDownloadsState() {
  const groups = new Map();
  const processingGroups = new Set(); // groupes dont l'import Beets est en cours
  const archivedGroups = new Map(); // groupe -> true tant que toutes ses pistes sont dans l'historique
  const libraryFileCounts = new Map(); // groupe -> nombre de fichiers rangés dans la bibliothèque

  for (const [key, track] of activeDownloadsTracker.entries()) {
    const groupId = groupIdOf(key, track);

    if (!groups.has(groupId)) {
      groups.set(groupId, {
        id: groupId,
        title: track.parentDir || track.meta?.artist || track.artist || 'Téléchargements',
        metaTitle: track.meta?.title || '',
        artist: track.meta?.artist || track.artist || '',
        mode: track.mode,
        tracks: [],
        status: 'downloading',
        progress: 0,
        background: true
      });
    }
    // Lancé en arrière-plan (relance d'un échec, import par lot) : les notifications le regroupent avec les autres (download-toast.js)
    if (!isBackgroundDownload(track)) groups.get(groupId).background = false;

    groups.get(groupId).tracks.push({
      key,
      filename: track.filename,
      status: track.status || 'downloading',
      progress: track.progress || 0,
      bytes: track.bytes || 0,
      totalBytes: track.totalBytes || track.expectedBytes || 0,
      // En file d'attente chez la source (rien reçu) ; place dans sa file seulement si slskd la donne
      queued: track.status === 'downloading' && track.transferQueued === true && !(track.bytes > 0),
      placeInQueue: track.status === 'downloading' && track.transferQueued === true ? (track.placeInQueue || null) : null
    });
    if (track.beetsProcessing) processingGroups.add(groupId);
    archivedGroups.set(groupId, (archivedGroups.get(groupId) ?? true) && Boolean(track.archived));
    if (track.libraryFiles?.length) libraryFileCounts.set(groupId, (libraryFileCounts.get(groupId) || 0) + track.libraryFiles.length);
  }

  return Array.from(groups.values()).map((group) => {
    const total = group.tracks.length;
    if (total === 0) return group;

    const finished = group.tracks.filter((t) => ['completed', 'failed', 'error'].includes(t.status)).length;
    const progressSum = group.tracks.reduce((sum, t) => sum + (t.progress || (t.status === 'completed' ? 100 : 0)), 0);

    // Avancement calculé sur les octets reçus (et non sur le nombre de morceaux terminés) quand la taille de chaque fichier est connue.
    // Plafonné à 99 % tant que tout n'est pas terminé : 100 % veut toujours dire « fini » pour les toasts.
    group.totalBytes = group.tracks.reduce((sum, t) => sum + t.totalBytes, 0);
    if (group.tracks.every((t) => t.totalBytes > 0)) {
      group.bytes = group.tracks.reduce((sum, t) => sum + (t.status === 'completed' ? t.totalBytes : Math.min(t.bytes, t.totalBytes)), 0);
      const percent = Math.round((group.bytes / group.totalBytes) * 100);
      group.progress = finished === total ? percent : Math.min(percent, 99);
    } else {
      group.progress = Math.round(progressSum / total);
    }
    group.speed = finished === total ? 0 : (groupSpeeds.get(group.id) || 0); // octets/s : débit réel du téléchargement (voir sampleGroupSpeeds)
    if (finished === total) group.status = processingGroups.has(group.id) ? 'processing' : 'completed';
    // En file : tous les morceaux restants attendent chez la source et rien n'arrive. Place : la plus proche connue.
    const waiting = group.tracks.filter((t) => !['completed', 'failed', 'error'].includes(t.status));
    group.queued = group.status === 'downloading' && waiting.length > 0 && waiting.every((t) => t.queued) && !(group.speed > 0);
    const places = waiting.map((t) => t.placeInQueue).filter((p) => Number.isFinite(p));
    group.placeInQueue = group.queued && places.length ? Math.min(...places) : null;

    // Bouton « Supprimer » : seulement si tout est terminé, importé et que l'on sait où sont les fichiers
    group.fileCount = libraryFileCounts.get(group.id) || 0;
    group.canDelete = group.status === 'completed' && group.tracks.every((t) => t.status === 'completed') && group.fileCount > 0;

    // Bouton « Annuler » : tant que le téléchargement n'est ni terminé ni en import
    group.canCancel = group.status === 'downloading';

    // Déjà inscrit dans l'historique : la page ne l'affiche plus dans les téléchargements en cours
    group.archived = Boolean(archivedGroups.get(group.id));

    return group;
  });
}

module.exports = {
  retriesPaused,
  setRetriesPaused,
  getRetryPauseState,
  versionWordsOf,
  slskdApi,
  setSocketServer,
  checkSlskdConnection,
  fetchSlskdOptions,
  getSoulseekState,
  isSoulseekOnline,
  setSoulseekConnection,
  configureAutoSleep,
  autoSleepClientConnected,
  autoSleepClientDisconnected,
  autoSleepSettingChanged,
  prepareSoulseekWork,
  startDownloadWatcher,
  getFormattedDownloadsState,
  deleteDownloadedGroup,
  getLibraryFilesOfGroup,
  cancelDownloadGroup,
  performAutoDownload,
  autoDownloadWithFallback,
  startSlskdSearch,
  retryFailure,
  retryAllFailures,
  retryFailures,
  releaseStuckFailures,
  getBulkRetryState,
  downloadEvents,
  isBulkRetryRunning,
  startFailureRetries,
  executeAutoDownloadSearch,
  handleAlbumDownloadFailure,
  startManualDownload
};
