#!/usr/bin/env node
const i18n = require('../src/i18n');
'use strict';
/**
 * Santé de la bibliothèque : six vérifications, chacune avec son analyse (ne modifie rien) et, quand c'est utile, sa réparation.
 *
 *   node scripts/library-health.js scan <vérif> [--only "texte"] [--profil <id>]
 *   node scripts/library-health.js apply <vérif> [--yes] [--profil <id>]   (sans --yes : résumé seulement)
 *   node scripts/library-health.js apply untracked --dir <dossier> --yes   (importe ce dossier-là, sans analyse)
 *
 * Vérifications :
 *   untracked  Fichiers hors Beets : musique présente sur le disque mais inconnue de Beets (l'outil ne la voit pas, d'où
 *              des doublons quand on télécharge l'album). Réparation : import dans Beets SUR PLACE (rien n'est déplacé ni
 *              renommé, les tags ne sont pas réécrits).
 *   ghosts     Entrées fantômes : morceaux connus de Beets dont le fichier n'existe plus. Réparation : retirés de la base Beets.
 *   dupes      Doublons de qualité : le même morceau (même artiste, même titre, même album) en plusieurs FICHIERS, ex. MP3
 *              et FLAC. Réparation : le meilleur reste ; les autres partent dans le dossier caché « .a-supprimer » de la
 *              bibliothèque (ignoré par Plex, Jellyfin et Navidrome) et sont retirés de Beets. Rien n'est effacé.
 *              Plusieurs entrées Beets pour un même fichier ne sont pas des doublons : les entrées en trop sont retirées
 *              (fichier intact). Un fichier mis de côté alors que c'était le seul exemplaire (ancienne version de l'outil)
 *              est remis à sa place.
 *   songs      Doublons de morceaux : le même morceau (même titre, un artiste en commun) dans plusieurs albums, singles ou
 *              compilations, fichiers hors Beets compris (ex. le single « Wave World (Original Mix) » et la piste 3 de
 *              l'album « HUMANS »). « Original Mix », « Album Version » et « Remastered » ne comptent pas ; remix, edit,
 *              extended, live… restent des morceaux différents. Les copies d'un même album sont pour « dupes ».
 *              Rien n'est choisi d'avance : la page Outils envoie, pour chaque morceau, les exemplaires à GARDER
 *              (--groups-file { at, items: [{ key, keep: [numéros] }] }) ; les autres partent dans « .a-supprimer » et sont retirés de Beets.
 *   purge      Vide le dossier « .a-supprimer » (cette fois, les fichiers sont effacés).
 *   tags       Tags incomplets : sans artiste, sans titre, titre du genre « Piste 03 », sans album, sans numéro, sans année.
 *              Analyse seulement (l'outil « Nettoyage des tags » sait corriger).
 *   incomplete Albums incomplets : morceaux de la liste officielle de l'album (MusicBrainz par son identifiant, sinon
 *              Deezer puis MusicBrainz par artiste + titre) absents de la bibliothèque. Analyse seulement : la page Outils
 *              envoie les morceaux cochés à l'Import par lot, qui les cherche et les télécharge.
 *   covers     Albums sans pochette. Réparation : `beet fetchart` (cherche les pochettes manquantes).
 *   zerofiles  Fichiers vides : fichiers audio de 0 octet, ou dont le début n'est que des zéros (téléchargement réservé sur
 *              le disque mais jamais rempli). Illisibles. Réparation : mis dans « .a-supprimer » et retirés de Beets.
 *   emptydirs  Dossiers sans musique (vides, ou avec seulement des images / fichiers annexes). Réparation : déplacés dans
 *              « .a-supprimer ».
 *
 * Chaque analyse écrit son résultat dans data/library-health/<vérif>.json (relu par apply) et termine par une ligne
 * « @@résumé {…} » lue par la page Outils.
 */
const path = require('path');
const fs = require('fs-extra');
const { execFile } = require('child_process');
const { promisify } = require('util');

const execFileAsync = promisify(execFile);
let config = {};
try { config = require('../src/config'); } catch (e) { /* hors du projet */ }

const argv = process.argv.slice(2);
const [command, check] = argv;
const flag = (name) => argv.includes(name);
const option = (name) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : undefined; };

function resolveProfile() {
  const wanted = option('--profil');
  try {
    const profiles = require('../src/libraryProfiles');
    const p = wanted ? profiles.list().find((x) => x.id === wanted || x.name === wanted) : profiles.current();
    if (wanted && !p) { console.error(`Profil « ${wanted} » introuvable.`); process.exit(1); }
    if (p) return p;
  } catch (e) { /* hors du projet */ }
  return { id: 'env', name: 'Par défaut', beetsConfig: process.env.BEETS_CONFIG || config.BEETS_CONFIG || '/app/beets-config.yaml', musicDir: process.env.MUSIC_DIR || config.MUSIC_DIR || '/music' };
}
const PROFILE = resolveProfile();
const ROOT = path.resolve(PROFILE.musicDir || '/music');
const TRASH = path.join(ROOT, '.a-supprimer');
const OUT_DIR = process.env.LIBRARY_HEALTH_DIR || path.join(__dirname, '..', 'data', 'library-health');
const AUDIO = /\.(flac|mp3|m4a|aac|ogg|opus|wav|aiff?|alac|wma|ape|wv|dsf)$/i;
const IMAGE = /^(cover|folder|front|album|albumart|artwork)\.(jpe?g|png|webp)$/i;
const IMAGE_EXT = /\.(jpe?g|png|webp|gif|bmp)$/i;
const COVER_WORD = /cover|front|folder|album|artwork|pochette|art\b/i; // « Front Cover.jpg », « AlbumArt_…_Large.jpg », « 00-cover.png »…
const SEP = '\u001f';
const LIST_MAX = 300; // lignes détaillées affichées par vérification (le fichier JSON garde tout)

const beet = (...args) => execFileAsync('beet', ['-c', PROFILE.beetsConfig, ...args], { maxBuffer: 512 * 1024 * 1024 });
const rel = (p) => path.relative(ROOT, p) || '.';
const isInside = (root, p) => { const r = path.relative(root, path.resolve(p)); return r && !r.startsWith('..') && !path.isAbsolute(r); };
const norm = (t) => String(t || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/&/g, ' and ').replace(/['’`]/g, '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const mainArtist = (a) => norm(String(a || '').split(/\s+(?:feat\.?|ft\.?|featuring|with|avec|x|vs\.?)\s+|\s*[,;/&]\s*/i)[0]);
const titleKey = (t) => norm(String(t || '').replace(/[([]\s*(feat|ft|featuring)\b[^)\]]*[)\]]/gi, ' ').replace(/\s+(feat|ft|featuring)\.?\s.*$/i, ''));
/** Titre comparé pour les doublons de morceaux : sans « feat. », ni « Original Mix », « Album Version », « Remastered ». */
const SAME_VERSION = /^(original( mix| version)?|album version|(\d{4} )?remaster(ed)?( version)?( \d{4})?)$/i;
const songKey = (t) => titleKey(String(t || '')
  .replace(/\s*[([]([^)\]]*)[)\]]/g, (m, inner) => (SAME_VERSION.test(inner.trim()) ? ' ' : m))
  .replace(/\s+-\s+([^-]+)$/, (m, tail) => (SAME_VERSION.test(tail.trim()) ? '' : m)));
/** Tous les artistes d'un morceau : « A feat. B », « A, B », « A & B »… (sans « Various Artists »). */
const VARIOUS = /^(various( artists)?|va|v a|varios( artistas)?|artistes divers|compilation|multi( |-)?artistes?)$/;
const artistsOf = (...names) => names.flatMap((a) => String(a || '').split(/\s+(?:feat\.?|ft\.?|featuring|with|avec|x|vs\.?)\s+|\s*[,;/&]\s*/i))
  .map(norm).filter((a) => a && !VARIOUS.test(a));
const summary = (level, text, extra = {}) => console.log(`@@résumé ${JSON.stringify({ level, text, ...extra })}`);
const pl = (n, one, many) => `${n} ${n > 1 ? many : one}`;
/**
 * Fin d'une réparation : résumé court (carte de l'outil) + compte rendu en clair (vue « Résultat » de la page Outils) :
 * did = ce qui a été fait, untouched = ce qui n'a pas été touché, failed = échecs, next = la suite, nextAction = bouton de la suite.
 */
function report({ text, did = [], untouched = '', failed = [], next = '', nextAction = null }) {
  failed.forEach((f) => say(`  ✗ ${f}`));
  const level = failed.length ? (did.length ? 'warn' : 'error') : 'ok';
  summary(level, failed.length ? `${text} · ${pl(failed.length, i18n.t('tools.failed'), i18n.t('tools.failures'))}` : text, { report: { did, untouched, failed: failed.slice(0, 50), failedCount: failed.length, next, nextAction } });
}
/** Contenu de « .a-supprimer » : nombre de fichiers et taille. */
async function trashStats() {
  if (!await fs.pathExists(TRASH)) return { files: 0, bytes: 0 };
  const files = await walkAll(TRASH);
  let bytes = 0;
  for (const f of files) bytes += (await fs.stat(f).catch(() => ({ size: 0 }))).size;
  return { files: files.length, bytes };
}
const size = (b) => (b >= 1e9 ? `${(b / 1e9).toFixed(1).replace('.', ',')} Go` : `${Math.max(1, Math.round(b / 1e6))} Mo`);
const PURGE = { tool: 'health-trash', action: 'purge', label: 'Vider « .a-supprimer »', confirm: 'Effacer définitivement le contenu du dossier « .a-supprimer » ?' };
async function trashNext() {
  const t = await trashStats();
  return t.files ? { next: `« .a-supprimer » contient ${pl(t.files, 'fichier', 'fichiers')} (${size(t.bytes)}) : vide-le quand tu as vérifié.`, nextAction: PURGE } : {};
}
const say = (line) => console.log(line);

/** Beets écrit ses nombres pour être lus par une personne (« 320kbps », « 4:23 ») : remis en bits/s et en secondes. */
const NUMBERS = {
  bitrate: (v) => { const n = parseFloat(v) || 0; return Math.round(/kbps/i.test(v) ? n * 1000 : n); },
  length: (v) => (v.includes(':') ? v.split(':').reduce((s, x) => s * 60 + (Number(x) || 0), 0) : Number(v) || 0)
};
async function readItems(fields) {
  const { stdout } = await beet('ls', '-f', fields.map((f) => `$${f}`).join(SEP));
  return stdout.split('\n').filter(Boolean).map((line) => {
    const v = line.split(SEP);
    return Object.fromEntries(fields.map((f, i) => { const x = (v[i] || '').trim(); return [f, NUMBERS[f] ? NUMBERS[f](x) : x]; }));
  });
}

/** Tous les fichiers audio sous ROOT (sans le dossier caché « .a-supprimer » ni les dossiers cachés). */
async function walkAudio(dir = ROOT, out = []) {
  let entries;
  try { entries = await fs.readdir(dir, { withFileTypes: true }); } catch (e) { return out; }
  for (const e of entries) {
    if (e.name.startsWith('.')) continue;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) await walkAudio(full, out);
    else if (AUDIO.test(e.name)) out.push(full);
  }
  return out;
}

const only = norm(option('--only') || '');
const keep = (p) => !only || norm(p).includes(only);
const resultFile = (name) => path.join(OUT_DIR, `${name}.json`);
async function save(name, data) { await fs.ensureDir(OUT_DIR); await fs.writeJson(resultFile(name), { createdAt: new Date().toISOString(), profile: PROFILE.id, root: ROOT, ...data }, { spaces: 1 }); }
async function load(name) {
  if (!await fs.pathExists(resultFile(name))) { console.error('Aucune analyse : lance d\'abord l\'analyse.'); process.exit(1); }
  const data = await fs.readJson(resultFile(name));
  if (data.profile !== PROFILE.id) { console.error('La dernière analyse porte sur une autre bibliothèque : relance l\'analyse.'); process.exit(1); }
  return data;
}

/** Config Beets temporaire (à côté de la tienne) : réglages de la section « import: » remplacés. */
async function withImportOverrides(overrides, run) {
  const tmp = path.join(path.dirname(PROFILE.beetsConfig), `.library-health-${process.pid}.yaml`);
  const lines = (await fs.readFile(PROFILE.beetsConfig, 'utf8')).split('\n');
  let start = lines.findIndex((l) => /^import:\s*$/.test(l));
  if (start < 0) { lines.push('import:'); start = lines.length - 1; }
  let end = start + 1;
  while (end < lines.length && (/^\s/.test(lines[end]) || lines[end].trim() === '' || lines[end].trim().startsWith('#'))) end++;
  const block = lines.slice(start + 1, end).filter((l) => !Object.keys(overrides).some((k) => new RegExp(`^\\s+${k}:`).test(l)));
  const added = Object.entries(overrides).map(([k, v]) => `  ${k}: ${v}`);
  const text = [...lines.slice(0, start + 1), ...added, ...block, ...lines.slice(end)].join('\n');
  await fs.writeFile(tmp, text);
  try { return await run(tmp); } finally { await fs.remove(tmp).catch(() => {}); }
}

/** Fichiers de « .a-supprimer » : chemin d'origine -> chemin dans « .a-supprimer » (le plus récent). */
async function trashIndex() {
  const map = new Map();
  if (!await fs.pathExists(TRASH)) return map;
  for (const stamp of (await fs.readdir(TRASH)).sort()) {
    const base = path.join(TRASH, stamp);
    if (!(await fs.stat(base)).isDirectory()) continue;
    for (const f of await walkAll(base)) map.set(path.join(ROOT, path.relative(base, f)), f);
  }
  return map;
}

/** Déplace un fichier ou dossier dans « .a-supprimer », en gardant son chemin (rien n'est écrasé). */
async function toTrash(p, stamp) {
  let dest = path.join(TRASH, stamp, path.relative(ROOT, p));
  if (await fs.pathExists(dest)) dest = `${dest}.${Date.now()}`;
  await fs.move(p, dest);
  // Dossier devenu complètement vide : retiré (un dossier qui garde une pochette reste pour « Dossiers sans musique »)
  for (let dir = path.dirname(p); isInside(ROOT, dir); dir = path.dirname(dir)) {
    try { if ((await fs.readdir(dir)).length) break; await fs.rmdir(dir); } catch (e) { break; }
  }
  return dest;
}
const stampNow = () => new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-');

// ---------------------------------------------------------------------------
// Vérifications
// ---------------------------------------------------------------------------
const CHECKS = {
  async untracked() {
    say(`${i18n.t('tools.reading_the_beets_database_and_the', ROOT)}`);
    const known = new Set((await readItems(['path'])).map((it) => path.resolve(it.path)));
    const files = (await walkAudio()).filter((f) => !known.has(path.resolve(f)) && keep(f));
    const byDir = new Map();
    for (const f of files) { const d = path.dirname(f); byDir.set(d, (byDir.get(d) || 0) + 1); }
    const dirs = [...byDir].sort((a, b) => a[0].localeCompare(b[0])).map(([dir, count]) => ({ dir, count }));
    await save('untracked', { dirs, files: files.length });
    dirs.slice(0, LIST_MAX).forEach((d) => say(`  ${i18n.t('tools.x_x_file_x', rel(d.dir), d.count, d.count > 1 ? 's' : '')}`));
    if (dirs.length > LIST_MAX) say(`  ${i18n.t('tools.and_x_more_folders', dirs.length - LIST_MAX)}`);
    summary(files.length ? 'warn' : 'ok', files.length ? `${i18n.t('tools.x_outside_beets_in_x', pl(files.length, 'fichier', 'fichiers'), pl(dirs.length, 'dossier', 'dossiers'))}` : i18n.t('tools.all_the_files_are_known_to'), { count: files.length, fixable: files.length > 0 });
  },
  async ghosts() {
    const items = (await readItems(['id', 'path', 'artist', 'title'])).filter((it) => keep(it.path));
    const trashed = await trashIndex();
    const ghosts = [];
    // Fichier dans « .a-supprimer » : l'entrée est gardée (« Doublons de qualité » peut remettre le fichier en place)
    for (const it of items) if (!await fs.pathExists(it.path)) ghosts.push({ ...it, inTrash: trashed.has(path.resolve(it.path)) });
    await save('ghosts', { items: ghosts });
    ghosts.slice(0, LIST_MAX).forEach((g) => say(`  ${g.artist} — ${g.title}   (${rel(g.path)})${g.inTrash ? `   ${i18n.t('tools.in_a_supprimer_left')}` : ''}`));
    summary(ghosts.length ? 'warn' : 'ok', ghosts.length ? `${i18n.t('tools.x_without_a_file_in_beets', pl(ghosts.length, i18n.t('tools.entry'), i18n.t('tools.entries_2')))}` : i18n.t('tools.no_ghost_entry'), { count: ghosts.length, fixable: ghosts.length > 0 });
  },
  async dupes() {
    const items = (await readItems(['id', 'albumartist', 'artist', 'album', 'title', 'format', 'bitrate', 'path'])).filter((it) => keep(it.path));
    const groups = new Map();
    for (const it of items) {
      if (!norm(it.title)) continue;
      const k = `${mainArtist(it.albumartist || it.artist)}|${norm(it.album)}|${titleKey(it.title)}`;
      if (!groups.has(k)) groups.set(k, []);
      groups.get(k).push(it);
    }
    const RANK = { FLAC: 6, ALAC: 6, WAV: 5, WAVE: 5, AIFF: 5, APE: 5, WavPack: 5, DSD: 6, 'DSD Stream File': 6 }; // noms donnés par Beets (« WAVE »)
    const score = (it) => (RANK[it.format] || 1) * 10000 + (Number(it.bitrate) || 0) / 1000;
    const trashed = await trashIndex();
    const found = [];
    for (const list of groups.values()) {
      // Une seule entrée : à regarder seulement si son fichier a été mis de côté (sinon pas de doublon possible)
      if (list.length < 2 && !trashed.has(path.resolve(list[0].path))) continue;
      // Un FICHIER = un exemplaire : plusieurs entrées Beets pour le même fichier ne sont pas des doublons (entrées en trop)
      const files = new Map(); // chemin -> { ...entrée, ids: [toutes les entrées de ce fichier] }
      const missing = []; // entrées dont le fichier n'existe plus
      for (const it of list) {
        const p = path.resolve(it.path);
        if (files.has(p)) { files.get(p).ids.push(it.id); continue; }
        if (await fs.pathExists(p)) files.set(p, { ...it, ids: [it.id] });
        else missing.push(it);
      }
      // Fichier absent mais présent dans « .a-supprimer » (mis de côté par erreur) : à remettre en place s'il n'en reste aucun autre
      const restore = []; const ghosts = [];
      for (const it of missing) {
        const back = trashed.get(path.resolve(it.path));
        // Un seul fichier remis en place par morceau ; les autres entrées (même fichier ou autre copie) sont en trop
        if (back && !files.size && !restore.length) restore.push({ ...it, from: back });
        else ghosts.push(it);
      }
      const real = [...files.values()].sort((a, b) => score(b) - score(a));
      const extraRows = real.flatMap((f) => f.ids.slice(1));
      if (real.length < 2 && !restore.length && !ghosts.length && !extraRows.length) continue;
      found.push({ keep: real[0] || null, drop: real.slice(1), extraRows, ghosts, restore });
    }
    await save('dupes', { version: 2, groups: found }); // 2 : débits lus correctement
    const q = (it) => `${it.format}${Number(it.bitrate) ? ` ${Math.round(it.bitrate / 1000)}k` : ''}`;
    found.slice(0, LIST_MAX).forEach((g) => {
      const ref = g.keep || g.restore[0] || g.ghosts[0];
      say(`■ ${ref.albumartist || ref.artist} — ${ref.title}${ref.album ? `  (${ref.album})` : ''}`);
      if (g.keep) say(`  ${i18n.t('tools.keeps_x_x', q(g.keep), rel(g.keep.path))}`);
      g.drop.forEach((d) => say(`  ${i18n.t('tools.removes_x_x', q(d), rel(d.path))}`));
      g.restore.forEach((r) => say(`  ${i18n.t('tools.put_back_set_aside_by_mistake', rel(r.path))}`));
      if (g.extraRows.length) say(`  ${i18n.t('tools.x_extra_beets_entry_ies_for', g.extraRows.length)}`);
      if (g.ghosts.length) say(`  ${i18n.t('tools.x_beets_entry_ies_without_a', g.ghosts.length)}`);
    });
    const n = found.reduce((s, g) => s + g.drop.length, 0);
    const r = found.reduce((s, g) => s + g.restore.length, 0);
    const rows = found.reduce((s, g) => s + g.extraRows.length + g.ghosts.length, 0);
    const parts = [n && `${pl(n, 'exemplaire', 'exemplaires')} en trop`, r && `${pl(r, 'fichier', 'fichiers')} à remettre en place`, rows && `${pl(rows, 'entrée Beets', 'entrées Beets')} à nettoyer`].filter(Boolean);
    summary(parts.length ? 'warn' : 'ok', parts.length ? parts.join(', ') : i18n.t('tools.no_duplicate'), { count: n + r + rows, fixable: parts.length > 0 });
  },
  async songs() {
    say(`${i18n.t('tools.reading_the_beets_database_and_the', ROOT)}`);
    const rows = (await readItems(['id', 'path', 'artist', 'albumartist', 'album', 'title', 'format', 'bitrate', 'length', 'year', 'comp', 'album_id']))
      .filter((it) => keep(it.path));
    // Un FICHIER = un exemplaire (plusieurs entrées Beets pour un même fichier : regroupées) ; fichiers disparus ignorés
    const byPath = new Map();
    for (const it of rows) {
      const p = path.resolve(it.path);
      if (byPath.has(p)) { byPath.get(p).ids.push(it.id); continue; }
      if (!await fs.pathExists(p)) continue;
      const single = !it.album_id || it.album_id === '0' || it.album_id === 'None';
      const comp = /^(1|true)$/i.test(it.comp) || VARIOUS.test(norm(it.albumartist));
      byPath.set(p, { path: p, ids: [it.id], inBeets: true, artist: it.artist || it.albumartist, albumartist: it.albumartist, album: it.album, title: it.title,
        format: it.format, bitrate: Number(it.bitrate) || 0, length: Number(it.length) || 0, year: Number(it.year) || 0,
        kind: comp ? 'compilation' : single || norm(it.album) === norm(it.title) || songKey(it.album) === songKey(it.title) ? 'single' : 'album' });
    }
    // Fichiers hors Beets : tags lus dans le fichier (sinon le nom du fichier et le dossier de l'artiste)
    let taglib = null;
    try { taglib = require('../src/taglibFix')(); } catch (e) { /* tags illisibles : nom du fichier */ }
    const outside = (await walkAudio()).filter((f) => !byPath.has(path.resolve(f)) && keep(f));
    if (outside.length) say(`${i18n.t('tools.x_reading_tags', pl(outside.length, i18n.t('tools.file_outside_beets'), i18n.t('tools.files_outside_beets_2')))}`);
    for (const f of outside) {
      const p = path.resolve(f);
      const r = path.relative(ROOT, p).split(path.sep);
      const base = path.basename(p).replace(AUDIO, '').replace(/^\s*\d+(?:-\d+)?\s*[-.]\s*/, '');
      const c = { path: p, ids: [], inBeets: false, artist: r.length > 1 ? r[0] : '', albumartist: '', album: r.length > 2 ? r[r.length - 2] : '', title: base,
        format: path.extname(p).slice(1).toUpperCase(), bitrate: 0, length: 0, year: 0, kind: 'outside' };
      if (taglib) {
        let file = null;
        try {
          file = taglib.File.createFromPath(p);
          const t = file.tag;
          if (t.title) c.title = t.title;
          if (t.performers && t.performers.length) c.artist = t.performers.join(', ');
          if (t.albumArtists && t.albumArtists.length) c.albumartist = t.albumArtists.join(', ');
          if (t.album) c.album = t.album;
          if (t.year) c.year = t.year;
          c.bitrate = (file.properties?.audioBitrate || 0) * 1000;
          c.length = Math.round((file.properties?.durationMilliseconds || 0) / 1000);
        } catch (e) { /* tags illisibles : nom du fichier */ } finally { try { file && file.dispose(); } catch (e) { /* rien */ } }
      }
      byPath.set(p, c);
    }
    // Même titre, puis au moins un artiste en commun (« ACUTEK » et « Giorgia Angiuli, ACUTEK »)
    const byTitle = new Map();
    for (const c of byPath.values()) {
      const k = songKey(c.title);
      if (!k) continue;
      if (!byTitle.has(k)) byTitle.set(k, []);
      byTitle.get(k).push(c);
    }
    const groups = [];
    for (const [k, list] of byTitle) {
      if (list.length < 2) continue;
      const sets = list.map((c) => new Set(artistsOf(c.artist, c.albumartist)));
      const parent = list.map((_, i) => i);
      const find = (i) => (parent[i] === i ? i : (parent[i] = find(parent[i])));
      for (let i = 0; i < list.length; i++) for (let j = i + 1; j < list.length; j++) {
        if ([...sets[i]].some((a) => sets[j].has(a))) parent[find(i)] = find(j);
      }
      const clusters = new Map();
      list.forEach((c, i) => { const r = find(i); if (!clusters.has(r)) clusters.set(r, []); clusters.get(r).push(c); });
      let n = 0;
      for (const copies of clusters.values()) {
        if (copies.length < 2) continue;
        // Toutes dans Beets et du même album : c'est « Doublons de qualité »
        const albums = new Set(copies.map((c) => (c.inBeets ? `${mainArtist(c.albumartist || c.artist)}|${norm(c.album)}` : `hors:${c.path}`)));
        if (albums.size < 2) continue;
        const lengths = copies.map((c) => c.length).filter(Boolean);
        const ORDER = { album: 0, single: 1, compilation: 2, outside: 3 };
        copies.sort((a, b) => ORDER[a.kind] - ORDER[b.kind] || a.path.localeCompare(b.path));
        groups.push({ key: `${k}#${n++}`, title: copies[0].title, artist: copies[0].artist,
          lengthGap: lengths.length > 1 ? Math.max(...lengths) - Math.min(...lengths) : 0, copies });
      }
    }
    groups.sort((a, b) => norm(a.artist).localeCompare(norm(b.artist)) || norm(a.title).localeCompare(norm(b.title)));
    await save('songs', { groups });
    const KIND = { album: 'album', single: 'single', compilation: 'compilation', outside: 'hors Beets' };
    groups.slice(0, LIST_MAX).forEach((g) => {
      say(`■ ${g.artist} — ${g.title}`);
      g.copies.forEach((c) => say(`  • [${KIND[c.kind]}] ${c.format}${c.bitrate ? ` ${Math.round(c.bitrate / 1000)}k` : ''}${c.length ? ` ${Math.floor(c.length / 60)}:${String(Math.round(c.length % 60)).padStart(2, '0')}` : ''}  ${rel(c.path)}`));
    });
    const extra = groups.reduce((s, g) => s + g.copies.length - 1, 0);
    summary(groups.length ? 'warn' : 'ok', groups.length ? `${i18n.t('tools.x_in_several_copies', pl(groups.length, 'morceau', 'morceaux'))}` : i18n.t('tools.no_duplicate_track'), { count: groups.length });
  },
  async tags() {
    const items = (await readItems(['id', 'artist', 'albumartist', 'title', 'album', 'track', 'year', 'path'])).filter((it) => keep(it.path));
    const GENERIC = /^(piste|track|audiotrack|unknown|untitled|sans titre|titre|inconnu)[\s_-]*\d*$/i;
    const problems = { artiste: [], titre: [], 'titre générique': [], album: [], numéro: [], année: [] };
    for (const it of items) {
      if (!it.artist && !it.albumartist) problems.artiste.push(it);
      if (!it.title) problems.titre.push(it);
      else if (GENERIC.test(it.title.trim())) problems['titre générique'].push(it);
      if (!it.album) problems.album.push(it);
      if (!Number(it.track)) problems.numéro.push(it);
      if (!Number(it.year)) problems.année.push(it);
    }
    await save('tags', { problems });
    const counts = Object.entries(problems).filter(([, l]) => l.length);
    for (const [label, list] of counts) {
      say(`${i18n.t('tools.without_x_x', label === 'titre générique' ? i18n.t('tools.real_title_track_03') : label, list.length)}`);
      list.slice(0, 40).forEach((it) => say(`  ${rel(it.path)}`));
      if (list.length > 40) say(`  ${i18n.t('tools.and_x_more', list.length - 40)}`);
    }
    const serious = problems.artiste.length + problems.titre.length + problems['titre générique'].length;
    summary(serious ? 'warn' : counts.length ? 'info' : 'ok', counts.length ? counts.map(([l, list]) => (l === 'titre générique' ? `${i18n.t('tools.x_like_track_03', pl(list.length, 'titre', 'titres'))}` : `${list.length} sans ${l}`)).join(', ') : i18n.t('tools.complete_tags'), { count: serious });
  },
  /**
   * Albums incomplets : pour chaque album de Beets, la liste officielle de ses morceaux (MusicBrainz par son identifiant,
   * sinon Deezer puis MusicBrainz par artiste + titre) comparée aux morceaux présents. Listes gardées en cache (30 jours).
   */
  async incomplete() {
    const axios = require('axios');
    const MB_HEADERS = config.MUSICBRAINZ_HEADERS || { 'User-Agent': 'MusicAmp/2.0' };
    const CACHE = path.join(OUT_DIR, 'incomplete-cache.json');
    const cache = await fs.readJson(CACHE).catch(() => ({}));
    const DAY = 864e5;
    const sleep = (ms) => new Promise((r) => setTimeout(r, Math.max(0, ms)));
    let lastMb = 0; let lastDz = 0;
    // MusicBrainz : une requête par seconde au plus ; Deezer : une toutes les 120 ms (limite : 50 en 5 s)
    const mbGet = async (url, params = {}) => { await sleep(lastMb + 1100 - Date.now()); lastMb = Date.now(); return (await axios.get(url, { params: { fmt: 'json', ...params }, headers: MB_HEADERS, timeout: 15000 })).data; };
    const dzGet = async (url, params = {}) => { await sleep(lastDz + 120 - Date.now()); lastDz = Date.now(); const { data } = await axios.get(url, { params, timeout: 10000 }); if (data && data.error) throw new Error(`Deezer : ${data.error.message || data.error.type}`); return data; };
    // Meilleur album d'une liste : titre exact, bon artiste, album plutôt que single / compilation / remixes
    const pick = (list, artist, album) => {
      const a = norm(artist); const t = norm(album); let best = null; let bestScore = 0;
      for (const x of list) {
        const xa = norm(x.artist); const xt = norm(x.title);
        if (a && xa && xa !== a && !xa.includes(a) && !a.includes(xa)) continue;
        const title = xt === t ? 4 : (xt && (xt.startsWith(t) || t.startsWith(xt)) ? 1 : 0);
        if (!title) continue;
        const score = title + (xa === a ? 2 : 0) + (x.isAlbum ? 1 : 0);
        if (score > bestScore) { best = x; bestScore = score; }
      }
      return best;
    };
    const mbRelease = async (id) => {
      const d = await mbGet(`https://musicbrainz.org/ws/2/release/${id}`, { inc: 'recordings' });
      return { source: 'musicbrainz', id, tracks: (d.media || []).flatMap((m) => (m.tracks || []).map((tr) => ({ disc: m.position || 1, pos: Number(tr.position) || 0, title: tr.title || (tr.recording && tr.recording.title) || '', rec: tr.recording && tr.recording.id }))) };
    };
    const dzAlbum = async (id) => {
      const d = await dzGet(`https://api.deezer.com/album/${id}/tracks`, { limit: 500 });
      return { source: 'deezer', id: String(id), tracks: (d.data || []).map((tr, i) => ({ disc: tr.disk_number || 1, pos: tr.track_position || i + 1, title: tr.title || '' })) };
    };
    const byName = async (artist, album) => {
      const dz = async (q) => pick(((await dzGet('https://api.deezer.com/search/album', { q, limit: 25 })).data || []).map((x) => ({ id: x.id, title: x.title, artist: x.artist && x.artist.name, isAlbum: x.record_type === 'album' })), artist, album);
      const hit = (artist ? await dz(`${artist} ${album}`) : null) || await dz(album);
      if (hit) return dzAlbum(hit.id);
      const q = `releasegroup:"${album.replace(/"/g, '')}"${artist ? ` AND artist:"${artist.replace(/"/g, '')}"` : ''}`;
      const groups = ((await mbGet('https://musicbrainz.org/ws/2/release-group/', { query: q, limit: 25 }))['release-groups'] || [])
        .map((x) => ({ id: x.id, title: x.title, artist: (x['artist-credit'] || []).map((c) => c.name + (c.joinphrase || '')).join(''), isAlbum: x['primary-type'] === 'Album' && !(x['secondary-types'] || []).length }));
      const g = pick(groups, artist, album);
      if (!g) return null;
      const releases = ((await mbGet(`https://musicbrainz.org/ws/2/release-group/${g.id}`, { inc: 'releases' })).releases || [])
        .sort((x, y) => (y.status === 'Official') - (x.status === 'Official') || (x.date || '9999').localeCompare(y.date || '9999'));
      return releases.length ? mbRelease(releases[0].id) : null;
    };

    say(i18n.t('tools.reading_beets_albums_and_tracks'));
    const { stdout } = await beet('ls', '-a', '-f', ['$id', '$albumartist', '$album', '$year', '$mb_albumid', '$comp'].join(SEP));
    const items = await readItems(['album_id', 'title', 'track', 'disc', 'tracktotal', 'mb_trackid', 'path']);
    const byAlbum = new Map();
    for (const it of items) { if (!byAlbum.has(it.album_id)) byAlbum.set(it.album_id, []); byAlbum.get(it.album_id).push(it); }
    const albums = stdout.split('\n').filter(Boolean).map((l) => { const [id, artist, album, year, mbid, comp] = l.split(SEP).map((s) => (s || '').trim()); return { id, artist, album, year, mbid, comp }; })
      .filter((a) => a.album && byAlbum.has(a.id) && keep(`${a.artist} ${a.album} ${path.dirname(byAlbum.get(a.id)[0].path)}`));

    // Titres comparés : sans « feat. », « Remastered »… ; puis, en second essai, sans rien entre parenthèses ni après « - »
    const full = (t) => songKey(t);
    const loose = (t) => titleKey(String(t || '').replace(/\s*[([][^)\]]*[)\]]/g, ' ').replace(/\s+-\s+.*$/, ''));
    const stats = { complete: 0, tagged: 0, comp: 0, unsure: 0, notfound: 0, errors: 0 };
    const out = [];
    let errorsInRow = 0;
    say(`${i18n.t('tools.x_to_check', pl(albums.length, 'album', 'albums'))}`);
    for (let n = 0; n < albums.length; n++) {
      const a = albums[n];
      const lib = byAlbum.get(a.id);
      if (n && n % 100 === 0) { say(`${i18n.t('tools.x_x_albums_checked_x', n, albums.length, pl(out.length, 'incomplet', 'incomplets'))}`); await fs.writeJson(CACHE, cache).catch(() => {}); }
      if (a.comp === '1' || a.comp === 'True' || VARIOUS.test(norm(a.artist))) { stats.comp++; continue; }
      // Tags « piste n sur N » complets pour chaque disque : rien ne manque, pas besoin de chercher
      const discs = new Map();
      for (const it of lib) { const d = Number(it.disc) || 1; if (!discs.has(d)) discs.set(d, { n: 0, total: Number(it.tracktotal) || 0 }); discs.get(d).n++; }
      if ([...discs.values()].every((d) => d.total > 0 && d.n >= d.total)) { stats.tagged++; continue; }
      // Liste officielle (cache, sinon recherche)
      const key = a.mbid ? `mb:${a.mbid}` : `n:${norm(a.artist)}|${norm(a.album)}`;
      let ref; const c = cache[key];
      if (c && Date.now() - c.at < (c.ref ? 30 : 7) * DAY) ref = c.ref;
      else {
        try {
          ref = a.mbid
            ? await mbRelease(a.mbid).catch((e) => (e.response && e.response.status === 404 ? byName(a.artist, a.album) : Promise.reject(e)))
            : await byName(a.artist, a.album);
          cache[key] = { at: Date.now(), ref: ref || null };
          errorsInRow = 0;
        } catch (e) {
          stats.errors++; errorsInRow++;
          if (errorsInRow >= 15) {
            await fs.writeJson(CACHE, cache).catch(() => {});
            console.error(`Deezer et MusicBrainz ne répondent pas (${e.message}). Relance l'analyse plus tard : les albums déjà vérifiés ne seront pas redemandés.`);
            process.exit(1);
          }
          continue;
        }
      }
      if (!ref || !ref.tracks.length) { stats.notfound++; continue; }
      // Correspondance : identifiant MusicBrainz du morceau ou titre, puis titre approché, puis numéro de piste
      const used = new Set(); const left = [];
      for (const r of ref.tracks) {
        const i = lib.findIndex((it, k) => !used.has(k) && ((r.rec && it.mb_trackid === r.rec) || full(it.title) === full(r.title)));
        if (i >= 0) used.add(i); else left.push(r);
      }
      const left2 = [];
      for (const r of left) {
        const i = lib.findIndex((it, k) => !used.has(k) && loose(it.title) === loose(r.title));
        if (i >= 0) used.add(i); else left2.push(r);
      }
      const byTitle = used.size; // morceaux reconnus par leur titre (le numéro de piste seul ne prouve pas que c'est le bon album)
      const refLoose = new Set(ref.tracks.map((r) => loose(r.title)));
      const missing = left2.filter((r) => {
        const i = lib.findIndex((it, k) => !used.has(k) && (Number(it.disc) || 1) === r.disc && Number(it.track) === r.pos && !refLoose.has(loose(it.title)));
        if (i >= 0) { used.add(i); return false; }
        return true;
      });
      // Peu de morceaux reconnus : la liste trouvée est sans doute celle d'un autre album (ou d'une autre édition)
      if (byTitle < Math.max(1, Math.ceil(lib.length / 2))) { stats.unsure++; continue; }
      if (!missing.length) { stats.complete++; continue; }
      out.push({ key: a.id, artist: a.artist, album: a.album, year: a.year, have: lib.length, total: ref.tracks.length, source: ref.source, refId: ref.id,
        discs: new Set(ref.tracks.map((r) => r.disc)).size, dir: path.dirname(lib[0].path), missing: missing.map((r) => ({ disc: r.disc, pos: r.pos, title: r.title })) });
    }
    await fs.writeJson(CACHE, cache).catch(() => {});
    out.sort((x, y) => x.artist.localeCompare(y.artist, 'fr') || x.album.localeCompare(y.album, 'fr'));
    await save('incomplete', { albums: out, checked: albums.length, stats });
    const tracks = out.reduce((s, x) => s + x.missing.length, 0);
    out.slice(0, LIST_MAX).forEach((x) => say(`  ${i18n.t('tools.x_x_x_missing_out_of', x.artist, x.album, x.missing.length, x.missing.length > 1 ? 's' : '', x.total)}`));
    const notes = [stats.notfound && pl(stats.notfound, 'album introuvable dans Deezer et MusicBrainz', 'albums introuvables dans Deezer et MusicBrainz'),
      stats.unsure && pl(stats.unsure, 'album dont la liste trouvée ne correspond pas', 'albums dont la liste trouvée ne correspond pas'),
      stats.comp && pl(stats.comp, 'compilation ignorée', 'compilations ignorées'),
      stats.errors && `${pl(stats.errors, 'album non vérifié', 'albums non vérifiés')} (pas de réponse : relance l'analyse)`].filter(Boolean);
    if (notes.length) say(notes.join(' · '));
    summary(out.length ? 'warn' : 'ok', out.length ? `${pl(out.length, 'album incomplet', 'albums incomplets')} · ${pl(tracks, 'morceau manquant', 'morceaux manquants')}` : i18n.t('tools.no_incomplete_album'), { count: out.length });
  },
  async covers() {
    const { stdout } = await beet('ls', '-a', '-f', ['$id', '$albumartist', '$album', '$artpath', '$path'].join(SEP));
    const missing = [];
    let embedded = 0; let taglib = null;
    try { taglib = require('../src/taglibFix')(); } catch (e) { say(`${i18n.t('tools.embedded_covers_cannot_be_checked_x', e.message)}`); }
    // Pochette intégrée au premier fichier audio du dossier (Plex, Jellyfin et Navidrome la lisent)
    const embeddedIn = (names, dir) => {
      const first = names.filter((n) => AUDIO.test(n)).sort()[0];
      if (!taglib || !first) return false;
      let f = null;
      try { f = taglib.File.createFromPath(path.join(dir, first)); return (f.tag.pictures || []).length > 0; } catch (e) { return false; } finally { try { f && f.dispose(); } catch (e) { /* rien */ } }
    };
    const lines = stdout.split('\n').filter(Boolean);
    say(`${i18n.t('tools.x_to_check_2', pl(lines.length, 'album', 'albums'))}`);
    for (const line of lines) {
      const [id, artist, album, artpath, dir] = line.split(SEP).map((s) => (s || '').trim());
      if (!keep(dir)) continue;
      if (artpath && await fs.pathExists(artpath)) continue;
      let names = [];
      try { names = await fs.readdir(dir); } catch (e) { /* dossier absent */ }
      if (names.some((n) => IMAGE.test(n) || (IMAGE_EXT.test(n) && (COVER_WORD.test(n) || norm(n.replace(IMAGE_EXT, '')) === norm(album))))) continue;
      if (embeddedIn(names, dir)) { embedded++; continue; }
      missing.push({ id, artist, album, dir });
    }
    await save('covers', { albums: missing });
    if (embedded) say(embedded > 1 ? `${i18n.t('tools.x_albums_have_their_cover_only', embedded)}` : i18n.t('tools.1_album_has_its_cover_only'));
    missing.slice(0, LIST_MAX).forEach((a) => say(`  ${a.artist} — ${a.album}   (${rel(a.dir)})`));
    summary(missing.length ? 'warn' : 'ok', missing.length ? `${pl(missing.length, 'album', 'albums')} sans pochette` : i18n.t('tools.all_albums_have_a_cover_2'), { count: missing.length, fixable: missing.length > 0 });
  },
  async zerofiles() {
    say(`${i18n.t('tools.reading_the_files_of_x', ROOT)}`);
    const ids = new Map();
    for (const it of await readItems(['id', 'path'])) {
      const p = path.resolve(it.path);
      if (!ids.has(p)) ids.set(p, []);
      ids.get(p).push(it.id);
    }
    const found = [];
    for (const f of (await walkAudio()).filter(keep)) {
      const why = await emptiness(f);
      if (why) found.push({ path: f, reason: why, size: (await fs.stat(f)).size, ids: ids.get(path.resolve(f)) || [] });
    }
    await save('zerofiles', { files: found });
    found.slice(0, LIST_MAX).forEach((x) => say(`  ${rel(x.path)}   (${x.reason}${x.ids.length ? `, ${i18n.t('tools.known_to_beets')}` : ''})`));
    summary(found.length ? 'warn' : 'ok', found.length ? `${pl(found.length, 'fichier vide', 'fichiers vides')}` : i18n.t('tools.no_empty_file'), { count: found.length, fixable: found.length > 0 });
  },
  async emptydirs() {
    const found = [];
    async function visit(dir) {
      let entries;
      try { entries = await fs.readdir(dir, { withFileTypes: true }); } catch (e) { return true; }
      let hasAudio = false;
      for (const e of entries) {
        if (e.name.startsWith('.')) continue;
        if (e.isDirectory()) { if (await visit(path.join(dir, e.name))) hasAudio = true; } else if (AUDIO.test(e.name)) hasAudio = true;
      }
      if (!hasAudio && dir !== ROOT && keep(dir)) {
        // Seul le dossier le plus haut sans musique est retenu (ses sous-dossiers partent avec lui)
        for (let i = found.length - 1; i >= 0; i--) if (isInside(dir, found[i].dir)) found.splice(i, 1);
        found.push({ dir, files: entries.filter((e) => !e.isDirectory() && !e.name.startsWith('.')).map((e) => e.name) });
      }
      return hasAudio;
    }
    await visit(ROOT);
    await save('emptydirs', { dirs: found });
    found.slice(0, LIST_MAX).forEach((d) => say(`  ${rel(d.dir)}${d.files.length ? `   (${d.files.slice(0, 3).join(', ')}${d.files.length > 3 ? '…' : ''})` : `   ${i18n.t('setup.empty')}`}`));
    summary(found.length ? 'warn' : 'ok', found.length ? `${pl(found.length, 'dossier', 'dossiers')} sans musique` : i18n.t('tools.no_folder_without_music'), { count: found.length, fixable: found.length > 0 });
  }
};

// ---------------------------------------------------------------------------
// Réparations
// ---------------------------------------------------------------------------
const FIXES = {
  /**
   * Tags incomplets, corrigés dans la vue « Résultats » (--edits-file [{ key: id Beets, artist, title… }]) : « beet modify »
   * sans déplacer (base de Beets et tags du fichier). Champ laissé vide : inchangé. Journal : « tags-undo » remet comme avant.
   */
  async tags() {
    const file = option('--edits-file');
    if (!file) { say(i18n.t('tools.tags_fix_from_results')); return false; }
    const edits = await fs.readJson(file);
    const d = await load('tags');
    const byId = new Map();
    for (const list of Object.values(d.problems || {})) for (const it of list) byId.set(String(it.id), it);
    const journal = { createdAt: new Date().toISOString(), profile: PROFILE.id, items: [] };
    const did = []; const failed = [];
    for (const ed of edits) {
      const it = byId.get(String(ed.key));
      if (!it) continue;
      const sets = []; const old = {};
      for (const f of ['artist', 'title', 'album', 'albumartist', 'year', 'track']) {
        if (ed[f] === undefined || ed[f] === '' || String(ed[f]) === String(it[f] || '')) continue;
        sets.push(`${f}=${ed[f]}`); old[f] = it[f] || '';
      }
      if (!sets.length) continue;
      try {
        await beet('modify', '-y', '-M', `id:${it.id}`, ...sets);
        journal.items.push({ id: it.id, path: it.path, old });
        d.fixed = [...new Set([...(d.fixed || []), String(it.id)])];
        did.push(rel(it.path)); say(`  ✓ ${rel(it.path)}`);
      } catch (err) { failed.push(`${rel(it.path)} : ${String(err.stderr || err.message).trim().split('\n').pop()}`); }
    }
    if (journal.items.length) await fs.writeJson(path.join(OUT_DIR, `tags-journal-${Date.now()}.json`), journal, { spaces: 1 });
    await fs.writeJson(resultFile('tags'), d, { spaces: 1 });
    report({ text: i18n.n('tools.count_tracks_tags_fixed', did.length), did, failed });
    return true;
  },
  /** Tags incomplets laissés tels quels (vue « Résultats » › « Ignorer »). */
  async 'tags-skip'() {
    const keys = await fs.readJson(option('--groups-file'));
    const d = await load('tags');
    d.skipped = [...new Set([...(d.skipped || []), ...keys.map(String)])];
    await fs.writeJson(resultFile('tags'), d, { spaces: 1 });
    say(i18n.n('tools.count_tracks_left_as_is', keys.length));
    return true;
  },
  /** Dernière correction de tags annulée (anciennes valeurs remises par « beet modify »). */
  async 'tags-undo'() {
    const names = (await fs.readdir(OUT_DIR).catch(() => [])).filter((n) => /^tags-journal-\d+\.json$/.test(n)).sort();
    if (!names.length) { say(i18n.t('tools.no_tags_fix_to_undo')); return true; }
    const jf = path.join(OUT_DIR, names[names.length - 1]);
    const journal = await fs.readJson(jf);
    if (!flag('--yes')) return false;
    const did = []; const failed = [];
    for (const it of journal.items) {
      const sets = Object.entries(it.old).map(([k, v]) => `${k}=${v === '' && (k === 'year' || k === 'track') ? 0 : v}`);
      try { await beet('modify', '-y', '-M', `id:${it.id}`, ...sets); did.push(rel(it.path)); say(`  ↩️ ${rel(it.path)}`); } catch (err) { failed.push(`${rel(it.path)} : ${String(err.stderr || err.message).trim().split('\n').pop()}`); }
    }
    await fs.move(jf, jf.replace(/\.json$/, '.annule.json'), { overwrite: true });
    if (await fs.pathExists(resultFile('tags'))) {
      const d = await fs.readJson(resultFile('tags'));
      const back = new Set(journal.items.map((x) => String(x.id)));
      d.fixed = (d.fixed || []).filter((id) => !back.has(id));
      await fs.writeJson(resultFile('tags'), d, { spaces: 1 });
    }
    report({ text: i18n.n('tools.count_tracks_tags_restored', did.length), did, failed });
    return true;
  },
  async untracked() {
    // --dir : un seul dossier, choisi dans la page (« Importer un dossier sur place ») ; sinon ceux de la dernière analyse
    const one = option('--dir');
    if (one && !isInside(ROOT, one) && path.resolve(one) !== ROOT) { console.error(`${i18n.t('tools.the_folder_must_be_in_the', ROOT)}`); process.exit(1); }
    const { dirs } = one ? { dirs: [{ dir: path.resolve(one) }] } : await load('untracked');
    say(`${dirs.length} dossier(s) à importer dans Beets sur place (ni déplacés, ni renommés, tags inchangés).`);
    if (!flag('--yes')) return false;
    let ok = 0;
    const failed = [];
    await withImportOverrides({ move: 'no', copy: 'no', write: 'no', duplicate_action: 'keep', incremental: 'no', quiet_fallback: 'asis' }, async (cfg) => {
      for (const d of dirs) {
        try { await execFileAsync('beet', ['-c', cfg, 'import', '-A', '-q', d.dir], { maxBuffer: 64 * 1024 * 1024 }); ok++; say(`  ✓ ${rel(d.dir)}`); } catch (err) { failed.push(`${rel(d.dir)} : ${String(err.stderr || err.message).trim().split('\n').pop()}`); }
      }
    });
    report({
      text: `${i18n.t('tools.x_in_beets', pl(ok, i18n.t('tools.folder_imported'), i18n.t('tools.folders_imported')))}`,
      did: ok ? [`${i18n.t('tools.x_in_beets_in_place', pl(ok, i18n.t('tools.folder_was_imported'), i18n.t('tools.folders_were_imported')))}`] : [],
      untouched: i18n.t('tools.the_files_were_neither_moved_nor'),
      failed,
      next: ok ? i18n.t('tools.the_tool_now_knows_these_tracks') : ''
    });
    return true;
  },
  async ghosts() {
    const { items } = await load('ghosts');
    say(`${i18n.t('tools.x_entry_ies_to_remove_from', items.length)}`);
    if (!flag('--yes')) return false;
    let ok = 0; let inTrash = 0; let back = 0;
    const failed = [];
    for (const it of items) {
      if (it.inTrash) { inTrash++; say(`  ${i18n.t('tools.x_is_in_a_supprimer_entry', rel(it.path))}`); continue; }
      if (await fs.pathExists(it.path)) { back++; say(`  ${i18n.t('tools.x_came_back_kept', rel(it.path))}`); continue; }
      try { await beet('remove', '-f', `id:${it.id}`); ok++; } catch (err) { failed.push(`${it.title} : ${String(err.stderr || err.message).trim().split('\n').pop()}`); }
    }
    report({
      text: `${i18n.t('tools.x_from_beets', pl(ok, i18n.t('tools.entry_removed'), i18n.t('tools.entries_removed')))}`,
      did: [...(ok ? [`${i18n.t('tools.x_from_the_beets_database_x', pl(ok, i18n.t('tools.entry_was_removed'), i18n.t('tools.entries_were_removed')), ok > 1 ? i18n.t('tools.their_files_did_not_exist') : i18n.t('tools.its_file_did_not_exist'))}`] : []),
        ...(inTrash ? [`${i18n.t('tools.x_x_in_a_supprimer_quality', pl(inTrash, i18n.t('tools.entry_was_kept'), i18n.t('tools.entries_were_kept')), inTrash > 1 ? i18n.t('tools.their_file_is') : i18n.t('tools.its_file_is'), inTrash > 1 ? 'les remettra' : 'le remettra')}`] : []),
        ...(back ? [`${i18n.t('tools.x_back_in_place_since_the', pl(back, i18n.t('tools.file_came_back'), i18n.t('tools.files_came_back')), back > 1 ? i18n.t('tools.their_entries_are_kept') : i18n.t('tools.its_entry_is_kept'))}`] : [])],
      untouched: i18n.t('tools.no_file_was_touched_only_rows'),
      failed,
      next: ok ? i18n.t('tools.if_you_miss_some_of_these') : ''
    });
    return true;
  },
  async dupes() {
    const { groups, version } = await load('dupes');
    // Analyse d'avant : débits illisibles, l'exemplaire gardé pouvait être le moins bon
    if (version !== 2 && groups.some((g) => g.drop.length)) { console.error(i18n.t('tools.dupes_scan_again')); process.exit(1); }
    const drops = groups.flatMap((g) => g.drop);
    const restores = groups.flatMap((g) => g.restore);
    const rows = groups.flatMap((g) => [...g.extraRows, ...g.ghosts.map((x) => x.id)]);
    say(`${drops.length} exemplaire(s) à mettre dans « ${rel(TRASH)} », ${restores.length} fichier(s) à remettre en place, ${rows.length} entrée(s) Beets à retirer.`);
    if (!flag('--yes')) return false;
    const stamp = stampNow();
    const done = { moved: 0, restored: 0, rows: 0, rowsOfMoved: 0 };
    // Playlists (titres aimés compris) : un exemplaire mis de côté y est remplacé par celui qui est gardé
    const keptOf = new Map(groups.flatMap((g) => (g.keep && g.keep.path ? g.drop.map((d) => [d.path, g.keep.path]) : [])));
    const follow = await require('../src/playlistFollow').snapshot([...keptOf.keys()]);
    const followed = [];
    const failed = [];
    const removeIds = async (ids) => { for (const id of ids) { await beet('remove', '-f', `id:${id}`); done.rows++; } };
    // 1. Fichiers mis de côté par erreur : remis à leur place (l'entrée Beets y pointe toujours)
    for (const r of restores) {
      try {
        if (await fs.pathExists(r.path)) { say(`  ${i18n.t('tools.x_is_already_in_place', rel(r.path))}`); continue; }
        await fs.move(r.from, r.path); done.restored++; say(`  ↩ ${rel(r.path)}`);
      } catch (err) { failed.push(`${rel(r.path)} : ${err.message}`); }
    }
    // 2. Exemplaires en trop : fichier mis de côté, TOUTES ses entrées Beets retirées
    for (const d of drops) {
      try {
        if (!await fs.pathExists(d.path)) { failed.push(`${rel(d.path)} : fichier introuvable (relance l'analyse)`); continue; }
        await toTrash(d.path, stamp); done.moved++;
        if (follow.has(d.path) && keptOf.get(d.path)) followed.push({ from: d.path, to: keptOf.get(d.path), memberships: follow.get(d.path) });
        await removeIds(d.ids || [d.id]); done.rowsOfMoved += (d.ids || [d.id]).length;
        say(`  − ${rel(d.path)}`);
      } catch (err) { failed.push(`${rel(d.path)} : ${String(err.stderr || err.message).trim().split('\n').pop()}`); }
    }
    { const n = require('../src/playlistFollow').remember(followed); if (n) say(i18n.n('tools.count_playlist_entries_will_follow', n)); }
    // 3. Entrées Beets en trop (même fichier compté plusieurs fois, ou fichier disparu) : retirées, aucun fichier touché
    try { await removeIds(rows); } catch (err) { failed.push(`entrées Beets : ${String(err.stderr || err.message).trim().split('\n').pop()}`); }
    const extraRows = done.rows - done.rowsOfMoved; // entrées en trop (pas celles des exemplaires mis de côté)
    const text = [done.moved && `${pl(done.moved, 'exemplaire mis', 'exemplaires mis')} de côté`, done.restored && `${pl(done.restored, 'fichier remis', 'fichiers remis')} en place`, extraRows > 0 && `${pl(extraRows, 'entrée Beets en trop retirée', 'entrées Beets en trop retirées')}`].filter(Boolean).join(', ') || 'Rien à faire';
    report({
      text,
      did: [
        ...(done.moved ? [`${i18n.t('tools.x_set_aside_in_a_supprimer', pl(done.moved, i18n.t('tools.lower_quality_copy_was_set'), i18n.t('tools.lower_quality_copies_were_set')), done.moved > 1 ? i18n.t('tools.removed_2') : i18n.t('tools.removed'))}`] : []),
        ...(done.restored ? [`${i18n.t('tools.x_back_in_place_x_set', pl(done.restored, i18n.t('tools.file_was_put_back'), i18n.t('tools.files_were_put_back')), done.restored > 1 ? i18n.t('tools.they_had_been_set') : i18n.t('tools.it_had_been_set'))}`] : []),
        ...(extraRows > 0 ? [`${i18n.t('tools.x_from_the_beets_database_x_2', pl(extraRows, i18n.t('tools.extra_entry_was_removed'), i18n.t('tools.extra_entries_were_removed')), extraRows > 1 ? i18n.t('tools.they_designated') : i18n.t('tools.it_designated'))}`] : [])
      ],
      untouched: done.moved ? i18n.t('tools.no_file_was_deleted_the_extra') : i18n.t('tools.no_file_was_moved_or_deleted'),
      failed,
      ...(await trashNext())
    });
    return true;
  },
  async songs() {
    // Ce que la page envoie : pour chaque morceau coché, les exemplaires à GARDER (rien n'est choisi d'avance)
    const listFile = option('--groups-file');
    if (!listFile) { console.error('Choisis dans la page Outils, pour chaque morceau, les exemplaires à garder.'); process.exit(1); }
    const { at, items: choices } = await fs.readJson(listFile);
    await fs.remove(listFile).catch(() => {});
    const { groups, createdAt } = await load('songs');
    // Les numéros d'exemplaires se rapportent à l'analyse affichée dans la page : refusé si une autre a eu lieu depuis
    if (at && at !== createdAt) { console.error('Une nouvelle analyse a eu lieu depuis l\'affichage : recharge le résultat et refais ton choix.'); process.exit(1); }
    const byKey = new Map(groups.map((g) => [g.key, g]));
    const plan = []; const failed = [];
    for (const ch of choices) {
      const g = byKey.get(ch.key);
      if (!g) { failed.push(`${ch.key.split('#')[0]} : plus dans la dernière analyse (relance l'analyse)`); continue; }
      const keepSet = new Set(ch.keep || []);
      const kept = g.copies.filter((c, i) => keepSet.has(i));
      const drops = g.copies.filter((c, i) => !keepSet.has(i));
      if (!kept.length || keepSet.size !== kept.length) { failed.push(`${g.artist} — ${g.title} : exemplaires à garder introuvables dans l'analyse`); continue; }
      if (!drops.length) continue;
      plan.push({ g, kept, drops });
    }
    say(`${i18n.t('tools.x_x_to_put_in_x', pl(plan.length, 'morceau', 'morceaux'), pl(plan.reduce((s, x) => s + x.drops.length, 0), 'exemplaire', 'exemplaires'), rel(TRASH))}`);
    if (!flag('--yes')) return false;
    const stamp = stampNow();
    let moved = 0; let rows = 0; let songs = 0;
    const follow = await require('../src/playlistFollow').snapshot(plan.flatMap((x) => x.drops.map((c) => c.path)));
    const followed = [];
    for (const { g, kept, drops } of plan) {
      // Sécurité : jamais tous les exemplaires d'un morceau ; au moins un gardé doit encore être là
      const still = [];
      for (const c of kept) if (await fs.pathExists(c.path)) still.push(c);
      if (!still.length) { failed.push(`${g.artist} — ${g.title} : l'exemplaire gardé n'existe plus, rien n'a été mis de côté`); continue; }
      let any = false;
      for (const c of drops) {
        try {
          if (!await fs.pathExists(c.path)) { failed.push(`${rel(c.path)} : fichier introuvable (relance l'analyse)`); continue; }
          await toTrash(c.path, stamp); moved++; any = true;
          if (follow.has(c.path)) followed.push({ from: c.path, to: still[0].path, memberships: follow.get(c.path) }); // playlists : l'exemplaire gardé prend sa place
          for (const id of c.ids) { await beet('remove', '-f', `id:${id}`); rows++; }
          say(`  − ${rel(c.path)}`);
        } catch (err) { failed.push(`${rel(c.path)} : ${String(err.stderr || err.message).trim().split('\n').pop()}`); }
      }
      if (any) { songs++; still.forEach((c) => say(`  ${i18n.t('tools.kept_x', rel(c.path))}`)); }
    }
    { const n = require('../src/playlistFollow').remember(followed); if (n) say(i18n.n('tools.count_playlist_entries_will_follow', n)); }
    report({
      text: moved ? `${i18n.t('tools.x_set_aside', pl(moved, 'exemplaire mis', 'exemplaires mis'))}` : i18n.t('tools.nothing_was_set_aside'),
      did: moved ? [`${i18n.t('tools.x_set_aside_x_x_the', pl(moved, i18n.t('tools.copy_not_kept_was_set'), i18n.t('tools.copies_not_kept_were_set')), pl(songs, 'morceau', 'morceaux'), rows ? ` ${i18n.t('tools.and_x_from_beets', pl(rows, i18n.t('tools.entry_removed'), i18n.t('tools.entries_removed')))}` : '')}`] : [],
      untouched: i18n.t('tools.no_file_was_deleted_the_copies'),
      failed,
      ...(await trashNext())
    });
    return true;
  },
  async purge() {
    const exists = await fs.pathExists(TRASH);
    const files = exists ? (await walkAll(TRASH)).length : 0;
    say(`${i18n.t('tools.x_x_file_s', rel(TRASH), files)}`);
    if (!flag('--yes')) return false;
    // Sécurité : jamais si Beets attend encore un de ces fichiers à sa place (mis de côté alors que c'était le seul exemplaire)
    const trashed = await trashIndex();
    if (trashed.size) {
      const wanted = (await readItems(['path'])).filter((it) => trashed.has(path.resolve(it.path)));
      const stillMissing = [];
      for (const it of wanted) if (!await fs.pathExists(it.path)) stillMissing.push(it);
      if (stillMissing.length) {
        report({
          text: i18n.t('tools.a_supprimer_was_not_emptied'),
          untouched: i18n.t('tools.nothing_was_erased'),
          failed: stillMissing.map((it) => `${i18n.t('tools.expected_in_its_place_by_beets', rel(it.path))}`),
          next: `${i18n.t('tools.x_still_the_only_copy_of', pl(stillMissing.length, i18n.t('tools.file_of_a_supprimer_is'), i18n.t('tools.files_of_a_supprimer_are')), stillMissing.length > 1 ? 'les' : 'le')}`
        });
        process.exit(1);
      }
    }
    const t = await trashStats();
    if (exists) await fs.remove(TRASH);
    report({ text: `${pl(files, i18n.t('tools.file_erased'), i18n.t('tools.files_erased'))}`, did: files ? [`${i18n.t('tools.a_supprimer_was_emptied_x_x', pl(files, i18n.t('tools.file_erased'), i18n.t('tools.files_erased')), size(t.bytes))}`] : [i18n.t('tools.a_supprimer_was_already_empty')], untouched: i18n.t('tools.your_library_did_not_change_these') });
    return true;
  },
  async covers() {
    const { albums } = await load('covers');
    say(`${albums.length} album(s) sans pochette : recherche avec « beet fetchart ».`);
    if (!flag('--yes')) return false;
    let ok = 0;
    const failed = [];
    for (const a of albums) {
      try { await beet('fetchart', `id:${a.id}`); ok++; say(`  ✓ ${a.artist} — ${a.album}`); } catch (err) { failed.push(`${a.artist} — ${a.album} : ${String(err.stderr || err.message).trim().split('\n').pop()}`); }
    }
    report({
      text: `${i18n.t('tools.covers_searched_for_x', pl(ok, 'album', 'albums'))}`,
      did: ok ? [`${i18n.t('tools.a_cover_was_searched_for_x', pl(ok, 'album', 'albums'))}`] : [],
      untouched: i18n.t('tools.the_tracks_and_their_tags_did'),
      failed,
      next: i18n.t('tools.some_covers_are_still_not_found')
    });
    return true;
  },
  async zerofiles() {
    const { files } = await load('zerofiles');
    say(`${files.length} fichier(s) vide(s) à mettre dans « ${rel(TRASH)} ».`);
    if (!flag('--yes')) return false;
    const stamp = stampNow();
    let moved = 0; let rows = 0; let skipped = 0;
    const failed = [];
    for (const x of files) {
      // Revérifié : un fichier retéléchargé entre-temps n'est plus vide
      if (!await fs.pathExists(x.path) || !await emptiness(x.path)) { skipped++; continue; }
      try {
        await toTrash(x.path, stamp); moved++; say(`  − ${rel(x.path)}`);
        for (const id of x.ids) { await beet('remove', '-f', `id:${id}`); rows++; }
      } catch (err) { failed.push(`${rel(x.path)} : ${String(err.stderr || err.message).trim().split('\n').pop()}`); }
    }
    const t = await trashNext();
    report({
      text: `${i18n.t('tools.x_set_aside', pl(moved, i18n.t('tools.empty_file_set'), i18n.t('tools.empty_files_set')))}`,
      did: [...(moved ? [`${i18n.t('tools.x_set_aside_in_a_supprimer_3', pl(moved, i18n.t('tools.empty_file_was_set'), i18n.t('tools.empty_files_were_set')), rows ? ` ${i18n.t('tools.and_x_from_beets', pl(rows, i18n.t('tools.entry_was_removed'), i18n.t('tools.entries_were_removed')))}` : '')}`] : []),
        ...(skipped ? [`${i18n.t('tools.x_x_no_longer_empty_x', pl(skipped, i18n.t('tools.file_was_left'), i18n.t('tools.files_were_left')), skipped > 1 ? i18n.t('tools.they_disappeared_or_are_not') : i18n.t('tools.it_disappeared_or_is_not'), skipped > 1 ? 's' : '')}`] : [])],
      untouched: i18n.t('tools.nothing_was_erased_and_no_other'),
      failed,
      next: [moved ? i18n.t('tools.download_these_tracks_again_if_you') : '', t.next || ''].filter(Boolean).join(' '),
      nextAction: t.nextAction || null
    });
    return true;
  },
  async emptydirs() {
    const { dirs } = await load('emptydirs');
    say(`${dirs.length} dossier(s) sans musique à mettre dans « ${rel(TRASH)} ».`);
    if (!flag('--yes')) return false;
    const stamp = stampNow();
    let ok = 0; let skipped = 0;
    const failed = [];
    for (const d of dirs) {
      if (!await fs.pathExists(d.dir) || (await walkAudio(d.dir)).length) { skipped++; continue; }
      try { await toTrash(d.dir, stamp); ok++; say(`  − ${rel(d.dir)}`); } catch (err) { failed.push(`${rel(d.dir)} : ${err.message}`); }
    }
    report({
      text: `${i18n.t('tools.x_set_aside', pl(ok, 'dossier mis', 'dossiers mis'))}`,
      did: [...(ok ? [`${i18n.t('tools.x_set_aside_in_a_supprimer_2', pl(ok, i18n.t('tools.folder_without_music_was_set'), i18n.t('tools.folders_without_music_were_set')))}`] : []),
        ...(skipped ? [`${i18n.t('tools.x_x_music_again', pl(skipped, i18n.t('tools.folder_was_left'), i18n.t('tools.folders_were_left')), skipped > 1 ? i18n.t('tools.they_disappeared_or_contain') : i18n.t('tools.it_disappeared_or_contains'))}`] : [])],
      untouched: i18n.t('tools.no_music_file_was_touched_and'),
      failed,
      ...(await trashNext())
    });
    return true;
  }
};

/** Fichier vide : 0 octet, ou début (64 Ko) uniquement fait de zéros. Sinon null. */
async function emptiness(f) {
  let st;
  try { st = await fs.stat(f); } catch (e) { return null; }
  if (st.size === 0) return 'vide, 0 octet';
  const fd = await fs.open(f, 'r');
  try {
    const buf = Buffer.alloc(Math.min(st.size, 65536));
    const { bytesRead } = await fs.read(fd, buf, 0, buf.length, 0);
    for (let i = 0; i < bytesRead; i++) if (buf[i] !== 0) return null;
    return `rempli de zéros (${size(st.size)})`;
  } catch (e) { return null; } finally { await fs.close(fd).catch(() => {}); }
}

async function walkAll(dir, out = []) {
  for (const e of await fs.readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) await walkAll(full, out); else out.push(full);
  }
  return out;
}

(async () => {
  if (command === 'scan' && CHECKS[check]) {
    say(`${i18n.t('tools.library_x_profile_x', ROOT, PROFILE.name)}`);
    await CHECKS[check]();
  } else if (command === 'apply' && FIXES[check]) {
    const done = await FIXES[check]();
    if (!done) say(i18n.t('tools.nothing_was_changed_to_apply_add'));
  } else {
    console.log(fs.readFileSync(__filename, 'utf8').split('*/')[0].replace(/^#!.*\n'use strict';\n\/\*\*\n?/, '').replace(/^ \* ?/gm, ''));
    process.exit(command ? 1 : 0);
  }
  process.exit(0);
})().catch((err) => { console.error(String(err.stderr || err.message)); process.exit(1); });
