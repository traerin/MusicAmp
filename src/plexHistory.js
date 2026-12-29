'use strict';
/**
 * Historique d'écoute de Plex dans les statistiques du lecteur : les écoutes faites dans Plexamp, l'application Plex, une enceinte…
 *
 * Activé depuis la page « Tes statistiques » (jamais tout seul). La première fois, tout l'historique de musique est repris ; ensuite,
 * chaque nuit vers 2 h, seulement ce qui est nouveau. « Importer maintenant » fait la même chose tout de suite.
 *
 * Seulement les écoutes du compte propriétaire du serveur Plex (accountID 1), pas celles des personnes avec qui il est partagé, et
 * seulement la bibliothèque de musique du profil. Une écoute faite dans le lecteur de MusicAmp est aussi notée par Plex : elle n'est
 * comptée qu'une fois (voir listens.importMany). Un morceau supprimé de Plex depuis n'y est plus : son écoute est ignorée.
 */
const fs = require('fs');
const path = require('path');
const i18n = require('./i18n');
const { log } = require('./logger');
const listens = require('./listens');

const FILE = process.env.PLEX_HISTORY_FILE || path.join(path.dirname(process.env.SETTINGS_FILE || path.join(__dirname, '..', 'data', 'settings.json')), 'plex-history.json');
const OWNER = 1; const PAGE = 500;
const read = () => { try { return JSON.parse(fs.readFileSync(FILE, 'utf8')) || {}; } catch (e) { return {}; } };
function write(d) { fs.mkdirSync(path.dirname(FILE), { recursive: true }); fs.writeFileSync(`${FILE}.tmp`, JSON.stringify(d, null, 1)); fs.renameSync(`${FILE}.tmp`, FILE); }
const running = new Map(); // profil -> { done, total }

function status(pid) {
  const s = read()[pid] || {};
  return { on: Boolean(s.on), at: s.at || null, added: s.added || 0, error: s.error || '', count: listens.importedCount(pid, 'plex'), running: running.has(pid), progress: running.get(pid) || null };
}
const patch = (pid, v) => { const d = read(); d[pid] = { ...(d[pid] || {}), ...v }; write(d); };

/**
 * @param {string} pid  profil de bibliothèque
 * @param {object} ops  { history(from, start, size) -> { items, total }, tracks(ids) -> morceaux du lecteur }
 */
async function sync(pid, ops) {
  if (running.has(pid)) return status(pid);
  const progress = { done: 0, total: 0 }; running.set(pid, progress);
  try {
    const since = Number((read()[pid] || {}).since) || 0;
    const plays = []; let newest = since;
    for (let start = 0; start < 500000; start += PAGE) {
      const r = await ops.history(since, start, PAGE);
      progress.total = Math.max(progress.total, r.total || 0); progress.done += r.items.length;
      for (const m of r.items) {
        const at = Number(m.viewedAt) || 0; newest = Math.max(newest, at);
        if (at && m.type === 'track' && m.ratingKey && (m.accountID === undefined || Number(m.accountID) === OWNER)) plays.push({ id: String(m.ratingKey), at: at * 1000 });
      }
      if (r.items.length < PAGE || (r.total && start + PAGE >= r.total)) break;
    }
    const known = new Map((await ops.tracks([...new Set(plays.map((p) => p.id))])).map((t) => [String(t.id), t]));
    const added = listens.importMany(plays.filter((p) => known.has(p.id)).map((p) => { const t = known.get(p.id); return { ...t, id: p.id, at: p.at }; }), pid, 'plex');
    patch(pid, { on: true, since: newest, at: Date.now(), added, error: '' });
    log(i18n.t('log.plex_history_x_added', added));
  } catch (err) {
    patch(pid, { at: Date.now(), added: 0, error: String(err.message || err).slice(0, 300) });
    log(i18n.t('log.plex_history_failed_x', err.message));
  } finally { running.delete(pid); }
  return status(pid);
}

const setOn = (pid, on) => { patch(pid, { on: Boolean(on) }); return status(pid); };
/** Arrête l'import et retire ce qui avait été importé (les écoutes du lecteur restent). */
function forget(pid) { const removed = listens.removeImported(pid, 'plex'); patch(pid, { on: false, since: 0, at: null, added: 0, error: '' }); return { ...status(pid), removed }; }

module.exports = { status, sync, setOn, forget };
