/**
 * Routes HTTP de l'API (tout ce qui commence par /api, sauf les logs : voir logger.js).
 *
 *   Pochettes & proxys    /api/cover  /api/proxy/preview  /api/proxy/hls-key  /api/soundcloud/preview
 *   Catalogue             /api/search  /api/metadata  /api/artist/search  /api/artist/:id  /api/album/:id
 *   Soulseek (slskd)      /api/slskd/status  /api/slskd/connection (veille)  /api/slskd/search  /api/slskd/download
 *                         /api/slskd/search/:id/auto-download
 *   Échecs (rien trouvé)  /api/failures  /api/failures/update  /api/failures/retry  /api/failures/remove  /api/failures/retry-selected  /api/failures/remove-many  /api/failures/quality-many  /api/failures/pause
 *   Import par lot        /api/batch  /api/batch/import  /api/batch/export  /api/batch/pause  /api/batch/resume  /api/batch/cancel  /api/batch/clear  /api/batch/retry-errors
 */
const i18n = require('./i18n');
const path = require('path');
const fs = require('fs-extra');
const crypto = require('crypto');
const config = require('./config');
const { log } = require('./logger');
const { HttpError, sleep, plainSearchText, proxyPreviewUrl } = require('./helpers');
const catalog = require('./catalog');
const perfLog = require('./perfLog');
const { safeGet, sandboxProxied } = require('./security');
const { resolveMetadata } = require('./metadata');
const downloader = require('./downloader');
const failures = require('./failedStore');
const batchImport = require('./batchImport');
const localUpload = require('./localUpload');
const libraryProfiles = require('./libraryProfiles');
const libraryMove = require('./libraryMove');
const history = require('./downloadHistory');
const libraryStream = require('./libraryStream'); // écoute des morceaux de la bibliothèque
const plexPlaylists = require('./plexPlaylists');
const express = require('express');
const localAi = require('./localAi'); // assistant local (optionnel)
const mediaServer = require('./mediaServer'); // Plex ou Jellyfin, selon le profil de bibliothèque
const jellyfin = require('./jellyfin');
const emby = require('./emby');
const navidrome = require('./navidrome');
const settings = require('./settingsStore'); // connexion Plex / Jellyfin enregistrée depuis les Réglages
const axios = require('axios');
const { searchAdvanced, getGenres } = require('./advancedSearch');
const { searchElectro } = require('./electro');
const { beatportGenreNames } = require('./beatport');
const { markCoverUsed } = require('./coverCleanup');

const PLACEHOLDER_PATH = path.join(config.PUBLIC_DIR, 'assets', 'placeholder.svg');
const COVER_CACHE_SECONDS = 604800; // 7 jours
const COVER_MAX_BYTES = 10 * 1024 * 1024; // une pochette plus lourde n'en est pas une

fs.ensureDirSync(config.COVER_CACHE_DIR);
require('./coverCleanup').moveOldCoverCache().catch(() => {}); // pochettes de l'ancien emplacement (src/cache/covers) → data/covers

// =============================================================================
// IMPORT PAR LOT : liste de recherches (texte ou lien) traitées plusieurs à la fois
// =============================================================================

function batchStateRoute(req, res) {
  res.json({ success: true, ...batchImport.state({ filter: String(req.query.filter || 'all'), limit: req.query.limit }) });
}

/** Playlists et sets : réponse JSON, erreurs expliquées (HttpError) ou journalisées. */
const importSourcesRoute = (work) => async (req, res) => {
  try {
    res.json({ success: true, result: await work(req) });
  } catch (err) {
    if (err instanceof HttpError) return res.status(err.status).json({ success: false, message: err.message });
    log(`${i18n.t('log.playlists_and_sets_x', err.message)}`);
    res.status(500).json({ success: false, message: err.message });
  }
};

function batchImportRoute(req, res) {
  try {
    const result = batchImport.enqueue(req.body?.items, { mode: req.body?.mode, qualityMode: req.body?.qualityMode, from: req.body?.from === 'player' ? 'player' : '' });
    res.json({ success: true, ...result });
  } catch (err) {
    if (err instanceof HttpError) return res.status(err.status).json({ success: false, message: err.message });
    log(`${i18n.t('log.batch_import_x_2', err.message)}`);
    res.status(500).json({ success: false, message: err.message });
  }
}

/** POST /api/batch/concurrency { concurrency } : nombre de lignes traitées en même temps (1 à 5). */
function batchConcurrencyRoute(req, res) {
  try {
    res.json({ success: true, concurrency: batchImport.setConcurrency(req.body?.concurrency) });
  } catch (err) {
    res.status(400).json({ success: false, message: err.message });
  }
}

/** POST /api/batch/pause et /api/batch/resume : plus aucune nouvelle ligne prise / reprise de la file. */
/** GET /api/batch/export : lignes pas encore lancées (à enregistrer en .json et recharger plus tard dans la page). */
const batchExportRoute = (req, res) => {
  const list = batchImport.exportUnlaunched();
  res.json({ format: 'music-app-import', // nom du format gardé : les fichiers déjà exportés restent reconnus
    version: 1, exportedAt: new Date().toISOString(), count: list.length, items: list });
};
const batchPauseRoute = (req, res) => res.json({ success: true, paused: batchImport.setPaused(true) });
const batchResumeRoute = (req, res) => res.json({ success: true, paused: batchImport.setPaused(false) });
const batchCancelRoute = (req, res) => res.json({ success: true, cancelled: batchImport.cancelPending() });
const batchClearRoute = (req, res) => res.json({ success: true, removed: batchImport.clearFinished() });
// --- Envoi de fichiers depuis l'ordinateur (voir src/localUpload.js) ---
const uploadStateRoute = (req, res) => res.json(localUpload.state());
const uploadStartRoute = (req, res) => res.json({ success: true, id: localUpload.start() });
const uploadFileRoute = async (req, res) => {
  try {
    const { id, key, offset, total } = req.query;
    const out = key ? await localUpload.receivePart(String(id || ''), req.headers['x-file-name'], req, { key: String(key), offset: Number(offset), total: Number(total) })
      : await localUpload.receiveFile(String(id || ''), req.headers['x-file-name'], req);
    if (!out.ok) {
      req.resume(); // on vide le reste du corps pour pouvoir répondre proprement
      return res.status(out.status).json({ error: out.error, received: out.received, busy: out.busy });
    }
    if (key) return res.json({ success: true, received: out.received, complete: Boolean(out.complete) });
    res.json({ success: true, name: out.name, extracted: out.extracted || null });
  } catch (err) {
    if (!res.headersSent) res.status(500).json({ error: err.message });
  }
};
const uploadResultRoute = (req, res) => res.set('Cache-Control', 'no-store').json(localUpload.partResult(String(req.query.id || ''), String(req.query.key || '')));
const uploadDropRoute = async (req, res) => { await localUpload.dropPart(String(req.body?.id || '')); res.json({ success: true }); };
const uploadFinishRoute = (req, res) => {
  const out = localUpload.finish(String(req.body?.id || ''));
  if (!out.ok) return res.status(out.status).json({ error: out.error });
  res.json({ success: true, session: out.session });
};
const uploadCancelRoute = async (req, res) => {
  const out = await localUpload.cancel(String(req.body?.id || ''));
  if (!out.ok) return res.status(out.status).json({ error: out.error });
  res.json({ success: true, session: out.session });
};
const batchRetryErrorsRoute = (req, res) => res.json({ success: true, retried: batchImport.retryErrors() });

/** « Tout relancer » : un essai après l'autre en tâche de fond ; la page est prévenue par socket. */
async function failuresRetryAllRoute(req, res) {
  let result;
  try {
    result = await downloader.retryAllFailures();
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
  const summary = retrySummary(result, { selection: false });
  if (!result.started) return res.status(409).json({ success: false, message: summary.message });
  res.json({ success: true, queued: Boolean(result.queued), count: result.count, skipped: result.skipped, toast: summary.type, message: summary.message });
}

// =============================================================================
// POCHETTES (proxy + cache disque)
// =============================================================================

/** Image de remplacement quand une pochette est introuvable. */
function serveFallback(res, { temporary = false } = {}) {
  res.setHeader('Content-Type', 'image/svg+xml');
  // temporary : la vraie pochette est encore en cours de téléchargement, le navigateur ne doit pas garder ce remplacement
  res.setHeader('Cache-Control', temporary ? 'no-store' : 'private, max-age=86400');
  if (fs.existsSync(PLACEHOLDER_PATH)) return res.sendFile(PLACEHOLDER_PATH);

  return res.send(
    '<svg xmlns="http://www.w3.org/2000/svg" width="300" height="300" viewBox="0 0 24 24" fill="none" stroke="#64748b" stroke-width="1.5">' +
    '<rect width="18" height="18" x="3" y="3" rx="2"/><circle cx="12" cy="12" r="5"/><path d="M12 12v.01"/></svg>'
  );
}

function sendCachedCover(res, cacheFile, contentType) {
  sandboxProxied(res); // contenu d'un autre site servi depuis notre adresse : jamais exécuté s'il est ouvert directement
  res.setHeader('Content-Type', contentType);
  res.setHeader('Cache-Control', `private, max-age=${COVER_CACHE_SECONDS}`);
  return res.sendFile(cacheFile);
}

/**
 * Pochettes : attente maximale avant de répondre par l'image de remplacement. Le navigateur n'ouvre que 6 connexions par
 * site : des pochettes lentes (Cover Art Archive : jusqu'à 9 s mesurées) les occupaient toutes, et la recherche suivante
 * attendait derrière (43 s mesurées sur mobile pour 9 s de serveur). Passé ce délai, le téléchargement continue en
 * arrière-plan et la pochette viendra du cache la fois suivante.
 */
const COVER_WAIT_MS = 3000;
const COVER_MISSING_MS = 24 * 60 * 60 * 1000; // pochette inexistante (404) : pas redemandée avant 24 h
const COVER_RETRY_MS = 10 * 60 * 1000;        // autre échec (délai dépassé…) : nouvel essai possible 10 min plus tard
const coverMisses = new Map();                // url -> date jusqu'à laquelle on ne la redemande pas
const coverJobs = new Map();                  // url -> téléchargement en cours (une seule fois par pochette)

/** Pochette en échec : pas redemandée pendant `ms` (liste plafonnée à 5000 adresses, les plus anciennes partent). */
function noteCoverMiss(url, ms) {
  coverMisses.delete(url);
  coverMisses.set(url, Date.now() + ms);
  if (coverMisses.size > 5000) coverMisses.delete(coverMisses.keys().next().value);
}

/** Télécharge une pochette dans le cache → { ok, contentType } ou { ok: false }. Ne lève jamais d'erreur. */
async function fetchCover(imageUrl, cacheFile, metaFile) {
  const started = Date.now();
  perfLog.coverStarted();
  try {
    const response = await safeGet(imageUrl, {
      responseType: 'arraybuffer',
      timeout: 5000,
      maxContentLength: COVER_MAX_BYTES,
      headers: { 'User-Agent': config.BROWSER_USER_AGENT }
    });
    if (response.status === 200 && response.data) {
      const contentType = response.headers['content-type'] || 'image/jpeg';
      // On écrit d'abord sur le disque, puis on sert le fichier
      await fs.writeFile(cacheFile, response.data);
      await fs.writeJson(metaFile, { contentType });
      perfLog.noteCover(imageUrl, 'ok', Date.now() - started);
      return { ok: true, contentType };
    }
    perfLog.noteCover(imageUrl, 'error', Date.now() - started, `HTTP ${response.status}`);
    noteCoverMiss(imageUrl, COVER_RETRY_MS);
    return { ok: false };
  } catch (error) {
    const status = error.response && error.response.status;
    const kind = error.code === 'ECONNABORTED' || /timeout/i.test(error.message) ? 'délai dépassé' : status ? `HTTP ${status}` : (error.code || 'erreur');
    perfLog.noteCover(imageUrl, 'error', Date.now() - started, kind);
    noteCoverMiss(imageUrl, status === 404 || status === 410 ? COVER_MISSING_MS : COVER_RETRY_MS);
    log(`${i18n.t('log.image_cache_error_x_x', imageUrl, error.message)}`);
    return { ok: false };
  } finally {
    perfLog.coverEnded();
  }
}

/** GET /api/cover?url=... : télécharge une pochette une fois, puis la sert depuis le disque. */
async function coverRoute(req, res) {
  const imageUrl = req.query.url;
  if (!imageUrl || typeof imageUrl !== 'string') return serveFallback(res);

  const cacheFile = path.join(config.COVER_CACHE_DIR, crypto.createHash('md5').update(imageUrl).digest('hex'));
  const metaFile = `${cacheFile}.json`; // mémorise le Content-Type

  if (fs.existsSync(cacheFile) && fs.existsSync(metaFile)) {
    let contentType = 'image/jpeg';
    try {
      contentType = (await fs.readJson(metaFile)).contentType || contentType;
    } catch (e) {
      // métadonnées illisibles : on garde JPEG
    }
    markCoverUsed(cacheFile); // « utilisée aujourd'hui » : elle ne sera pas supprimée par le nettoyage du cache
    perfLog.noteCover(imageUrl, 'cache');
    return sendCachedCover(res, cacheFile, contentType);
  }

  // Échec récent (pochette inexistante, site en panne) : remplacement tout de suite, sans redemander
  const missUntil = coverMisses.get(imageUrl);
  if (missUntil && missUntil > Date.now()) { perfLog.noteCover(imageUrl, 'missing'); return serveFallback(res); }

  let job = coverJobs.get(imageUrl);
  if (job) perfLog.noteCover(imageUrl, 'shared');
  else {
    job = fetchCover(imageUrl, cacheFile, metaFile).finally(() => coverJobs.delete(imageUrl));
    coverJobs.set(imageUrl, job);
  }
  let timer = null;
  const outcome = await Promise.race([job, new Promise((resolve) => { timer = setTimeout(() => resolve(null), COVER_WAIT_MS); })]);
  clearTimeout(timer);
  if (outcome && outcome.ok) return sendCachedCover(res, cacheFile, outcome.contentType);
  if (outcome) return serveFallback(res);
  perfLog.noteCover(imageUrl, 'slow');
  return serveFallback(res, { temporary: true }); // trop long : le téléchargement continue, la pochette viendra du cache
}

// =============================================================================
// PROXYS AUDIO
// =============================================================================

// --- Extraits audio : téléchargés une fois, gardés en mémoire, puis servis depuis la mémoire ---
//
// Pourquoi ne pas simplement relayer le flux ? Le navigateur envoie plusieurs requêtes par extrait
// (et en abandonne quand on change vite de titre). Relayées une à une, elles saturaient le CDN
// de Deezer (erreurs 502). Ici : un seul téléchargement par extrait, quoi qu'il arrive côté navigateur.

const PREVIEW_CACHE_MAX = 40;            // nombre d'extraits gardés (≈ 0,5 Mo chacun)
const PREVIEW_MAX_BYTES = 15 * 1024 * 1024; // on refuse ce qui n'est manifestement pas un extrait
const PREVIEW_TIMEOUT_MS = 15000;
const PREVIEW_ATTEMPTS = 2;              // 1 essai + 1 nouvel essai si le CDN a échoué

const previewCache = new Map();    // url → { buffer, contentType } (le plus ancien en premier)
const previewInflight = new Map(); // url → Promise : évite de télécharger 2 fois le même extrait en parallèle

/** Faut-il retenter ? Oui pour une erreur réseau, un 5xx ou un 429 ; non pour un 403/404. */
function isRetryable(err) {
  const status = err.response?.status;
  return !status || status >= 500 || status === 429;
}

async function downloadPreview(url) {
  let lastError;
  for (let attempt = 1; attempt <= PREVIEW_ATTEMPTS; attempt++) {
    try {
      const response = await safeGet(url, {
        responseType: 'arraybuffer',
        headers: { 'User-Agent': config.BROWSER_USER_AGENT },
        timeout: PREVIEW_TIMEOUT_MS,
        maxContentLength: PREVIEW_MAX_BYTES
      });
      return { buffer: Buffer.from(response.data), contentType: response.headers['content-type'] || 'audio/mpeg' };
    } catch (err) {
      lastError = err;
      if (!isRetryable(err) || attempt === PREVIEW_ATTEMPTS) break;
      await sleep(400);
    }
  }
  throw lastError;
}

/**
 * Renvoie l'extrait (depuis la mémoire si possible).
 * `key` identifie l'extrait dans le cache ; `load` (par défaut : télécharger `key`) le récupère.
 */
function getPreview(key, load = () => downloadPreview(key)) {
  const cached = previewCache.get(key);
  if (cached) {
    previewCache.delete(key); // on le remet en dernier : les plus récemment écoutés restent
    previewCache.set(key, cached);
    return Promise.resolve(cached);
  }

  if (!previewInflight.has(key)) {
    const request = load()
      .then((entry) => {
        previewCache.set(key, entry);
        while (previewCache.size > PREVIEW_CACHE_MAX) previewCache.delete(previewCache.keys().next().value);
        return entry;
      })
      .finally(() => previewInflight.delete(key));
    previewInflight.set(key, request);
  }
  return previewInflight.get(key);
}

/** Envoie un extrait en mémoire, avec « Range » (nécessaire pour avancer dans le morceau). */
function sendPreview(req, res, { buffer, contentType }) {
  const total = buffer.length;

  sandboxProxied(res);
  res.setHeader('Content-Type', contentType);
  res.setHeader('Accept-Ranges', 'bytes');

  const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
  if (!range) {
    res.setHeader('Content-Length', total);
    return res.status(200).end(buffer);
  }

  // « bytes=100-199 », « bytes=100- » (jusqu'à la fin) ou « bytes=-500 » (les 500 derniers octets)
  const start = range[1] === '' ? Math.max(total - Number(range[2]), 0) : Number(range[1]);
  const end = range[1] === '' || range[2] === '' ? total - 1 : Math.min(Number(range[2]), total - 1);
  if (start > end || start >= total) {
    res.setHeader('Content-Range', `bytes */${total}`);
    return res.status(416).end();
  }

  res.setHeader('Content-Range', `bytes ${start}-${end}/${total}`);
  res.setHeader('Content-Length', end - start + 1);
  return res.status(206).end(buffer.subarray(start, end + 1));
}

/** GET /api/proxy/preview?url=... : sert un extrait audio, avec « Range » (nécessaire pour avancer dans le morceau). */
async function previewProxyRoute(req, res) {
  const { url } = req.query;
  if (!url || typeof url !== 'string') {
    return res.status(400).json({ error: 'URL de prévisualisation manquante ou invalide' });
  }

  try {
    return sendPreview(req, res, await getPreview(url));
  } catch (err) {
    const upstream = err.response?.status ? ` (HTTP ${err.response.status})` : '';
    log(`${i18n.t('log.preview_proxy_error_x_x_x', upstream, err.message, url.slice(0, 120))}`);
    if (!res.headersSent) {
      res.status(502).json({ error: "Impossible d'accéder à la prévisualisation audio" });
    }
  }
}

/** GET /api/proxy/hls-key?url=... : relaie la clé de chiffrement AES-128 d'un flux HLS. */
async function hlsKeyProxyRoute(req, res) {
  try {
    const keyUrl = req.query.url;
    if (!keyUrl) return res.status(400).send('URL de clé manquante');

    const response = await safeGet(keyUrl, {
      responseType: 'arraybuffer', // clé binaire de 16 octets
      maxContentLength: 1024,
      timeout: 10000,
      headers: { 'User-Agent': `${config.BROWSER_USER_AGENT} AppleWebKit/537.36` }
    });

    sandboxProxied(res);
    res.setHeader('Content-Type', 'application/octet-stream');
    return res.send(Buffer.from(response.data));
  } catch (err) {
    console.error('Erreur proxy clé HLS :', err.message);
    // Adresse refusée (non autorisée, interne, non-HTTPS…) = requête invalide (400) ; sinon échec côté source (502)
    return res.status(err.response ? 502 : 400).send('Impossible de récupérer la clé HLS');
  }
}

/**
 * GET /api/soundcloud/preview?mediaUrl=... : résout le flux SoundCloud (adresse signée temporaire).
 *  - flux « progressive » : MP3 direct → servi comme un extrait normal (cache + Range) ;
 *  - flux « hls »         : on renvoie le manifeste .m3u8 (lu par hls.js).
 */
const isSoundCloudUrl = (raw) => {
  try {
    const { protocol, hostname } = new URL(raw);
    return protocol === 'https:' && /(^|\.)(soundcloud\.com|sndcdn\.com|soundcloud\.cloud)$/i.test(hostname);
  } catch (e) { return false; }
};
const SOUNDCLOUD_HEADERS = { 'User-Agent': config.BROWSER_USER_AGENT, Origin: 'https://soundcloud.com', Referer: 'https://soundcloud.com/' };

async function soundCloudPreviewRoute(req, res) {
  const { mediaUrl } = req.query;
  if (!mediaUrl || typeof mediaUrl !== 'string') return res.status(400).json({ error: 'URL média SoundCloud requise' });
  // Seulement une adresse de SoundCloud : le client_id de l'application n'est jamais envoyé à un autre site
  if (!isSoundCloudUrl(mediaUrl)) return res.status(400).json({ error: 'URL média SoundCloud requise' });

  /** Demande l'adresse réelle du flux (réessaie avec un client_id neuf si SoundCloud répond 401). */
  const resolveStreamUrl = () => catalog.withSoundCloudClientId(async (clientId) => {
    const target = mediaUrl.includes('client_id=')
      ? mediaUrl
      : `${mediaUrl}${mediaUrl.includes('?') ? '&' : '?'}client_id=${clientId}`;
    const url = (await safeGet(target, { timeout: 10000, headers: SOUNDCLOUD_HEADERS })).data?.url;
    if (!url) throw new HttpError(404, i18n.t('server.soundcloud_audio_stream_not_resolved'));
    return url;
  }, [401, 403, 404]);

  try {
    // …/stream/progressive (titre complet) ou …/preview/progressive (extrait de 30 s)
    if (/\/progressive(\?|$)/.test(mediaUrl)) {
      const entry = await getPreview(`sc:${mediaUrl}`, async () => downloadPreview(await resolveStreamUrl()));
      return sendPreview(req, res, entry);
    }

    const streamUrl = await resolveStreamUrl();
    const manifest = await safeGet(streamUrl, { responseType: 'text', timeout: 10000, maxContentLength: 2 * 1024 * 1024, headers: SOUNDCLOUD_HEADERS });
    // Diagnostic : on note si le flux est chiffré (ligne #EXT-X-KEY), cause possible d'un « keyLoadError » côté lecteur
    const keyLine = String(manifest.data).split('\n').find((line) => line.startsWith('#EXT-X-KEY'));
    log(`${i18n.t('log.soundcloud_hls_stream_x', keyLine ? keyLine.slice(0, 200) : i18n.t('server.not_encrypted'))}`);

    sandboxProxied(res);
    res.setHeader('Content-Type', 'application/vnd.apple.mpegurl'); // requis par hls.js
    return res.send(manifest.data);
  } catch (err) {
    if (err instanceof HttpError) return res.status(err.status).json({ error: err.message });
    const data = err.response?.data;
    const body = data ? ` — ${(typeof data === 'string' ? data : JSON.stringify(data)).slice(0, 200)}` : '';
    log(`${i18n.t('log.soundcloud_proxy_error_x_x_x', err.message, err.config?.url?.slice(0, 90) || '?', body)}`);
    return res.status(502).json({ error: 'Erreur lors de la lecture du flux SoundCloud' });
  }
}

// =============================================================================
// CATALOGUE
// =============================================================================

async function searchRoute(req, res) {
  const { q, type = 'all', offset = 0, sources } = req.query;
  if (!q) return res.status(400).json({ error: 'Recherche vide' });

  // artist / title : facultatifs, envoyés quand on les connaît déjà (lien analysé) pour mieux relancer une recherche sans résultat
  const text = (value) => String(value || '').trim().slice(0, 200);
  const hint = { artist: text(req.query.artist), title: text(req.query.title) };

  try {
    const { results, info, perf } = await catalog.smartSearch(q, { type, offset, sources, hint });
    log(`${i18n.t('log.x_results_returned', results.length)}`);
    perfLog.logSearch(q, perf, results.length);
    // Server-Timing : visible dans les outils de développement du navigateur (onglet Réseau)
    if (perf) res.setHeader('Server-Timing', `sources;dur=${perf.sourcesMs}, merge;dur=${perf.mergeMs}, total;dur=${perf.serverMs}`);
    // searchInfo : présent seulement si le texte tapé a été remplacé par une version nettoyée (affiché au-dessus des résultats)
    const out = { results, perf: perfLog.publicSearchPerf(perf) };
    if (info) out.searchInfo = info;
    return res.json(out);
  } catch (err) {
    log(`${i18n.t('log.global_error_during_the_search_x', err.message)}`);
    return res.status(500).json({ error: 'Erreur lors de la recherche unifiée' });
  }
}

/** GET /api/search/advanced?artist=&album=&title=&yearFrom=&yearTo=&kind=&live=&country=&label=&tag=&official=&type= : recherche par champs (MusicBrainz). */
async function advancedSearchRoute(req, res) {
  try {
    const results = await searchAdvanced(req.query, ['album', 'track'].includes(req.query.type) ? req.query.type : 'all');
    log(`${i18n.t('log.x_results_advanced_search', results.length)}`);
    return res.json({ results, hasMore: false });
  } catch (err) {
    log(`${i18n.t('log.advanced_search_error_x', err.message)}`);
    return res.status(502).json({ error: 'MusicBrainz est injoignable, réessaie dans un instant' });
  }
}

/** GET /api/search/electro?q=&label=&genre=&bpmMin=&bpmMax=&key=&keyCompatible=&strict=&type= : recherche « électro » (Deezer + Beatport + MusicBrainz fusionnés). */
async function electroSearchRoute(req, res) {
  try {
    const { results, info } = await searchElectro(req.query, ['album', 'track'].includes(req.query.type) ? req.query.type : 'all');
    log(`${i18n.t('log.x_results_electronic_search', results.length)}`);
    return res.json({ results, hasMore: false, electroInfo: info });
  } catch (err) {
    log(`${i18n.t('log.electronic_search_error_x', err.message)}`);
    return res.status(502).json({ error: 'Aucune source n\'a répondu, réessaie dans un instant' });
  }
}

/** GET /api/search/electro/genres : genres du mode électro = ceux de Beatport (API configurée), sinon ceux de MusicBrainz. */
async function electroGenresRoute(req, res) {
  try {
    const beatport = await beatportGenreNames();
    if (beatport && beatport.length) return res.json({ genres: beatport, source: 'beatport' });
    return res.json({ genres: await getGenres(), source: 'musicbrainz' });
  } catch (err) {
    log(`${i18n.t('log.genre_list_error_electronic_x', err.message)}`);
    return res.status(500).json({ error: 'Liste des genres indisponible' });
  }
}

/** GET /api/search/genres : liste des genres MusicBrainz (pour la liste déroulante de la recherche avancée). */
async function genresRoute(req, res) {
  try {
    return res.json({ genres: await getGenres() });
  } catch (err) {
    log(`${i18n.t('log.genre_list_error_x', err.message)}`);
    return res.status(500).json({ error: 'Liste des genres indisponible' });
  }
}

async function metadataRoute(req, res) {
  try {
    return res.json(await resolveMetadata(req.query));
  } catch (err) {
    if (err instanceof HttpError) return res.status(err.status).json({ error: err.message });
    log(`${i18n.t('log.api_metadata_error_x', err.message)}`);
    return res.status(500).json({ error: 'Erreur lors de la récupération des métadonnées' });
  }
}

/** GET /api/artist/search?q=nom&title=titre : retrouve un artiste par son nom (via Deezer) et renvoie sa fiche. */
async function artistSearchRoute(req, res) {
  const q = String(req.query.q || '').trim();
  if (!q) return res.status(400).json({ error: 'Nom d\'artiste requis' });

  try {
    const profile = await catalog.getArtistProfileByName(q, String(req.query.title || '').trim());
    if (!profile) return res.status(404).json({ error: 'Artiste introuvable' });
    return res.json(profile);
  } catch (err) {
    console.error('Erreur recherche artiste :', err.message);
    return res.status(500).json({ error: 'Erreur lors de la recherche de l\'artiste' });
  }
}

async function artistRoute(req, res) {
  try {
    const profile = await catalog.getArtistProfile(req.params.id);
    if (!profile) return res.status(404).json({ error: 'Artiste introuvable chez Deezer' });
    return res.json(profile);
  } catch (err) {
    console.error('Erreur API Artist :', err.message);
    return res.status(500).json({ error: 'Erreur lors de la récupération de l\'artiste' });
  }
}

/**
 * GET /api/album/find?artist=&title= : identifiant d'un album du catalogue d'après son nom (lien « album » d'un morceau
 * trouvé sur YouTube Music, Bandcamp ou Beatport, qui n'ont pas de page album ici). 404 s'il est introuvable.
 */
async function albumFindRoute(req, res) {
  const artist = String(req.query.artist || '').trim().slice(0, 200);
  const title = String(req.query.title || '').trim().slice(0, 200);
  if (!title) return res.status(400).json({ error: 'Titre d\'album manquant' });
  try {
    const id = await catalog.findAlbumId(artist, title);
    return id ? res.json({ id }) : res.status(404).json({ error: 'Album introuvable dans le catalogue' });
  } catch (err) {
    log(`${i18n.t('log.album_search_error_x_x_x', artist, title, err.message)}`);
    return res.status(500).json({ error: 'Recherche de l\'album impossible' });
  }
}

/**
 * POST /api/album/find-many { pairs: [{ artist, title }] } : identifiants d'albums pour les liens des résultats de recherche
 * (Deezer seulement, 40 au plus). Réponse { ids: [identifiant ou null, dans l'ordre des paires] }.
 */
async function albumFindManyRoute(req, res) {
  const pairs = (Array.isArray(req.body?.pairs) ? req.body.pairs : []).slice(0, 40)
    .map((p) => ({ artist: String(p?.artist || '').slice(0, 200), title: String(p?.title || '').slice(0, 200) }));
  try {
    const found = await catalog.findAlbumIds(pairs);
    return res.json({ ids: pairs.map((p) => found[catalog.albumKey(p.artist, p.title)] || null) });
  } catch (err) {
    return res.status(500).json({ error: 'Recherche des albums impossible' });
  }
}

/** GET /api/album/:id (ou /api/album/mbid/:mbid) : détails d'un album et de ses pistes. */
async function albumRoute(req, res) {
  try {
    return res.json(await catalog.fetchAlbumDetails(req.params.id || req.params.mbid));
  } catch (error) {
    log(`${i18n.t('log.error_fetching_album_details_x', error.message)}`);
    return res.status(500).json({ error: 'Impossible de charger les détails de l\'album' });
  }
}

// =============================================================================
// SOULSEEK (slskd)
// =============================================================================

/** GET /api/slskd/status : slskd est-il joignable ? (la réponse garde plusieurs alias pour compatibilité) */
async function slskdStatusRoute(req, res) {
  try {
    const { data } = await downloader.fetchSlskdOptions(4000);
    const username = data.soulseek?.username || data.instanceName || 'slskd';

    // Connexion de slskd au réseau Soulseek (pour l'indicateur « en veille ») ; /api/v0/server ne répond pas alors que
    // slskd répond : état « inconnu » (la pastille propose « Reconnecter »), plus « connecté » par défaut
    let soulseek = null;
    try {
      const state = await downloader.getSoulseekState();
      soulseek = { ...state, online: downloader.isSoulseekOnline(state) };
    } catch (e) {
      soulseek = { unknown: true, online: false, httpStatus: e.response ? e.response.status : null };
    }

    return res.json({
      online: true,
      connected: true,
      success: true,
      status: 'ok',
      username,
      instance: username,
      soulseek,
      data: { username, instance: username }
    });
  } catch (err) {
    log(`${i18n.t('log.slskd_api_queried_failed_x', err.message)}`);
    return res.json({ online: false, connected: false, success: false, status: 'error', error: err.message });
  }
}

/** POST /api/slskd/connection { action: 'sleep' | 'wake', force? } : met slskd en veille ou le réactive. */
async function slskdConnectionRoute(req, res) {
  try {
    const { action, force } = req.body || {};
    const state = await downloader.setSoulseekConnection(action, { force: force === true });
    return res.json({ ok: true, soulseek: { ...state, online: downloader.isSoulseekOnline(state) } });
  } catch (err) {
    if (err instanceof HttpError) return res.status(err.status).json({ error: err.message, activeDownloads: err.activeDownloads || 0 });
    const detail = err.response ? `slskd a répondu ${err.response.status}` : err.message;
    log(`${i18n.t('log.can_t_put_slskd_to_sleep', detail)}`);
    return res.status(502).json({ error: `Slskd n'a pas pu changer d'état (${detail}).` });
  }
}

/** POST /api/slskd/search { query } : crée une recherche Soulseek. */
async function slskdSearchRoute(req, res) {
  const { query } = req.body;
  if (!query || typeof query !== 'string' || !query.trim()) {
    return res.status(400).json({ success: false, error: 'Requête manquante ou invalide' });
  }

  const searchText = plainSearchText(query);
  log(`${i18n.t('log.starting_the_soulseek_search_for_x', searchText)}`);

  try {
    await downloader.prepareSoulseekWork(); // réveille slskd s'il dort à cause de la veille automatique
    const response = await downloader.slskdApi.post('/api/v0/searches', { searchText });
    log(`${i18n.t('log.soulseek_search_started_id_x', response.data?.id || i18n.t('server.unknown'))}`);
    return res.json({ success: true, search: response.data });
  } catch (err) {
    const errorMsg = err.response?.data?.message || err.message;
    log(`${i18n.t('log.soulseek_search_error_x', errorMsg)}`);
    return res.status(err.response?.status || 500).json({ success: false, error: errorMsg });
  }
}

/** POST /api/slskd/download { username, files, ... } : télécharge des fichiers précis. */
async function slskdDownloadRoute(req, res) {
  const { username, files } = req.body || {};
  if (!username || !files || !files.length) {
    return res.status(400).json({ success: false, error: 'Username et fichiers requis' });
  }

  log(`${i18n.t('log.download_request_x_file_s_from', files.length, username)}`);

  try {
    await downloader.startManualDownload(req.body);
    log(i18n.t('log.files_added_to_the_slskd_queue'));
    return res.json({ success: true });
  } catch (err) {
    log(`${i18n.t('log.slskd_download_error_x', err.message)}`);
    return res.status(500).json({ success: false, error: err.message });
  }
}

/** POST /api/downloads/delete { id } : supprime de la bibliothèque les fichiers d'un téléchargement terminé. */
async function deleteDownloadRoute(req, res) {
  const id = req.body?.id;
  if (!id || typeof id !== 'string') return res.status(400).json({ error: 'Identifiant requis' });
  try {
    const result = await downloader.deleteDownloadedGroup(id);
    return res.json({ success: true, ...result });
  } catch (err) {
    if (err instanceof HttpError) return res.status(err.status).json({ error: err.message });
    log(`${i18n.t('log.download_deletion_error_x', err.message)}`);
    return res.status(500).json({ error: err.message });
  }
}

/**
 * Outil « Playlists » (page Outils), sur le serveur d'un profil (?profile= ou champ profile ; sinon le profil actif) :
 *   GET    /api/playlists                     playlists modifiables (récentes d'abord) et leur contenu (members)
 *   GET    /api/playlists/search?q=           morceaux et albums de la bibliothèque du serveur
 *   POST   /api/playlists/set                 { playlistId | title, tracks: [id], albums: [id], on } : coche (ajoute ; title :
 *                                             nouvelle playlist créée avec ce premier ajout) ou décoche (retire)
 *   POST   /api/playlists/rename              { id, title }
 *   POST   /api/playlists/delete              { id }
 */
/** Réponse JSON, compressée si elle est longue (une playlist de 2 000 titres : environ 500 Ko → 60 Ko) : utile à distance. */
const gzipAsync = require('util').promisify(require('zlib').gzip);
async function sendJson(req, res, data) {
  const text = JSON.stringify(data);
  if (text.length < 8192 || !/\bgzip\b/i.test(String(req.headers['accept-encoding'] || ''))) return res.type('json').send(text);
  const gz = await gzipAsync(text, { level: 5 });
  res.setHeader('Content-Encoding', 'gzip'); res.vary('Accept-Encoding');
  return res.type('json').send(gz);
}
const playlistRoute = (fn) => async (req, res) => {
  try {
    return await sendJson(req, res, { success: true, ...(await fn(req)) });
  } catch (err) {
    const status = err instanceof HttpError ? err.status : 500;
    if (status >= 500) log(`${i18n.t('log.playlists_x', err.message)}`);
    return res.status(status).json({ success: false, error: err instanceof HttpError ? err.message : 'Erreur inattendue' });
  }
};

/** GET /api/plex/playlists : playlists musicales de Plex (pour le choix « Ajouter à une playlist »). */
async function plexPlaylistsRoute(req, res) {
  if (!plexPlaylists.isConfigured()) return res.json({ configured: false, playlists: [] });
  try {
    return res.json({ configured: true, ...(await plexPlaylists.listPlaylists()) });
  } catch (err) {
    if (err instanceof HttpError) return res.status(err.status).json({ configured: true, error: err.message });
    return res.status(500).json({ error: err.message });
  }
}

/** GET /api/plex/sections : bibliothèques de type musique du serveur Plex (choix de la bibliothèque d'un profil). */
async function plexSectionsRoute(req, res) {
  if (!plexPlaylists.isConfigured()) return res.json({ configured: false, sections: [] });
  try {
    return res.json({ configured: true, sections: await plexPlaylists.listMusicSections() });
  } catch (err) {
    if (err instanceof HttpError) return res.status(err.status).json({ configured: true, sections: [], error: err.message });
    return res.status(500).json({ error: err.message });
  }
}

// --- Profils de bibliothèque (bibliothèque Plex + dossier ; voir src/libraryProfiles.js) ---
const profilesGuard = (fn) => (req, res) => {
  try {
    res.json({ success: true, ...fn(req.body || {}) });
  } catch (err) {
    if (err instanceof libraryProfiles.ProfileError) return res.status(400).json({ error: err.message });
    return res.status(500).json({ error: err.message });
  }
};
const profilesListRoute = (req, res) => res.json(libraryProfiles.view());
/** POST /api/library-profiles/scan { id } : demande au serveur du profil (Plex ou Jellyfin) de scanner sa bibliothèque (sans attendre la fin du scan). */
async function profilesScanRoute(req, res) {
  const profile = libraryProfiles.byId(String((req.body || {}).id || ''));
  if (!profile) return res.status(404).json({ error: 'Profil introuvable' });
  const server = mediaServer.serverOf(profile);
  const label = mediaServer.labelOf(server);
  if (!mediaServer.isConfigured(server)) return res.status(400).json({ error: `${label} n'est pas configuré (${mediaServer.backend(server).envHint}).` });
  const ok = await require('./postProcess').triggerLibraryScan(profile);
  if (!ok) return res.status(502).json({ error: `${label} n'a pas accepté la demande de scan (voir les logs).` });
  return res.json({ success: true, profile: profile.name, sectionId: profile.sectionId, server, serverLabel: label });
}
const profilesCreateRoute = profilesGuard((b) => libraryProfiles.create(b));
const profilesUpdateRoute = profilesGuard((b) => libraryProfiles.update(String(b.id || ''), b));
const profilesDeleteRoute = profilesGuard((b) => libraryProfiles.remove(String(b.id || '')));
const profilesActivateRoute = profilesGuard((b) => libraryProfiles.setActive(String(b.id || '')));
/** POST /api/library-profiles/options { id, lossless?, tagging?, defaultQuality?, qualityFallback?, qualityFallbackWhen? } : réglages propres à un profil. */
const profilesOptionsRoute = profilesGuard((b) => libraryProfiles.setOptions(String(b.id || ''), { lossless: b.lossless, tagging: b.tagging, defaultQuality: b.defaultQuality, qualityFallback: b.qualityFallback, qualityFallbackWhen: b.qualityFallbackWhen, autoGenres: b.autoGenres }));

/**
 * POST /api/plex/playlist/add { groupId | historyIds[] | historyItems[{id, files?}], playlistId | title }
 * Ajoute les fichiers d'un téléchargement (liste en cours ou historique) à une playlist Plex, sans doublon.
 */
async function plexPlaylistAddRoute(req, res) {
  const { groupId, historyIds, historyItems, playlistId, title } = req.body || {};
  const hasIds = Array.isArray(historyIds) && historyIds.length > 0 && historyIds.length <= 5000 && historyIds.every((i) => typeof i === 'string');
  const hasItems = validSelection(historyItems);
  if (typeof groupId !== 'string' && !hasIds && !hasItems) return res.status(400).json({ error: 'Téléchargement requis' });
  if ((playlistId != null && typeof playlistId !== 'string') || (title != null && typeof title !== 'string')) {
    return res.status(400).json({ error: 'Playlist invalide' });
  }
  try {
    const files = typeof groupId === 'string'
      ? downloader.getLibraryFilesOfGroup(groupId)
      : (hasItems ? history.libraryFilesOfSelection(historyItems) : history.libraryFilesOf(historyIds));
    if (files.length === 0) throw new HttpError(409, i18n.t('server.file_location_unknown'));
    const result = await plexPlaylists.addFilesToPlaylist(files, { playlistId, title });
    touchPlaylist('plex', result);
    return res.json({ success: true, ...result });
  } catch (err) {
    if (err instanceof HttpError) return res.status(err.status).json({ error: err.message });
    log(`${i18n.t('log.error_adding_to_a_playlist_plex', err.message)}`);
    return res.status(500).json({ error: err.message });
  }
}

// --- Serveur multimédia (Plex ou Jellyfin) : mêmes fonctions que /api/plex/…, pour le serveur du profil concerné ---

/** Serveur demandé dans la requête ('plex' / 'jellyfin' / 'emby' / 'navidrome') ; Plex par défaut. */
const serverParam = (value) => mediaServer.normalize(String(value || ''));

/** GET /api/media/sections?server=plex|jellyfin : bibliothèques de musique de ce serveur (choix de la bibliothèque d'un profil). */
async function mediaSectionsRoute(req, res) {
  const server = serverParam(req.query.server);
  const base = { server, serverLabel: mediaServer.labelOf(server) };
  if (!mediaServer.isConfigured(server)) return res.json({ ...base, configured: false, sections: [] });
  try {
    return res.json({ ...base, configured: true, sections: await mediaServer.backend(server).listMusicSections() });
  } catch (err) {
    if (err instanceof HttpError) return res.status(err.status).json({ ...base, configured: true, sections: [], error: err.message });
    return res.status(500).json({ error: err.message });
  }
}

/**
 * POST /api/media/connect { server, url, token, user? } : teste la connexion à Plex, Jellyfin ou Navidrome (user + token = mot de passe)
 * puis l'enregistre (Réglages › Bibliothèque,
 * pour un serveur pas encore configuré ou à changer). Rien n'est enregistré si le test échoue. Renvoie ses bibliothèques de musique.
 */
async function mediaConnectRoute(req, res) {
  const body = req.body || {};
  const server = serverParam(body.server);
  const label = mediaServer.labelOf(server);
  const url = String(body.url || '').trim().replace(/\/+$/, '');
  const token = String(body.token || '').trim();
  let parsed = null;
  try { parsed = new URL(url); } catch (e) { /* signalé ci-dessous */ }
  const example = { plex: 'http://192.168.x.x:32400', jellyfin: 'http://192.168.x.x:8096', emby: 'http://192.168.x.x:8096', navidrome: 'http://192.168.x.x:4533' }[server];
  if (!parsed || !['http:', 'https:'].includes(parsed.protocol) || url.length > 300) return res.status(400).json({ error: `Adresse de ${label} invalide (ex. ${example}).` });
  const user = String(body.user || '').trim();
  if (server === 'navidrome' && (!user || user.length > 100 || /[\r\n\0]/.test(user))) return res.status(400).json({ error: 'Identifiant Navidrome manquant.' });
  if (!token || token.length > 200 || /[\r\n\0]/.test(token)) return res.status(400).json({ error: { jellyfin: 'Clé d\'API Jellyfin manquante.', emby: i18n.t('server.emby_api_key_missing'), navidrome: 'Mot de passe Navidrome manquant.' }[server] || 'Token Plex manquant.' });
  try {
    let sections;
    let realPath;
    if (server === 'navidrome') {
      const tested = await navidrome.testConnection({ url, user, password: token });
      sections = tested.music;
      settings.setCore({ navidromeUrl: url, navidromeUser: user, navidromePassword: token });
      realPath = await navidrome.checkRealPath(); // garde le résultat pour les Réglages
    } else if (server === 'jellyfin') {
      const tested = await jellyfin.testConnection({ url, apiKey: token });
      sections = tested.music;
      settings.setCore({ jellyfinUrl: url, jellyfinApiKey: token });
    } else if (server === 'emby') {
      const tested = await emby.testConnection({ url, apiKey: token });
      sections = tested.music;
      settings.setCore({ embyUrl: url, embyApiKey: token });
    } else {
      let data;
      try {
        ({ data } = await axios.get(`${url}/library/sections`, { params: { 'X-Plex-Token': token }, headers: { Accept: 'application/json' }, timeout: 8000 }));
      } catch (err) {
        const status = err.response?.status;
        throw new HttpError(502, status === 401 || status === 403 ? i18n.t('server.plex_refused_this_token') : `${i18n.t('server.plex_does_not_answer_correctly_x', status ? `${i18n.t('home.http_x', status)}` : err.message)}`);
      }
      sections = (data?.MediaContainer?.Directory || []).filter((d) => d.type === 'artist')
        .map((d) => ({ id: String(d.key), title: d.title || `Bibliothèque ${d.key}`, locations: (d.Location || []).map((l) => l.path).filter(Boolean) }));
      settings.setCore({ plexUrl: url, plexToken: token });
    }
    log(`${i18n.t('log.x_connected_from_settings_x_x', label, url, sections.length)}`);
    return res.json({ success: true, server, serverLabel: label, configured: true, sections, ...(realPath ? { realPath } : {}), servers: mediaServer.statusView() });
  } catch (err) {
    if (err instanceof HttpError) return res.status(400).json({ error: err.message });
    if (err instanceof settings.SettingsError) return res.status(400).json({ error: err.message });
    log(`${i18n.t('log.connection_to_x_x', label, err.message)}`);
    return res.status(500).json({ error: 'Erreur interne, réessaie.' });
  }
}

/** POST /api/media/navidrome/check : active (si possible) et vérifie les chemins réels de Navidrome (« Vérifier de nouveau »). */
async function navidromeCheckRoute(req, res) {
  if (!navidrome.isConfigured()) return res.status(400).json({ error: 'Navidrome n\'est pas configuré.' });
  const realPath = await navidrome.checkRealPath();
  return res.json({ success: true, realPath, servers: mediaServer.statusView() });
}

/** Fichiers de la bibliothèque visés par une demande { groupId | historyIds[] | historyItems[] } ; null si la demande est invalide. */
function selectionFiles(body) {
  const { groupId, historyIds, historyItems } = body || {};
  const hasIds = Array.isArray(historyIds) && historyIds.length > 0 && historyIds.length <= 5000 && historyIds.every((i) => typeof i === 'string');
  const hasItems = validSelection(historyItems);
  if (typeof groupId !== 'string' && !hasIds && !hasItems) return null;
  return typeof groupId === 'string'
    ? downloader.getLibraryFilesOfGroup(groupId)
    : (hasItems ? history.libraryFilesOfSelection(historyItems) : history.libraryFilesOf(historyIds));
}

/** Serveur (Plex ou Jellyfin) du profil qui contient ces fichiers (sinon celui du profil actif). */
const serverOfFiles = (files) => mediaServer.serverOf(libraryProfiles.forPath(files[0]));

/**
 * POST /api/media/playlists { groupId | historyIds[] | historyItems[] } : playlists du serveur (Plex ou Jellyfin) qui contient
 * ces fichiers, pour la fenêtre « Ajouter à une playlist ». Même réponse que /api/plex/playlists, avec le serveur en plus.
 */
async function mediaPlaylistsRoute(req, res) {
  try {
    const files = selectionFiles(req.body);
    if (!files) return res.status(400).json({ error: 'Téléchargement requis' });
    if (files.length === 0) throw new HttpError(409, i18n.t('server.file_location_unknown'));
    const server = serverOfFiles(files);
    const base = { server, serverLabel: mediaServer.labelOf(server), envHint: mediaServer.backend(server).envHint };
    if (!mediaServer.isConfigured(server)) return res.json({ ...base, configured: false, playlists: [] });
    return res.json({ ...base, configured: true, ...(await mediaServer.backend(server).listPlaylists()) });
  } catch (err) {
    if (err instanceof HttpError) return res.status(err.status).json({ configured: true, error: err.message });
    return res.status(500).json({ error: err.message });
  }
}

/** POST /api/media/playlist/add : comme /api/plex/playlist/add, sur le serveur (Plex ou Jellyfin) du profil qui contient ces fichiers. */
/**
 * Playlist créée ou complétée depuis le site (historique, téléchargements) : notée comme modifiée dans MusicAmp, pour qu'elle
 * remonte en tête de « modifiées récemment » dans le lecteur (comme une modification faite depuis le lecteur).
 */
function touchPlaylist(server, result) {
  const id = result && result.playlist && result.playlist.id;
  if (!id || !(result.added > 0 || result.playlist.created)) return;
  try { require('./playlistManager').touch(server, String(id)); } catch (e) { /* tri du lecteur : sans gravité */ }
}

async function mediaPlaylistAddRoute(req, res) {
  const { playlistId, title } = req.body || {};
  if ((playlistId != null && typeof playlistId !== 'string') || (title != null && typeof title !== 'string')) {
    return res.status(400).json({ error: 'Playlist invalide' });
  }
  try {
    const files = selectionFiles(req.body);
    if (!files) return res.status(400).json({ error: 'Téléchargement requis' });
    if (files.length === 0) throw new HttpError(409, i18n.t('server.file_location_unknown'));
    const server = serverOfFiles(files);
    const result = await mediaServer.backend(server).addFilesToPlaylist(files, { playlistId, title });
    touchPlaylist(server, result);
    return res.json({ success: true, server, serverLabel: mediaServer.labelOf(server), ...result });
  } catch (err) {
    if (err instanceof HttpError) return res.status(err.status).json({ error: err.message });
    log(`${i18n.t('log.error_adding_to_a_playlist_x', err.message)}`);
    return res.status(500).json({ error: err.message });
  }
}

/** Valide `items` : [{ id, files?: string[] }] (sélection par morceau). */
function validSelection(items) {
  return Array.isArray(items) && items.length > 0 && items.length <= 5000 &&
    items.every((i) => i && typeof i.id === 'string' && (i.files === undefined || (Array.isArray(i.files) && i.files.length <= 5000 && i.files.every((f) => typeof f === 'string'))));
}

/** GET /api/downloads/history : historique des téléchargements terminés. */
function historyListRoute(req, res) {
  return res.json({ items: history.list() });
}

/** POST /api/downloads/history/remove { ids } : enlève des lignes de l'historique, sans toucher aux fichiers. */
function historyRemoveRoute(req, res) {
  if (validSelection(req.body?.items)) return res.json({ success: true, removed: history.removeSelection(req.body.items) });
  const ids = req.body?.ids;
  if (!Array.isArray(ids) || ids.length === 0 || ids.length > 5000 || !ids.every((i) => typeof i === 'string')) {
    return res.status(400).json({ error: 'Liste d\'identifiants requise' });
  }
  return res.json({ success: true, removed: history.removeMany(ids) });
}

/** POST /api/downloads/history/delete { ids } : supprime de la bibliothèque les fichiers de ces lignes, puis les retire de l'historique. */
/** « Ce n'est pas le bon morceau » depuis l'historique : { id, i } (ligne, n° du fichier). Voir wrongTrack.js. */
async function historyWrongRoute(req, res) {
  const id = req.body?.id; const i = Number(req.body?.i) || 0;
  if (typeof id !== 'string' || !id || i < 0 || i > 500) return res.status(400).json({ error: i18n.t('server.invalid_request') });
  try {
    return res.json({ success: true, ...(await require('./wrongTrack').fromHistory(id, i)) });
  } catch (err) {
    log(i18n.t('log.wrong_track_failed_x', err.message));
    return res.status(err.status || 500).json({ error: err.message });
  }
}

async function historyDeleteRoute(req, res) {
  const ids = req.body?.ids;
  const bySelection = validSelection(req.body?.items);
  if (!bySelection && (!Array.isArray(ids) || ids.length === 0 || ids.length > 5000 || !ids.every((i) => typeof i === 'string'))) {
    return res.status(400).json({ error: 'Liste d\'identifiants requise' });
  }
  try {
    const result = bySelection ? await history.deleteSelection(req.body.items) : await history.deleteFiles(ids);
    return res.json({ success: true, ...result });
  } catch (err) {
    log(`${i18n.t('log.error_deleting_from_the_history_x', err.message)}`);
    return res.status(500).json({ error: err.message });
  }
}

/**
 * POST /api/downloads/history/move { items[{id, files?}] | ids[], profileId } : change de profil de bibliothèque
 * (déplace les fichiers vers le dossier du profil cible, met à jour Beets et rescanne Plex).
 */
async function historyMoveRoute(req, res) {
  const { profileId } = req.body || {};
  if (typeof profileId !== 'string' || !libraryProfiles.byId(profileId)) return res.status(400).json({ error: 'Profil de bibliothèque inconnu' });
  const ids = req.body?.ids;
  const bySelection = validSelection(req.body?.items);
  if (!bySelection && (!Array.isArray(ids) || ids.length === 0 || ids.length > 5000 || !ids.every((i) => typeof i === 'string'))) {
    return res.status(400).json({ error: 'Liste d\'identifiants requise' });
  }
  if (libraryMove.isBusy()) return res.status(409).json({ error: 'Un déplacement est déjà en cours, patiente.' });
  try {
    const result = await history.moveSelection(bySelection ? req.body.items : ids.map((id) => ({ id })), profileId);
    return res.json({ success: true, ...result });
  } catch (err) {
    if (err instanceof libraryProfiles.ProfileError) return res.status(400).json({ error: err.message });
    log(`${i18n.t('log.profile_switch_error_x', err.message)}`);
    return res.status(500).json({ error: err.message });
  }
}

/** POST /api/downloads/cancel { id } : arrête un téléchargement en cours. */
async function cancelDownloadRoute(req, res) {
  const id = req.body?.id;
  if (!id || typeof id !== 'string') return res.status(400).json({ error: 'Identifiant requis' });
  try {
    return res.json(await downloader.cancelDownloadGroup(id));
  } catch (err) {
    if (err instanceof HttpError) return res.status(err.status).json({ error: err.message });
    log(`${i18n.t('log.download_cancellation_error_x', err.message)}`);
    return res.status(500).json({ error: err.message });
  }
}

/** POST /api/downloads/wait-forever { id } : ce téléchargement attend la source sans limite de temps. */
function waitForeverRoute(req, res) {
  const id = req.body?.id;
  if (!id || typeof id !== 'string') return res.status(400).json({ error: 'Identifiant requis' });
  try {
    return res.json(downloader.waitForeverGroup(id));
  } catch (err) {
    if (err instanceof HttpError) return res.status(err.status).json({ error: err.message });
    log(`${i18n.t('log.unlimited_wait_error_x', err.message)}`);
    return res.status(500).json({ error: err.message });
  }
}

/** POST /api/slskd/search/:id/auto-download : choisit et lance automatiquement le meilleur résultat. */
async function slskdAutoDownloadRoute(req, res) {
  try {
    return res.json(await downloader.autoDownloadWithFallback(req.params.id, req.body));
  } catch (err) {
    const errorMsg = err.response?.data?.message || err.message;
    log(`${i18n.t('log.slskd_auto_download_error_x', errorMsg)}`);
    return res.status(500).json({ success: false, message: errorMsg });
  }
}

// =============================================================================
// ÉCHECS : recherches sans résultat, réessayées plus tard
// =============================================================================

function failuresListRoute(req, res) {
  // Entrées « téléchargement en cours » dont le téléchargement n'existe plus : remises en attente avant affichage
  try { downloader.releaseStuckFailures(); } catch (e) { /* la liste s'affiche quand même */ }
  // Relance en cours depuis la page : avancement, et place de chaque demande encore dans la file
  const bulk = downloader.getBulkRetryState();
  const place = new Map((bulk?.queue || []).map((id, i) => [id, i + 1]));
  const list = failures.list().map((f) => (place.has(f.id) ? { ...f, queuePos: place.get(f.id) } : f));
  res.json({
    success: true,
    failures: list,
    bulkRunning: Boolean(bulk),
    bulk: bulk ? { total: bulk.total, done: bulk.done, concurrency: bulk.concurrency } : null,
    pause: downloader.getRetryPauseState()
  });
}

function failureIdOf(req, res) {
  const id = typeof req.body?.id === 'string' ? req.body.id : '';
  if (!id || !failures.get(id)) {
    res.status(404).json({ success: false, message: 'Entrée introuvable (déjà retirée ?).' });
    return null;
  }
  return id;
}

function failuresUpdateRoute(req, res) {
  const id = failureIdOf(req, res);
  if (!id) return;
  const hasQuality = typeof req.body.qualityMode === 'string';
  const hasQuery = typeof req.body.query === 'string';
  const hasProfile = typeof req.body.profileId === 'string';
  if (hasProfile && req.body.profileId && !libraryProfiles.byId(req.body.profileId)) return res.status(400).json({ success: false, message: 'Profil de bibliothèque inconnu.' });
  if (!hasQuality && !hasQuery && !hasProfile) return res.status(400).json({ success: false, message: 'Rien à modifier.' });
  if (hasQuery) {
    const query = req.body.query.replace(/\s+/g, ' ').trim();
    if (!query) return res.status(400).json({ success: false, message: 'Le texte de recherche ne peut pas être vide.' });
    if (query.length > 200) return res.status(400).json({ success: false, message: 'Texte trop long (200 caractères maximum).' });
  }
  if (hasQuality) {
    // La qualité est vérifiée avant toute modification : une erreur ne laisse pas la moitié des changements appliquée
    const result = failures.updateQuality(id, req.body.qualityMode);
    if (result === false) return res.status(400).json({ success: false, message: 'Qualité inconnue.' });
    if (result === 'conflict') return res.status(409).json({ success: false, message: 'La même demande existe déjà dans cette qualité, et l\'une des deux est en cours d\'essai : réessaie dans un instant.' });
    if (result && result.merged) {
      // Les deux demandes ont été réunies : les autres changements s'appliquent à celle qui reste
      if (hasQuery) failures.updateQuery(result.merged.id, req.body.query);
      if (hasProfile) failures.updateProfile(result.merged.id, req.body.profileId);
      return res.json({ success: true, merged: true, keptId: result.merged.id, message: 'Cette demande existait déjà dans cette qualité : les deux ont été réunies en une seule.' });
    }
  }
  if (hasQuery) failures.updateQuery(id, req.body.query);
  if (hasProfile) failures.updateProfile(id, req.body.profileId);
  res.json({ success: true });
}

function failuresRemoveRoute(req, res) {
  const id = failureIdOf(req, res);
  if (!id) return;
  failures.remove(id);
  res.json({ success: true });
}

/** « Relancer maintenant » : l'essai peut durer plus d'une minute, la page est prévenue par socket quand il se termine. */
function failuresRetryRoute(req, res) {
  const id = failureIdOf(req, res);
  if (!id) return;
  if (failures.get(id).status === 'retrying') {
    return res.status(409).json({ success: false, message: 'Un essai est déjà en cours.' });
  }
  if (failures.get(id).status === 'downloading') {
    return res.status(409).json({ success: false, message: 'Le téléchargement est déjà en cours.' });
  }
  // « Relancer pour X essais » : la demande a droit à X essais à partir de maintenant (celui-ci compte)
  const attempts = parseAttempts(req.body?.attempts);
  if (attempts === false) return res.status(400).json({ success: false, message: 'Nombre d\'essais invalide (1 à 50).' });
  if (attempts) failures.allowMoreAttempts(id, attempts);
  downloader.retryFailure(id).catch((err) => log(`${i18n.t('log.failure_retry_x_2', err.message)}`));
  res.json({ success: true, message: attempts ? `Essai lancé, ${attempts} essai${attempts > 1 ? 's' : ''} au total.` : 'Essai lancé.' });
}

/** Nombre d'essais demandé : 0 (non précisé), un entier de 1 à 50, ou false si invalide. */
function parseAttempts(value) {
  if (value === undefined || value === null || value === '') return 0;
  const n = Number(value);
  return Number.isInteger(n) && n >= 1 && n <= 50 ? n : false;
}

/**
 * Résumé d'une relance groupée, en une phrase (un seul toast) : ce qui est vraiment parti, mis en file, laissé de côté (et
 * pourquoi), ou impossible. Le type du toast suit : success (tout est parti), warning (en partie, ou en file), error (rien).
 */
function retrySummary(result, { attempts = 0, selection = true } = {}) {
  const n = (k, one, many) => `${k} ${k > 1 ? many : one}`;
  const forEach = attempts ? ` (${n(attempts, 'essai', 'essais')}${result.count > 1 ? ' chacune' : ''})` : '';
  const sk = result.skipped || {};
  const aside = [
    sk.trying ? `${n(sk.trying, 'ignorée', 'ignorées')} (essai déjà en cours)` : '',
    sk.downloading ? `${n(sk.downloading, 'ignorée', 'ignorées')} (téléchargement en cours)` : '',
    sk.planned ? `${n(sk.planned, 'déjà prévue', 'déjà prévues')} (relance en cours ou en file)` : '',
    sk.missing ? `${n(sk.missing, 'introuvable', 'introuvables')} (retirée${sk.missing > 1 ? 's' : ''} entre-temps)` : ''
  ].filter(Boolean);
  const asideText = aside.length ? ` · ${aside.join(' · ')}` : '';
  if (result.started && result.queued) {
    return { type: 'warning', message: `${n(result.count, 'demande mise', 'demandes mises')} en file${forEach} : départ dès la fin de la relance en cours${asideText}.` };
  }
  if (result.started) {
    return { type: aside.length ? 'warning' : 'success', message: `${n(result.count, 'demande relancée', 'demandes relancées')}${forEach}${asideText}.` };
  }
  if (result.applied) return { type: 'warning', message: `${result.message}${asideText}` };
  return { type: 'error', message: `${result.message || (selection ? 'Rien à relancer.' : 'Aucun échec à relancer.')}${asideText}` };
}

const idListOf = (body) => (Array.isArray(body?.ids) ? [...new Set(body.ids.filter((i) => typeof i === 'string'))].slice(0, 500) : []);

/** Relance des échecs cochés (un par un, en tâche de fond), éventuellement « pour X essais ». */
async function failuresRetrySelectedRoute(req, res) {
  const ids = idListOf(req.body);
  if (!ids.length) return res.status(400).json({ success: false, message: 'Aucune demande cochée.' });
  const attempts = parseAttempts(req.body?.attempts);
  if (attempts === false) return res.status(400).json({ success: false, message: 'Nombre d\'essais invalide (1 à 50).' });
  let result;
  try {
    result = await downloader.retryFailures(ids, { attempts });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
  const summary = retrySummary(result, { attempts });
  // Essais accordés mais relance impossible maintenant (Soulseek déconnecté) : pas une erreur, un avertissement
  if (!result.started && result.applied) return res.json({ success: true, warning: true, count: result.count, skipped: result.skipped, toast: summary.type, message: summary.message });
  if (!result.started) return res.status(409).json({ success: false, message: summary.message });
  res.json({ success: true, queued: Boolean(result.queued), count: result.count, skipped: result.skipped, toast: summary.type, message: summary.message });
}

/** Change la qualité des échecs sélectionnés (prochains essais). Ne touche ni aux réglages généraux, ni aux profils. */
function failuresQualityManyRoute(req, res) {
  const ids = idListOf(req.body);
  if (!ids.length) return res.status(400).json({ success: false, message: 'Aucune demande sélectionnée.' });
  const out = failures.updateQualityMany(ids, req.body?.qualityMode);
  if (out === false) return res.status(400).json({ success: false, message: 'Qualité inconnue.' });
  res.json({ success: true, ...out });
}

/** Retire plusieurs échecs d'un coup (celles dont un essai ou un téléchargement est en cours sont ignorées). */
function failuresRemoveManyRoute(req, res) {
  const ids = idListOf(req.body);
  if (!ids.length) return res.status(400).json({ success: false, message: 'Aucune demande cochée.' });
  const { removed, skipped } = failures.removeMany(ids);
  res.json({ success: true, removed, skipped });
}

// =============================================================================

// Whisper invente parfois une phrase de sous-titres sur un silence : retirée
function whisperClean(t) {
  return String(t || '').replace(/(sous-titr\S*|merci d'avoir regard\S*|amara\.org)[^.!?]*[.!?]?/gi, ' ').replace(/[«»"“”]/g, '').replace(/\s+/g, ' ').replace(/[.!?…]+$/, '').trim();
}
function registerRoutes(app) {
  app.get('/api/cover', coverRoute);
  app.get('/api/proxy/preview', previewProxyRoute);
  app.get('/api/proxy/hls-key', hlsKeyProxyRoute);
  app.get('/api/soundcloud/preview', soundCloudPreviewRoute);

  app.get('/api/search', searchRoute);
  // Temps mesurés par le navigateur après une recherche (diagnostic des lenteurs, voir perfLog.js) : écrits dans les logs
  app.post('/api/perf', (req, res) => res.json({ success: perfLog.logClient(req.body || {}) }));
  app.get('/api/search/advanced', advancedSearchRoute);
  app.get('/api/search/electro', electroSearchRoute);
  app.get('/api/search/electro/genres', electroGenresRoute);
  app.get('/api/search/genres', genresRoute);
  app.get('/api/metadata', metadataRoute);
  app.get('/api/artist/search', artistSearchRoute); // avant /:id, sinon « search » serait pris pour un id
  app.get('/api/artist/:id', artistRoute);
  app.get('/api/album/find', albumFindRoute);
  app.post('/api/album/find-many', albumFindManyRoute);
  const playlistManager = require('./playlistManager');
  const podcasts = require('./podcasts');
  app.get('/api/playlists', playlistRoute((req) => playlistManager.list(req.query.profile)));
  app.get('/api/playlists/search', playlistRoute((req) => playlistManager.search(req.query.q, req.query.profile)));
  app.get('/api/playlists/album', playlistRoute((req) => playlistManager.albumTracks(req.query.id, req.query.profile)));
  app.get('/api/playlists/items', playlistRoute((req) => playlistManager.items(req.query.id, req.query.profile)));
  app.post('/api/playlists/remove-entry', playlistRoute((req) => playlistManager.removeEntry(req.body || {})));
  // Écoute dans le lecteur du site : un morceau du serveur (outil Playlists), un fichier de l'historique des téléchargements
  app.get('/api/playlists/stream', (req, res) => {
    // Épisode de podcast (« ep:<id> ») : relayé par podcasts.js, sans serveur multimédia ; même adresse que la musique,
    // pour que le hors ligne du lecteur (service worker, contrôles) le traite de la même façon
    // Téléchargement rangé que le serveur multimédia ne connaît pas encore (« dl:<ligne de l'historique> ») : le fichier lui-même
    if (String(req.query.id || '').startsWith('dl:')) {
      return require('./fileLocator').fileNow(String(req.query.id).slice(3), 0).then((file) => {
        if (!file || !libraryProfiles.ownerOf(file)) return res.status(404).end();
        return req.query.mp3 === '1' ? libraryStream.mp3(req, res, file) : libraryStream.file(req, res, file);
      }).catch(() => { if (!res.headersSent) res.status(500).end(); });
    }
    if (String(req.query.id || '').startsWith('ep:')) return podcasts.stream(req, res, String(req.query.id).slice(3));
    return playlistManager.stream(req, res).catch(() => { if (!res.headersSent) res.status(500).end(); });
  });
  app.get('/api/playlists/hls', (req, res) => playlistManager.plexHls(req, res).catch(() => { if (!res.headersSent) res.status(500).end(); }));

  // Lecteur maison (/player) : parcourir la bibliothèque du serveur ; recherche, pochettes et lecture : adresses ci-dessus
  const playerLibrary = require('./playerLibrary');
  const listens = require('./listens');
  // « Trouver en ligne » du lecteur : mêmes routes que l'API externe (/api/ext/v1 : search, requests, info), avec la session
  app.use('/api/player/online', require('./extApi').createRouter({ session: true }));
  app.get('/api/player/home', playlistRoute((req) => playerLibrary.home(req.query.profile)));
  // Le lecteur vérifie que le serveur répond (après une coupure) : réponse minimale, sans rien demander au serveur de musique
  podcasts.registerRoutes(app); // podcasts : /api/podcasts…
  app.get('/api/player/ping', (req, res) => { res.set('Cache-Control', 'no-store'); res.json({ ok: true }); });
  // MusicAmp avec ou sans serveur multimédia (profil actif) : le site et le lecteur montrent ou expliquent ce qui en dépend.
  // Calculé à chaque demande : brancher un serveur dans les Réglages suffit, sans redémarrer ni réinstaller.
  app.get('/api/library-status', (req, res) => {
    const profile = libraryProfiles.current();
    const server = mediaServer.serverOf(profile);
    res.set('Cache-Control', 'no-store');
    res.json({ hasServer: mediaServer.isConfigured(server), server, label: mediaServer.labelOf(server) });
  });
  app.get('/api/player/track-info', playlistRoute((req) => playerLibrary.trackInfo(req.query.id, req.query.profile)));
  app.get('/api/player/track-details', playlistRoute((req) => playerLibrary.trackDetails(req.query.id, req.query.profile)));
  app.post('/api/player/smart-shuffle', playlistRoute((req) => playerLibrary.smartShuffle(req.body)));
  app.get('/api/player/autoplay', playlistRoute((req) => playerLibrary.autoplayVaried(req.query)));
  app.post('/api/player/like', playlistRoute((req) => playerLibrary.like(req.body)));
  app.post('/api/player/liked/lookup', playlistRoute((req) => playerLibrary.likedLookup(req.body)));
  // Supprimer un titre ou un album (fichiers effacés du disque, entrée Beets retirée, rescan) : confirmation demandée par le lecteur
  app.post('/api/player/delete', playlistRoute((req) => playerLibrary.deleteFiles(req.body || {})));
  app.get('/api/player/artist-tracks', playlistRoute((req) => playerLibrary.artistTracks(req.query.id, req.query.profile)));
  app.post('/api/player/rename-artist', playlistRoute((req) => playerLibrary.renameArtist(req.body || {})));
  app.get('/api/player/rename-artist', playlistRoute(() => playerLibrary.renameStatus()));
  app.post('/api/player/edit-tags', playlistRoute((req) => playerLibrary.editTags(req.body || {})));
  app.get('/api/player/out-of-compilation', playlistRoute((req) => playerLibrary.compilationPreview({ id: req.query.id, profile: req.query.profile })));
  app.post('/api/player/out-of-compilation', playlistRoute((req) => playerLibrary.outOfCompilation(req.body || {})));
  app.post('/api/player/wrong-track', playlistRoute((req) => playerLibrary.wrongTrack(req.body || {})));
  app.get('/api/player/relocate', playlistRoute((req) => playerLibrary.relocate(req.query || {})));
  app.get('/api/player/artist-suggest', playlistRoute((req) => playerLibrary.artistSuggest(req.query.q, req.query.profile)));
  app.get('/api/player/albums', playlistRoute((req) => playerLibrary.albums(req.query)));
  app.get('/api/player/artists', playlistRoute((req) => playerLibrary.artists(req.query)));
  app.get('/api/player/tracks', playlistRoute((req) => playerLibrary.tracks(req.query)));
  app.get('/api/player/tracks/index', playlistRoute((req) => playerLibrary.tracksIndex(req.query)));
  app.get('/api/player/albums/index', playlistRoute((req) => playerLibrary.albumsIndex(req.query)));
  app.get('/api/player/artists/index', playlistRoute((req) => playerLibrary.artistsIndex(req.query)));
  app.get('/api/player/artist/top', playlistRoute((req) => playerLibrary.artistTop(req.query.id, req.query.profile, req.query.fresh === '1', String(req.query.name || ''))));
  app.get('/api/player/artist/named', playlistRoute((req) => playerLibrary.artistByName(req.query.name, req.query.profile)));
  app.get('/api/player/artist/elsewhere', playlistRoute((req) => playerLibrary.artistElsewhere(req.query.id, req.query.profile)));
  app.get('/api/player/artist', playlistRoute((req) => playerLibrary.artist(req.query.id, req.query.profile)));
  app.get('/api/player/album', playlistRoute((req) => playerLibrary.album(req.query.id, req.query.profile)));
  app.get('/api/player/album/missing', playlistRoute((req) => playerLibrary.albumMissing(req.query.id, req.query.profile, { fresh: req.query.fresh === '1' })));
  // Page « Téléchargements » du lecteur : voir src/playerDownloads.js
  const pd = () => require('./playerDownloads');
  app.get('/api/player/downloads', playlistRoute((req) => pd().list({ days: req.query.days, mine: req.query.mine === '1', profile: req.query.profile })));
  app.get('/api/player/downloads/summary', playlistRoute(() => pd().summary()));
  app.get('/api/player/downloads/open', playlistRoute((req) => pd().open(req.query.id)));
  app.post('/api/player/downloads/cancel', playlistRoute((req) => pd().cancel((req.body || {}).id)));
  app.post('/api/player/downloads/retry', playlistRoute((req) => pd().retry((req.body || {}).id, (req.body || {}).quality, (req.body || {}).profile)));
  app.post('/api/player/downloads/remove', playlistRoute((req) => pd().remove((req.body || {}).id)));
  app.post('/api/player/downloads/wait', playlistRoute((req) => pd().wait((req.body || {}).id)));
  app.post('/api/player/downloads/status', playlistRoute((req) => require('./albumMissing').statuses((req.body || {}).tracks)));
  app.get('/api/player/playlist', playlistRoute((req) => playerLibrary.playlist(req.query.id, req.query.profile, req.query.quick === '1')));
  app.get('/api/player/covers', playlistRoute(() => playerLibrary.coverStats()));
  app.post('/api/player/covers/preload', playlistRoute((req) => playerLibrary.preloadCovers(req.body || {})));
  // Écoute terminée : notée dans le journal de MusicAmp (statistiques, rangées de l'accueil), puis comptée par le serveur
  app.post('/api/player/played', playlistRoute((req) => {
    const b = req.body || {};
    if (b.track && typeof b.track === 'object') listens.record({ ...b.track, id: b.id, at: b.at }, b.profile || '');
    return playerLibrary.played(b.id, b.profile);
  }));
  // Dictée (playlist sur mesure) : reconnaissance vocale dans le navigateur (Vosk, open source) ; le serveur fournit
  // la bibliothèque et le modèle de la langue (téléchargé une fois, gardé dans data/voice/)
  const voiceModel = require('./voiceModel');
  app.get('/api/voice/status', (req, res) => res.json(voiceModel.status(req.query.lang)));
  app.post('/api/voice/prepare', (req, res) => voiceModel.prepare((req.body || {}).lang).then((st) => res.json(st)).catch((e) => res.status(500).json({ error: e.message })));
  app.get('/api/voice/model/:lang', (req, res) => {
    const lang = voiceModel.langOf(String(req.params.lang).replace(/\.tar\.gz$/, ''));
    if (!lang || !voiceModel.status(lang).ready) return res.status(404).json({ error: i18n.t('server.model_not_ready_yet') });
    res.set('Cache-Control', 'private, max-age=31536000');
    res.sendFile(voiceModel.fileOf(lang));
  });
  app.get('/api/voice/vosk.js', (req, res) => { res.set({ 'Cache-Control': 'private, max-age=604800', 'Content-Type': 'application/javascript; charset=utf-8' }); res.send(voiceModel.voskAssets().main); });
  app.get('/api/voice/vosk-worker.js', (req, res) => {
    res.set({ 'Cache-Control': 'private, max-age=604800', 'Content-Type': 'application/javascript; charset=utf-8', 'Content-Security-Policy': voiceModel.WORKER_CSP });
    res.removeHeader('Content-Security-Policy-Report-Only');
    res.send(voiceModel.voskAssets().worker);
  });
  // Carnet de corrections de la dictée (« j'ai entendu X » → « je voulais dire Y »), commun à tous les appareils
  const voiceCorrections = require('./voiceCorrections');
  // Assistant local (optionnel) : installation, état, Whisper
  app.get('/api/ai/status', (req, res) => res.json(localAi.status()));
  app.post('/api/ai/install', async (req, res) => res.json(await localAi.install((req.body || {}).feature || undefined)));
  app.post('/api/ai/uninstall', async (req, res) => { try { res.json(await localAi.uninstall((req.body || {}).feature)); } catch (e) { res.status(409).json({ error: e.message }); } });
  app.post('/api/ai/whisper-size', async (req, res) => { try { res.json(await localAi.setWhisperSize(String((req.body || {}).size || ''))); } catch (e) { res.status(409).json({ error: e.message }); } });
  app.post('/api/ai/enabled', (req, res) => res.json(localAi.setEnabled(Boolean((req.body || {}).enabled), (req.body || {}).feature)));
  app.post('/api/voice/whisper', express.raw({ type: 'application/octet-stream', limit: '4mb' }), async (req, res) => {
    try {
      if (!localAi.isOn('whisper')) return res.status(409).json({ error: 'Dictée relue par Whisper non activée.' });
      const raw = await localAi.transcribe(Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0), String(req.query.lang || 'fr'));
      const w = whisperClean(raw); const v = String(req.query.vosk || '').slice(0, 500).trim();
      // Les deux transcriptions sont analysées : on garde celle qui donne le plus de critères et le moins de mots
      // incompris (à égalité : Whisper) ; l'autre est proposée sur la page
      let pick = 'whisper';
      if (v && w) { try { const sw = playerLibrary.promptScore(w, req.query.profile); const sv = playerLibrary.promptScore(v, req.query.profile); if (sv > sw) pick = 'vosk'; log(`${i18n.t('log.whisper_x_x_vosk_x_x', w.slice(0, 80), sw, v.slice(0, 80), sv, pick === 'vosk' ? i18n.t('server.vosk_kept') : i18n.t('server.whisper_kept'))}`); } catch (e) { /* choix impossible : Whisper */ } }
      if (!w) pick = 'vosk';
      res.json({ text: pick === 'whisper' ? w : v, other: pick === 'whisper' ? v : w, pick });
    } catch (e) { log(`${i18n.t('log.whisper_reread_failed_x', e.message)}`); res.status(500).json({ error: e.message }); }
  });
  app.get('/api/voice/corrections', (req, res) => res.json({ items: voiceCorrections.list() }));
  app.post('/api/voice/corrections', (req, res) => { try { res.json(voiceCorrections.add((req.body || {}).heard, (req.body || {}).meant)); } catch (e) { res.status(400).json({ error: e.message }); } });
  app.delete('/api/voice/corrections', (req, res) => res.json(voiceCorrections.remove((req.body || {}).heard || req.query.heard)));
  app.post('/api/player/prompt/parse', playlistRoute((req) => playerLibrary.promptParse(req.body)));
  app.post('/api/player/prompt/suggest', playlistRoute((req) => playerLibrary.promptSuggest(req.body)));
  app.post('/api/player/prompt/generate', playlistRoute((req) => playerLibrary.promptGenerate(req.body)));
  app.get('/api/player/recap', playlistRoute((req) => playerLibrary.recap(req.query.year, req.query.profile)));
  app.get('/api/player/home/mixes', playlistRoute((req) => playerLibrary.mixes(req.query.profile, req.query.all === '1')));
  app.get('/api/player/mix', playlistRoute((req) => playerLibrary.mix(req.query.profile, req.query.id)));
  app.get('/api/player/features-status', playlistRoute((req) => playerLibrary.featuresStatus(req.query.profile)));
  app.get('/api/player/stats', async (req, res) => {
    const d = listens.stats({ period: String(req.query.period || 'month'), profile: String(req.query.profile || '') });
    try { await playerLibrary.statsArtists(d.artists, req.query.profile); } catch (e) { /* serveur injoignable : liens par le nom */ }
    try { Object.assign(d, playerLibrary.stylesOf(d.ids || [], req.query.profile)); } catch (e) { d.styles = []; }
    delete d.ids;
    res.json(d);
  });
  app.get('/api/player/home/recommended', playlistRoute((req) => playerLibrary.recommended(req.query.profile, req.query.all === '1', req.query.mode === 'classic' ? 'classic' : 'varied')));
  // « Recommandés pour toi » : titres et artistes qu'on n'a pas (src/discovery.js), et sorties récentes de ses artistes
  app.get('/api/player/discovery', playlistRoute((req) => playerLibrary.discovery(req.query.profile)));
  app.post('/api/player/discovery/refresh', playlistRoute((req) => playerLibrary.discovery((req.body || {}).profile, { refresh: true })));
  app.post('/api/player/discovery/states', playlistRoute(async (req) => ({ states: await pd().states((req.body || {}).items, (req.body || {}).profile) })));
  app.get('/api/player/releases', playlistRoute((req) => playerLibrary.latestReleases(req.query.profile, { genre: req.query.genre, index: req.query.index, limit: req.query.limit })));
  app.post('/api/player/discovery/more', playlistRoute((req) => playerLibrary.discoveryMore(req.body || {})));
  app.post('/api/player/discovery/drop', playlistRoute((req) => playerLibrary.discoveryDrop(req.body || {})));
  app.post('/api/player/discovery/hide', playlistRoute((req) => playerLibrary.discoveryHide(req.body || {})));
  app.get('/api/player/discovery/preview', async (req, res) => {
    let url = ''; try { url = await require('./discovery').previewOf(req.query.id); } catch (e) { /* Deezer injoignable */ }
    if (!url) return res.status(404).json({ error: i18n.t('player.no_preview_available_for_this_track') });
    res.set('Cache-Control', 'no-store').redirect(302, proxyPreviewUrl(url));
  });
  // Historique d'écoute de Plex dans les statistiques (src/plexHistory.js)
  app.get('/api/player/plex-history', playlistRoute((req) => playerLibrary.plexHistory({ profile: req.query.profile })));
  app.post('/api/player/plex-history', playlistRoute((req) => playerLibrary.plexHistory(req.body || {})));
  app.get('/api/player/home/recommended/measure', playlistRoute((req) => playerLibrary.recommendedMeasure(req.query.profile)));
  // Mix personnalisés (rangée « Tes mixes ») : critères de la playlist sur mesure, recalculés à chaque lecture
  const playerMixes = require('./playerMixes');
  app.get('/api/player/mixes/edit', playlistRoute((req) => { const id = String(req.query.id || ''); const m = playerMixes.get(req.query.profile, id); if (m) return { id: m.id, name: m.name, criteria: m.criteria, replaces: m.replaces || null }; const c = playerLibrary.autoMixCriteria(id); if (!c) throw new Error('Mix introuvable'); return { id: null, replaces: id, name: String(req.query.title || ''), criteria: c }; }));
  app.post('/api/player/mixes', playlistRoute((req) => ({ mix: playerMixes.put(req.query.profile, req.body || {}) })));
  app.delete('/api/player/mixes/:id', playlistRoute((req) => ({ ok: playerMixes.remove(req.query.profile, req.params.id) })));
  app.post('/api/player/mixes/hidden', playlistRoute((req) => playerMixes.setHidden(req.query.profile, String((req.body || {}).id || ''), Boolean((req.body || {}).hidden))));
  app.get('/api/player/home/year-ago', playlistRoute((req) => playerLibrary.yearAgo(req.query.profile)));
  app.get('/api/player/beatport-release/:id', playlistRoute(async (req) => require('./beatport').releaseDetails(req.params.id)));
  app.get('/api/player/home/new-releases', playlistRoute((req) => playerLibrary.newReleases(req.query.profile, { full: req.query.full === '1' })));
  app.get('/api/history/cover', async (req, res) => {
    const file = await require('./fileLocator').fileNow(String(req.query.id || ''), req.query.i).catch(() => null); // déplacé depuis : retrouvé
    if (!file || !libraryProfiles.ownerOf(file) || !(await fs.pathExists(file))) return res.status(404).end();
    return libraryStream.cover(req, res, file, { own: req.query.own === '1' });
  });
  app.get('/api/history/stream', async (req, res) => {
    const file = await require('./fileLocator').fileNow(String(req.query.id || ''), req.query.i).catch(() => null); // déplacé depuis : retrouvé
    // Seulement un fichier rangé dans une des bibliothèques, et qui existe encore
    if (!file || !libraryProfiles.ownerOf(file) || !(await fs.pathExists(file))) return res.status(404).end();
    return req.query.mp3 === '1' ? libraryStream.mp3(req, res, file) : libraryStream.file(req, res, file);
  });
  app.get('/api/playlists/art-revs', (req, res) => { res.set('Cache-Control', 'no-store').json(playlistManager.artRevisions()); });
  app.get('/api/playlists/art', async (req, res) => {
    try {
      const img = await playlistManager.art(req.query.id, req.query.profile, ['big', 'card'].includes(req.query.size) ? req.query.size : 'small');
      sandboxProxied(res);
      res.set('Content-Type', img.type).set('Cache-Control', 'private, max-age=2592000').send(img.data); // 30 jours, comme le cache du serveur
    } catch (err) { res.status(err instanceof HttpError ? err.status : 500).end(); }
  });
  app.post('/api/playlists/set', playlistRoute((req) => playlistManager.set(req.body || {})));
  app.post('/api/playlists/rename', playlistRoute((req) => playlistManager.rename((req.body || {}).id, (req.body || {}).title, (req.body || {}).profile)));
  app.post('/api/playlists/delete', playlistRoute((req) => playlistManager.remove((req.body || {}).id, (req.body || {}).profile))); // avant /api/album/:id (sinon « find » serait pris pour un identifiant)
  app.get('/api/album/:id', albumRoute);
  app.get('/api/album/mbid/:mbid', albumRoute);

  app.get('/api/slskd/status', slskdStatusRoute);
  app.post('/api/slskd/connection', slskdConnectionRoute);
  app.post('/api/slskd/search', slskdSearchRoute);
  app.post('/api/slskd/download', slskdDownloadRoute);
  app.post('/api/downloads/delete', deleteDownloadRoute);
  app.post('/api/downloads/cancel', cancelDownloadRoute);
  app.post('/api/downloads/wait-forever', waitForeverRoute);
  // État des téléchargements à la demande (version light du site, sans temps réel) : le même que celui envoyé par Socket.IO
  app.get('/api/downloads/state', (req, res) => res.json({ items: downloader.getFormattedDownloadsState() }));
  app.get('/api/downloads/history', historyListRoute);
  app.get('/api/plex/playlists', plexPlaylistsRoute);
  app.post('/api/plex/playlist/add', plexPlaylistAddRoute);
  app.get('/api/plex/sections', plexSectionsRoute);
  app.get('/api/media/sections', mediaSectionsRoute);
  app.post('/api/media/connect', mediaConnectRoute);
  app.post('/api/media/navidrome/check', navidromeCheckRoute);
  app.post('/api/media/playlists', mediaPlaylistsRoute);
  app.post('/api/media/playlist/add', mediaPlaylistAddRoute);
  app.get('/api/library-profiles', profilesListRoute);
  app.post('/api/library-profiles/create', profilesCreateRoute);
  app.post('/api/library-profiles/update', profilesUpdateRoute);
  app.post('/api/library-profiles/delete', profilesDeleteRoute);
  app.post('/api/library-profiles/activate', profilesActivateRoute);
  app.post('/api/library-profiles/options', profilesOptionsRoute);
  app.post('/api/library-profiles/scan', profilesScanRoute);
  app.post('/api/downloads/history/remove', historyRemoveRoute);
  app.post('/api/downloads/history/delete', historyDeleteRoute);
  app.post('/api/downloads/history/wrong', historyWrongRoute);
  app.post('/api/downloads/history/move', historyMoveRoute);
  app.post('/api/slskd/search/:id/auto-download', slskdAutoDownloadRoute);
  app.get('/api/failures', failuresListRoute);
  app.post('/api/failures/update', failuresUpdateRoute);
  app.post('/api/failures/retry', failuresRetryRoute);
  app.post('/api/failures/retry-all', failuresRetryAllRoute);
  app.post('/api/failures/remove', failuresRemoveRoute);
  app.post('/api/failures/retry-selected', failuresRetrySelectedRoute);
  app.post('/api/failures/remove-many', failuresRemoveManyRoute);
  app.post('/api/failures/quality-many', failuresQualityManyRoute);
  // Pause / reprise des relances (automatiques et groupées) : les téléchargements en cours continuent
  app.post('/api/failures/pause', (req, res) => {
    if (typeof req.body?.paused !== 'boolean') return res.status(400).json({ success: false, message: 'Demande invalide.' });
    res.json({ success: true, pause: downloader.setRetriesPaused(req.body.paused) });
  });
  app.get('/api/batch', batchStateRoute);
  app.post('/api/batch/import', batchImportRoute);
  // Onglet « Playlists et sets » (bêta) : lire un profil, une playlist ou la tracklist d'un set (voir importSources.js)
  // Chaque lien lu avec succès rejoint l'historique de la page (voir sourceHistory.js)
  // Le même set sur d'autres plateformes : ses morceaux complètent la liste (voir importSources.relatedSets)
  app.post('/api/import-sources/related', importSourcesRoute((req) => require('./importSources').relatedSets({
    service: String(req.body?.service || ''), url: String(req.body?.url || ''), title: String(req.body?.title || ''), subtitle: String(req.body?.subtitle || ''), duration: Number(req.body?.duration) || null })));
  // Exclure (ou rétablir) une version trouvée ailleurs : elle n'est plus proposée pour ce set
  app.post('/api/import-sources/related/exclude', importSourcesRoute((req) => require('./importSources').excludeRelated(
    { url: String(req.body?.origin?.url || ''), title: String(req.body?.origin?.title || ''), duration: Number(req.body?.origin?.duration) || 0 },
    { url: String(req.body?.url || ''), title: String(req.body?.title || ''), service: String(req.body?.service || '') }, req.body?.excluded !== false)));
  app.post('/api/import-sources/inspect', importSourcesRoute(async (req) => {
    const result = await require('./importSources').inspect(req.body?.input);
    require('./sourceHistory').record(req.body?.input, 'inspect', result);
    return result;
  }));
  app.get('/api/import-sources/open', importSourcesRoute(async (req) => {
    const result = await require('./importSources').open(req.query.ref);
    require('./sourceHistory').record(req.query.ref, 'open', result);
    return result;
  }));
  app.get('/api/import-sources/history', importSourcesRoute(() => require('./sourceHistory').list()));
  app.post('/api/import-sources/history/remove', importSourcesRoute((req) => require('./sourceHistory').remove(req.body?.key)));
  // Reconnaissance audio d'un set SoundCloud (bêta) : voir src/setRecognition.js
  app.post('/api/import-sources/recognize', importSourcesRoute((req) => require('./setRecognition').start(req.body?.ref, { again: req.body?.again === true, deep: req.body?.deep !== false })));
  app.get('/api/import-sources/recognize', importSourcesRoute(() => require('./setRecognition').list()));
  // Enregistrement d'un set envoyé depuis l'ordinateur (corps brut) : écrit dans data/set-uploads le temps de l'analyse, puis
  // supprimé (voir setRecognition.startFile). 3 Go au plus ; formats audio courants seulement.
  app.post('/api/import-sources/recognize-file', importSourcesRoute((req) => new Promise((resolve, reject) => {
    const recognition = require('./setRecognition');
    const name = decodeURIComponent(String(req.get('x-file-name') || 'set')).replace(/[\\/]/g, '_').slice(0, 200);
    const ext = (/\.(mp3|flac|wav|aiff?|m4a|aac|ogg|opus|wma|webm|mp4)$/i.exec(name) || [])[1];
    if (!ext) { req.resume(); reject(new HttpError(415, i18n.t('server.set_file_format_not_supported'))); return; }
    const MAX = 3 * 1024 * 1024 * 1024;
    if (Number(req.get('content-length')) > MAX) { req.resume(); reject(new HttpError(413, i18n.t('server.set_file_too_big'))); return; }
    fs.mkdirSync(recognition.UPLOAD_DIR, { recursive: true });
    const file = path.join(recognition.UPLOAD_DIR, `${crypto.randomBytes(8).toString('hex')}.${ext.toLowerCase()}`);
    const out = fs.createWriteStream(file);
    let size = 0; let failed = false;
    const fail = (err) => { if (failed) return; failed = true; out.destroy(); fs.rm(file, { force: true }, () => {}); reject(err); };
    req.on('data', (c) => { size += c.length; if (size > MAX) { req.unpipe(out); req.destroy(); fail(new HttpError(413, i18n.t('server.set_file_too_big'))); } });
    req.on('aborted', () => fail(new HttpError(400, i18n.t('batch.upload_stopped'))));
    out.on('error', (e) => fail(e));
    out.on('finish', () => { if (!failed) recognition.startFile(file, name, { deep: req.query.deep !== '0' }).then(resolve, reject); });
    req.pipe(out);
  })));
  app.get('/api/import-sources/recognize/:id', importSourcesRoute((req) => require('./setRecognition').status(req.params.id)));
  app.post('/api/import-sources/recognize/:id/verdict', importSourcesRoute((req) => require('./setRecognition').setVerdict(req.params.id, { artist: String(req.body?.artist ?? ''), title: String(req.body?.title ?? ''), verdict: req.body?.verdict ?? null })));
  app.post('/api/import-sources/recognize/:id/cancel', importSourcesRoute((req) => require('./setRecognition').cancel(req.params.id)));
  app.post('/api/batch/concurrency', batchConcurrencyRoute);
  app.get('/api/batch/export', batchExportRoute);
  // Recherches en cours (avant le lancement du téléchargement) : liste, et lignes de log d'une demande
  app.get('/api/activity', (req, res) => res.json({ success: true, items: require('./activity').list() }));
  // « Arrêter » une demande pendant sa recherche (avant que le téléchargement démarre) : voir activity.cancel
  app.post('/api/activity/cancel', (req, res) => {
    const ok = require('./activity').cancel((req.body || {}).id);
    res.status(ok ? 200 : 404).json(ok ? { success: true } : { success: false, error: 'Cette recherche est déjà terminée.' });
  });
  app.get('/api/activity/:id', (req, res) => {
    const item = require('./activity').get(req.params.id);
    if (!item) return res.status(404).json({ success: false, message: 'Demande introuvable (terminée depuis plus de 3 minutes ?).' });
    return res.json({ success: true, item });
  });
  app.post('/api/batch/pause', batchPauseRoute);
  app.post('/api/batch/resume', batchResumeRoute);
  app.post('/api/batch/cancel', batchCancelRoute);
  app.post('/api/batch/clear', batchClearRoute);
  app.post('/api/batch/retry-errors', batchRetryErrorsRoute);
  app.get('/api/upload', uploadStateRoute);
  app.post('/api/upload/start', uploadStartRoute);
  app.post('/api/upload/file', uploadFileRoute);
  app.get('/api/upload/result', uploadResultRoute);
  app.post('/api/upload/drop', uploadDropRoute);
  app.post('/api/upload/finish', uploadFinishRoute);
  app.post('/api/upload/cancel', uploadCancelRoute);
}

module.exports = { registerRoutes };
