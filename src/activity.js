/**
 * Recherches en cours : ce qui se passe pour chaque demande AVANT que le téléchargement démarre (recherche Soulseek, choix de la
 * source, recherches de repli…). Affiché en haut de la page Téléchargements, sous forme d'étapes lisibles.
 *
 * Chaque demande s'exécute dans son propre contexte (AsyncLocalStorage) : le moteur de téléchargement (src/downloads/) appelle `step(...)` aux moments clés
 * (recherche lancée, résultats, source choisie, refus, recherche de repli…) et l'étape est rattachée à la bonne demande, même
 * quand plusieurs demandes tournent en même temps. Le détail technique complet reste dans la page Logs.
 *
 * Gardé en mémoire seulement. Dès que son téléchargement démarre, une demande quitte ce bloc (elle est alors dans « Téléchargements »,
 * pas de doublon). Une demande sans source reste affichée 30 secondes avec la raison, puis disparaît (elle est dans « Échecs »).
 */
const crypto = require('crypto');
const i18n = require('./i18n');
const { transition } = require('./stateMachines'); // états : voir src/stateMachines.js
const { AsyncLocalStorage } = require('async_hooks');

const als = new AsyncLocalStorage();
const items = new Map();          // id -> activité
const MAX_STEPS = 60;             // étapes gardées par demande
const KEEP_FINISHED_MS = 30 * 1000; // demande sans source : affichée 30 s (la raison), puis seulement dans « Échecs »
const MAX_FINISHED = 40;
const EMIT_DELAY_MS = 800;        // au plus une mise à jour envoyée aux navigateurs toutes les 0,8 s
const TONES = new Set(['search', 'wait', 'info', 'ok', 'warn', 'fail']);

let io = null;
let emitTimer = null;

function setSocketServer(server) { io = server; }

function scheduleEmit() {
  if (!io || emitTimer) return;
  emitTimer = setTimeout(() => {
    emitTimer = null;
    try { io.emit('activity_update', { items: list() }); } catch (e) { /* sans importance */ }
  }, EMIT_DELAY_MS);
  if (emitTimer.unref) emitTimer.unref();
}

const clip = (v, n) => { const s = String(v || '').trim(); return s.length > n ? `${s.slice(0, n - 1)}…` : s; };

const summary = (a) => {
  const last = a.steps[a.steps.length - 1];
  return {
    id: a.id, label: a.label, kind: a.kind, mode: a.mode, status: a.status, startedAt: a.startedAt, updatedAt: a.updatedAt,
    endedAt: a.endedAt || null, result: a.result || '', nextAttemptAt: a.nextAttemptAt || null,
    step: last ? last.text : '', stepCount: a.steps.length, rev: a.rev,
    cancelling: Boolean(a.cancelRequested && !a.endedAt), cancelled: Boolean(a.cancelRequested && a.endedAt)
  };
};

function prune() {
  const now = Date.now();
  const finished = [...items.values()].filter((a) => a.endedAt).sort((x, y) => y.endedAt - x.endedAt);
  finished.forEach((a, i) => { if (i >= MAX_FINISHED || now - a.endedAt > KEEP_FINISHED_MS) items.delete(a.id); });
}

/** Demandes en cours puis terminées récemment (les plus récentes d'abord). */
function list() {
  prune();
  return [...items.values()]
    .sort((x, y) => (x.endedAt ? 1 : 0) - (y.endedAt ? 1 : 0) || y.startedAt - x.startedAt)
    .map(summary);
}

/** Une demande avec toutes ses étapes (null si elle n'existe plus). */
function get(id) {
  const a = items.get(String(id));
  return a ? { ...summary(a), steps: a.steps.map((s) => ({ ...s })) } : null;
}

function addStep(a, { tone = 'info', text, detail = '', facts = [], key = null }) {
  if (!text) return;
  const s = {
    at: Date.now(),
    tone: TONES.has(tone) ? tone : 'info',
    // Textes encore écrits en français dans le moteur : traduits dans la langue de l'installation (i18n.tr, sans effet sur
    // un texte déjà traduit ou inconnu)
    text: clip(i18n.tr(text), 200),
    detail: clip(i18n.tr(detail), 300),
    facts: (Array.isArray(facts) ? facts : []).filter(Boolean).slice(0, 6).map((f) => clip(i18n.tr(f), 40))
  };
  const last = a.steps[a.steps.length - 1];
  // Même clé que l'étape précédente (ex. résultats d'une recherche qui arrivent) : l'étape est mise à jour au lieu d'être répétée
  if (key && last && last.key === key) {
    Object.assign(last, s, { at: last.at, updatedAt: s.at });
  } else {
    a.steps.push(key ? { ...s, key } : s);
    if (a.steps.length > MAX_STEPS) a.steps.splice(0, a.steps.length - MAX_STEPS);
  }
  a.updatedAt = Date.now();
  a.rev++;
  scheduleEmit();
}

/**
 * Ajoute une étape à la demande du contexte courant (sans effet hors d'une demande suivie).
 * @param {{tone?: 'search'|'wait'|'info'|'ok'|'warn'|'fail', text: string, detail?: string, facts?: string[], key?: string}} s
 *   facts : petites pastilles (format, file d'attente, vitesse…) ; key : met à jour l'étape précédente si elle a la même clé
 */
/**
 * Arrêt d'une demande pendant sa recherche (bouton de la page Téléchargements). Arrêt « coopératif » : la demande est
 * marquée, et le moteur s'arrête à la prochaine étape qui vérifie (attente des résultats Soulseek, nouvelle recherche,
 * juste avant de lancer le téléchargement). Rien n'est ajouté aux « Échecs ».
 */
class CancelledError extends Error {
  constructor() { super('Recherche arrêtée à ta demande.'); this.cancelled = true; }
}
const isCancelled = () => { const a = als.getStore(); return Boolean(a && a.cancelRequested); };
function throwIfCancelled() { if (isCancelled()) throw new CancelledError(); }
function cancel(id) {
  const a = items.get(String(id || ''));
  if (!a || a.endedAt) return false;
  if (!a.cancelRequested) {
    a.cancelRequested = true;
    addStep(a, { tone: 'warn', text: 'Arrêt demandé', detail: 'La recherche s\'arrête à la prochaine étape.' });
  }
  return true;
}

function step(s) {
  const a = als.getStore();
  if (!a || a.endedAt || !s) return;
  addStep(a, s);
}

/** Change le titre affiché de la demande du contexte courant (ex. texte de recherche connu plus tard). */
function setLabel(label) {
  const a = als.getStore();
  if (a && label && !a.labelFixed) { a.label = String(label).slice(0, 200); a.rev++; scheduleEmit(); }
}

/**
 * Exécute `fn` comme une demande suivie.
 * @param {{label: string, kind: string, mode?: string, labelFixed?: boolean}} info kind : texte du badge (Recherche, Relance…)
 * @param {(a: object) => Promise<any>} fn résultat { success, message, failureId?, nextAttemptAt? } pour l'état final
 */
function run(info, fn) {
  const a = {
    id: crypto.randomBytes(5).toString('hex'),
    label: String(info.label || 'Demande').slice(0, 200),
    labelFixed: Boolean(info.labelFixed),
    kind: info.kind || 'Recherche',
    mode: info.mode || 'track',
    status: 'searching',
    startedAt: Date.now(),
    updatedAt: Date.now(),
    rev: 0,
    steps: []
  };
  items.set(a.id, a);
  scheduleEmit();
  return als.run(a, async () => {
    try {
      const result = await fn(a);
      finish(a, result);
      return result;
    } catch (err) {
      if (err && err.cancelled) {
        const result = { success: false, cancelled: true, message: err.message, finalText: 'Recherche arrêtée' };
        finish(a, result);
        return result; // pas une erreur : les appelants n'enregistrent rien dans « Échecs »
      }
      finish(a, { success: false, message: err.message, error: true });
      throw err;
    }
  });
}

function finish(a, result) {
  if (a.endedAt) return;
  const r = result || {};
  transition('activity', a, r.success ? 'started' : (r.failureId || r.inFailures ? 'failed' : 'error'));
  a.result = clip(i18n.tr(r.message || (r.success ? 'Téléchargement lancé.' : 'Aucune source.')), 300);
  if (r.nextAttemptAt) a.nextAttemptAt = r.nextAttemptAt;
  // Dernière étape : le résultat
  addStep(a, a.status === 'started'
    // (sans détail quand l'étape précédente indique déjà la source choisie)
    ? { tone: 'ok', text: r.finalText || 'Téléchargement lancé', detail: a.steps[a.steps.length - 1]?.tone === 'info' || i18n.allValues('Téléchargement lancé').some((x) => String(a.result).startsWith(x)) ? '' : a.result }
    : a.status === 'failed'
      ? { tone: 'fail', text: 'Ajouté aux échecs', detail: a.result }
      : { tone: 'fail', text: r.finalText || 'Demande arrêtée', detail: a.result });
  a.endedAt = Date.now();
  a.updatedAt = a.endedAt;
  if (a.status === 'started') {
    // Téléchargement lancé : la demande est maintenant dans « Téléchargements », on la retire d'ici
    items.delete(a.id);
  } else {
    // Retirée au bout de 30 secondes : les navigateurs sont prévenus à ce moment-là
    const t = setTimeout(scheduleEmit, KEEP_FINISHED_MS + 1000);
    if (t.unref) t.unref();
  }
  scheduleEmit();
}

module.exports = { run, step, setLabel, list, get, setSocketServer, cancel, isCancelled, throwIfCancelled, CancelledError };
