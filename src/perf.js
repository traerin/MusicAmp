/**
 * Mesure des performances du serveur, pour savoir quoi alléger plutôt que deviner.
 *
 *   - Chaque requête est chronométrée (durée, et temps de calcul de MusicAmp pendant ce temps-là) et comptée par route
 *     (« GET /api/player/home ») ; une requête de plus de 1,5 s est notée dans les logs (🐢).
 *   - Le serveur « bloqué » (calcul qui empêche de répondre aux autres pendant plus de 0,3 s) est noté dans les logs (🧱),
 *     avec les requêtes en cours à ce moment-là (sinon : une tâche de fond).
 *   - Récapitulatif depuis le démarrage : GET /api/diagnostics/perf (connecté), routes les plus coûteuses d'abord.
 *   - Appels au serveur média (Plex, Jellyfin, Navidrome) : comptés et chronométrés par adresse, avec la route de
 *     MusicAmp qui les a provoqués ; les 200 derniers sont gardés (« mediaRecent ») pour voir ce qu'un affichage déclenche.
 * Le temps de calcul est celui de tout le processus pendant la requête : quand plusieurs requêtes se chevauchent, il
 * est partagé entre elles (ordre de grandeur, pas une mesure exacte).
 */
const { monitorEventLoopDelay } = require('perf_hooks');
const { AsyncLocalStorage } = require('async_hooks');
const axios = require('axios');
const config = require('./config');
const { log } = require('./logger');
const i18n = require('./i18n');

const SLOW_MS = 1500;
const BLOCK_MS = 300;
const stats = new Map(); // route → { n, total, max, cpu, slow, lastSlowAt }
const inflight = new Map(); // id → route
const windowRoutes = new Set(); // routes actives depuis le dernier relevé (une requête courte peut être finie au relevé)
let seq = 0;
const startedAt = Date.now();

// Route sans les valeurs variables : /api/player/album/12345 → /api/player/album/:n ; la requête (?…) n'est pas gardée
const routeOf = (req) => `${req.method} ${String(req.baseUrl || '') + String(req.path || req.url || '').split('?')[0]}`
  .replace(/\/\d+(?=\/|$)/g, '/:n').replace(/\/[0-9a-f]{16,}(?=\/|$)/gi, '/:id').replace(/\/[A-Za-z0-9_-]{24,}(?=\/|$)/g, '/:id');

function middleware(req, res, next) {
  const route = routeOf(req);
  if (!route.includes(' /api/') && !/\.html$|^GET \/(player|views)?$/.test(route)) return next(); // fichiers statiques : non mesurés
  const t0 = process.hrtime.bigint(); const c0 = process.cpuUsage(); const id = ++seq;
  inflight.set(id, route); windowRoutes.add(route);
  // La route suit les appels faits pendant la requête (voir les appels au serveur média plus bas)
  als.enterWith(route);
  const done = () => {
    if (!inflight.delete(id)) return;
    const ms = Number(process.hrtime.bigint() - t0) / 1e6;
    const c = process.cpuUsage(c0); const cpu = (c.user + c.system) / 1000;
    const s = stats.get(route) || { n: 0, total: 0, max: 0, cpu: 0, slow: 0, lastSlowAt: 0 };
    s.n++; s.total += ms; s.cpu += cpu; if (ms > s.max) s.max = ms;
    if (ms > SLOW_MS) {
      s.slow++;
      // Au plus une ligne par route et par minute (une page qui en appelle beaucoup ne remplit pas les logs)
      if (Date.now() - s.lastSlowAt > 60000) { s.lastSlowAt = Date.now(); log(i18n.t('log.perf_slow_request', route, (ms / 1000).toFixed(1), (cpu / 1000).toFixed(1), res.statusCode)); }
    }
    stats.set(route, s);
  };
  res.on('finish', done); res.on('close', done);
  next();
}

// ---------------------------------------------------------------------------
// Appels au serveur média : par adresse (sans les identifiants), et la route de MusicAmp qui les a provoqués
// ---------------------------------------------------------------------------
const als = new AsyncLocalStorage();
const media = new Map(); // « plex GET /library/sections/:n/all (sort=…) » → { n, total, max, from: Map(route → n) }
const mediaRecent = [];
const hostOf = (u) => { try { return new URL(u).host; } catch (e) { return ''; } };
function serverOf(url) {
  const h = hostOf(url);
  if (!h) return '';
  for (const [name, base] of [['plex', config.PLEX_URL], ['jellyfin', config.JELLYFIN_URL], ['emby', config.EMBY_URL], ['navidrome', config.NAVIDROME_URL]]) if (base && hostOf(base) === h) return name;
  return '';
}
function mediaKey(cfg, server) {
  let path = String(cfg.url || '');
  try { path = new URL(path).pathname; } catch (e) { /* adresse relative */ }
  path = path.replace(/\/\d+(?=\/|$)/g, '/:n').replace(/\/[0-9a-f-]{16,}(?=\/|$)/gi, '/:id').replace(/(\/session\/)[^/]+/, '$1:id');
  const p = cfg.params || {};
  const extra = ['sort', 'type'].filter((k) => p[k] != null).map((k) => `${k}=${p[k]}`).join(' ');
  return `${server} ${String(cfg.method || 'get').toUpperCase()} ${path}${extra ? ` (${extra})` : ''}`;
}
function recordMedia(cfg, ok) {
  const m = cfg && cfg.__perf; if (!m) return;
  const ms = Date.now() - m.t0;
  const s = media.get(m.key) || { n: 0, total: 0, max: 0, errors: 0, from: new Map() };
  s.n++; s.total += ms; if (ms > s.max) s.max = ms; if (!ok) s.errors++;
  s.from.set(m.from, (s.from.get(m.from) || 0) + 1);
  media.set(m.key, s);
  mediaRecent.push({ at: new Date().toISOString().slice(11, 23), ms, call: m.key, from: m.from });
  if (mediaRecent.length > 200) mediaRecent.shift();
}
axios.interceptors.request.use((cfg) => {
  const server = serverOf(cfg.url);
  if (server) cfg.__perf = { t0: Date.now(), key: mediaKey(cfg, server), from: als.getStore() || i18n.t('log.perf_background_task') };
  return cfg;
});
axios.interceptors.response.use((res) => { recordMedia(res.config, true); return res; }, (err) => { recordMedia(err && err.config, false); return Promise.reject(err); });

// Serveur bloqué : délai de la boucle d'événements, relevé toutes les 5 s. Les 50 derniers blocages sont gardés pour la
// page Diagnostic du lecteur (pendant un blocage, le relais de la musique s'arrête aussi : à rapprocher des coupures).
let lastBlockLog = 0;
const blocks = [];
function watchEventLoop() {
  const h = monitorEventLoopDelay({ resolution: 20 });
  h.enable();
  setInterval(() => {
    const max = h.max / 1e6; h.reset();
    const busy = [...new Set([...windowRoutes, ...inflight.values()])].slice(0, 5);
    windowRoutes.clear(); for (const r of inflight.values()) windowRoutes.add(r);
    if (max < BLOCK_MS) return;
    blocks.push({ at: new Date().toISOString(), ms: Math.round(max), routes: busy });
    if (blocks.length > 50) blocks.shift();
    if (Date.now() - lastBlockLog < 30000) return;
    lastBlockLog = Date.now();
    log(i18n.t('log.perf_server_blocked', Math.round(max), busy.length ? busy.join(', ') : i18n.t('log.perf_background_task')));
  }, 5000).unref();
}

/** Récapitulatif : routes triées par temps total passé, du démarrage à maintenant. */
function summary() {
  const rows = [...stats.entries()].map(([route, s]) => ({
    route, requests: s.n, averageMs: Math.round(s.total / s.n), maxMs: Math.round(s.max),
    totalSeconds: Math.round(s.total / 100) / 10, cpuSeconds: Math.round(s.cpu / 100) / 10, slow: s.slow
  })).sort((a, b) => b.totalSeconds - a.totalSeconds);
  const mem = process.memoryUsage();
  const mediaRows = [...media.entries()].map(([call, m]) => ({
    call, requests: m.n, averageMs: Math.round(m.total / m.n), maxMs: m.max, totalSeconds: Math.round(m.total / 100) / 10, errors: m.errors,
    from: Object.fromEntries([...m.from.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5))
  })).sort((a, b) => b.totalSeconds - a.totalSeconds);
  return { since: new Date(startedAt).toISOString(), uptimeMinutes: Math.round((Date.now() - startedAt) / 60000), memoryMB: Math.round(mem.rss / 1048576), cpuSeconds: Math.round((process.cpuUsage().user + process.cpuUsage().system) / 1e5) / 10, routes: rows, media: mediaRows, mediaRecent: mediaRecent.slice(-80), blocks: blocks.slice() };
}

function register(app) {
  app.get('/api/diagnostics/perf', (req, res) => res.json({ ok: true, ...summary() }));
}

module.exports = { middleware, watchEventLoop, register, summary, _routeOf: routeOf };
