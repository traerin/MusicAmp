/**
 * Import par lot › Playlists et sets : historique des liens ouverts (profils, playlists, albums, sets), affiché sous le champ de
 * saisie avec l'état de l'analyse à l'écoute de chaque set (voir setRecognition.js).
 *
 * Gardé dans data/source-history.json (sans limite pratique) : il survit à un rafraîchissement de la page et à un redémarrage.
 * Seuls le lien et ce qu'il faut pour l'afficher sont gardés (titre, source, pochette, nombre de morceaux) : la liste des
 * morceaux est relue quand on rouvre l'élément. Un élément n'est retiré que par le bouton de la page.
 */
const i18n = require('./i18n');
const fs = require('fs');
const path = require('path');
const { log } = require('./logger');
const { HttpError } = require('./helpers');

const FILE = path.join(path.dirname(process.env.SETTINGS_FILE || path.join(__dirname, '..', 'data', 'settings.json')), 'source-history.json');
const MAX_ITEMS = 5000; // en pratique tout est gardé : une ligne ne part que par le bouton de la page

let items = null; // [{ key, input, via, kind, service, title, subtitle, cover, count, audio, firstAt, lastAt }]

function load() {
  if (items) return items;
  try {
    const data = JSON.parse(fs.readFileSync(FILE, 'utf8'));
    items = Array.isArray(data.items) ? data.items.filter((i) => i && typeof i.key === 'string' && typeof i.input === 'string') : [];
  } catch (e) { items = []; }
  return items;
}

let saveTimer = null;
function saveSoon() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    try {
      fs.mkdirSync(path.dirname(FILE), { recursive: true });
      const tmp = `${FILE}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify({ items: load() }));
      fs.renameSync(tmp, FILE);
    } catch (err) { log(`${i18n.t('log.can_t_save_the_playlists_and', err.message)}`); }
  }, 1000);
  if (saveTimer.unref) saveTimer.unref();
}

const clip = (v, max = 300) => String(v == null ? '' : v).slice(0, max);

/**
 * Note un lien lu avec succès. `via` : 'inspect' (lien collé) ou 'open' (liste ouverte depuis un profil : `input` est alors sa
 * référence, ex. « deezer:playlist:123 »). Un set SoundCloud a une clé tirée de son morceau (même set = même ligne, quel que
 * soit le lien collé) ; sinon la clé est le lien lui-même.
 */
function record(input, via, result) {
  if (!result || typeof result !== 'object') return;
  const list = load();
  const key = result.audio ? result.audio : `${via}:${String(input).trim()}`;
  const now = Date.now();
  const previous = list.find((i) => i.key === key);
  const entry = {
    key,
    input: clip(String(input).trim(), 1000),
    via: via === 'open' ? 'open' : 'inspect',
    kind: ['profile', 'collection', 'set'].includes(result.kind) ? result.kind : 'collection',
    service: clip(result.service, 30),
    title: clip(result.title),
    subtitle: clip(result.subtitle),
    cover: result.cover ? clip(result.cover, 1000) : null,
    count: result.kind === 'profile' ? (Array.isArray(result.lists) ? result.lists.length : 0) : (Array.isArray(result.tracks) ? result.tracks.length : 0),
    duration: Number.isFinite(result.duration) ? result.duration : null,
    audio: result.audio || null,
    firstAt: previous ? previous.firstAt : now,
    lastAt: now
  };
  items = [entry, ...list.filter((i) => i.key !== key)].slice(0, MAX_ITEMS);
  saveSoon();
}

/**
 * Historique pour la page, avec l'analyse à l'écoute de chaque set (en cours, en attente, terminée…). Les analyses qui n'ont
 * pas de ligne (lancées par le script de test, ou ligne retirée pendant l'analyse) sont ajoutées. En tête : analyse en cours,
 * puis en attente, puis le reste du plus récent au plus ancien.
 */
function list() {
  const recognition = require('./setRecognition');
  const jobs = recognition.list();
  // Set SoundCloud : « soundcloud:track:<id> » ; enregistrement envoyé depuis l'ordinateur : « file:<id> » (pas de lien à relire)
  const refOf = (j) => (/^\d+$/.test(String(j.id)) ? `soundcloud:track:${j.id}` : `file:${j.id}`);
  const byId = new Map(jobs.map((j) => [refOf(j), j]));
  const rows = load().map((i) => ({ ...i, job: i.audio ? byId.get(i.audio) || null : null }));
  for (const [ref, job] of byId) {
    if (rows.some((r) => r.key === ref)) continue;
    rows.push({ key: ref, input: ref.startsWith('file:') ? '' : job.url || '', via: 'inspect', kind: 'set', service: ref.startsWith('file:') ? 'file' : 'soundcloud', title: job.title, subtitle: job.subtitle || '',
      cover: job.cover || null, count: 0, duration: job.duration || null, audio: ref, firstAt: job.queuedAt || 0, lastAt: job.queuedAt || job.endedAt || 0, job });
  }
  const rank = (r) => (r.job && r.job.status === 'running' ? 0 : r.job && r.job.status === 'queued' ? 1 : 2);
  return rows.sort((a, b) => rank(a) - rank(b) || (b.lastAt || 0) - (a.lastAt || 0));
}

/** Retire une ligne (et l'analyse terminée de ce set). Une analyse en cours ou en attente doit d'abord être annulée. */
function remove(key) {
  const k = String(key || '');
  const list = load();
  const entry = list.find((i) => i.key === k);
  const audio = entry ? entry.audio : (/^(soundcloud:track:\d+|file:file-[a-f0-9]{16})$/.test(k) ? k : null);
  if (audio) require('./setRecognition').remove(audio.split(':').pop()); // lève une erreur 409 si l'analyse tourne
  if (!entry && !audio) throw new HttpError(404, i18n.t('server.item_not_found'));
  items = list.filter((i) => i.key !== k);
  saveSoon();
  return true;
}

module.exports = { record, list, remove, _test: { FILE } };
