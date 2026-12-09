/**
 * Socle partagé du moteur de téléchargement : client de l'API slskd, TRACKER des fichiers suivis, événements de fin de
 * téléchargement, liste noire des peers (données), serveur temps réel (Socket.IO) et quelques petits utilitaires communs.
 *
 * Partie du moteur de téléchargement (voir src/downloader.js pour la vue d'ensemble).
 */
const i18n = require('../i18n');
const axios = require('axios');
const config = require('../config');
const history = require('../downloadHistory');
const failures = require('../failedStore');
const activity = require('../activity'); // « Recherches en cours » de la page Téléchargements

const MB = 1024 * 1024;
// Formats sans perte (acceptés par PlexAmp) : FLAC, WAV, AIFF, et ALAC (voir iterateAudioFiles). Ils comptent comme « > 320 kbps ».
// WAV / AIFF sont ajoutés aux extensions de config.js (qui ne connaît que mp3, flac, m4a, aac, ogg).
const LOSSLESS_EXTENSIONS = new Set(['.flac', '.wav', '.aiff', '.aif']);
const AUDIO_EXTENSIONS = new Set([...config.AUDIO_EXTENSIONS, ...LOSSLESS_EXTENSIONS]);
const SEARCH_POLL_ATTEMPTS = 15;
const SEARCH_POLL_DELAY_MS = 5000;
const PURGE_DELAY_MS = 60 * 60 * 1000;     // un téléchargement terminé reste visible 1 h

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
// Plugins (filtre « search:query ») : le texte de chaque recherche Soulseek peut être réécrit juste avant de partir
slskdApi.interceptors.request.use(async (cfg) => {
  const plugins = require('../plugins');
  if (cfg.method === 'post' && /\/api\/v0\/searches\/?$/.test(cfg.url || '') && cfg.data && plugins.hasFilter('search:query')) {
    const body = typeof cfg.data === 'string' ? JSON.parse(cfg.data) : cfg.data;
    const rewritten = await plugins.applyFilter('search:query', String(body.searchText || ''), {});
    if (rewritten !== body.searchText) {
      require('../logger').log(`${i18n.t('log.search_rewritten_by_a_plugin_x', body.searchText, rewritten)}`);
      cfg.data = { ...body, searchText: rewritten };
    }
  }
  return cfg;
});
// Chaque recherche créée ici est notée, puis supprimée de slskd 6 h plus tard (sinon sa base search.db grossit sans fin)
require('../slskdSearchCleanup').attach(slskdApi);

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
  if (io) io.emit('download_progress', require('./state').getFormattedDownloadsState());
}

// =============================================================================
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
/** 90 -> « 90 s » ; 300 -> « 5 min » ; 86400 -> « 24 h » ; 5400 -> « 1 h 30 min ». */
function formatWait(seconds) {
  const s = Math.round(seconds);
  if (s < 120 && s % 60) return `${s} s`;
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const rest = s % 60;
  return [h ? `${h} h` : '', m ? `${m} min` : '', rest ? `${rest} s` : ''].filter(Boolean).join(' ') || `${s} s`;
}
/** Identifiant du « téléchargement » (album ou morceau seul) auquel appartient une entrée du tracker. */
function groupIdOf(key, track) {
  return track.albumId || (track.mode === 'track' ? key : track.parentDir) || 'Singles';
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
/** Serveur temps réel (Socket.IO), ou null tant qu'il n'est pas branché. */
function getIo() {
  return io;
}

module.exports = {
  slskdApi,
  setSocketServer,
  downloadEvents,
  AUDIO_EXTENSIONS,
  LOSSLESS_EXTENSIONS,
  MB,
  PURGE_DELAY_MS,
  SEARCH_POLL_ATTEMPTS,
  SEARCH_POLL_DELAY_MS,
  activeDownloadsTracker,
  describeRequest,
  emitDownloadEvent,
  emitProgress,
  formatWait,
  getIo,
  groupIdOf,
  isBackgroundDownload,
  peerBlacklist
};
