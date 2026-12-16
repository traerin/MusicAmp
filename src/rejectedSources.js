/**
 * Fichiers Soulseek écartés par « Ce n'est pas le bon morceau » (lecteur, page Téléchargements › Historique).
 *
 * Un fichier téléchargé sans erreur mais dont l'audio n'est pas le bon morceau (fichier mal nommé chez la source) ressortait
 * en tête à chaque nouvel essai : la note d'une source ne dépend pas de ce qu'elle contient. Ici, on se souvient du fichier
 * pour ne plus jamais le choisir (selection.js › iterateAudioFiles), ni pour un morceau ni dans un album.
 *
 * Ce qui est écarté, c'est le fichier, pas la personne : ses autres fichiers restent utilisables. Un fichier est reconnu :
 *   - chez la même source, au même chemin (ou au même nom de fichier, pour les lignes d'historique anciennes qui n'ont
 *     gardé que le nom) ;
 *   - chez n'importe quelle source, s'il a le même nom ET la même taille au octet près (la même copie, repartagée).
 *
 * Gardé dans data/rejected-sources.json.
 */
const fs = require('fs');
const path = require('path');
const i18n = require('./i18n');
const { log } = require('./logger');

const FILE = path.join(path.dirname(process.env.SETTINGS_FILE || path.join(__dirname, '..', 'data', 'settings.json')), 'rejected-sources.json');
const MAX_ITEMS = 5000;

let items = null; // [{ username, path, name, size, artist, title, at }]
let index = null; // clés de recherche rapide (le filtre passe sur chaque fichier de chaque réponse Soulseek)

const low = (v) => String(v || '').normalize('NFC').toLowerCase().trim();
/** Nom du fichier sans les dossiers (Soulseek : chemins Windows « \ » ou Unix « / »). */
const nameOf = (p) => low(String(p || '').split(/[\\/]/).pop());

function load() {
  if (items) return items;
  try {
    const data = JSON.parse(fs.readFileSync(FILE, 'utf8'));
    items = Array.isArray(data.items) ? data.items.filter((x) => x && (x.name || x.path)) : [];
  } catch (e) { items = []; }
  return items;
}

function buildIndex() {
  index = { byUserPath: new Set(), byUserName: new Set(), byNameSize: new Set() };
  for (const x of load()) {
    const user = low(x.username);
    if (user && x.path) index.byUserPath.add(`${user}\n${low(x.path)}`);
    if (user && x.name) index.byUserName.add(`${user}\n${x.name}`);
    if (x.name && x.size > 0) index.byNameSize.add(`${x.name}\n${x.size}`);
  }
  return index;
}

function save() {
  try {
    fs.mkdirSync(path.dirname(FILE), { recursive: true });
    const tmp = `${FILE}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ items: load() }, null, 1));
    fs.renameSync(tmp, FILE);
  } catch (err) { log(i18n.t('log.rejected_sources_not_saved_x', err.message)); }
}

/**
 * Écarter un fichier.
 * @param {{ username?: string, path?: string, name?: string, size?: number, artist?: string, title?: string }} f
 */
function add(f) {
  const name = nameOf(f.name || f.path);
  if (!name) return false;
  const entry = { username: String(f.username || ''), path: String(f.path || ''), name, size: Number(f.size) > 0 ? Number(f.size) : 0,
    artist: String(f.artist || ''), title: String(f.title || ''), at: new Date().toISOString() };
  const list = load();
  if (list.some((x) => low(x.username) === low(entry.username) && x.name === entry.name && low(x.path) === low(entry.path) && x.size === entry.size)) return true;
  list.unshift(entry);
  if (list.length > MAX_ITEMS) list.length = MAX_ITEMS;
  index = null;
  save();
  log(i18n.t('log.source_file_rejected_x_x', entry.username || '?', entry.path || entry.name));
  return true;
}

/** Ce fichier d'une réponse Soulseek a-t-il été écarté ? (appelé pour chaque fichier : doit rester rapide) */
function isRejected(username, filePath, size) {
  if (!load().length) return false;
  const idx = index || buildIndex();
  const user = low(username); const name = nameOf(filePath);
  if (user && idx.byUserPath.has(`${user}\n${low(filePath)}`)) return true;
  if (user && idx.byUserName.has(`${user}\n${name}`)) return true;
  return Number(size) > 0 && idx.byNameSize.has(`${name}\n${Number(size)}`);
}

function list() { return load().slice(); }

module.exports = { add, isRejected, list, _internals: { FILE, reset: () => { items = null; index = null; } } };
