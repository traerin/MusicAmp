#!/usr/bin/env node
const i18n = require('../src/i18n');
/*
 * Fichiers restés dans le dossier des téléchargements (DOWNLOADS_DIR) : liste chaque fichier avec son âge, sa taille et sa
 * raison probable, en croisant l'historique des téléchargements (data/download-history.json).
 *
 * LECTURE SEULE : ce script ne supprime, ne déplace et ne renomme rien. Il ne fait que lire le dossier et l'historique.
 *
 * Usage : node scripts/downloads-leftovers.js [--age HEURES] [--dir DOSSIER]
 *   --age  ne montrer que les fichiers plus vieux que ce nombre d'heures (défaut : 2)
 *   --dir  dossier à examiner (défaut : DOWNLOADS_DIR, sinon /NAS/downloads)
 */
const fs = require('fs');
const path = require('path');

const args = process.argv.slice(2);
const argOf = (flag, def) => { const i = args.indexOf(flag); return i >= 0 && args[i + 1] ? args[i + 1] : def; };
const ROOT = argOf('--dir', process.env.DOWNLOADS_DIR || '/NAS/downloads');
const MIN_AGE_H = Math.max(0, Number(argOf('--age', '2')) || 0);
const HISTORY_FILE = process.env.DOWNLOAD_HISTORY_FILE || path.join(__dirname, '..', 'data', 'download-history.json');

const AUDIO = new Set(['.mp3', '.flac', '.wav', '.aif', '.aiff', '.m4a', '.alac', '.ogg', '.opus', '.wma', '.ape', '.wv', '.dsf', '.aac']);
const RECENT_MS = 2 * 3600 * 1000;
const norm = (s) => String(s || '').toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, ' ').trim();

function readJson(file) { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { return null; } }
function walk(dir, out = [], depth = 0) {
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return out; }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) { if (depth < 12) walk(p, out, depth + 1); continue; }
    if (!e.isFile()) continue;
    try { const st = fs.statSync(p); out.push({ path: p, size: st.size, mtime: st.mtimeMs }); } catch (e2) { /* fichier disparu entre-temps */ }
  }
  return out;
}
const human = (n) => (n >= 1e9 ? `${(n / 1e9).toFixed(1)} Go` : n >= 1e6 ? `${(n / 1e6).toFixed(1)} Mo` : n >= 1e3 ? `${Math.round(n / 1e3)} ko` : `${n} o`);
const ageText = (ms) => { const h = ms / 3600000; return h < 48 ? `${Math.round(h)} h` : `${Math.round(h / 24)} j`; };

if (!fs.existsSync(ROOT)) { console.log(`${i18n.t('tools.folder_not_found_x_2', ROOT)}`); process.exit(1); }

// Historique : noms de fichiers téléchargés → entrée (rangée ou non)
const history = readJson(HISTORY_FILE);
const entries = Array.isArray(history) ? history : (history && Array.isArray(history.entries) ? history.entries : []);
const byName = new Map();
for (const h of entries) {
  const names = [...(Array.isArray(h.tracks) ? h.tracks : []), ...(Array.isArray(h.libraryFiles) ? h.libraryFiles : [])];
  for (const n of names) if (typeof n === 'string') byName.set(norm(path.basename(n).replace(/\.[^.]+$/, '')), h);
}

const now = Date.now();
const files = walk(ROOT).filter((f) => now - f.mtime >= MIN_AGE_H * 3600000);
const audioPerDir = new Map();
for (const f of files) if (AUDIO.has(path.extname(f.path).toLowerCase())) audioPerDir.set(path.dirname(f.path), (audioPerDir.get(path.dirname(f.path)) || 0) + 1);

const REASONS = {
  incomplete: 'Fichier incomplet laissé par slskd (transfert interrompu ou annulé)',
  empty: 'Fichier vide',
  copy: 'Déjà rangé dans la bibliothèque : copie restée dans les téléchargements',
  notImported: 'Téléchargé, mais Beets n\'a rien pu ranger (import en échec ou doublon ignoré)',
  recent: 'Récent : peut-être encore en cours de téléchargement ou de rangement',
  partial: 'Dossier d\'album sans trace dans l\'historique (album interrompu ou incomplet)',
  extra: 'Fichier annexe (pochette, texte, liste de lecture…)',
  unknown: 'Raison inconnue : aucune trace dans l\'historique'
};
const groups = Object.fromEntries(Object.keys(REASONS).map((k) => [k, []]));
for (const f of files) {
  const ext = path.extname(f.path).toLowerCase();
  const base = path.basename(f.path);
  const h = byName.get(norm(base.replace(/\.[^.]+$/, '')));
  let reason;
  if (/\.(incomplete|part|tmp|crdownload)$/i.test(base) || /^\.?incomplete/i.test(base)) reason = 'incomplete';
  else if (f.size === 0) reason = 'empty';
  else if (!AUDIO.has(ext)) reason = 'extra';
  else if (h && h.imported === false) reason = 'notImported';
  else if (h) reason = 'copy';
  else if (now - f.mtime < RECENT_MS) reason = 'recent';
  else if ((audioPerDir.get(path.dirname(f.path)) || 0) >= 2) reason = 'partial';
  else reason = 'unknown';
  groups[reason].push({ ...f, entry: h });
}

const total = files.reduce((s, f) => s + f.size, 0);
console.log(`📂 ${ROOT}`);
console.log(`${i18n.t('tools.files_older_than_x_h_x', MIN_AGE_H, files.length, human(total))}`);
if (!entries.length) console.log(`${i18n.t('tools.history_not_found_or_empty_x', HISTORY_FILE)}`);
for (const [key, list] of Object.entries(groups)) {
  if (!list.length) continue;
  list.sort((a, b) => a.mtime - b.mtime);
  console.log('');
  console.log(`== ${REASONS[key]} : ${list.length} (${human(list.reduce((s, f) => s + f.size, 0))})`);
  for (const f of list.slice(0, 300)) {
    const rel = path.relative(ROOT, f.path);
    const where = f.entry && f.entry.completedAt ? ` · téléchargé le ${String(f.entry.completedAt).slice(0, 10)}` : '';
    console.log(`  ${ageText(now - f.mtime).padStart(5)}  ${human(f.size).padStart(8)}  ${rel}${where}`);
  }
  if (list.length > 300) console.log(`  ${i18n.t('tools.and_x_more', list.length - 300)}`);
}
if (!files.length) console.log(i18n.t('tools.nothing_to_report'));
