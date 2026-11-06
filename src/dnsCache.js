/**
 * Cache DNS de l'application.
 *
 * Pourquoi : Node.js ne garde aucune résolution DNS en mémoire. Chaque requête sortante (une source de recherche, une
 * pochette…) redemande l'adresse du site : une recherche en déclenche des dizaines, en rafale (ex. 15 fois api.deezer.com).
 * Mesuré sur un vrai serveur (DNS local AdGuard Home + Unbound, via le DNS de Docker) : certaines de ces demandes se perdent
 * et ne reçoivent une réponse qu'après 4 s (ou 8 s), ce qui bloquait toute la recherche.
 *
 * Ce cache :
 *   - garde chaque adresse 5 minutes ; passé ce délai, l'ancienne adresse sert tout de suite pendant qu'une nouvelle
 *     résolution se fait en arrière-plan (jusqu'à 1 h) : une résolution lente ne retarde plus personne ;
 *   - regroupe les demandes simultanées pour un même site (une seule résolution pour 15 requêtes parallèles) ;
 *   - mémorise 30 s un site inexistant (ENOTFOUND), pour ne pas le redemander en boucle ;
 *   - ne change rien au résultat : mêmes adresses que la résolution normale (dns.lookup), mêmes options.
 * Couvre dns.lookup (requêtes HTTP) et dns.promises.lookup (vérification anti-SSRF des adresses, voir security.js).
 */
const dns = require('dns');
const net = require('net');

const FRESH_MS = 5 * 60 * 1000;
const STALE_MAX_MS = 60 * 60 * 1000;
const NEGATIVE_MS = 30 * 1000;
const MAX_ENTRIES = 2000;

const cache = new Map();     // clé -> { at, args?: [address, family] | [addresses], err? }
const inflight = new Map();  // clé -> [callbacks]
const stats = { hits: 0, stale: 0, lookups: 0, shared: 0 };
let installed = false;
let realLookup = null;

function optionsOf(options) {
  if (typeof options === 'number') return { family: options };
  return options && typeof options === 'object' ? options : {};
}
const keyOf = (host, o) => `${String(host).toLowerCase()}|${o.family || 0}|${o.all ? 1 : 0}|${o.hints || 0}|${o.verbatim === false ? 0 : 1}`;

/** Résolution réelle, une seule à la fois par clé : les demandes arrivées pendant ce temps reçoivent le même résultat. */
function resolveNow(key, host, o, done) {
  const waiting = inflight.get(key);
  if (waiting) { stats.shared++; waiting.push(done); return; }
  inflight.set(key, [done]);
  stats.lookups++;
  realLookup(host, o, (err, ...args) => {
    const callbacks = inflight.get(key) || [];
    inflight.delete(key);
    const previous = cache.get(key);
    if (!err) cache.set(key, { at: Date.now(), args });
    else if (err.code === 'ENOTFOUND') cache.set(key, { at: Date.now(), err });
    else if (previous && previous.args && Date.now() - previous.at < STALE_MAX_MS) {
      // Panne passagère du DNS : on continue avec l'ancienne adresse plutôt que d'échouer
      callbacks.forEach((cb) => cb(null, ...previous.args));
      return;
    }
    if (cache.size > MAX_ENTRIES) cache.delete(cache.keys().next().value);
    callbacks.forEach((cb) => cb(err, ...args));
  });
}

function cachedLookup(hostname, options, callback) {
  const cb = typeof options === 'function' ? options : callback;
  const o = optionsOf(typeof options === 'function' ? undefined : options);
  if (typeof cb !== 'function' || !hostname || net.isIP(String(hostname))) return realLookup.apply(this, arguments);
  const key = keyOf(hostname, o);
  const entry = cache.get(key);
  const age = entry ? Date.now() - entry.at : Infinity;
  if (entry && entry.err && age < NEGATIVE_MS) { stats.hits++; process.nextTick(cb, entry.err); return {}; }
  if (entry && entry.args && age < FRESH_MS) { stats.hits++; process.nextTick(() => cb(null, ...entry.args)); return {}; }
  if (entry && entry.args && age < STALE_MAX_MS) {
    // Adresse un peu ancienne : servie tout de suite, renouvelée en arrière-plan
    stats.stale++;
    process.nextTick(() => cb(null, ...entry.args));
    resolveNow(key, hostname, o, () => {});
    return {};
  }
  resolveNow(key, hostname, o, cb);
  return {};
}

/** À appeler une fois au démarrage, APRÈS perfLog.installDnsTiming (pour ne chronométrer que les vraies résolutions). */
function install() {
  if (installed) return;
  installed = true;
  realLookup = dns.lookup;
  dns.lookup = cachedLookup;
  dns.promises.lookup = (hostname, options) => new Promise((resolve, reject) => {
    const o = optionsOf(options);
    cachedLookup(hostname, o, (err, address, family) => {
      if (err) return reject(err);
      resolve(o.all ? address : { address, family });
    });
  });
}

const getStats = () => ({ ...stats, size: cache.size });

module.exports = { install, getStats, _test: { cache, FRESH_MS, STALE_MAX_MS } };
