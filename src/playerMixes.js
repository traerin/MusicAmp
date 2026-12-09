/**
 * Mix personnalisés du lecteur (rangée « Tes mixes » de l'accueil), par profil :
 *   - custom : mix créés ou modifiés par l'utilisateur ; chacun garde des critères de la « Playlist sur mesure »
 *     (styles, époques, pays, ambiance, énergie, artistes à mettre ou à éviter, nombre de titres ou durée) et est
 *     recalculé à chaque lecture ;
 *   - hidden : mix automatiques masqués (« style:house », « energy:calm »…), dont ceux remplacés par une version
 *     personnalisée.
 * Gardé dans data/player-mixes.json. Rien n'est jamais effacé sans demande explicite (Supprimer).
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const FILE = process.env.PLAYER_MIXES_FILE || path.join(path.dirname(process.env.SETTINGS_FILE || path.join(__dirname, '..', 'data', 'settings.json')), 'player-mixes.json');
let store = null;
function load() {
  if (store) return store;
  try { store = JSON.parse(fs.readFileSync(FILE, 'utf8')) || {}; } catch (e) { store = {}; }
  return store;
}
function save() {
  try { fs.mkdirSync(path.dirname(FILE), { recursive: true }); const tmp = `${FILE}.tmp`; fs.writeFileSync(tmp, JSON.stringify(store, null, 1)); fs.renameSync(tmp, FILE); } catch (e) { /* rien */ }
}
const key = (profile) => String(profile || '_');
const of = (profile) => { const s = load(); const k = key(profile); if (!s[k]) s[k] = { custom: [], hidden: [] }; return s[k]; };

function list(profile) { const p = of(profile); return { custom: p.custom.slice(), hidden: p.hidden.slice() }; }
function get(profile, id) { return of(profile).custom.find((m) => m.id === id) || null; }

/** Enregistre un mix (nouveau, ou modifié si id) ; replaces : mix automatique remplacé (masqué). */
function put(profile, { id, name, criteria, replaces }) {
  const p = of(profile);
  const title = String(name || '').trim().slice(0, 60) || 'Mon mix';
  if (!criteria || !Array.isArray(criteria.groups)) throw new Error('Critères du mix manquants.');
  let m = id ? p.custom.find((x) => x.id === id) : null;
  if (!m) { m = { id: `custom:${crypto.randomBytes(5).toString('hex')}`, at: Date.now() }; p.custom.unshift(m); }
  Object.assign(m, { name: title, criteria, updatedAt: Date.now() });
  if (replaces && /^(style|energy):/.test(replaces)) { m.replaces = replaces; if (!p.hidden.includes(replaces)) p.hidden.push(replaces); }
  if (p.custom.length > 40) p.custom.length = 40;
  save();
  return m;
}
/** Supprime un mix personnalisé ; le mix automatique qu'il remplaçait réapparaît. */
function remove(profile, id) {
  const p = of(profile); const m = p.custom.find((x) => x.id === id);
  if (!m) return false;
  p.custom = p.custom.filter((x) => x.id !== id);
  if (m.replaces && !p.custom.some((x) => x.replaces === m.replaces)) p.hidden = p.hidden.filter((h) => h !== m.replaces);
  save();
  return true;
}
/** Masque / réaffiche un mix automatique ; id « * » + hidden false : tous réaffichés (sauf ceux remplacés). */
function setHidden(profile, id, hidden) {
  const p = of(profile);
  if (id === '*' && !hidden) p.hidden = p.hidden.filter((h) => p.custom.some((x) => x.replaces === h));
  else if (hidden && !p.hidden.includes(id)) p.hidden.push(id);
  else if (!hidden) p.hidden = p.hidden.filter((h) => h !== id);
  save();
  return list(profile);
}

module.exports = { list, get, put, remove, setHidden };
