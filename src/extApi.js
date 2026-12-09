/**
 * API externe : permet à une autre application (ex. fadarr) de chercher un morceau et de le faire télécharger, avec une clé
 * créée dans Réglages › Sécurité › « Accès pour d'autres applications ». Toutes les routes sont sous /api/ext/v1.
 *
 * Authentification : en-tête « Authorization: Bearer <clé> » (ou « X-Api-Key: <clé> »). Jamais dans l'adresse.
 * Ces routes ne passent ni par la connexion du site ni par la protection anti-CSRF : la clé suffit (appel de serveur à serveur,
 * aucun cookie). Une clé ne donne accès qu'à ces routes : pas aux réglages, à la suppression, à la bibliothèque…
 *
 *   GET  /info                        état : nom de la clé, profil de rangement, Soulseek connecté ?
 *   GET  /search?q=texte&limit=20&type=track|album|all   morceaux (par défaut) et / ou albums trouvés dans les catalogues
 *   POST /requests                    { artist, title, album?, year?, cover?, quality: flac|320|mp3, sourceUrl?, query? } → demande de téléchargement
 *                                     (query : texte libre « Artiste - Titre » si l'artiste et le titre ne sont pas séparés ;
 *                                     kind : track (par défaut) ou album, title étant alors le titre de l'album)
 *   GET  /requests?ids=a,b            demandes de cette clé (les plus récentes, ou celles listées)
 *   GET  /requests/:id                une demande
 *
 * État d'une demande : queued (en file) → searching (recherche Soulseek) → downloading → done (rangé dans la bibliothèque),
 * ou waiting (aucune source pour l'instant : dans « Échecs », réessayée automatiquement), failed (abandon / erreur), cancelled.
 * Les fichiers sont rangés par Beets dans le dossier du profil de bibliothèque lié à la clé.
 */
const i18n = require('./i18n');
const express = require('express');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const settings = require('./settingsStore');
const failures = require('./failedStore');
const security = require('./security');
const { log } = require('./logger');
const { transition, afterRestart } = require('./stateMachines'); // états : voir src/stateMachines.js
const { getCachedCoverUrl } = require('./helpers');

const API_VERSION = 1;
const REQUESTS_FILE = process.env.EXT_REQUESTS_FILE || path.join(path.dirname(settings.SETTINGS_FILE), 'ext-requests.json');
const KEEP_MS = 30 * 24 * 3600 * 1000;
const KEEP_MAX = 300;
const CONCURRENCY = 2;             // demandes traitées en même temps (recherche + choix de la source)
const MAX_PENDING_PER_KEY = 30;    // demandes en file / en cours par clé
const QUALITIES = { flac: 'greater', 320: 'exact', mp3: 'lower' };
const QUALITY_ORDER = ['flac', '320', 'mp3'];
const QUALITY_NAMES = { greater: 'FLAC', exact: '320 kbps', lower: 'MP3 < 320 kbps' };
const QUALITY_IDS = { greater: 'flac', exact: '320', lower: 'mp3' }; // qualité par défaut du profil -> identifiant de l'API

/** Qualité par défaut du profil de la clé (Réglages › Bibliothèque › Réglages du profil), en identifiant de l'API. */
function defaultQualityOf(key) {
  const lp = libraryProfiles();
  const p = (key.profileId && lp.byId(key.profileId)) || lp.current();
  return QUALITY_IDS[p.options?.defaultQuality] || 'flac';
}

const loadDownloader = () => require('./downloader'); // chargé à la demande : évite une dépendance circulaire au démarrage
const libraryProfiles = () => require('./libraryProfiles');

class ApiError extends Error {
  constructor(status, message, code) { super(message); this.status = status; this.code = code || ''; }
}

// -----------------------------------------------------------------------------
// Demandes (gardées 30 jours dans data/ext-requests.json)
// -----------------------------------------------------------------------------

let requests = load();

function load() {
  try {
    const parsed = JSON.parse(fs.readFileSync(REQUESTS_FILE, 'utf8'));
    if (!Array.isArray(parsed)) return [];
    // Une demande en cours au moment d'un arrêt de l'appli ne le sera plus : elle repart en file
    return parsed.filter((r) => r && typeof r.id === 'string').map((r) => ({ ...r, status: afterRestart('externalRequest', r.status) }));
  } catch (err) {
    if (err.code !== 'ENOENT') log(`${i18n.t('log.external_api_x_can_t_be', REQUESTS_FILE, err.message)}`);
    return [];
  }
}

function persist() {
  try {
    const limit = Date.now() - KEEP_MS;
    requests = requests.filter((r) => r.updatedAt >= limit || ['queued', 'searching', 'downloading', 'waiting'].includes(r.status)).slice(-KEEP_MAX);
    fs.mkdirSync(path.dirname(REQUESTS_FILE), { recursive: true });
    const tmp = `${REQUESTS_FILE}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(requests, null, 2));
    fs.renameSync(tmp, REQUESTS_FILE);
  } catch (err) {
    log(`${i18n.t('log.external_api_can_t_save_the', err.message)}`);
  }
}

function setState(r, status, message, extra = {}) {
  Object.assign(r, extra, { message, updatedAt: Date.now() });
  transition('externalRequest', r, status);
  persist();
}

/**
 * Demande « en attente d'une relance » : son état réel est dans la liste « Échecs » (entrée retirée à la main, abandonnée…).
 * Lu à chaque consultation : rien à surveiller en tâche de fond.
 */
function refresh(r) {
  if (r.status !== 'waiting' || (!r.key && !r.failureId)) return r;
  const entry = (r.failureId && failures.get(r.failureId)) || (r.key && failures.findByKey(r.key)) || null;
  if (!entry) {
    // Plus dans « Échecs » sans événement « terminé » : retirée à la main (sinon l'événement l'aurait passée en « done »)
    setState(r, 'failed', 'Retirée de la liste des échecs dans MusicAmp.');
    return r;
  }
  if (entry.status === 'downloading' && r.status !== 'downloading') setState(r, 'downloading', 'Source trouvée lors d\'une relance : téléchargement en cours.');
  else {
    const info = failures.list().find((f) => f.id === entry.id);
    if (info?.exhausted) setState(r, 'failed', `Abandonnée après ${info.attempts} essai${info.attempts > 1 ? 's' : ''} : aucune source trouvée.`);
  }
  return r;
}

const publicRequest = (r) => ({
  id: r.id,
  kind: r.kind || 'track',
  artist: r.artist,
  title: r.title,
  album: r.album || '',
  quality: r.quality,
  qualityLabel: QUALITY_NAMES[QUALITIES[r.quality]] || r.quality,
  status: r.status,
  message: r.message || '',
  obtainedQuality: r.obtainedQuality || '',
  sourceUrl: r.sourceUrl || '',
  createdAt: r.createdAt,
  updatedAt: r.updatedAt
});

// -----------------------------------------------------------------------------
// File de traitement
// -----------------------------------------------------------------------------

let running = 0;

function pump() {
  while (running < CONCURRENCY) {
    const next = requests.find((r) => r.status === 'queued');
    if (!next) return;
    running++;
    transition('externalRequest', next, 'searching');
    handle(next).catch((err) => setState(next, 'failed', err.message || 'Erreur inconnue')).finally(() => { running--; pump(); });
  }
}

async function handle(r) {
  const downloader = loadDownloader();
  setState(r, 'searching', 'Recherche sur Soulseek…');
  if (!downloader.isSoulseekOnline(await downloader.getSoulseekState().catch(() => null))) {
    await downloader.prepareSoulseekWork().catch(() => {}); // réveille slskd s'il dort (veille automatique)
  }
  const query = [r.artist, r.title].filter(Boolean).join(' ').trim();
  const searchId = await downloader.startSlskdSearch(query);
  log(`${i18n.t('log.external_api_x_x_x_2', r.keyName, query, QUALITY_NAMES[QUALITIES[r.quality]])}`);
  const result = await downloader.autoDownloadWithFallback(String(searchId), {
    mode: r.kind === 'album' ? 'album' : 'track',
    qualityMode: QUALITIES[r.quality],
    searchText: query,
    origin: 'api',
    profileId: r.profileId || undefined,
    meta: { id: r.sourceId || null, title: r.title, artist: r.artist, album: r.album || '', year: r.year || null, cover: r.cover ? getCachedCoverUrl(r.cover) : '/assets/placeholder.svg', fallbackQueries: [] },
    officialTracks: []
  });
  if (result.success) {
    setState(r, 'downloading', result.message || 'Téléchargement lancé.', { key: result.downloadKey || null });
  } else if (result.failureId) {
    const entry = failures.get(result.failureId);
    setState(r, 'waiting', `${result.message || 'Aucune source pour l\'instant'} — nouvel essai automatique plus tard.`, { key: entry?.key || null, failureId: result.failureId });
  } else if (result.cancelled) {
    setState(r, 'cancelled', result.message || 'Recherche arrêtée.');
  } else {
    setState(r, 'failed', result.message || 'Erreur pendant la recherche.');
  }
}

/** Fins de téléchargement (événements du téléchargeur) : la demande passe à « done », « waiting » ou « cancelled ». */
let listening = false;
function listen() {
  if (listening) return;
  listening = true;
  // L'identité d'une entrée « Échecs » (clé) change si on y modifie la qualité ou le texte : on la recopie à chaque changement,
  // pour que la fin du téléchargement (événement portant la clé) retrouve bien la demande
  failures.onChange(() => {
    let changed = false;
    for (const r of requests) {
      if (r.status !== 'waiting' || !r.failureId) continue;
      const entry = failures.get(r.failureId);
      if (entry && entry.key !== r.key) { r.key = entry.key; changed = true; }
    }
    if (changed) persist();
  });
  const events = loadDownloader().downloadEvents;
  if (!events) return;
  const each = (key, apply) => {
    if (!key) return;
    let changed = false;
    for (const r of requests) {
      if (r.key === key && ['downloading', 'waiting'].includes(r.status)) { apply(r); changed = true; }
    }
    if (changed) persist();
  };
  events.on('finished', ({ key, quality, imported }) => each(key, (r) => {
    transition('externalRequest', r, 'done');
    Object.assign(r, { obtainedQuality: quality || '', updatedAt: Date.now(),
      message: imported ? `Ajouté à la bibliothèque${quality ? ` (${quality})` : ''}.` : 'Téléchargé, mais pas rangé par Beets : voir les logs de MusicAmp.' });
  }));
  events.on('failed', ({ key, reason }) => each(key, (r) => {
    transition('externalRequest', r, 'waiting');
    Object.assign(r, { updatedAt: Date.now(), message: `${reason || 'Transfert échoué'} — nouvel essai automatique plus tard.` });
  }));
  events.on('cancelled', ({ key }) => each(key, (r) => {
    transition('externalRequest', r, 'cancelled');
    Object.assign(r, { updatedAt: Date.now(), message: 'Téléchargement annulé dans MusicAmp.' });
  }));

  // Filet de sécurité : demande « downloading » dont le téléchargement a disparu sans signaler sa fin (serveur redémarré
  // pendant le téléchargement, par exemple). Sans lui, l'application externe attendrait pour toujours.
  const isLost = typeof loadDownloader().lostDownloadWatch === 'function' ? loadDownloader().lostDownloadWatch() : null;
  if (isLost) {
    setInterval(() => {
      for (const r of requests) {
        if (r.status !== 'downloading') continue;
        // Demande suivie dans « Échecs » : c'est cette liste qui sait (elle a son propre filet de sécurité)
        const entry = r.failureId ? failures.get(r.failureId) : null;
        if (entry) {
          if (entry.status !== 'downloading') setState(r, 'waiting', 'Le téléchargement s\'est arrêté sans aboutir : nouvel essai automatique plus tard.');
          continue;
        }
        if (isLost(r.key, r.updatedAt)) setState(r, 'failed', 'Le téléchargement s\'est arrêté sans aboutir (le serveur a sans doute redémarré) : refais la demande.');
      }
    }, 60 * 1000).unref?.();
  }
}

// -----------------------------------------------------------------------------
// Routes
// -----------------------------------------------------------------------------

const text = (v, max = 200) => String(v ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);

/** Clé présentée → clé enregistrée (ou 401). */
function authenticate(req, res, next) {
  const header = String(req.headers.authorization || '');
  const raw = header.startsWith('Bearer ') ? header.slice(7).trim() : String(req.headers['x-api-key'] || '').trim();
  const key = raw ? settings.findApiKey(raw) : null;
  if (!key) {
    if (raw) log(`${i18n.t('log.external_api_key_refused_from_x', req.ip)}`);
    return res.status(401).json({ error: i18n.t('server.api_key_missing_or_invalid'), code: 'bad_key' });
  }
  if (key.profileId && !libraryProfiles().byId(key.profileId)) {
    return res.status(409).json({ error: i18n.t('server.the_library_profile_of_the_key', key.name), code: 'profile_missing' });
  }
  req.apiKey = key;
  return next();
}

const wrap = (fn) => (req, res) => Promise.resolve(fn(req, res)).catch((err) => {
  if (err instanceof ApiError) return res.status(err.status).json({ error: err.message, ...(err.code ? { code: err.code } : {}) });
  log(`${i18n.t('log.external_api_x_x_x', req.method, req.path, err.message)}`);
  return res.status(500).json({ error: i18n.t('server.musicamp_internal_error'), code: 'internal' });
});

function profileOf(key) {
  const lp = libraryProfiles();
  const p = (key.profileId && lp.byId(key.profileId)) || lp.current();
  return { id: p.id, name: p.name, followsActive: !key.profileId };
}

/** Pseudo-clé du lecteur (« Trouver en ligne ») : mêmes routes, mais avec la session du site au lieu d'une clé d'API.
 *  Les demandes vont dans le profil de bibliothèque actif. */
const PLAYER_KEY = Object.freeze({ id: 'player', name: 'Lecteur', profileId: null });

/**
 * @param {{ session?: boolean }} [opts]  session : routes montées APRÈS la connexion du site (/api/player/online),
 *   pour le lecteur ; sans clé d'API, avec la pseudo-clé PLAYER_KEY.
 */
function createRouter({ session = false } = {}) {
  const router = express.Router();
  router.use((req, res, next) => { res.setHeader('Cache-Control', 'no-store'); next(); });
  router.use(security.rateLimit({ windowMs: 60 * 1000, max: 120 }));
  router.use((req, res, next) => {
    if (!settings.isSetupDone()) return res.status(503).json({ error: i18n.t('server.musicamp_is_not_installed_yet'), code: 'not_installed' });
    return next();
  });
  if (session) {
    router.use((req, res, next) => {
      // Bibliothèque affichée par le lecteur sur cet appareil (?profile= ou champ profile) ; sinon le profil actif
      const pid = String(req.query.profile || (req.body && req.body.profile) || '');
      req.apiKey = pid && libraryProfiles().byId(pid) ? { ...PLAYER_KEY, profileId: pid } : PLAYER_KEY;
      next();
    });
  } else router.use(authenticate);
  router.use(express.json({ limit: '20kb' }));

  router.get('/info', wrap(async (req, res) => {
    const downloader = loadDownloader();
    let online = false;
    try { online = downloader.isSoulseekOnline(await downloader.getSoulseekState()); } catch (e) { /* slskd injoignable */ }
    res.json({
      app: settings.getAppName ? settings.getAppName() : 'MusicAmp',
      apiVersion: API_VERSION,
      key: { name: req.apiKey.name },
      profile: profileOf(req.apiKey),
      soulseek: { online },
      qualities: QUALITY_ORDER.map((id) => ({ id, label: QUALITY_NAMES[QUALITIES[id]] })),
      defaultQuality: defaultQualityOf(req.apiKey) // utilisée quand une demande ne précise pas la qualité
    });
  }));

  router.get('/search', wrap(async (req, res) => {
    const q = text(req.query.q, 150);
    if (q.length < 2) throw new ApiError(400, i18n.t('server.search_too_short'));
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 20, 1), 50);
    const type = ['track', 'album', 'all'].includes(req.query.type) ? req.query.type : 'track';
    const { results } = await require('./catalog').smartSearch(q, { type });
    // Pochettes : adresse publique d'origine (celle de notre proxy /api/cover exige d'être connecté à MusicAmp)
    const httpUrl = (u) => {
      let url = String(u || '');
      if (url.startsWith('/api/cover?')) url = new URLSearchParams(url.split('?')[1]).get('url') || '';
      return /^https:\/\//i.test(url) ? url : '';
    };
    res.json({
      results: results.filter((r) => (type === 'all' ? ['track', 'album'].includes(r.type) : r.type === type) && r.title).slice(0, limit).map((r) => ({
        id: String(r.id || ''),
        type: r.type,
        source: r.source || '',
        artist: r.artist || '',
        title: r.title,
        album: r.album || '',
        year: r.year || null,
        cover: httpUrl(r.cover),
        // Lecteur (session) : extrait, comme les résultats de l'accueil du site (servi par /api/proxy/preview)
        ...(session && r.type === 'track' ? { preview: r.preview || r.preview_url || r.deezer_preview || '', previewFallback: r.previewFallback || '' } : {})
      }))
    });
  }));

  router.post('/requests', wrap(async (req, res) => {
    const b = req.body || {};
    let artist = text(b.artist);
    let title = text(b.title);
    // Texte libre (« Artiste - Titre » d'une page web dont on ne sait pas séparer l'artiste du titre) : cherché tel quel
    const free = text(b.query, 200);
    if (!title && free) {
      const m = /^(.+?)\s+[-–—]\s+(.+)$/.exec(free);
      if (m && !artist) { artist = m[1]; title = m[2]; } else title = free;
    }
    if (!title) throw new ApiError(400, i18n.t('server.title_missing'));
    const quality = String(b.quality || defaultQualityOf(req.apiKey)).toLowerCase();
    if (!QUALITIES[quality]) throw new ApiError(400, i18n.t('server.unknown_quality_flac_320_or_mp3'));
    const mine = requests.filter((r) => r.keyId === req.apiKey.id);
    if (mine.filter((r) => ['queued', 'searching'].includes(r.status)).length >= MAX_PENDING_PER_KEY) throw new ApiError(429, i18n.t('server.too_many_requests_waiting_try_again'), 'too_many_pending');
    // Même morceau, même qualité, déjà en cours : on renvoie la demande existante
    const kind = b.kind === 'album' ? 'album' : 'track';
    const same = mine.find((r) => ['queued', 'searching', 'downloading', 'waiting'].includes(r.status)
      && (r.kind || 'track') === kind && r.quality === quality && r.artist.toLowerCase() === artist.toLowerCase() && r.title.toLowerCase() === title.toLowerCase());
    if (same) return res.status(200).json({ request: publicRequest(same), duplicate: true });

    const now = Date.now();
    const r = {
      id: crypto.randomBytes(8).toString('hex'),
      keyId: req.apiKey.id,
      keyName: req.apiKey.name,
      profileId: req.apiKey.profileId || null,
      kind,
      artist, title,
      album: kind === 'album' ? title : text(b.album),
      year: Number.isInteger(b.year) ? b.year : null,
      cover: /^https:\/\//i.test(String(b.cover || '')) ? String(b.cover).slice(0, 500) : '',
      sourceId: text(b.id, 80) || null,
      // Page d'origine (extension du navigateur : vidéo YouTube, page Bandcamp…), pour mémoire
      sourceUrl: /^https:\/\//i.test(String(b.sourceUrl || '')) ? String(b.sourceUrl).slice(0, 500) : '',
      quality,
      status: 'queued',
      message: 'En file d\'attente.',
      createdAt: now,
      updatedAt: now
    };
    requests.push(r);
    persist();
    listen();
    pump();
    res.status(202).json({ request: publicRequest(r) });
  }));

  router.get('/requests', wrap(async (req, res) => {
    const ids = String(req.query.ids || '').split(',').map((s) => s.trim()).filter(Boolean).slice(0, 100);
    let list = requests.filter((r) => r.keyId === req.apiKey.id);
    list = ids.length ? list.filter((r) => ids.includes(r.id)) : list.slice(-50);
    res.json({ requests: list.map(refresh).map(publicRequest).reverse() });
  }));

  router.get('/requests/:id', wrap(async (req, res) => {
    const r = requests.find((x) => x.id === req.params.id && x.keyId === req.apiKey.id);
    if (!r) throw new ApiError(404, i18n.t('server.request_not_found'));
    res.json({ request: publicRequest(refresh(r)) });
  }));

  router.use((req, res) => res.status(404).json({ error: i18n.t('server.unknown_route'), code: 'unknown_route' }));
  return router;
}

/** Au démarrage : reprend les demandes restées en file, et écoute les fins de téléchargement. */
function start() {
  listen();
  if (requests.some((r) => r.status === 'queued')) setTimeout(pump, 10 * 1000).unref?.();
}

module.exports = { createRouter, start, PLAYER_KEY, _internals: { QUALITIES, get requests() { return requests; } } };
