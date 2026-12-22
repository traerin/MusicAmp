#!/usr/bin/env node
'use strict';
/**
 * Genres de la bibliothèque (Beets) : aperçu, puis application. Ne touche QU'AU champ « genre » : ni aux autres tags, ni
 * aux chemins (beet modify -M : aucun déplacement), ni aux pochettes.
 *
 *   node scripts/beets-genres.js scan  [--query "artist:Air"] [--source mb-deezer|mb|deezer|none] [--strategy fill|add|replace|normalize] [--max 1|2|3] [--profil <id>]
 *   node scripts/beets-genres.js apply --yes [--profil <id>]        (applique le dernier aperçu, tel quel)
 *   --plan <fichier> : aperçu gardé dans ce fichier (genres automatiques après un import, src/postProcess.js)
 *
 * Portée : une recherche Beets (un morceau, un album, un artiste, une sélection…) ; vide : toute la bibliothèque.
 * Les genres sont posés au niveau de l'ALBUM (beet modify -a) : tous ses morceaux reçoivent les mêmes.
 *
 * Stratégies :
 *   fill       compléter : seulement les albums SANS genre ;
 *   add        mettre à jour : genres trouvés ajoutés à ceux déjà là (ceux déjà là d'abord) ;
 *   replace    remplacer : genres trouvés à la place de ceux déjà là (rien n'est vidé si rien n'est trouvé) ;
 *   normalize  normaliser : aucune recherche en ligne, les genres déjà là sont remis en forme (casse, synonymes, doublons).
 * Toutes normalisent : « hip hop », « Hip Hop », « hiphop » → « Hip-Hop » ; plusieurs genres séparés par « ; ».
 *
 * Sources : MusicBrainz (genres votés du groupe de sorties : par son identifiant Beets, sinon par recherche artiste +
 * album), puis Deezer si MusicBrainz n'a rien (genres larges : « Rap/Hip Hop » → « Hip-Hop »).
 * Tests : GENRES_FAKE_SOURCE=fichier.json ({ "artiste|album": ["genre", …] }) remplace les sources en ligne.
 *
 * L'aperçu écrit data/beets-genres/plan.json (relu par apply) et termine par une ligne « @@résumé {…} » (page Outils).
 */
const path = require('path');
const fs = require('fs-extra');
const { execFile } = require('child_process');
const { promisify } = require('util');

const execFileAsync = promisify(execFile);
let config = {};
try { config = require('../src/config'); } catch (e) { /* hors du projet */ }
let i18n = { t: (k) => k };
try { i18n = require('../src/i18n'); } catch (e) { /* hors du projet */ }

const argv = process.argv.slice(2);
const [command] = argv;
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
  return { id: 'env', beetsConfig: process.env.BEETS_CONFIG || config.BEETS_CONFIG || '/app/beets-config.yaml' };
}
const PROFILE = resolveProfile();
const OUT_DIR = process.env.BEETS_GENRES_DIR || path.join(__dirname, '..', 'data', 'beets-genres');
// --plan : fichier d'aperçu à part (genres automatiques après un import : l'aperçu de la page Outils n'est pas touché)
const PLAN = option('--plan') || path.join(OUT_DIR, `plan-${PROFILE.id || 'env'}.json`);
const SEP = '\u001f';
const JOIN = '; ';
const SHOWN = 300; // lignes détaillées dans la console (le plan garde tout)
const beet = (...args) => execFileAsync('beet', ['-c', PROFILE.beetsConfig, ...args], { maxBuffer: 256 * 1024 * 1024 });
const summary = (level, text, extra = {}) => console.log(`@@résumé ${JSON.stringify({ level, text, ...extra })}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ------------------------------------------------------------------ Normalisation
/** Synonymes courants → forme retenue (clé : minuscules, sans accents ni ponctuation). */
const ALIASES = {
  hiphop: 'Hip-Hop', raphiphop: 'Hip-Hop', rapandhiphop: 'Hip-Hop', rap: 'Rap', frenchrap: 'Rap Français', rapfrancais: 'Rap Français',
  rnb: 'R&B', randb: 'R&B', rhythmandblues: 'R&B', contemporaryrandb: 'R&B', rnbsoul: 'R&B',
  drumandbass: 'Drum & Bass', drumnbass: 'Drum & Bass', dnb: 'Drum & Bass',
  electro: 'Electro', electronic: 'Electronic', electronica: 'Electronica', dance: 'Dance', edm: 'EDM',
  house: 'House', deephouse: 'Deep House', techno: 'Techno', trance: 'Trance', dubstep: 'Dubstep',
  pop: 'Pop', rock: 'Rock', indierock: 'Indie Rock', indie: 'Indie', alternative: 'Alternative', alternativerock: 'Alternative Rock',
  metal: 'Metal', heavymetal: 'Heavy Metal', punk: 'Punk', jazz: 'Jazz', blues: 'Blues', soul: 'Soul', funk: 'Funk',
  reggae: 'Reggae', dancehall: 'Dancehall', afrobeat: 'Afrobeat', afrobeats: 'Afrobeats', classical: 'Classical', classique: 'Classique',
  country: 'Country', folk: 'Folk', world: 'World', worldmusic: 'World', latin: 'Latin', soundtrack: 'Soundtrack', filmscores: 'Soundtrack',
  chanson: 'Chanson', chansonfrancaise: 'Chanson Française', varietefrancaise: 'Variété Française', ambient: 'Ambient', lofi: 'Lo-Fi', trap: 'Trap'
};
const SMALL = new Set(['and', 'of', 'the', 'n', 'et', 'de', 'la', 'le', 'du', 'des']);
const keyOf = (g) => String(g || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/&/g, 'and').replace(/[^a-z0-9]+/g, '');
function tidy(g) {
  const k = keyOf(g);
  if (!k) return '';
  if (ALIASES[k]) return ALIASES[k];
  return String(g).trim().replace(/\s+/g, ' ').split(' ').map((w, i) => {
    if (/^[A-Z0-9&]{2,}$/.test(w)) return w; // sigle (EDM, UK) gardé
    const low = w.toLowerCase();
    if (i > 0 && SMALL.has(low)) return low;
    return low.replace(/(^|[-/])(\p{L})/gu, (m, a, b) => a + b.toUpperCase());
  }).join(' ');
}
/** Liste de genres (texte « a; b, c » ou tableau) → genres propres, sans doublon, au plus `max`. */
function normalizeList(input, max) {
  const raw = Array.isArray(input) ? input : String(input || '').split(/\s*[;,|]\s*|\s+\/\s+/);
  const out = []; const seen = new Set();
  for (const g of raw.flatMap((x) => String(x).split(/\s*;\s*/))) {
    const t = tidy(g); const k = keyOf(t);
    if (!t || seen.has(k)) continue;
    seen.add(k); out.push(t);
  }
  return max ? out.slice(0, max) : out;
}

// ------------------------------------------------------------------ Sources
const MB_BASE = (process.env.MB_BASE_URL || 'https://musicbrainz.org/ws/2').replace(/\/+$/, '');
const MB_HEADERS = config.MUSICBRAINZ_HEADERS || { 'User-Agent': 'MusicAutomationApp/1.0.0 ( contact@example.com )' };
let axios = null;
const http = () => (axios = axios || require('axios'));
let lastMb = 0;
async function mbGet(endpoint, params) {
  const wait = 1100 - (Date.now() - lastMb); if (wait > 0) await sleep(wait); // 1 requête par seconde (règle de MusicBrainz)
  lastMb = Date.now();
  const { data } = await http().get(`${MB_BASE}/${endpoint}`, { params: { ...params, fmt: 'json' }, headers: MB_HEADERS, timeout: 20000 });
  return data;
}
const topGenres = (list) => (Array.isArray(list) ? list : []).filter((g) => g && g.name && (g.count || 0) > 0).sort((a, b) => (b.count || 0) - (a.count || 0)).map((g) => g.name);
async function fromMusicBrainz(album) {
  let rg = album.mbReleaseGroup;
  if (!rg && album.mbAlbum) { try { rg = ((await mbGet(`release/${album.mbAlbum}`, { inc: 'release-groups' }))['release-group'] || {}).id; } catch (e) { /* recherche ensuite */ } }
  if (!rg && album.artist && album.album) {
    const q = `releasegroup:"${album.album.replace(/"/g, '')}" AND artist:"${album.artist.replace(/"/g, '')}"`;
    const hit = ((await mbGet('release-group', { query: q, limit: 1 }))['release-groups'] || [])[0];
    if (hit && Number(hit.score) >= 90) rg = hit.id;
  }
  if (!rg) return [];
  return topGenres((await mbGet(`release-group/${rg}`, { inc: 'genres' })).genres);
}
async function fromDeezer(album) {
  if (!album.artist || !album.album) return [];
  const q = `artist:"${album.artist.replace(/"/g, '')}" album:"${album.album.replace(/"/g, '')}"`;
  const hit = ((await http().get('https://api.deezer.com/search/album', { params: { q, limit: 1 }, timeout: 15000 })).data.data || [])[0];
  if (!hit) return [];
  const full = (await http().get(`https://api.deezer.com/album/${hit.id}`, { timeout: 15000 })).data || {};
  return ((full.genres && full.genres.data) || []).map((g) => g.name);
}
let fake = null;
async function lookup(album, source) {
  if (process.env.GENRES_FAKE_SOURCE) {
    fake = fake || fs.readJsonSync(process.env.GENRES_FAKE_SOURCE);
    return { genres: fake[`${album.artist}|${album.album}`] || [], from: 'test' };
  }
  if (source === 'mb' || source === 'mb-deezer') {
    try { const g = await fromMusicBrainz(album); if (g.length) return { genres: g, from: 'MusicBrainz' }; } catch (e) { if (source === 'mb') throw e; }
  }
  if (source === 'deezer' || source === 'mb-deezer') {
    const g = await fromDeezer(album); if (g.length) return { genres: g, from: 'Deezer' };
  }
  return { genres: [], from: '' };
}

// ------------------------------------------------------------------ Aperçu
/** Champ des genres : « genre » (Beets 1.x, texte) ou « genres » (Beets 2.x, plusieurs valeurs séparées par « ; »). */
let FIELD = null;
async function genreField() {
  if (FIELD) return FIELD;
  try { const { stdout } = await beet('fields'); FIELD = /^\s*genre\s*$/m.test(stdout) ? 'genre' : /^\s*genres\s*$/m.test(stdout) ? 'genres' : 'genre'; } catch (e) { FIELD = 'genre'; }
  return FIELD;
}
const splitQuery = (q) => (String(q || '').match(/(?:[^\s"]+|"[^"]*")+/g) || []).map((x) => x.replace(/"/g, ''));
async function scan() {
  const strategy = ['fill', 'add', 'replace', 'normalize'].includes(option('--strategy')) ? option('--strategy') : 'fill';
  const source = ['mb-deezer', 'mb', 'deezer', 'none'].includes(option('--source')) ? option('--source') : 'mb-deezer';
  const max = Math.min(3, Math.max(1, Number(option('--max')) || 1));
  const query = option('--query') || '';
  const field = await genreField();
  const { stdout } = await beet('ls', '-a', '-f', ['$id', '$albumartist', '$album', `$${field}`, '$mb_releasegroupid', '$mb_albumid'].join(SEP), ...splitQuery(query));
  const albums = stdout.split('\n').filter(Boolean).map((l) => {
    const [id, artist, album, genre, mbReleaseGroup, mbAlbum] = l.split(SEP);
    return { id: Number(id), artist, album, genre: genre && genre !== `$${field}` ? genre : '', mbReleaseGroup, mbAlbum };
  }).filter((a) => a.id);
  console.log(i18n.t('tools.genres_scan_intro', albums.length, query || i18n.t('tools.genres_whole_library')));
  const changes = []; let notFound = 0; let failed = 0;
  for (const [n, a] of albums.entries()) {
    if (n && n % 25 === 0) console.log(`  … ${n}/${albums.length}`);
    const have = normalizeList(a.genre, 0);
    let want = null; let from = '';
    if (strategy === 'normalize') {
      want = normalizeList(a.genre, Math.max(max, have.length));
      from = i18n.t('tools.genres_from_existing');
    } else {
      if (strategy === 'fill' && have.length) continue;
      if (source === 'none') { want = normalizeList(a.genre, max); from = i18n.t('tools.genres_from_existing'); } else {
        let found;
        try { found = await lookup(a, source); } catch (e) { failed++; console.log(`  ⚠️ ${a.artist} – ${a.album} : ${e.message}`); continue; }
        if (!found.genres.length) { notFound++; continue; }
        const got = normalizeList(found.genres, max);
        want = strategy === 'add' ? normalizeList([...have, ...got], Math.max(have.length, max)) : got;
        from = found.from;
      }
    }
    const next = want.join(JOIN);
    if (!next || next === a.genre) continue; // rien à changer (jamais vidé)
    changes.push({ id: a.id, artist: a.artist, album: a.album, before: a.genre, after: next, from });
  }
  await fs.outputJson(PLAN, { at: Date.now(), profile: PROFILE.id, field, strategy, source, max, query, changes }, { spaces: 1 });
  for (const c of changes.slice(0, SHOWN)) console.log(`  ${c.artist} – ${c.album} : ${c.before || '∅'} → ${c.after}${c.from ? `  (${c.from})` : ''}`);
  if (changes.length > SHOWN) console.log(`  … ${i18n.t('tools.genres_more_x', changes.length - SHOWN)}`);
  if (notFound) console.log(i18n.t('tools.genres_not_found_x', notFound));
  if (failed) console.log(i18n.t('tools.genres_failed_x', failed));
  summary(changes.length ? 'warn' : 'ok', changes.length ? i18n.t('tools.genres_to_change_x', changes.length) : i18n.t('tools.genres_nothing_to_change'), { count: changes.length, fixable: changes.length > 0 });
}

// ------------------------------------------------------------------ Application
async function apply() {
  let plan;
  try { plan = await fs.readJson(PLAN); } catch (e) { summary('error', i18n.t('tools.genres_no_preview')); process.exit(1); }
  if (!flag('--yes')) { console.log(i18n.t('tools.genres_to_change_x', plan.changes.length)); return; }
  let done = 0; const failed = [];
  for (const [n, c] of plan.changes.entries()) {
    // -a : l'album et tous ses morceaux ; -M : aucun déplacement de fichier ; -y : sans question. Seul « genre » change.
    try { await beet('modify', '-y', '-M', '-a', `id:${c.id}`, `${plan.field || 'genre'}=${c.after}`); done++; } catch (err) { failed.push(`${c.artist} – ${c.album} : ${String(err.stderr || err.message).trim().split('\n').pop()}`); }
    if ((n + 1) % 10 === 0 || n + 1 === plan.changes.length) console.log(`  ${n + 1}/${plan.changes.length}`);
  }
  failed.slice(0, 50).forEach((f) => console.log(`  ⚠️ ${f}`));
  await fs.remove(PLAN); // appliqué : un nouvel aperçu sera nécessaire
  summary(failed.length ? 'warn' : 'ok', i18n.t('tools.genres_applied_x', done) + (failed.length ? ` · ${i18n.t('tools.genres_failed_x', failed.length)}` : ''), { report: { did: done, failedCount: failed.length } });
}

module.exports = { normalizeList, tidy };
if (require.main === module) {
  (command === 'scan' ? scan() : command === 'apply' ? apply() : Promise.reject(new Error('scan | apply')))
    .catch((err) => { console.error(err.message); summary('error', err.message); process.exit(1); });
}
