/**
 * MusicAmp : point d'entrée du serveur.
 *
 * Rôle de ce fichier : assembler les morceaux et démarrer le serveur.
 * La logique est répartie dans les modules voisins :
 *
 *   config.js        variables d'environnement et constantes
 *   logger.js        logs (console + page « Logs » en temps réel)
 *   helpers.js       petites fonctions utilitaires
 *   catalog.js       recherche / albums / artistes (MusicBrainz, Deezer, SoundCloud)
 *   metadata.js      métadonnées à partir d'un lien, d'un id ou d'un texte
 *   downloader.js    moteur de téléchargement Soulseek (slskd), réparti dans src/downloads/
 *   postProcess.js   import Beets, scan Plex, notification Telegram
 *   telegramBot.js   bot Telegram
 *   settingsStore.js réglages modifiables depuis la page Réglages (sécurité, cache)
 *   settingsRoutes.js routes /api/settings/...
 *   tools.js        page Outils : outils de la bibliothèque, Beets, serveur multimédia (/api/tools/...)
 *   setupWizard.js   assistant d'installation (première ouverture, code dans les logs)
 *   extApi.js        API externe protégée par clé (/api/ext/v1) : recherche et téléchargement depuis une autre application (ex. l'extension Firefox)
 *   routes.js        routes HTTP /api/...
 */
const i18n = require('./i18n');
// Résolutions DNS et accès aux fichiers partagent un petit groupe de « travailleurs » de Node.js (4 par défaut) : une
// résolution DNS lente (4 s mesurées avec un DNS local qui perd des requêtes) en bloquait un, et tout le reste attendait.
// 16 : réglé avant toute résolution ou lecture de fichier (la valeur n'est lue qu'au premier usage). UV_THREADPOOL_SIZE
// fixé dans l'environnement du conteneur reste prioritaire.
if (!process.env.UV_THREADPOOL_SIZE) process.env.UV_THREADPOOL_SIZE = '16';
const logger = require('./logger'); // doit rester le premier require (voir logger.js)
require('./perfLog').installDnsTiming(); // diagnostic des lenteurs : durée des résolutions DNS (voir perfLog.js)
require('./dnsCache').install(); // cache DNS : une résolution par site et par 5 min au lieu de dizaines par recherche (voir dnsCache.js)
const express = require('express');
const http = require('http');
const path = require('path');
const { Server } = require('socket.io');
const config = require('./config');
const security = require('./security');
const { registerRoutes } = require('./routes');
const { initTelegramBot } = require('./telegramBot');
const downloader = require('./downloader');
const { plainSearchText } = require('./helpers');
const { catalogVariants, norm } = require('./trackNames');
const catalog = require('./catalog');

const { log } = logger;
require('./privateFiles').harden(); // fichiers à secrets d'une ancienne version : refermés (0600)

const app = express();
const server = http.createServer(app);
server.requestTimeout = 30 * 60 * 1000; // l'envoi d'un gros fichier audio peut dépasser les 5 min par défaut de Node
// allowRequest : une connexion temps réel n'est acceptée qu'avec une session valide (voir security.js)
const io = new Server(server, { allowRequest: security.socketAllowRequest });
downloader.setSocketServer(io);
require('./tools').setSocketServer(io); // page Outils : sortie des outils en direct

// Une erreur imprévue ne doit pas arrêter le serveur
process.on('uncaughtException', (err) => {
  console.error('💥 Erreur non interceptée (Uncaught Exception) :', err);
});
process.on('unhandledRejection', (reason) => {
  console.error('💥 Promesse rejetée non gérée :', reason);
});

// --- Temps réel : l'interface reçoit l'état des téléchargements via Socket.IO ---
downloader.configureAutoSleep({
  countClients: () => io.engine.clientsCount,
  isEnabled: () => require('./settingsStore').getSoulseekSettings().autoSleep
});

io.on('connection', (socket) => {
  log(`${i18n.t('log.web_client_connected_id_x', socket.id)}`);
  security.watchLive(socket.request, () => socket.conn.close()); // session fermée : le temps réel s'arrête (et se rouvre seul si une nouvelle session existe)
  downloader.autoSleepClientConnected(); // veille automatique (Réglages > Téléchargements) : réveille slskd si besoin
  socket.on('disconnect', () => setImmediate(downloader.autoSleepClientDisconnected));
  socket.emit('downloads_state', downloader.getFormattedDownloadsState());
  socket.on('get-downloads', () => {
    socket.emit('downloads_state', downloader.getFormattedDownloadsState());
  });
});

// --- Sécurité : en-têtes, authentification, anti-CSRF, limitation de débit (dans cet ordre, avant tout le reste) ---
app.disable('x-powered-by');
app.set('trust proxy', security.trustProxy());
app.use(security.securityHeaders);
app.use(security.noticeProxy);
app.use(security.noStore); // connexion, sessions, réglages, logs : jamais gardés en cache, même les refus
const perf = require('./perf'); // temps de réponse et serveur bloqué (logs 🐢 / 🧱, récapitulatif : /api/diagnostics/perf)
app.use(perf.middleware);
app.use(require('./i18n').middleware); // installation : textes du serveur dans la langue choisie à l'écran
perf.watchEventLoop();
// API externe pour d'autres applications (ex. l'extension Firefox) : protégée par une clé d'API, donc AVANT la connexion du site et l'anti-CSRF
// (appel de serveur à serveur, sans cookie). Voir src/extApi.js ; clés : Réglages › Sécurité.
const extApi = require('./extApi');
app.use('/api/ext/v1', extApi.createRouter());
const setupWizard = require('./setupWizard');
app.use(setupWizard.gate); // tant que l'installation n'est pas faite : tout renvoie vers l'assistant /setup (protégé par un code affiché dans les logs)
app.use(security.authMiddleware);
app.use(security.csrfGuard);
app.use(security.watchStream); // écoute en cours : coupée avec la session

// NB : dans app.use('/api', ...), req.path est relatif au point de montage (« /cover », pas « /api/cover »)
// Pochettes et écoute des morceaux de la bibliothèque (lecteur, outil Playlists, Historique) : une longue liste de titres
// demande des centaines d'images, et l'écoute d'un titre converti des dizaines de segments. Comptées à part, pour ne
// jamais bloquer le reste de l'API (état de slskd, téléchargements…).
const isListening = (req) => /^\/(playlists\/(stream|hls)|history\/stream)/.test(req.path);            // écoute
// Envoi de fichiers : un dossier entier, ou un gros fichier en petits morceaux (proxy limité à 1 Mo), fait beaucoup de requêtes
const isUpload = (req) => /^\/upload\/(file|result)/.test(req.path);
const isHeavyAsset = (req) => /^\/(cover|proxy|soundcloud|upload|playlists\/art|history\/cover)/.test(req.path) && !isUpload(req);
app.use('/api', security.rateLimit({ windowMs: 60 * 1000, max: 600, skip: (req) => !isHeavyAsset(req) })); // pochettes / extraits
// Écoute : ces requêtes arrivent ici déjà connectées (la connexion est vérifiée plus haut). Pas de limite ordinaire,
// pour ne jamais couper une écoute : seulement un plafond de sécurité très large contre une boucle qui s'emballerait
// (une écoute normale, sauts et segments compris, en est très loin).
app.use('/api', security.rateLimit({ windowMs: 60 * 1000, max: 3000, skip: (req) => !isListening(req) }));
app.use('/api', security.rateLimit({ windowMs: 60 * 1000, max: 240, skip: (req) => isHeavyAsset(req) || isListening(req) || isUpload(req) })); // le reste de l'API
app.use('/api', security.rateLimit({ windowMs: 60 * 1000, max: 3000, skip: (req) => !isUpload(req) }));
app.use('/api/slskd', security.rateLimit({ windowMs: 60 * 1000, max: 60 }));                               // actions Soulseek

// --- Fichiers statiques et API ---
// hls.js (lecture des extraits SoundCloud) est servi depuis node_modules ; le .map évite un avertissement Firefox
const hlsDist = path.join(__dirname, '../node_modules/hls.js/dist');
// Vues, CSS et JavaScript partent compressés (gzip) quand le navigateur l'accepte : voir staticGzip.js
const { staticGzip, sendGzipped } = require('./staticGzip');
app.use('/js/hls.min.js', staticGzip(path.join(hlsDist, 'hls.min.js')));
app.use('/js/hls.min.js', express.static(path.join(hlsDist, 'hls.min.js')));
app.use('/js/hls.min.js.map', express.static(path.join(hlsDist, 'hls.min.js.map')));

app.use(express.json({ limit: '200kb' }));
security.registerAuthRoutes(app); // page /login, connexion, déconnexion, sessions (voir security.js et sessions.js)
require('./i18n').registerI18nRoutes(app);
perf.register(app); // GET /api/diagnostics/perf (connecté) // langue de l'interface : /i18n.js (dictionnaire + moteur), /api/languages
// Polices et icônes (fichiers qui ne changent pas) : gardées 30 jours par le navigateur, plus de revalidation à chaque page
app.use('/fonts', express.static(path.join(config.PUBLIC_DIR, 'fonts'), { maxAge: '30d', immutable: true }));
// Version light (/lite) : sa feuille de style et son script changent d'adresse à chaque version (?v=…), le navigateur
// peut donc les garder une semaine sans redemander (utile sur une connexion lente)
app.use('/lite/assets', staticGzip(path.join(config.PUBLIC_DIR, 'lite', 'assets'), { maxAge: '7d' }));
app.use('/lite/assets', express.static(path.join(config.PUBLIC_DIR, 'lite', 'assets'), { maxAge: '7d' }));
app.use('/vendor', staticGzip(path.join(config.PUBLIC_DIR, 'vendor'), { maxAge: '30d', immutable: true }));
app.use('/vendor', express.static(path.join(config.PUBLIC_DIR, 'vendor'), { maxAge: '30d', immutable: true }));
// Anciennes adresses françaises (favoris, liens partagés) : redirigées vers les adresses anglaises (voir legacyUrls.js)
require('./legacyUrls').registerLegacyRedirects(app);
{ // Anciennes pages légères en français laissées par une mise à jour par copie : retirées (adresses redirigées ci-dessus)
  const gone = require('./legacyUrls').removeObsoleteLitePages(config.PUBLIC_DIR);
  if (gone.length) console.log(i18n.t('log.obsolete_lite_pages_removed_x', gone.join(', ')));
}
// Lecteur maison (/player) : une page à part (application installable), qui gère elle-même ses vues
const PLAYER_PAGE = /^\/player(?:\/(?:search|library|offline|album|artist|playlist|catalog|stats|new-releases|releases|recap|custom|recommended|rediscover|mixes|diagnostics|podcasts|downloads)(?:\/[^/]+)?)?\/?$/;
// Son service worker couvre aussi l'adresse « /player » sans barre finale (en-tête Service-Worker-Allowed)
app.get('/player/sw.js', (req, res) => {
  res.set({ 'Service-Worker-Allowed': '/player', 'Cache-Control': 'no-cache' });
  res.type('application/javascript').sendFile(path.join(config.PUBLIC_DIR, 'player', 'sw.js'));
});
app.get(PLAYER_PAGE, (req, res) => {
  const playerFile = path.join(config.PUBLIC_DIR, 'player', 'index.html');
  res.set('Cache-Control', 'no-cache');
  if (!sendGzipped(req, res, playerFile)) res.sendFile(playerFile);
});
app.use(staticGzip(config.PUBLIC_DIR, { maxAge: 0 }));
app.use(express.static(config.PUBLIC_DIR, { etag: true, lastModified: true, maxAge: 0 }));

logger.registerLogRoutes(app);
setupWizard.registerSetupRoutes(app); // /api/setup/… (assistant d'installation)
registerRoutes(app);
require('./podcasts').startSchedule(); // podcasts : nouveaux épisodes vérifiés chaque nuit
require('./settingsRoutes').registerSettingsRoutes(app); // page Réglages (roue crantée)
require('./tools').registerToolsRoutes(app); // page Outils (gestion de la bibliothèque, Beets, serveur multimédia)
require('./accentIcons').registerIconRoutes(app); // icônes (onglet, écran d'accueil) dans la couleur d'accentuation
require('./themes').registerThemeRoutes(app); // thèmes installés (dossier themes/) : CSS, polices et images
const plugins = require('./plugins'); // plugins installés (dossier plugins/) : voir plugins.js et docs/PLUGINS.md
plugins.registerPluginRoutes(app);
plugins.setIo(io); // événements des plugins aussi envoyés aux navigateurs (app.on)
const pluginsLoaded = plugins.loadServerPlugins(); // partie serveur des plugins activés

// Application mono-page : toute autre URL renvoie index.html (le routeur JS affiche la bonne vue)
app.get(/.*/, (req, res) => {
  if (req.path.startsWith('/api')) {
    return res.status(404).json({ error: 'Route API introuvable' });
  }
  const indexFile = path.join(config.PUBLIC_DIR, 'index.html');
  if (!sendGzipped(req, res, indexFile)) res.sendFile(indexFile);
});

// Erreur imprévue dans une route (JSON mal formé, corps trop gros, bug…) : même code HTTP qu'avant, mais un message court
// au lieu de la page d'erreur d'Express, qui montrait la pile d'appels (noms de fichiers et chemins du serveur).
// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  const status = Number(err.status || err.statusCode) >= 400 && Number(err.status || err.statusCode) < 600 ? Number(err.status || err.statusCode) : 500;
  if (status >= 500) log(`${i18n.t('log.error_x_x_x', req.method, req.path, err.stack || err.message)}`);
  if (res.headersSent) return req.socket.destroy();
  const message = status === 413 ? 'Requête trop volumineuse.' : status === 400 ? 'Requête invalide.' : 'Erreur interne du serveur.';
  if (req.path.startsWith('/api')) return res.status(status).json({ error: message });
  return res.status(status).type('text').send(message);
});

// =============================================================================
// BOT TELEGRAM : branchement sur le moteur de téléchargement
// =============================================================================

/**
 * Un résultat correspond-il vraiment au texte cherché ? La recherche libre de Deezer est très large : pour « Muster Men
 * London & Tina » (morceau absent de Deezer) elle renvoie des titres sans aucun rapport. On garde un résultat si au moins la
 * moitié des mots cherchés se retrouvent dans « artiste titre album » (ordre indifférent).
 */
function isRelevantResult(item, query) {
  const wanted = norm(query).split(' ').filter(Boolean);
  if (wanted.length === 0) return true;
  const have = new Set(norm(`${item.artist} ${item.title} ${item.remix || ''} ${item.album || ''} ${item.searchText || ''}`).split(' ').filter(Boolean));
  return wanted.filter((word) => have.has(word)).length / wanted.length >= 0.5;
}

/** Fiche de la recherche unifiée (celle du site) -> élément de la liste Telegram. */
function toBotItem(result) {
  const noisy = result.source === 'soundcloud' || Boolean(result.isVideo); // titre non officiel : artiste souvent inconnu, texte nettoyé à part
  return {
    type: result.type,
    id: result.id,
    artist: result.artistIsAccount ? '' : (result.artist || ''),
    title: result.title || '',
    album: result.album || '',
    remix: '',
    source: result.source,
    noisy,
    searchText: noisy ? (result.searchText || '') : ''
  };
}

/**
 * Recherche proposée à l'utilisateur dans Telegram : la MÊME recherche unifiée que le site (Deezer, MusicBrainz, SoundCloud,
 * YouTube Music), avec ses relances sur des versions nettoyées du texte.
 *   1. recherche unifiée sur le texte (avec `hint` = { artist, title } quand on les connaît : lien analysé), résultats filtrés
 *      (voir isRelevantResult) ;
 *   2. si rien de pertinent : relance sur des versions plus propres du texte ;
 *   3. sinon un seul élément « raw » : lancer la recherche Soulseek directement avec le texte (comme sur le site pour une fiche
 *      SoundCloud / vidéo : mots du texte, ordre indifférent, puis liste « Échecs »).
 * Le tableau renvoyé porte `searchInfo` = { original, used, why } quand une version nettoyée a servi, `rawOnly` pour le dernier cas.
 */
async function searchForTelegram(query, hint = {}) {
  const variants = catalogVariants(query, hint);

  const unified = async (text, extra = {}) => {
    try {
      const { results, info } = await catalog.smartSearch(text, { type: 'track', ...extra });
      const items = results.map(toBotItem).filter((item) => item.title && isRelevantResult(item, text)).slice(0, 20);
      if (items.length && info) items.searchInfo = info;
      return items;
    } catch (err) {
      log(`${i18n.t('log.telegram_unified_search_not_possible_for', text, err.message)}`);
      return [];
    }
  };

  const direct = await unified(query, { hint });
  if (direct.length) return direct;

  const tried = new Set([query.trim().toLowerCase()]);
  for (const variant of variants) {
    const key = variant.text.trim().toLowerCase();
    if (tried.has(key)) continue; // même texte (seule la syntaxe Deezer / MusicBrainz change) : déjà cherché
    tried.add(key);
    const found = await unified(variant.text);
    if (found.length) {
      log(`${i18n.t('log.telegram_nothing_relevant_for_x_retried', query, variant.text, variant.why)}`);
      if (variant.text.trim().toLowerCase() !== query.trim().toLowerCase()) {
        found.searchInfo = { original: query, used: variant.text, why: variant.why };
      }
      return found;
    }
  }

  log(`${i18n.t('log.telegram_no_record_matches_x_direct', query)}`);
  const rawOnly = [{ type: 'track', id: 'raw', artist: '', title: String(query).trim(), album: '', remix: '', raw: true, noisy: true, searchText: '' }];
  rawOnly.rawOnly = true;
  return rawOnly;
}

/**
 * Lance le téléchargement Soulseek d'un élément choisi dans Telegram.
 * Le moteur (downloader.autoDownloadWithFallback) retente seul avec des recherches plus propres si rien n'est trouvé ;
 * si rien n'est trouvé du tout, la demande est gardée dans la liste « Échecs » pour être réessayée plus tard.
 * @returns {Promise<{success: boolean, message: string, retriedWith?: string, nextAttemptAt?: number, attempts?: number}>}
 */
async function startDownloadFromTelegram({ artist, title, album, type, qualityMode, telegramChatId, onRetry, noisy = false, fallbackQueries = [] }) {
  const mainTitle = type === 'album' ? (album || title) : title;
  const queryText = `${artist} ${mainTitle}`.trim();
  log(`${i18n.t('log.telegram_request_received_x', queryText)}`);

  try {
    const { data } = await downloader.slskdApi.post('/api/v0/searches', { searchText: plainSearchText(queryText) });
    const searchId = data?.id || data?.Id;
    if (!searchId) throw new Error('Impossible de créer la recherche sur Slskd (ID non reçu).');
    log(`${i18n.t('log.telegram_search_created_on_slskd_with', searchId, queryText)}`);

    const result = await downloader.autoDownloadWithFallback(searchId, {
      searchText: queryText, searchQuery: queryText, query: queryText, mode: type, qualityMode: qualityMode || 'greater',
      meta: { artist, title, album, telegramChatId, scOnly: Boolean(noisy), fallbackQueries: fallbackQueries.map((t) => String(t || '').replace(/\s+/g, ' ').trim().slice(0, 200)).filter(Boolean) }, origin: 'telegram', onRetry
    });

    const retriedWith = result.usedQuery && result.usedQuery !== queryText ? result.usedQuery : undefined;
    log(`${i18n.t('log.x_telegram_x', result.success ? '✅' : '❌', result.message)}`);
    return retriedWith ? { ...result, retriedWith } : result;
  } catch (err) {
    log(`${i18n.t('log.telegram_auto_download_error_x', err.message)}`);
    return { success: false, message: `Erreur technique : ${err.message}` };
  }
}

// =============================================================================
// DÉMARRAGE
// =============================================================================

// Un seul serveur par dossier data/ (src/instanceLock.js) : vérifié avant d'écouter et de lancer les tâches de fond
require('./instanceLock').acquire().then((state) => {
  if (state === 'taken') { log(i18n.t('log.another_musicamp_uses_this_folder_x', require('path').dirname(require('./instanceLock').FILE))); process.exit(1); }
  server.listen(config.PORT, started);
});
function started() {
  log(`${i18n.t('log.musicamp_server_listening_on_port_x', config.PORT)}`);
  security.logSecurityStatus();
  { const old = require('./settingsRoutes').nodeNotice(); if (old) log(i18n.t(old.docker ? 'log.node_outdated_docker_x' : 'log.node_outdated_x', old.version)); } // image à reconstruire (dit aussi dans les Réglages)
  setupWizard.start(); // nouvelle installation : affiche le code d'installation dans les logs
  downloader.checkSlskdConnection();
  downloader.startDownloadWatcher();
  extApi.start(); // API externe : reprend les demandes restées en file
  require('./failureDigest').start(); // résumé périodique des échecs par mail (Réglages > Téléchargements)
  require('./playlistFollow').start(); // morceaux déplacés par un outil : remis dans leurs playlists une fois rescannés
  require('./playerLibrary').startNightlyListening(); // la nuit : historique d'écoute de Plex, recommandations
  require('./playerLibrary').startPlaylistWarmup(); // grosses playlists lues d'avance : leur page s'ouvre aussitôt
  require('./playerLibrary').startFeaturesCleanup(); // analyse des titres : numéros disparus du serveur retirés (une fois par jour)
  downloader.startFailureRetries(); // réessaie les recherches sans résultat (voir failedStore.js)
  require('./batchImport').resume(); // reprend la file d'import par lot si elle n'était pas terminée (voir batchImport.js)
  require('./localUpload').cleanupStale(); // efface les envois de fichiers abandonnés (plus de 24 h)
  require('./coverCleanup').startCoverCleanup(); // supprime les pochettes de plus de X jours (voir coverCleanup.js)
  require('./slskdSearchCleanup').start(); // supprime de slskd les recherches de MusicAmp de plus de 6 h (voir slskdSearchCleanup.js)
  require('./playerLibrary').startNewReleasesSchedule(); // nouveautés des artistes du lecteur : chaque nuit vers 4 h (voir newReleases.js)
  initTelegramBot({
    performInternalSearch: searchForTelegram,
    triggerDownload: startDownloadFromTelegram
  });
  pluginsLoaded.then(() => {
    plugins.emit('app:ready', {});
    require('./telegramBot').publishPluginCommands(); // commandes Telegram des plugins : dans le menu « / » du bot
  });
}

module.exports = {
  executeAutoDownloadSearch: downloader.executeAutoDownloadSearch,
  handleAlbumDownloadFailure: downloader.handleAlbumDownloadFailure
};
