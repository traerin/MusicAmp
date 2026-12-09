'use strict';
const i18n = require('./i18n');
/**
 * Pays des artistes de la bibliothèque (pour « Playlist sur mesure » : « rap français », « rock anglais »…).
 *
 * Les tags des fichiers ne disent pas d'où vient un artiste. Deux sources, dans cet ordre :
 *  1. le serveur de musique : Plex donne souvent le pays d'un artiste (agent de métadonnées), pour toute la
 *     bibliothèque en quelques requêtes ;
 *  2. MusicBrainz pour les autres (pays de l'artiste, ou de sa ville / région), au rythme permis (1 requête par seconde),
 *     en continu en arrière-plan, les artistes les plus présents d'abord ; ceux dont une recherche a besoin passent devant.
 * La même recherche donne aussi les genres de l'artiste (étiquettes MusicBrainz), utilisés pour ses morceaux qui n'en
 * ont aucun (ni dans les tags, ni chez Plex).
 * Gardé dans data/artist-countries.json ; un artiste introuvable est retenté au bout de 60 jours.
 * Seuls les noms d'artistes partent vers MusicBrainz.
 */
const fs = require('fs');
const path = require('path');
const axios = require('axios');
const config = require('./config');
const { log } = require('./logger');

const FILE = process.env.ARTIST_COUNTRIES_FILE || path.join(path.dirname(process.env.SETTINGS_FILE || path.join(__dirname, '..', 'data', 'settings.json')), 'artist-countries.json');
const RETRY = 60 * 24 * 3600 * 1000;

let store = null; let timer = null;
function load() {
  if (store) return store;
  try { store = JSON.parse(fs.readFileSync(FILE, 'utf8')) || {}; } catch (e) { store = {}; }
  return store;
}
function save() {
  if (timer) return;
  timer = setTimeout(() => {
    timer = null;
    try { fs.mkdirSync(path.dirname(FILE), { recursive: true }); fs.writeFileSync(`${FILE}.tmp`, JSON.stringify(store)); fs.renameSync(`${FILE}.tmp`, FILE); } catch (e) { /* lecture seule : en mémoire */ }
  }, 5000);
  if (timer.unref) timer.unref();
}

const fold = (x) => String(x || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[’'`]/g, '').replace(/\s+/g, ' ').trim();
/** Nom principal d'un artiste (« Booba feat. Kaaris » → « booba », « Ben E. King + The Drifters » → « ben e. king »). */
// Nom principal (« A feat. B » → « a ») : gardé en mémoire, appelé pour chaque titre de la bibliothèque par les mixes
const mainNames = new Map();
const mainName = (x) => {
  const s = String(x || '');
  let v = mainNames.get(s);
  if (v === undefined) { v = fold(s.split(/\s+(?:feat\.?|ft\.?|featuring|&|\+|x|avec|with|vs\.?)\s+|,\s*/i)[0]); if (mainNames.size > 50000) mainNames.clear(); mainNames.set(s, v); }
  return v;
};

// Noms de pays (en anglais, comme Plex et MusicBrainz les écrivent) → code ISO
const NAMES = {
  france: 'FR', 'united states': 'US', 'united states of america': 'US', usa: 'US', us: 'US', america: 'US', 'united kingdom': 'GB', uk: 'GB', england: 'GB', scotland: 'GB', wales: 'GB', 'northern ireland': 'GB', 'great britain': 'GB', britain: 'GB',
  belgium: 'BE', canada: 'CA', switzerland: 'CH', germany: 'DE', italy: 'IT', spain: 'ES', portugal: 'PT', jamaica: 'JM', brazil: 'BR', japan: 'JP', 'south korea': 'KR', korea: 'KR', 'republic of korea': 'KR',
  mali: 'ML', senegal: 'SN', nigeria: 'NG', "cote d'ivoire": 'CI', 'ivory coast': 'CI', 'cote divoire': 'CI', congo: 'CG', 'democratic republic of the congo': 'CD', 'dr congo': 'CD', cameroon: 'CM', morocco: 'MA', algeria: 'DZ', tunisia: 'TN', egypt: 'EG',
  sweden: 'SE', norway: 'NO', netherlands: 'NL', holland: 'NL', ireland: 'IE', australia: 'AU', 'new zealand': 'NZ', mexico: 'MX', cuba: 'CU', colombia: 'CO', argentina: 'AR', chile: 'CL', peru: 'PE', venezuela: 'VE', 'puerto rico': 'PR', 'dominican republic': 'DO', haiti: 'HT', 'trinidad and tobago': 'TT', barbados: 'BB',
  'south africa': 'ZA', ghana: 'GH', ethiopia: 'ET', kenya: 'KE', angola: 'AO', 'cape verde': 'CV', guinea: 'GN', benin: 'BJ', togo: 'TG', 'burkina faso': 'BF', niger: 'NE', madagascar: 'MG', mozambique: 'MZ', zimbabwe: 'ZW', 'reunion': 'RE', guadeloupe: 'GP', martinique: 'MQ',
  iceland: 'IS', finland: 'FI', denmark: 'DK', russia: 'RU', 'russian federation': 'RU', greece: 'GR', turkey: 'TR', india: 'IN', austria: 'AT', poland: 'PL', 'czech republic': 'CZ', czechia: 'CZ', hungary: 'HU', romania: 'RO', ukraine: 'UA', israel: 'IL', lebanon: 'LB', iran: 'IR', china: 'CN', taiwan: 'TW', 'hong kong': 'HK', luxembourg: 'LU', monaco: 'MC'
};
/** Code ISO d'un pays écrit en toutes lettres (ou déjà en code), '' si inconnu. */
function isoOf(x) {
  const s = String(x || '').trim();
  if (/^[A-Z]{2}$/.test(s)) return s;
  return NAMES[fold(s).replace(/^the /, '')] || '';
}

/** Pays connu d'un artiste ('FR', 'US'…), '' si introuvable, undefined si pas encore cherché. */
function countryOf(name) {
  const e = load()[mainName(name)];
  return e ? e.c : undefined;
}

/** Pays fournis par le serveur de musique (Plex) : [[nom, pays en lettres ou code]]. N'écrase pas un pays déjà connu. */
function setMany(pairs, src = 'plex') {
  const st = load(); let n = 0;
  for (const [name, country] of pairs) {
    const k = mainName(name); const c = isoOf(country);
    if (!k || !c || (st[k] && st[k].c)) continue;
    st[k] = { c, at: Date.now(), src }; n++;
  }
  if (n) save();
  return n;
}

// Étiquettes MusicBrainz qui ne sont pas des genres
const NOT_GENRE = /^(seen live|favou?rites?|my |owned|male vocalists?|female vocalists?|vocalists?|singer|rapper|producer|dj|composer|usa|uk|us|american|british|english|french|francais|german|belgian|canadian|swiss|italian|spanish|japanese|korean|jamaican|african|european|\d+s?|[a-z]{2})$/i;
/** Genres d'un artiste trouvés chez MusicBrainz ([] si aucun ou pas encore cherché). */
function genresOf(name) { const e = load()[mainName(name)]; return (e && e.g) || []; }

/** Demande à MusicBrainz le pays d'un artiste (meilleure correspondance exacte du nom), et ses genres. */
async function lookup(name) {
  const n = String(name || '').trim();
  const q = encodeURIComponent(`artist:"${n.replace(/"/g, '')}"`);
  const { data } = await axios.get(`https://musicbrainz.org/ws/2/artist/?query=${q}&fmt=json&limit=5`, { headers: config.MUSICBRAINZ_HEADERS, timeout: 12000 });
  const list = data.artists || [];
  const want = mainName(n);
  const hit = list.find((a) => mainName(a.name) === want && (a.country || (a.area && a.area['iso-3166-1-codes']))) || list.find((a) => mainName(a.name) === want);
  if (!hit) return { c: '', g: [] };
  const area = hit.area || {}; const begin = hit['begin-area'] || {};
  const c = hit.country || (area['iso-3166-1-codes'] || [])[0] || (begin['iso-3166-1-codes'] || [])[0] || isoOf(area.name) || isoOf(begin.name) || '';
  const g = (hit.tags || []).filter((t) => t.name && (t.count || 0) > 0 && !NOT_GENRE.test(t.name.trim()) && !isoOf(t.name)).sort((a, b) => (b.count || 0) - (a.count || 0)).slice(0, 6).map((t) => t.name);
  return { c, g };
}

// File d'attente MusicBrainz : en continu, un artiste par seconde ; urgent() fait passer des artistes devant
const queue = []; const queued = new Set(); let working = false; let stats = { done: 0, found: 0, genres: 0 };
const wantGenres = new Set(); // artistes sans aucun genre : leurs genres sont aussi demandés
const due = (k) => { const e = load()[k]; return !e || (!e.c && Date.now() - (e.at || 0) > RETRY) || (wantGenres.has(k) && e.g === undefined); };
function enqueue(names, front = false) {
  const keys = [...new Set(names.map(mainName).filter(Boolean))].filter(due);
  const fresh = keys.filter((k) => !queued.has(k));
  if (front) { // déjà en file mais loin : remonté
    for (const k of keys) { const i = queue.indexOf(k); if (i > 0) queue.splice(i, 1); }
    queue.unshift(...keys); keys.forEach((k) => queued.add(k));
  } else { queue.push(...fresh); fresh.forEach((k) => queued.add(k)); }
  run();
  return keys.length;
}
async function run() {
  if (working) return;
  working = true;
  try {
    while (queue.length) {
      const k = queue.shift(); queued.delete(k);
      if (!due(k)) continue;
      try {
        const r = await lookup(k); const old = load()[k] || {};
        // Pays déjà connu (Plex) : gardé ; genres notés même vides (pas redemandés)
        load()[k] = { ...old, c: old.c || r.c, g: r.g, at: old.c ? old.at : Date.now(), src: old.c ? old.src : 'musicbrainz' }; stats.done++; if (r.c) stats.found++; if (r.g.length) stats.genres++;
        save();
      } catch (e) {
        if (e.response && e.response.status === 503) { queue.unshift(k); queued.add(k); await new Promise((r) => setTimeout(r, 5000)); } // trop vite : on ralentit
      }
      if (stats.done && stats.done % 200 === 0) log(`${i18n.t('log.artists_countries_and_genres_x_asked', stats.done, stats.found, stats.genres, queue.length)}`);
      await new Promise((r) => setTimeout(r, 1100)); // MusicBrainz : 1 requête par seconde
    }
  } finally {
    working = false;
    if (stats.done) log(`${i18n.t('log.artists_countries_and_genres_queue_finished', stats.done, stats.found, stats.genres)}`);
  }
}

/** Artistes sans genre : leur recherche MusicBrainz (file normale) donnera aussi leurs genres. */
function enqueueGenres(names) { for (const n of names) { const k = mainName(n); if (k) wantGenres.add(k); } return enqueue(names); }

/** Ancienne interface : complète les pays des artistes donnés (file d'attente normale). */
async function fill(names) { return enqueue(names); }

/** Part des artistes donnés dont le pays est connu (0..1). */
function coverage(names) {
  const keys = [...new Set(names.map(mainName).filter(Boolean))];
  if (!keys.length) return 1;
  const st = load();
  return keys.filter((k) => st[k] && st[k].c).length / keys.length;
}

/** Combien de ces artistes attendent encore leur recherche. */
function pending(names) {
  const keys = [...new Set(names.map(mainName).filter(Boolean))];
  return keys.filter((k) => queued.has(k)).length;
}

module.exports = { countryOf, genresOf, enqueueGenres, setMany, enqueue, fill, coverage, pending, mainName, isoOf, isRunning: () => working, queueLength: () => queue.length };
