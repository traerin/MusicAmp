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
 *
 * Le code est réparti dans src/downloads/, un fichier par étape, dans l'ordre de chargement (chacun s'appuie sur ceux
 * du dessus ; les deux seuls appels vers un fichier du dessous sont faits au moment de l'appel, avec require) :
 *   core.js                 socle partagé : client slskd, TRACKER, événements, temps réel, petits utilitaires
 *   cleanup.js              annulation des transferts, fichiers temporaires, purge, historique
 *   soulseekConnection.js   connexion de slskd au réseau, veille et réveil
 *   search.js               liste noire des peers, texte de recherche, sondage des résultats
 *   selection.js            choix de la meilleure source (morceau, album, plan d'un album)
 *   transfers.js            démarrage des transferts, source de secours
 *   albumJobs.js            albums suivis piste par piste
 *   monitor.js              surveillance des transferts (5 s), vitesse et avancement
 *   state.js                état envoyé à l'interface, annulation et suppression
 *   requests.js             performAutoDownload et executeAutoDownloadSearch
 *   retries.js              recherches avec repli, échecs, relances, pause des relances
 * Ce fichier ne fait que rassembler ce que le reste de l'application utilise (mêmes noms qu'avant le découpage).
 */
const core = require('./downloads/core');
const soulseekConnection = require('./downloads/soulseekConnection');
const search = require('./downloads/search');
const selection = require('./downloads/selection');
const albumJobs = require('./downloads/albumJobs');
const monitor = require('./downloads/monitor');
const state = require('./downloads/state');
const requests = require('./downloads/requests');
const retries = require('./downloads/retries');

module.exports = {
  retriesPaused: retries.retriesPaused,
  setRetriesPaused: retries.setRetriesPaused,
  getRetryPauseState: retries.getRetryPauseState,
  versionWordsOf: selection.versionWordsOf,
  slskdApi: core.slskdApi,
  setSocketServer: core.setSocketServer,
  checkSlskdConnection: soulseekConnection.checkSlskdConnection,
  fetchSlskdOptions: soulseekConnection.fetchSlskdOptions,
  getSoulseekState: soulseekConnection.getSoulseekState,
  isSoulseekOnline: soulseekConnection.isSoulseekOnline,
  setSoulseekConnection: soulseekConnection.setSoulseekConnection,
  configureAutoSleep: soulseekConnection.configureAutoSleep,
  autoSleepClientConnected: soulseekConnection.autoSleepClientConnected,
  autoSleepClientDisconnected: soulseekConnection.autoSleepClientDisconnected,
  autoSleepSettingChanged: soulseekConnection.autoSleepSettingChanged,
  prepareSoulseekWork: soulseekConnection.prepareSoulseekWork,
  startDownloadWatcher: monitor.startDownloadWatcher,
  getFormattedDownloadsState: state.getFormattedDownloadsState,
  deleteDownloadedGroup: state.deleteDownloadedGroup,
  getLibraryFilesOfGroup: state.getLibraryFilesOfGroup,
  cancelDownloadGroup: state.cancelDownloadGroup,
  waitForeverGroup: state.waitForeverGroup,
  performAutoDownload: requests.performAutoDownload,
  autoDownloadWithFallback: retries.autoDownloadWithFallback,
  startSlskdSearch: search.startSlskdSearch,
  retryFailure: retries.retryFailure,
  retryAllFailures: retries.retryAllFailures,
  retryFailures: retries.retryFailures,
  releaseStuckFailures: retries.releaseStuckFailures,
  lostDownloadWatch: retries.lostDownloadWatch,
  getBulkRetryState: retries.getBulkRetryState,
  downloadEvents: core.downloadEvents,
  isBulkRetryRunning: retries.isBulkRetryRunning,
  startFailureRetries: retries.startFailureRetries,
  executeAutoDownloadSearch: requests.executeAutoDownloadSearch,
  handleAlbumDownloadFailure: retries.handleAlbumDownloadFailure,
  startManualDownload: albumJobs.startManualDownload
};
