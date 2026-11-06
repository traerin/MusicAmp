/**
 * Mesures de lenteur (diagnostic) : recherches de la page d'accueil, pochettes, et temps mesurés par le navigateur.
 *
 * Tout est écrit dans les logs, en lignes courtes commençant par ⏱️ (recherches, affichage) ou 🖼️ (pochettes) :
 *   docker logs music-automation 2>&1 | grep -E "⏱️|🖼️"
 *
 *   - Recherche (serveur) : durée de chaque source (et délai dépassé / erreur), tour de recherche supplémentaire éventuel
 *     (relance sur une version nettoyée du texte), temps de regroupement des résultats, total côté serveur.
 *   - Affichage (navigateur) : envoyé par la page après chaque recherche, avec le type d'appareil (ordinateur / mobile) :
 *     réponse reçue, rendu, total jusqu'aux résultats utilisables, pochettes visibles chargées. Les logs étant ceux du
 *     serveur, c'est ce qui permet de comparer un ordinateur et un téléphone.
 *   - DNS : durée de chaque résolution de nom pendant la recherche (pour vérifier l'effet d'un DNS local : AdGuard, Unbound…).
 *   - Pochettes : un bilan par minute d'activité (en cache, téléchargées, durées, erreurs par site) au lieu de juger
 *     sur des erreurs isolées.
 *
 * Aucune donnée personnelle : le texte recherché est tronqué à 60 caractères, l'appareil est réduit à son type et son navigateur.
 */
const { log } = require('./logger');

/** 850 → « 850 ms » ; 2340 → « 2,3 s ». */
function ms(value) {
  const n = Math.max(0, Math.round(Number(value) || 0));
  return n < 1000 ? `${n} ms` : `${(n / 1000).toFixed(1).replace('.', ',')} s`;
}

const short = (text) => {
  const t = String(text || '').replace(/\s+/g, ' ').trim();
  return t.length > 60 ? `${t.slice(0, 57)}…` : t;
};

// =============================================================================
// DNS : durée de chaque résolution de nom (dns.lookup, utilisé par toutes les requêtes sortantes)
// =============================================================================

const dnsLog = [];   // dernières résolutions { host, ms, at, error }
let dnsInstalled = false;

/**
 * Mesure chaque résolution DNS faite par le serveur (sans rien changer à son résultat) : permet de voir si le DNS local
 * (AdGuard Home, Unbound…) ralentit les recherches. Appelé une fois au démarrage.
 */
function installDnsTiming() {
  if (dnsInstalled) return;
  dnsInstalled = true;
  const dns = require('dns');
  const original = dns.lookup;
  dns.lookup = function timedLookup(hostname, options, callback) {
    const cb = typeof options === 'function' ? options : callback;
    if (typeof cb !== 'function') return original.apply(this, arguments);
    const started = Date.now();
    const wrapped = function (err) {
      dnsLog.push({ host: String(hostname), ms: Date.now() - started, at: started, error: err ? (err.code || 'erreur') : '' });
      if (dnsLog.length > 300) dnsLog.splice(0, dnsLog.length - 300);
      return cb.apply(this, arguments);
    };
    return typeof options === 'function' ? original.call(this, hostname, wrapped) : original.call(this, hostname, options, wrapped);
  };
}

/** Résolutions DNS faites depuis `since` (ms) : par nom, la plus lente, et le nombre. */
function dnsSince(since) {
  const byHost = new Map();
  for (const d of dnsLog) {
    if (d.at < since) continue;
    const e = byHost.get(d.host) || { host: d.host, n: 0, max: 0, errors: 0 };
    e.n++; e.max = Math.max(e.max, d.ms); if (d.error) e.errors++;
    byHost.set(d.host, e);
  }
  return [...byHost.values()].sort((a, b) => b.max - a.max);
}

/** Une ligne de log pour une recherche (perf : voir catalog.smartSearch). */
function logSearch(query, perf, resultCount) {
  if (!perf || !Array.isArray(perf.rounds)) return;
  const rounds = perf.rounds.map((round, i) => {
    const parts = round.sources
      .slice()
      .sort((a, b) => b.ms - a.ms)
      .map((s) => `${s.label} ${ms(s.ms)}${s.error ? ` (${s.error})` : ` (${s.count})`}`);
    const slowest = round.sources.reduce((a, b) => (b.ms > (a ? a.ms : -1) ? b : a), null);
    const head = i === 0 ? 'sources' : `2e tour sur « ${short(round.text)} »`;
    return `${head} ${ms(round.ms)}${slowest && round.sources.length > 1 ? `, la plus lente : ${slowest.label}` : ''} — ${parts.join(' · ')}`;
  });
  const dns = (perf.dns || []).slice(0, 8).map((d) => `${d.host} ${ms(d.max)}${d.n > 1 ? ` (×${d.n})` : ''}${d.errors ? ` ${d.errors} échec(s)` : ''}`);
  log(`⏱️ Recherche « ${short(query)} » : ${resultCount} résultat(s) en ${ms(perf.serverMs)} côté serveur (regroupement ${ms(perf.mergeMs)}) ; ${rounds.join(' ; ')}${dns.length ? ` ; DNS : ${dns.join(' · ')}` : ' ; DNS : aucune résolution (connexions déjà ouvertes)'}`);
}

/** Version courte pour la page : total serveur, regroupement, et chaque source (premier tour, puis tours suivants). */
function publicSearchPerf(perf) {
  if (!perf) return null;
  return {
    serverMs: perf.serverMs, mergeMs: perf.mergeMs, sourcesMs: perf.sourcesMs,
    dnsMaxMs: (perf.dns || []).reduce((m, d) => Math.max(m, d.max), 0),
    rounds: perf.rounds.map((r) => ({ ms: r.ms, sources: r.sources.map((s) => ({ label: s.label, ms: s.ms, count: s.count, error: s.error })) }))
  };
}

// =============================================================================
// POCHETTES : bilan par minute d'activité
// =============================================================================

let coverStats = null;
let coverTimer = null;

function coverHost(url) {
  try { return new URL(url).hostname.replace(/^www\./, ''); } catch (e) { return '?'; }
}

/**
 * Note une demande de pochette : outcome = 'cache' | 'ok' | 'error' | 'shared' (même pochette déjà en cours de téléchargement)
 * | 'missing' (échec récent, pas redemandée) | 'slow' (remplacement envoyé après 3 s, le téléchargement continue).
 * Le bilan est écrit une minute après la première demande notée.
 */
let coversInFlight = 0;
/** Téléchargements de pochettes en cours en même temps (le maximum de la minute est dans le bilan). */
function coverStarted() {
  coversInFlight++;
  if (!coverStats) coverStats = newCoverStats();
  coverStats.maxInFlight = Math.max(coverStats.maxInFlight, coversInFlight);
}
function coverEnded() { coversInFlight = Math.max(0, coversInFlight - 1); }
const newCoverStats = () => ({ total: 0, cache: 0, shared: 0, missing: 0, slow: 0, ok: 0, errors: 0, okMs: [], byHost: {}, maxInFlight: 0 });

function noteCover(url, outcome, durationMs = 0, error = '') {
  if (!coverStats) coverStats = newCoverStats();
  const s = coverStats;
  s.total++;
  if (outcome === 'cache') s.cache++;
  else if (outcome === 'shared') s.shared++;
  else if (outcome === 'missing') s.missing++; // échec récent : remplacement direct, sans redemander
  else if (outcome === 'slow') { s.slow++; s.total--; }                  // réponse « remplacement » après 3 s (déjà comptée)
  else {
    const host = coverHost(url);
    const h = s.byHost[host] || (s.byHost[host] = { ok: 0, errors: 0, ms: [], kinds: {} });
    h.ms.push(durationMs);
    if (outcome === 'ok') { s.ok++; s.okMs.push(durationMs); h.ok++; } else { s.errors++; h.errors++; h.kinds[error || 'erreur'] = (h.kinds[error || 'erreur'] || 0) + 1; }
  }
  if (!coverTimer) {
    coverTimer = setTimeout(flushCovers, 60 * 1000);
    if (coverTimer.unref) coverTimer.unref();
  }
}

function flushCovers() {
  coverTimer = null;
  const s = coverStats;
  coverStats = null;
  if (!s || !s.total) return;
  const avg = (list) => (list.length ? list.reduce((a, b) => a + b, 0) / list.length : 0);
  const max = (list) => (list.length ? Math.max(...list) : 0);
  const hosts = Object.entries(s.byHost)
    .sort((a, b) => b[1].ms.length - a[1].ms.length)
    .map(([host, h]) => `${host} ${h.ok + h.errors} (moy. ${ms(avg(h.ms))}, max ${ms(max(h.ms))}${h.errors ? `, ${Object.entries(h.kinds).map(([k, n]) => `${n} ${k}`).join(', ')}` : ''})`);
  log(`🖼️ Pochettes (1 min) : ${s.total} demande(s) — ${s.cache} déjà en cache, ${s.missing} connue(s) introuvable(s), ${s.shared} déjà en cours, ${s.slow} remplacée(s) après 3 s d'attente, ${s.ok} téléchargée(s) (moy. ${ms(avg(s.okMs))}, max ${ms(max(s.okMs))}), ${s.errors} erreur(s), jusqu'à ${s.maxInFlight} téléchargement(s) en même temps${hosts.length ? ` ; par site : ${hosts.join(' · ')}` : ''}`);
}

// =============================================================================
// AFFICHAGE : temps mesurés par le navigateur (POST /api/perf)
// =============================================================================

const num = (v, max = 600000) => (Number.isFinite(Number(v)) && Number(v) >= 0 && Number(v) <= max ? Math.round(Number(v)) : null);
const clean = (v, max = 40) => String(v || '').replace(/[^\p{L}\p{N} .,:()/_+-]/gu, '').slice(0, max);

/** Ligne de log pour les temps envoyés par la page. Données vérifiées (nombres bornés, textes nettoyés). */
function logClient(body = {}) {
  const device = body.device === 'mobile' ? 'mobile' : 'ordinateur';
  const browser = clean(body.browser, 30) || 'navigateur ?';
  const t = {
    response: num(body.responseMs), server: num(body.serverMs), render: num(body.renderMs),
    total: num(body.totalMs), covers: num(body.coversMs)
  };
  if (t.response == null || t.total == null) return false;
  const network = t.server != null ? Math.max(0, t.response - t.server) : null;
  const covers = t.covers != null
    ? ` · pochettes visibles chargées en ${ms(t.covers)}${num(body.coversPending, 1000) ? ` (${num(body.coversPending, 1000)} encore en attente)` : ''}${num(body.coversFailed, 1000) ? `, ${num(body.coversFailed, 1000)} en échec` : ''}`
    : '';
  log(`⏱️ Affichage [${device} · ${browser}] « ${short(clean(body.query, 80))} » : ${num(body.results, 100000) ?? '?'} résultat(s) — réponse reçue en ${ms(t.response)}${t.server != null ? ` (serveur ${ms(t.server)}, réseau et attente ${ms(network)})` : ''}, rendu ${ms(t.render)}, total ${ms(t.total)}${covers}`);
  return true;
}

module.exports = { ms, logSearch, publicSearchPerf, noteCover, coverStarted, coverEnded, flushCovers, logClient, installDnsTiming, dnsSince };
