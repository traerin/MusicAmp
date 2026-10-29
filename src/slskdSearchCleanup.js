/**
 * Ménage des recherches dans slskd.
 *
 * slskd garde chaque recherche avec toutes ses réponses dans sa base (search.db). Music App en lance beaucoup (morceaux,
 * recherches de repli, relances des échecs, import par lot) : sans ménage, la base grossit sans fin (plusieurs Go) et la
 * page Recherche de slskd devient très lente.
 *
 * Chaque recherche CRÉÉE PAR MUSIC APP est notée (identifiant + heure) dans data/slskd-searches.json, puis supprimée de
 * slskd 6 heures plus tard. Le délai est large exprès : une page de résultats peut rester ouverte longtemps avant qu'on
 * clique sur « Télécharger », et le téléchargement relit alors les réponses de la recherche.
 * Les recherches faites à la main dans slskd ne sont jamais touchées. Les téléchargements ne dépendent pas des recherches.
 * slskd injoignable (arrêté) : on réessaie au passage suivant. En veille (Soulseek déconnecté), slskd répond quand même.
 */
const fs = require('fs');
const path = require('path');
const { log } = require('./logger');

const DATA_DIR = path.dirname(process.env.SETTINGS_FILE || path.join(__dirname, '..', 'data', 'settings.json'));
const FILE = path.join(DATA_DIR, 'slskd-searches.json');
const KEEP_MS = 6 * 60 * 60 * 1000;      // une recherche est supprimée 6 h après sa création
const EVERY_MS = 30 * 60 * 1000;         // passage toutes les 30 minutes
const FIRST_RUN_MS = 2 * 60 * 1000;      // premier passage 2 minutes après le démarrage
const MAX_PER_RUN = 500;                 // au plus 500 suppressions par passage (le reste au suivant)
const MAX_TRACKED = 50000;               // garde-fou : liste jamais plus longue

let api = null;
let tracked = null;   // Map<id, créée à (ms)>
let saveTimer = null;
let timer = null;
let running = false;

function load() {
  if (tracked) return tracked;
  tracked = new Map();
  try {
    const data = JSON.parse(fs.readFileSync(FILE, 'utf8'));
    for (const [id, at] of Object.entries(data && data.searches ? data.searches : {})) {
      if (typeof id === 'string' && id && Number.isFinite(at)) tracked.set(id, at);
    }
  } catch (e) { /* pas encore de fichier, ou illisible : on repart d'une liste vide */ }
  return tracked;
}

function saveSoon() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    try {
      fs.mkdirSync(DATA_DIR, { recursive: true });
      const tmp = `${FILE}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify({ searches: Object.fromEntries(load()) }));
      fs.renameSync(tmp, FILE); // écriture atomique
    } catch (e) { log(`⚠️ Ménage slskd : liste des recherches impossible à enregistrer (${e.message}).`); }
  }, 2000);
  if (saveTimer.unref) saveTimer.unref();
}

/** Note une recherche créée par Music App (supprimée de slskd 6 h plus tard). */
function track(id) {
  if (!id || typeof id !== 'string') return;
  const list = load();
  list.set(id, Date.now());
  if (list.size > MAX_TRACKED) list.delete(list.keys().next().value); // la plus ancienne
  saveSoon();
}

/** Un passage : supprime dans slskd les recherches notées de plus de 6 h. */
async function run() {
  if (running || !api) return { deleted: 0 };
  running = true;
  let deleted = 0; let gone = 0; let refused = 0; let lastError = '';
  try {
    const limit = Date.now() - KEEP_MS;
    const due = [...load()].filter(([, at]) => at <= limit).slice(0, MAX_PER_RUN);
    for (const [id] of due) {
      try {
        await api.delete(`/api/v0/searches/${encodeURIComponent(id)}`, { timeout: 15000 });
        tracked.delete(id); deleted++;
      } catch (err) {
        const status = err.response && err.response.status;
        if (status === 404) { tracked.delete(id); gone++; continue; } // déjà supprimée (à la main, ou base de slskd effacée)
        if (!status) { lastError = err.message; break; }               // slskd injoignable : on réessaiera au prochain passage
        refused++; lastError = `HTTP ${status}`;
        if (refused >= 5) break;                                      // slskd refuse : inutile d'insister à chaque recherche
      }
    }
    if (deleted || gone) saveSoon();
    if (deleted) log(`🧹 slskd : ${deleted} ancienne${deleted > 1 ? 's' : ''} recherche${deleted > 1 ? 's' : ''} supprimée${deleted > 1 ? 's' : ''} (base search.db allégée).`);
    if (lastError) log(`⚠️ Ménage des recherches slskd interrompu (${lastError}) : nouvel essai dans ${EVERY_MS / 60000} min.`);
  } finally {
    running = false;
  }
  return { deleted, gone, refused, error: lastError || null };
}

/**
 * Branche le ménage sur le client de l'API slskd : chaque recherche créée (POST /api/v0/searches) est notée automatiquement,
 * quelle que soit la partie de l'application qui la lance.
 */
function attach(slskdApi) {
  api = slskdApi;
  slskdApi.interceptors.response.use((res) => {
    try {
      const cfg = res.config || {};
      if (String(cfg.method).toLowerCase() === 'post' && /\/api\/v0\/searches\/?$/.test(String(cfg.url || '').split('?')[0])) {
        const id = res.data && (res.data.id || res.data.Id);
        if (id) track(String(id));
      }
    } catch (e) { /* le suivi ne doit jamais gêner la recherche */ }
    return res;
  });
}

/** Démarre les passages réguliers (appelé une fois au démarrage du serveur). */
function start() {
  if (timer) return;
  load();
  const first = setTimeout(() => { run().catch(() => {}); }, FIRST_RUN_MS);
  if (first.unref) first.unref();
  timer = setInterval(() => { run().catch(() => {}); }, EVERY_MS);
  if (timer.unref) timer.unref();
}

module.exports = { attach, start, run, track, KEEP_MS, _test: { load, file: FILE } };
