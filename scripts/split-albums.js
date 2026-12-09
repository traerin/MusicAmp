#!/usr/bin/env node
const i18n = require('../src/i18n');
'use strict';
/**
 * Albums éclatés : les morceaux d'un même album rangés en deux entités ou plus (deux dossiers, ou deux albums dans Beets),
 * sous le même nom d'album et le même artiste. Plex / Jellyfin / Navidrome affichent alors deux albums « La Tanière 2.0 ».
 * Causes habituelles : une année différente, un artiste d'album différent (« Guizmo » / « Guizmo feat. Soprano »), un
 * identifiant MusicBrainz différent, des morceaux téléchargés seuls (rangés dans « Singles ») avant l'album entier.
 *
 * Trois étapes, volontairement séparées (comme library-audit.js et library-cleanup.js) :
 *
 *   1) node scripts/split-albums.js scan [--only "texte"] [--profil <id>]
 *        Lit la base Beets, regroupe les albums de même nom et de même artiste, et écrit un PLAN (.json) et un RAPPORT
 *        lisible (.txt) dans data/split-albums/. NE MODIFIE RIEN.
 *        Chaque groupe est classé :
 *          « sûr »        : aucun morceau en double, aucun numéro de piste pris deux fois, même année (ou année absente,
 *                           ou années différentes mais même pochette dans les dossiers) ;
 *          « à vérifier » : morceaux en double, numéros de piste en conflit (souvent deux albums différents de même nom,
 *                           ex. les deux « Weezer »), ou années différentes (réédition ?).
 *
 *   2) node scripts/split-albums.js apply [plan.json] [--yes] [--avec-douteux] [--only "texte"] [--group <clé>]
 *        Sans --yes : résumé de ce qui serait fait. Avec --yes : chaque groupe « sûr » est réuni dans l'album principal
 *        (celui qui a le plus de morceaux) : même album, artiste d'album, année et identifiant MusicBrainz, fichiers déplacés
 *        par Beets dans le dossier de l'album principal (ta règle de nommage), dossiers devenus vides retirés, scan du
 *        serveur multimédia. Les groupes « à vérifier » ne sont réunis qu'avec --avec-douteux ; les morceaux EN DOUBLE ne
 *        sont jamais déplacés (à supprimer à la main, le rapport les liste).
 *        --group <clé> : un seul album (clé du plan), même « à vérifier » (choix fait dans la page Outils).
 *        --groups-file <fichier.json> : les albums cochés dans la page (liste de clés ; le fichier est supprimé après lecture).
 *        Les albums réunis sont marqués dans le plan (« done ») et ne sont plus proposés.
 *        Un JOURNAL garde les anciennes valeurs.
 *
 *   3) node scripts/split-albums.js undo [journal.json] [--yes]
 *        Remet les anciennes valeurs (album, artiste d'album, année, identifiant MusicBrainz) ; Beets range les fichiers
 *        d'après ces valeurs.
 *
 * Dans le conteneur : docker exec -it musicamp node scripts/split-albums.js scan
 * Sécurité : rien n'est jamais écrasé ni supprimé (seuls des dossiers sans musique sont retirés, leurs pochettes et
 * fichiers annexes rejoignant le dossier principal) ; tout reste dans le dossier de la bibliothèque. À lancer quand
 * aucun téléchargement n'est en cours.
 */
const path = require('path');
const fs = require('fs-extra');
const crypto = require('crypto');
const { execFile } = require('child_process');
const { promisify } = require('util');
const { arrange, withEdits, mainChanges } = require('../src/splitMerge');

const execFileAsync = promisify(execFile);
let config = {};
try { config = require('../src/config'); } catch (e) { /* lancé hors du projet : variables d'environnement seulement */ }

// ---------------------------------------------------------------------------
// Options
// ---------------------------------------------------------------------------
const argv = process.argv.slice(2);
const command = argv[0];
const flag = (name) => argv.includes(name);
const option = (name) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : undefined; };
const FROM_PAGE = Boolean(process.env.TOOLS_PAGE); // lancé depuis la page Outils : pas d'indications de ligne de commande
const positional = argv.slice(1).find((a, i, all) => !a.startsWith('--') && !(i > 0 && ['--only', '--profil', '--group', '--groups-file'].includes(all[i - 1])));

function resolveProfile() {
  const wanted = option('--profil');
  try {
    const profiles = require('../src/libraryProfiles');
    const p = wanted ? profiles.list().find((x) => x.id === wanted || x.name === wanted) : profiles.current();
    if (wanted && !p) { console.error(`Profil « ${wanted} » introuvable. Profils : ${profiles.list().map((x) => `${x.id} (${x.name})`).join(', ')}`); process.exit(1); }
    if (p) return p;
  } catch (e) { /* hors du projet */ }
  return { id: 'env', name: 'Par défaut', beetsConfig: process.env.BEETS_CONFIG || config.BEETS_CONFIG || '/app/beets-config.yaml', musicDir: process.env.MUSIC_DIR || config.MUSIC_DIR || '/music' };
}
const PROFILE = resolveProfile();
const ROOT = path.resolve(PROFILE.musicDir || '/music');
const OUT_DIR = path.join(config.DATA_DIR || path.join(__dirname, '..', 'data'), 'split-albums');
const AUDIO = /\.(flac|mp3|m4a|aac|ogg|opus|wav|aiff?|alac|wma|ape|wv|dsf)$/i;
const IMAGE = /^(cover|folder|front|album|artwork)\.(jpe?g|png|webp)$/i;

const beet = (...args) => execFileAsync('beet', ['-c', PROFILE.beetsConfig, ...args], { maxBuffer: 512 * 1024 * 1024 });
const stamp = () => new Date().toISOString().replace(/[:T]/g, '-').slice(0, 19);
const rel = (p) => path.relative(ROOT, p) || '.';
const isInside = (root, p) => { const r = path.relative(root, path.resolve(p)); return r && !r.startsWith('..') && !path.isAbsolute(r); };

// ---------------------------------------------------------------------------
// Normalisation
// ---------------------------------------------------------------------------
const norm = (t) => String(t || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '')
  .replace(/&/g, ' and ').replace(/['’`]/g, '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
/** Artiste principal : « Guizmo feat. Soprano », « Guizmo, Soprano », « Guizmo & Da Uzi » -> « guizmo ». */
const mainArtist = (a) => norm(String(a || '').split(/\s+(?:feat\.?|ft\.?|featuring|with|avec|x|vs\.?)\s+|\s*[,;/&]\s*/i)[0]);
/** Titre comparé pour repérer un morceau en double : sans « feat. … » ; les versions (Remix, Live…) restent distinctes. */
/** Nom d'album sans mention d'édition : « X (Soundtrack from the Motion Picture) », « X: Music From and Inspired by the
 *  Motion Picture », « X (Deluxe Edition) », « X - Remastered » -> « X ». */
const EDITION = /\b(soundtrack|motion picture|original score|score|bande originale|ost|music from|inspired by|from the (film|movie|series)|original cast|deluxe|edition|[ée]dition|remaster(ed)?|expanded|anniversary|bonus tracks?)\b/i;
const albumBase = (a) => {
  let s = String(a || '');
  s = s.replace(/\s*[([]([^)\]]*)[)\]]/g, (m, inner) => (EDITION.test(inner) ? '' : m));
  s = s.replace(/\s*(?::|\s-\s)\s*([^:]+)$/, (m, tail) => (EDITION.test(tail) ? '' : m));
  return s.trim() || String(a || '');
};
/** Clé de regroupement d'un album : sans mention d'édition, et « Pt. » = « Part », « Vol. » = « Volume », « II » = « 2 »
 *  (« Harry Potter & The Deathly Hallows Part II » = « … and the Deathly Hallows, Pt. 2 (Original Motion Picture Soundtrack) »). */
const ROMAN = { i: 1, ii: 2, iii: 3, iv: 4, v: 5, vi: 6, vii: 7, viii: 8, ix: 9, x: 10 };
const albumKey = (a) => norm(albumBase(a))
  .replace(/\bpt\b/g, 'part').replace(/\bvol(ume)?\b/g, 'volume')
  .replace(/\b(part|volume|chapter|chapitre|tome|disc|cd) (i|ii|iii|iv|v|vi|vii|viii|ix|x)\b/g, (m, w, r) => `${w} ${ROMAN[r]}`);
const titleKey = (t) => norm(String(t || '').replace(/[([]\s*(feat|ft|featuring)\b[^)\]]*[)\]]/gi, ' ').replace(/\s+(feat|ft|featuring)\.?\s.*$/i, ''));

// ---------------------------------------------------------------------------
// SCAN
// ---------------------------------------------------------------------------
const FIELDS = ['id', 'album_id', 'album', 'albumartist', 'artist', 'year', 'track', 'disc', 'title', 'mb_albumid', 'comp', 'path'];
const SEP = '\u001f';

async function readLibrary() {
  const { stdout } = await beet('ls', '-f', FIELDS.map((f) => `$${f}`).join(SEP));
  return stdout.split('\n').filter(Boolean).map((line) => {
    const v = line.split(SEP);
    const it = Object.fromEntries(FIELDS.map((f, i) => [f, (v[i] || '').trim()]));
    it.id = Number(it.id); it.album_id = Number(it.album_id) || 0; it.year = Number(it.year) || 0;
    it.track = Number(it.track) || 0; it.disc = Number(it.disc) || 0;
    it.comp = it.comp === 'True' || it.comp === '1';
    return it;
  }).filter((it) => it.id && it.path);
}

async function coverHash(dir) {
  try {
    const name = (await fs.readdir(dir)).find((n) => IMAGE.test(n));
    if (!name) return null;
    return crypto.createHash('md5').update(await fs.readFile(path.join(dir, name))).digest('hex').slice(0, 10);
  } catch (e) { return null; }
}

async function scan() {
  const only = norm(option('--only') || '');
  console.log(`${i18n.t('tools.library_x_profile_x_beets_x', ROOT, PROFILE.name, PROFILE.beetsConfig)}`);
  const items = (await readLibrary()).filter((it) => isInside(ROOT, it.path));
  console.log(`${i18n.t('tools.x_tracks_in_the_beets_database', items.length)}`);

  // Entité = un album Beets dans un dossier (un morceau seul compte avec son dossier)
  const entities = new Map();
  for (const it of items) {
    if (!norm(it.album)) continue;
    // Entrée sans fichier : pas une partie d'album (c'est une entrée fantôme : outil « Entrées fantômes »). Celles d'un ancien
    // album qui a aussi de vrais fichiers sont rattachées pendant la réunion.
    if (!await fs.pathExists(it.path)) continue;
    // Morceau seul dont l'album porte son propre titre (single) : pas un album éclaté
    if (!it.album_id && norm(it.album) === norm(it.title)) continue;
    const dir = path.dirname(it.path);
    const key = `${it.album_id || 'seul'}|${dir}`;
    if (!entities.has(key)) entities.set(key, { key, albumId: it.album_id, dir, items: [] });
    entities.get(key).items.push(it);
  }
  // Regroupement : même nom d'album (sans mention d'édition : « (Soundtrack from the Motion Picture) », « Deluxe »…)
  // + même artiste principal. Des noms qui ne diffèrent que par l'édition rendent le groupe « à vérifier ».
  const groups = new Map();
  for (const e of entities.values()) {
    const first = e.items[0];
    const gk = `${mainArtist(first.albumartist || first.artist)}|${albumKey(first.album)}`;
    if (only && !gk.includes(only) && !norm(e.dir).includes(only)) continue;
    if (!groups.has(gk)) groups.set(gk, []);
    groups.get(gk).push(e);
  }

  const plan = { createdAt: new Date().toISOString(), profile: PROFILE.id, root: ROOT, beetsConfig: PROFILE.beetsConfig, groups: [] };
  for (const [gk, list] of groups) {
    if (list.length < 2) continue;
    // Entité principale : un vrai album Beets, puis un dossier dont le nom porte l'année (« Album (2004) »), puis le plus
    // de morceaux, puis un identifiant MusicBrainz
    const withYear = (e) => /\(\d{4}\)\s*$/.test(path.basename(e.dir));
    list.sort((a, b) => Boolean(b.albumId) - Boolean(a.albumId) || withYear(b) - withYear(a) || b.items.length - a.items.length || Boolean(b.items[0].mb_albumid) - Boolean(a.items[0].mb_albumid));
    const main = list[0];
    const ref = main.items[0];
    const reasons = new Set();
    const problems = [];
    const describe = async (e) => {
      const f = e.items[0];
      return { dir: e.dir, albumId: e.albumId, single: !e.albumId, count: e.items.length, album: f.album, albumartist: f.albumartist || f.artist,
        year: f.year, mb_albumid: f.mb_albumid, comp: f.comp, cover: await coverHash(e.dir),
        items: await Promise.all(e.items.map(async (it) => ({ id: it.id, track: it.track, disc: it.disc, title: it.title, path: it.path,
          ...(await fs.pathExists(it.path) ? {} : { missing: true }) }))) };
    };
    const ents = [];
    for (const e of list) ents.push(await describe(e));
    const m = ents[0];
    for (const e of ents.slice(1)) {
      if (e.dir !== m.dir) reasons.add('dossiers différents');
      if (e.albumId && m.albumId && e.albumId !== m.albumId && e.dir === m.dir) reasons.add('deux albums Beets dans le même dossier');
      if (e.single) reasons.add('morceaux téléchargés seuls');
      if (e.year && m.year && e.year !== m.year) reasons.add(`années différentes (${m.year} / ${e.year})`);
      if (norm(e.albumartist) !== norm(m.albumartist)) reasons.add(`artiste d'album différent (« ${m.albumartist} » / « ${e.albumartist} »)`);
      if (e.mb_albumid && m.mb_albumid && e.mb_albumid !== m.mb_albumid) reasons.add('identifiants MusicBrainz différents');
      if (e.album !== m.album) reasons.add(`orthographe de l'album (« ${m.album} » / « ${e.album} »)`);
      if (e.comp !== m.comp) reasons.add('marque « compilation » différente');
    }
    // Doublons et conflits de numéros
    const seenTitle = new Map();
    const seenNum = new Map();
    const duplicates = new Set();
    // Une entrée sans fichier n'est pas un exemplaire : elle ne rend pas « en double » le vrai fichier d'une autre partie
    ents.forEach((e, ei) => e.items.filter((it) => !it.missing).forEach((it) => {
      const tk = titleKey(it.title);
      if (seenTitle.has(tk) && seenTitle.get(tk).ei !== ei) { duplicates.add(it.id); problems.push(`en double : « ${it.title} » (${rel(it.path)} et ${rel(seenTitle.get(tk).path)})`); } else if (!seenTitle.has(tk)) seenTitle.set(tk, { ei, path: it.path });
      if (it.track) {
        const nk = `${it.disc || 1}-${it.track}`;
        const prev = seenNum.get(nk);
        if (prev && prev.ei !== ei && titleKey(prev.title) !== tk) problems.push(`piste ${it.track}${it.disc > 1 ? ` (disque ${it.disc})` : ''} prise deux fois : « ${prev.title} » et « ${it.title} »`);
        else if (!prev) seenNum.set(nk, { ei, title: it.title });
      }
    }));
    // Pochettes : seulement les dossiers d'album (le dossier « Singles » n'a pas la pochette de l'album)
    const albumDirs = ents.filter((e) => !e.single);
    const withCover = albumDirs.filter((e) => e.cover);
    const covers = new Set(withCover.map((e) => e.cover));
    const sameCover = withCover.length >= 2 && covers.size === 1;
    const coverText = !withCover.length ? 'aucune pochette' : covers.size > 1 ? 'pochettes différentes'
      : withCover.length === albumDirs.length ? (albumDirs.length > 1 ? 'même pochette' : 'pochette dans un seul dossier') : `même pochette dans ${withCover.length} dossier(s) sur ${albumDirs.length}`;
    // Années différentes : réédition possible… sauf si les dossiers ont la même pochette (même sortie, année mal renseignée)
    const names = [...new Set(ents.map((e) => e.album))];
    if (new Set(names.map(norm)).size > 1) problems.push(`noms d'album différents : ${names.map((n) => `« ${n} »`).join(' / ')} (éditions différentes ?)`);
    const years = new Set(ents.map((e) => e.year).filter(Boolean));
    if (years.size > 1 && !sameCover) problems.push(`années différentes : ${[...years].join(', ')} (réédition ?)`);
    plan.groups.push({
      key: gk, artist: m.albumartist, album: m.album, year: m.year,
      status: problems.length ? 'à vérifier' : 'sûr',
      reasons: [...reasons], problems,
      cover: coverText,
      target: { dir: m.dir, album: ref.album, albumartist: ref.albumartist || ref.artist, year: ref.year, mb_albumid: ref.mb_albumid, comp: ref.comp },
      main: m, others: ents.slice(1), duplicates: [...duplicates]
    });
  }
  plan.groups.sort((a, b) => (a.status === b.status ? 0 : a.status === 'sûr' ? -1 : 1) || a.artist.localeCompare(b.artist) || a.album.localeCompare(b.album));
  // Albums déjà réunis lors d'une analyse précédente qui reviennent : marqués, avec la date de la réunion (la page dit pourquoi)
  const previous = await latest('plan-');
  if (previous) {
    try {
      const doneAt = new Map((await fs.readJson(previous)).groups.filter((g) => g.done).map((g) => [g.key, g.done]));
      for (const g of plan.groups) if (doneAt.has(g.key)) g.again = doneAt.get(g.key);
    } catch (e) { /* plan précédent illisible */ }
  }

  await fs.ensureDir(OUT_DIR);
  const base = path.join(OUT_DIR, `plan-${stamp()}`);
  await fs.writeJson(`${base}.json`, plan, { spaces: 1 });
  const lines = [`ALBUMS ÉCLATÉS — ${new Date().toLocaleString('fr-FR')} — ${ROOT}`, ''];
  const safe = plan.groups.filter((g) => g.status === 'sûr').length;
  lines.push(`${plan.groups.length} album(s) éclaté(s) : ${safe} sûr(s), ${plan.groups.length - safe} à vérifier.`, '');
  for (const g of plan.groups) {
    lines.push(`■ ${g.artist} — ${g.album}${g.year ? ` (${g.year})` : ''}   [${g.status}]   ${g.cover}`);
    if (g.reasons.length) lines.push(`  Pourquoi : ${g.reasons.join(' ; ')}`);
    for (const p of g.problems) lines.push(`  ⚠ ${p}`);
    lines.push(`  ★ ${rel(g.main.dir)}  (${g.main.count} morceau(x)${g.main.single ? ', seuls' : ''})   <- album gardé`);
    for (const o of g.others) lines.push(`  + ${rel(o.dir)}  (${o.count} morceau(x)${o.single ? ', téléchargés seuls' : ''}${o.year !== g.main.year && o.year ? `, ${o.year}` : ''})`);
    lines.push('');
  }
  await fs.writeFile(`${base}.txt`, lines.join('\n'));
  console.log(lines.slice(1).join('\n'));
  console.log(`@@résumé ${JSON.stringify({ level: plan.groups.length ? 'warn' : 'ok', text: plan.groups.length ? `${i18n.t('tools.x_split_album_x_x_ready', plan.groups.length, plan.groups.length > 1 ? 's' : '', plan.groups.length > 1 ? 's' : '', safe, safe > 1 ? 's' : '', plan.groups.length - safe)}` : i18n.t('tools.no_split_album'), count: plan.groups.length, fixable: safe > 0, safe })}`);
  if (!FROM_PAGE) console.log(`${i18n.t('tools.report_x_txt_plan_x_json', base, base)}`);
  else console.log(`
${i18n.t('tools.nothing_was_changed')}`);
}

// ---------------------------------------------------------------------------
// APPLY
// ---------------------------------------------------------------------------
/** Dernier plan (ou journal) de CETTE bibliothèque. */
async function latest(prefix) {
  if (!await fs.pathExists(OUT_DIR)) return null;
  const files = (await fs.readdir(OUT_DIR)).filter((n) => n.startsWith(prefix) && n.endsWith('.json')).sort().reverse();
  for (const f of files) {
    const full = path.join(OUT_DIR, f);
    try {
      const data = await fs.readJson(full);
      const profile = data.profile || (await fs.readJson(data.plan).catch(() => ({}))).profile;
      if (!profile || profile === PROFILE.id) return full;
    } catch (e) { /* fichier illisible : suivant */ }
  }
  return null;
}

const setArgs = (t) => [`album=${t.album}`, `albumartist=${t.albumartist}`, `year=${t.year || 0}`, `mb_albumid=${t.mb_albumid || ''}`, `comp=${t.comp ? 'True' : 'False'}`];

/**
 * Config Beets temporaire (copie de la tienne, à côté d'elle pour que ses chemins relatifs restent bons) avec
 * « duplicate_action: keep » : un morceau réimporté rejoint le dossier de l'album existant au lieu d'être sauté.
 */
async function withKeepDuplicates(run) {
  const tmp = path.join(path.dirname(PROFILE.beetsConfig), `.split-albums-${process.pid}.yaml`);
  let text = await fs.readFile(PROFILE.beetsConfig, 'utf8');
  if (/^\s+duplicate_action:.*$/m.test(text)) text = text.replace(/^(\s+)duplicate_action:.*$/m, '$1duplicate_action: keep');
  else if (/^import:\s*$/m.test(text)) text = text.replace(/^import:\s*$/m, 'import:\n  duplicate_action: keep');
  else text += '\nimport:\n  duplicate_action: keep\n';
  await fs.writeFile(tmp, text);
  try { return await run(tmp); } finally { await fs.remove(tmp).catch(() => {}); }
}

/** Dossier vidé de sa musique : pochettes et fichiers annexes rejoignent le dossier principal, puis le dossier est retiré. */
async function tidy(dir, mainDir, report) {
  let current = dir;
  while (isInside(ROOT, current) && current !== mainDir) {
    let entries;
    try { entries = await fs.readdir(current, { withFileTypes: true }); } catch (e) { return; }
    if (entries.some((e) => e.isDirectory() || AUDIO.test(e.name))) return;
    for (const e of entries) {
      const dest = path.join(mainDir, e.name);
      if (e.name.startsWith('.') || await fs.pathExists(dest)) await fs.remove(path.join(current, e.name));
      else await fs.move(path.join(current, e.name), dest);
    }
    await fs.rmdir(current).catch(() => {});
    report.push(`  dossier retiré : ${rel(current)}`);
    current = path.dirname(current);
  }
}

async function apply() {
  const file = positional || await latest('plan-');
  if (!file) { console.error(i18n.t('tools.no_plan_run_scan_first')); process.exit(1); }
  const plan = await fs.readJson(file);
  const only = norm(option('--only') || '');
  // --group <clé> : un seul album, choisi dans la page Outils (même « à vérifier » : la personne a décidé)
  // --groups-file <fichier.json> : les albums cochés dans la page (liste de clés)
  // Chaque entrée : la clé de l'album, ou { key, dir, album, albumartist, year } (dossier gardé et informations modifiés dans la page)
  const listFile = option('--groups-file');
  const entries = listFile ? (await fs.readJson(listFile)).map((e) => (typeof e === 'string' ? { key: e } : e)) : null;
  const chosen = entries ? new Set(entries.map((e) => e.key)) : null;
  const editsOf = new Map((entries || []).map((e) => [e.key, e]));
  if (listFile) await fs.remove(listFile).catch(() => {});
  const one = option('--group');
  const groups = chosen ? plan.groups.filter((g) => chosen.has(g.key) && !g.done)
    : one ? plan.groups.filter((g) => g.key === one && !g.done)
    : plan.groups.filter((g) => !g.done && (g.status === 'sûr' || flag('--avec-douteux')) && (!only || g.key.includes(only)));
  if ((one || chosen) && !groups.length) { console.error('Cet album n\'est plus dans la dernière analyse (ou il est déjà réuni) : relance l\'analyse.'); process.exit(1); }
  const skipped = plan.groups.length - groups.length;
  console.log(`${i18n.t('tools.x_x_album_s_to_merge', FROM_PAGE ? '' : `${i18n.t('tools.plan_x', file)}
`, groups.length, skipped && !one && !chosen ? ` ${i18n.t('tools.x_left_already_merged_to_check', skipped)}` : '')}`);
  // Disposition de chaque album : dossier gardé et informations (celles de l'analyse, ou celles choisies dans la page)
  for (const g of groups) {
    const e = editsOf.get(g.key) || {};
    const a = arrange(g, e.dir);
    if (!a) { console.error(`${g.artist} — ${g.album} : le dossier choisi (${rel(e.dir)}) ne contient pas d'album Beets : relance l'analyse.`); process.exit(1); }
    const target = withEdits(a.target, e);
    // Marque « compilation » : celle de l'ALBUM gardé, pas celle de son premier morceau (elles peuvent différer) ; sinon Beets
    // range le morceau rattaché ailleurs (« Various Artists/… » au lieu de « Compilations/… ») et l'album revient.
    if (a.main.albumId) {
      const { stdout } = await beet('ls', '-a', '-f', '$comp', `id:${a.main.albumId}`).catch(() => ({ stdout: '' }));
      if (/^(true|false)$/i.test(stdout.trim())) target.comp = /^true$/i.test(stdout.trim());
    }
    g.arranged = { ...a, target };
  }
  // Playlists (titres aimés compris) : notées avant de déplacer, pour que les morceaux y reviennent à leur place
  const before = new Map();
  for (const g of groups) for (const e of [g.arranged.main, ...g.arranged.others]) for (const it of e.items || []) if (it.id && it.path) before.set(Number(it.id), it.path);
  const follow = await require('../src/playlistFollow').snapshot([...before.values()]);
  for (const g of groups) {
    const { main, others, target } = g.arranged;
    const changed = mainChanges(main, target) ? ` · informations : « ${target.album} », ${target.albumartist}${target.year ? `, ${target.year}` : ''}` : '';
    console.log(`  • ${g.artist} — ${g.album} : ${others.reduce((n, o) => n + o.count, 0)} morceau(x) rejoignent ${rel(main.dir)}${changed}`);
  }
  if (!flag('--yes')) { console.log(`
${i18n.t('tools.nothing_was_changed_to_apply_add')}`); return; }

  const journal = { createdAt: new Date().toISOString(), plan: file, beetsConfig: PROFILE.beetsConfig, changes: [] };
  const report = [];
  const did = []; const failed = []; let leftDupes = 0; let ghostsTotal = 0;
  for (const g of groups) {
    console.log(`\n■ ${g.artist} — ${g.album}`);
    const { main, others, duplicates, target: t } = g.arranged;
    delete g.arranged; // pas dans le plan réécrit plus bas
    let joined = 0; let gGhosts = 0;
    let mainDir = main.dir;
    // Informations modifiées dans la page (ou dossier gardé dont les informations diffèrent) : l'album gardé les reçoit
    // aussi, sinon il resterait à part. Beets le renomme d'après elles.
    if (mainChanges(main, t)) {
      const old = { album: main.album, albumartist: main.albumartist, year: main.year, mb_albumid: main.mb_albumid, comp: main.comp };
      try {
        if (main.albumId) {
          await beet('modify', '-a', '-y', `id:${main.albumId}`, ...setArgs(t));
          journal.changes.push({ kind: 'album', group: g.key, albumId: main.albumId, old, items: main.items.map((it) => it.id) });
          const { stdout } = await beet('ls', '-a', '-f', '$path', `id:${main.albumId}`).catch(() => ({ stdout: '' }));
          if (stdout.trim()) mainDir = stdout.trim().split('\n')[0];
        } else {
          for (const it of main.items) await beet('modify', '-y', `id:${it.id}`, ...setArgs(t));
          journal.changes.push({ kind: 'items', group: g.key, old, items: main.items.map((it) => it.id) });
        }
        console.log(`  ${i18n.t('tools.kept_album_x_x_x', t.album, t.albumartist, t.year ? `, ${t.year}` : '')}`);
        g.done = new Date().toISOString();
        if (mainDir !== main.dir) await tidy(main.dir, mainDir, report);
      } catch (err) {
        failed.push(`${g.artist} — ${g.album}, album gardé ${rel(main.dir)} : ${String(err.stderr || err.message).trim().split('\n').pop()}`);
        continue; // sans l'album gardé à jour, les autres parties le rejoindraient sous d'autres informations
      }
    }
    for (const o of others) {
      // Fichiers encore là, et pas déjà réunis depuis le scan
      const moving = o.items.filter((it) => !duplicates.includes(it.id) && fs.existsSync(it.path));
      const dupes = o.items.filter((it) => duplicates.includes(it.id) && fs.existsSync(it.path));
      const missing = o.items.filter((it) => !fs.existsSync(it.path));
      for (const d of dupes) console.log(`  ${i18n.t('tools.left_duplicate_x', rel(d.path))}`);
      for (const m of missing) console.log(`  · entrée sans fichier : ${rel(m.path)}`);
      leftDupes += dupes.length;
      // Rien à déplacer, mais des entrées sans fichier : rattachées quand même (sinon l'ancien album ne se vide jamais)
      if (!moving.length && !(main.albumId && missing.length)) continue;
      const old = { album: o.album, albumartist: o.albumartist, year: o.year, mb_albumid: o.mb_albumid, comp: o.comp };
      try {
        if (main.albumId) {
          // Chaque morceau est RATTACHÉ à l'album gardé (album_id), en plus de prendre ses informations : sans ça, Beets garde
          // plusieurs albums du même nom (dans le même dossier) et l'album réapparaît à l'analyse suivante. Un morceau seul est
          // rangé par Beets dans le dossier de l'album. L'album Beets resté vide est ensuite retiré de la base (aucun fichier).
          for (const it of moving) {
            await beet('modify', '-y', `id:${it.id}`, ...setArgs(t), `album_id=${main.albumId}`);
            // Rangé explicitement : un morceau déjà dans le bon album (même album Beets, fichier dans un autre dossier) ne
            // change pas, et Beets ne le déplacerait pas -> il resterait dans son dossier et l'album reviendrait à l'analyse.
            await beet('move', `id:${it.id}`);
            // Vérifié : Beets choisit « Compilations/… » ou « Artiste/… » d'après la marque « compilation » du MORCEAU, qui
            // peut différer de celle de l'album et des autres morceaux. Hors du dossier gardé : essai avec l'autre marque.
            const dirOf = async () => path.dirname((await beet('ls', '-f', '$path', `id:${it.id}`)).stdout.trim());
            if (await dirOf() !== mainDir) {
              await beet('modify', '-y', `id:${it.id}`, `comp=${t.comp ? 'False' : 'True'}`);
              await beet('move', `id:${it.id}`);
              const now = await dirOf();
              if (now !== mainDir) failed.push(`${g.artist} — ${g.album} : « ${it.title} » est rattaché à l'album, mais Beets le range dans « ${rel(now)} » et non dans « ${rel(mainDir)} » (règle de nommage) : vérifie l'artiste de l'album et la marque « compilation » de ce morceau (onglet Beets, « Modifier des morceaux »).`);
            }
          }
          // Entrées sans fichier de l'ancien album : rattachées aussi, sans toucher à aucun fichier (-W -M), pour que l'ancien
          // album puisse être vidé. Elles restent pour « Entrées fantômes ».
          const ghostIds = [];
          for (const m of missing) {
            if (o.albumId && o.albumId === main.albumId) continue;
            await beet('modify', '-y', '-W', '-M', `id:${m.id}`, ...setArgs(t), `album_id=${main.albumId}`); ghostIds.push(m.id);
          }
          if (o.albumId && o.albumId !== main.albumId) {
            const { stdout } = await beet('ls', '-f', `$id${SEP}$path`, `album_id:${o.albumId}`);
            for (const line of stdout.split('\n').filter(Boolean)) {
              const [id, p] = line.split(SEP);
              if (!fs.existsSync(p) && !ghostIds.includes(Number(id))) { await beet('modify', '-y', '-W', '-M', `id:${id}`, ...setArgs(t), `album_id=${main.albumId}`); ghostIds.push(Number(id)); }
            }
          }
          let emptied = false;
          if (o.albumId && o.albumId !== main.albumId) {
            const { stdout } = await beet('ls', '-f', '$id', `album_id:${o.albumId}`);
            if (!stdout.trim()) {
              // L'album a pu être retiré juste avant (un même album Beets dans deux dossiers, ex. « Booba/ » et « booba/ »)
              const exists = (await beet('ls', '-a', '-f', '$id', `id:${o.albumId}`)).stdout.trim();
              if (exists) await beet('remove', '-a', '-f', `id:${o.albumId}`);
              emptied = true;
            }
          }
          if (ghostIds.length) console.log(`  ${i18n.t('tools.x_entry_ies_without_a_file', ghostIds.length)}`);
          gGhosts += ghostIds.length; ghostsTotal += ghostIds.length;
          // Même album Beets (fichier seulement dans un autre dossier) : rien à défaire dans Beets à l'annulation
          if (o.albumId && o.albumId === main.albumId) journal.changes.push({ kind: 'moved', group: g.key, old, items: moving.map((it) => it.id) });
          else journal.changes.push({ kind: 'attach', group: g.key, old, oldAlbumId: o.albumId || null, emptied, items: moving.map((it) => it.id), ghosts: ghostIds });
        } else if (o.albumId && !dupes.length) {
          // Album Beets entier : réglé au niveau de l'album, Beets déplace tous ses fichiers
          await beet('modify', '-a', '-y', `id:${o.albumId}`, ...setArgs(t));
          journal.changes.push({ kind: 'album', group: g.key, albumId: o.albumId, old, items: moving.map((it) => it.id) });
        } else {
          for (const it of moving) {
            await beet('modify', '-y', `id:${it.id}`, ...setArgs(t));
            if (!o.albumId) {
              // Morceau seul : rangé par Beets à part (« Non-Album »…) ; retiré de la base puis réimporté tel quel pour rejoindre
              // l'album. Avec « duplicate_action: skip », Beets sauterait l'import (l'album existe déjà) : config temporaire en « keep ».
              const { stdout } = await beet('ls', '-f', '$path', `id:${it.id}`);
              const p = stdout.trim() || it.path;
              await beet('remove', '-f', `id:${it.id}`);
              await withKeepDuplicates((cfg) => execFileAsync('beet', ['-c', cfg, 'import', '-A', '-q', p], { maxBuffer: 64 * 1024 * 1024 }));
            }
          }
          journal.changes.push({ kind: o.albumId ? 'items' : 'singles', group: g.key, old, items: moving.map((it) => it.id), titles: moving.map((it) => it.title), album: t.album, albumartist: t.albumartist });
        }
        if (moving.length) console.log(`  ${i18n.t('tools.x_track_s_of_x', moving.length, rel(o.dir))}`);
        joined += moving.length;
        g.done = new Date().toISOString();
        await tidy(o.dir, mainDir, report);
      } catch (err) {
        failed.push(`${g.artist} — ${g.album}, ${rel(o.dir)} : ${String(err.stderr || err.message).trim().split('\n').pop()}`);
      }
    }
    if (joined) did.push(`${g.artist} — ${g.album} : ${joined} morceau${joined > 1 ? 'x ont' : ' a'} rejoint « ${rel(mainDir)} »${mainChanges(main, t) ? `, sous « ${t.album} » (${t.albumartist}${t.year ? `, ${t.year}` : ''})` : ''}.`);
    else if (gGhosts) did.push(`${g.artist} — ${g.album} : aucun fichier à déplacer ; ${gGhosts > 1 ? `${gGhosts} entrées sans fichier ont été rattachées` : 'une entrée sans fichier a été rattachée'} à l'album gardé, qui est maintenant le seul.`);
    else if (g.done) did.push(`${g.artist} — ${g.album} : l'album gardé a pris les informations « ${t.album} » (${t.albumartist}${t.year ? `, ${t.year}` : ''}).`);
  }
  report.forEach((l) => console.log(l));
  await fs.ensureDir(OUT_DIR);
  const jf = path.join(OUT_DIR, `journal-${stamp()}.json`);
  await fs.writeJson(jf, journal, { spaces: 1 });
  await fs.writeJson(file, plan, { spaces: 1 }); // albums réunis marqués « done » (la page Outils les montre réunis)
  console.log(FROM_PAGE ? `
${i18n.t('tools.can_be_undone_with_undo_the')}` : `
${i18n.t('tools.log_x_undo_node_scripts_split', jf)}`);
  failed.forEach((f) => console.log(`  ✗ ${f}`));
  const albums = did.length;
  console.log(`@@résumé ${JSON.stringify({
    level: failed.length ? (albums ? 'warn' : 'error') : 'ok',
    text: `${i18n.t('tools.x_album_x_merged_x', albums, albums > 1 ? 's' : '', albums > 1 ? 's' : '', failed.length ? ` · ${i18n.t('tools.x_failure_x', failed.length, failed.length > 1 ? 's' : '')}` : '')}`,
    report: {
      did: did.length ? [...did, i18n.t('tools.the_tracks_took_the_information_of')] : [],
      untouched: `${i18n.t('tools.no_file_was_deleted_x_x', ghostsTotal ? ` ${i18n.t('tools.x_without_touching_any_file_ghost', ghostsTotal > 1 ? `${i18n.t('tools.x_beets_entries_without_a_file', ghostsTotal)}` : i18n.t('tools.a_beets_entry_without_a_file'), ghostsTotal > 1 ? 'les retirera' : 'la retirera')}` : '', leftDupes ? ` ${i18n.t('tools.x_track_x_to_x_place_2', leftDupes, leftDupes > 1 ? i18n.t('tools.x_in_duplicate_remained') : ` ${i18n.t('tools.duplicate_remained')}`, leftDupes > 1 ? 'leur' : 'sa')}` : '')}`,
      failed, failedCount: failed.length,
      next: albums ? i18n.t('tools.check_in_your_player_that_each') : '',
      nextAction: albums ? { tool: 'split-albums', action: 'undo', label: i18n.t('tools.undo_the_last_merge'), confirm: i18n.t('tools.put_the_albums_back_as_before') } : null
    }
  })}`);
  await rescan();
  if (follow.size) {
    const now = new Map((await readLibrary().catch(() => [])).map((it) => [Number(it.id), it.path]));
    const pairs = [...before].filter(([id, from]) => follow.has(from) && now.get(id) && now.get(id) !== from).map(([id, from]) => ({ from, to: now.get(id), memberships: follow.get(from) }));
    const kept = require('../src/playlistFollow').remember(pairs);
    if (kept) console.log(i18n.n('tools.count_playlist_entries_will_follow', kept));
  }
}

async function rescan() {
  try {
    const profiles = require('../src/libraryProfiles');
    const p = profiles.byId(PROFILE.id);
    if (p) { await require('../src/postProcess').triggerLibraryScan(p); console.log(i18n.t('tools.media_server_scan_requested')); }
  } catch (e) { console.log(`${i18n.t('tools.media_server_scan_not_requested_x', e.message)}`); }
}

// ---------------------------------------------------------------------------
// UNDO
// ---------------------------------------------------------------------------
/**
 * Annulation d'un rattachement : les morceaux reprennent leurs anciennes informations, puis quittent l'album gardé.
 * Morceaux d'un ancien album : retirés de la base (fichiers gardés), regroupés dans un dossier temporaire de la bibliothèque
 * et réimportés tels quels -> Beets recrée leur album et les range d'après leurs tags. Morceau seul : réimporté seul.
 */
async function detach(c) {
  for (const id of c.items) await beet('modify', '-y', `id:${id}`, ...setArgs(c.old));
  const paths = [];
  for (const id of c.items) {
    const { stdout } = await beet('ls', '-f', '$path', `id:${id}`);
    if (stdout.trim()) paths.push(stdout.trim());
  }
  for (const id of c.items) await beet('remove', '-f', `id:${id}`);
  if (c.oldAlbumId) {
    const tmp = path.join(ROOT, `_annulation-${process.pid}-${Date.now()}`);
    await fs.ensureDir(tmp);
    for (const p of paths) await fs.move(p, path.join(tmp, path.basename(p)), { overwrite: false }).catch(() => {});
    await withKeepDuplicates((cfg) => execFileAsync('beet', ['-c', cfg, 'import', '-A', '-q', tmp], { maxBuffer: 64 * 1024 * 1024 }));
    // Retiré seulement s'il est vide (Beets a déplacé les fichiers) : sinon, rien n'est effacé et le dossier reste visible
    const left = await fs.pathExists(tmp) ? await fs.readdir(tmp) : []; // Beets retire souvent lui-même le dossier vidé
    if (!left.length) await fs.rmdir(tmp).catch(() => {});
    else console.log(`  ${i18n.t('tools.files_remained_in_x_import_this', rel(tmp))}`);
  } else {
    for (const p of paths) await withKeepDuplicates((cfg) => execFileAsync('beet', ['-c', cfg, 'import', '-A', '-q', '-s', p], { maxBuffer: 64 * 1024 * 1024 }));
  }
}

async function undo() {
  const file = positional || await latest('journal-');
  if (!file) { console.error(i18n.t('tools.no_log')); process.exit(1); }
  const journal = await fs.readJson(file);
  // Une réunion ne s'annule qu'une fois : rejouer l'annulation pourrait viser d'autres morceaux (numéros réutilisés par Beets)
  if (journal.undoneAt) {
    console.log(`${i18n.t('tools.the_last_merge_was_already_undone', new Date(journal.undoneAt).toLocaleString('fr-FR'))}`);
    console.log(`@@résumé ${JSON.stringify({ level: 'info', text: i18n.t('tools.already_canceled_nothing_to_do'), report: { did: [], untouched: i18n.t('tools.nothing_was_changed_the_last_merge'), failed: [], next: i18n.t('tools.run_the_analysis_again_to_see_2') } })}`);
    return;
  }
  console.log(`${i18n.t('tools.log_x_x_change_s_to', file, journal.changes.length)}`);
  if (!flag('--yes')) { console.log(i18n.t('tools.nothing_was_changed_to_undo_add')); return; }
  const undone = new Set();
  for (const c of journal.changes.slice().reverse()) {
    try {
      if (c.kind === 'moved') { console.log(`  ${i18n.t('tools.x_file_s_filed_in_their', c.old.album)}`); undone.add(c.group); continue; }
      if (c.kind === 'attach') await detach(c);
      else if (c.kind === 'album') await beet('modify', '-a', '-y', `id:${c.albumId}`, ...setArgs(c.old));
      else if (c.kind === 'items') for (const id of c.items) await beet('modify', '-y', `id:${id}`, ...setArgs(c.old));
      else for (const title of c.titles) await beet('modify', '-y', `album:${c.album}`, `albumartist:${c.albumartist}`, `title:${title}`, ...setArgs(c.old));
      console.log(`  ${i18n.t('tools.x_x_put_back', c.old.album, c.old.albumartist)}`);
      undone.add(c.group);
    } catch (err) { console.log(`  ✗ ${String(err.stderr || err.message).trim().split('\n').pop()}`); }
  }
  journal.undoneAt = new Date().toISOString();
  await fs.writeJson(file, journal, { spaces: 1 });
  // Albums remis : de nouveau proposés dans le plan
  if (journal.plan && await fs.pathExists(journal.plan)) {
    const plan = await fs.readJson(journal.plan);
    plan.groups.forEach((g) => { if (undone.has(g.key)) delete g.done; });
    await fs.writeJson(journal.plan, plan, { spaces: 1 });
  }
  console.log(`@@résumé ${JSON.stringify({ level: 'ok', text: `${i18n.t('tools.x_album_x_restored_as_before', undone.size, undone.size > 1 ? 's' : '')}`, report: {
    did: [`${i18n.t('tools.x_album_x_old_information_album', undone.size, undone.size > 1 ? i18n.t('tools.s_found_their') : ` ${i18n.t('tools.found_its')}`)}`],
    untouched: i18n.t('tools.no_file_was_deleted'), failed: [], next: i18n.t('tools.these_albums_are_offered_again_in') } })}`);
  await rescan();
}

(async () => {
  if (command === 'scan') await scan();
  else if (command === 'apply') await apply();
  else if (command === 'undo') await undo();
  else { console.log(require('fs').readFileSync(__filename, 'utf8').split('*/')[0].replace(/^#!.*\n'use strict';\n\/\*\*\n?/, '').replace(/^ \* ?/gm, '')); process.exit(command ? 1 : 0); }
  process.exit(0);
})().catch((err) => { console.error(err.stderr || err.message); process.exit(1); });
