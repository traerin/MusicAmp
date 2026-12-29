'use strict';
/**
 * Écoutes du lecteur, gardées par MusicAmp (data/listens.jsonl, une ligne par écoute) : base des statistiques
 * (« Tes statistiques ») et des rangées « Recommandés pour toi » / « Il y a un an tu écoutais… » de l'accueil.
 *
 * Une écoute = un titre écouté à moitié ou 4 minutes dans le lecteur (la même règle que l'écoute comptée par le
 * serveur multimédia). Les écoutes faites dans une autre application (Plexamp…) n'y sont que si l'import de l'historique de
 * Plex est activé (page « Tes statistiques », voir src/plexHistory.js) : ces lignes portent src: 'plex'.
 * Le fichier ne fait que grandir (environ 250 octets par écoute : 10 000 écoutes ≈ 2,5 Mo).
 */
const fs = require('fs');
const path = require('path');

const FILE = process.env.LISTENS_FILE || path.join(path.dirname(process.env.SETTINGS_FILE || path.join(__dirname, '..', 'data', 'settings.json')), 'listens.jsonl');
const DAY = 24 * 3600 * 1000;
const clean = (v, max = 300) => String(v == null ? '' : v).replace(/[\r\n]+/g, ' ').trim().slice(0, max);

let cache = null;
function all() {
  if (cache) return cache;
  cache = [];
  try {
    for (const line of fs.readFileSync(FILE, 'utf8').split('\n')) {
      if (!line) continue;
      try { const e = JSON.parse(line); if (e && e.at && e.id) cache.push(e); } catch (e) { /* ligne abîmée : ignorée */ }
    }
  } catch (e) { /* pas encore d'écoute */ }
  // Écoutes importées ajoutées après coup, ou faites sans réseau : remises dans l'ordre (la première dit depuis quand on compte)
  cache.sort((a, b) => a.at - b.at);
  return cache;
}

/** Note une écoute. `at` : heure de l'écoute (une écoute faite sans réseau arrive plus tard). */
function record(t, profile) {
  if (!t || !t.id) return null;
  const now = Date.now();
  const at = Number(t.at) > now - 60 * DAY && Number(t.at) <= now + 60000 ? Number(t.at) : now;
  const e = {
    at, id: clean(t.id, 80), title: clean(t.title), artist: clean(t.artist), albumArtist: clean(t.albumArtist), album: clean(t.album),
    albumId: clean(t.albumId, 80), art: clean(t.art, 120), duration: Math.max(0, Math.min(Number(t.duration) || 0, 6 * 3600)), profile: clean(profile, 80),
    ...(now - at > 60000 ? { got: now } : {}) // écoute faite sans réseau : le serveur multimédia, lui, la compte à cette heure-ci
  };
  // Même titre noté deux fois dans la même minute (écoute renvoyée après une coupure réseau) : une seule fois
  const list = all();
  if (list.some((x) => x.id === e.id && Math.abs(x.at - e.at) < 60000)) return null;
  try { fs.mkdirSync(path.dirname(FILE), { recursive: true }); fs.appendFileSync(FILE, `${JSON.stringify(e)}\n`); } catch (err) { return null; }
  list.push(e);
  return e;
}

/**
 * Ajoute des écoutes venues d'ailleurs (historique de Plex), sans compter deux fois celles du lecteur : le lecteur dit chaque écoute à
 * Plex, qui la note aussi. Même morceau à moins de 10 minutes d'une écoute déjà connue : c'est la même.
 * @param {Array} entries [{ at, id, title, artist, albumArtist, album, albumId, art, duration }]
 * @returns {number} écoutes ajoutées
 */
function importMany(entries, profile, src) {
  const NEAR = 10 * 60 * 1000; const list = all();
  const times = new Map(); // morceau -> heures connues
  const note = (id, at) => { if (!times.has(id)) times.set(id, []); times.get(id).push(at); };
  for (const e of list) { note(e.id, e.at); if (e.got) note(e.id, e.got); }
  const add = [];
  for (const t of entries) {
    const id = clean(t.id, 80); const at = Number(t.at);
    if (!id || !(at > 0) || at > Date.now() + 60000 || (times.get(id) || []).some((x) => Math.abs(x - at) < NEAR)) continue;
    note(id, at);
    add.push({ at, id, title: clean(t.title), artist: clean(t.artist), albumArtist: clean(t.albumArtist), album: clean(t.album), albumId: clean(t.albumId, 80), art: clean(t.art, 120), duration: Math.max(0, Math.min(Number(t.duration) || 0, 6 * 3600)), profile: clean(profile, 80), src });
  }
  if (!add.length) return 0;
  fs.mkdirSync(path.dirname(FILE), { recursive: true });
  fs.appendFileSync(FILE, `${add.map((e) => JSON.stringify(e)).join('\n')}\n`);
  list.push(...add); list.sort((a, b) => a.at - b.at);
  return add.length;
}
/** Retire les écoutes importées d'une source pour ce profil (celles du lecteur restent). Le fichier est remplacé d'un coup. */
function removeImported(profile, src) {
  const list = all(); const keep = list.filter((e) => !(e.src === src && (e.profile || '') === (profile || '')));
  const n = list.length - keep.length; if (!n) return 0;
  fs.writeFileSync(`${FILE}.tmp`, keep.length ? `${keep.map((e) => JSON.stringify(e)).join('\n')}\n` : '');
  fs.renameSync(`${FILE}.tmp`, FILE);
  cache = keep;
  return n;
}
const importedCount = (profile, src) => all().filter((e) => e.src === src && (e.profile || '') === (profile || '')).length;

const PERIODS = { week: 7, month: 30, year: 365 };
const forProfile = (profile) => all().filter((e) => !profile || !e.profile || e.profile === profile);
const trackOf = (e) => ({ id: e.id, title: e.title, artist: e.artist, albumArtist: e.albumArtist, album: e.album, albumId: e.albumId, art: e.art, duration: e.duration, ...(e.profile ? { profile: e.profile } : {}) });

function top(list, keyOf, make, n) {
  const m = new Map();
  for (const e of list) {
    const k = keyOf(e); if (!k) continue;
    const cur = m.get(k) || { ...make(e), count: 0, seconds: 0, last: 0 };
    cur.count++; cur.seconds += e.duration || 0; cur.last = Math.max(cur.last, e.at);
    m.set(k, cur);
  }
  return [...m.values()].sort((a, b) => b.count - a.count || b.last - a.last).slice(0, n);
}

/** Statistiques d'une période : week | month | year | all. */
function stats({ period = 'month', profile = '' } = {}) {
  const days = PERIODS[period] || null;
  const since = days ? Date.now() - days * DAY : 0;
  const mine = forProfile(profile);
  const list = mine.filter((e) => e.at >= since);
  const fold = (s) => String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').trim();
  const byDay = new Map();
  for (const e of list) { const d = new Date(e.at); const k = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; byDay.set(k, (byDay.get(k) || 0) + 1); }
  return {
    period, count: list.length, seconds: list.reduce((n, e) => n + (e.duration || 0), 0),
    first: mine.length ? mine[0].at : null,
    artistCount: new Set(list.map((e) => fold(e.albumArtist || e.artist)).filter(Boolean)).size,
    tracks: top(list, (e) => e.id, trackOf, 20),
    artists: top(list, (e) => fold(e.albumArtist || e.artist), (e) => ({ name: e.albumArtist || e.artist, art: e.art, trackId: e.id }), 12),
    albums: top(list, (e) => e.albumId || fold(`${e.albumArtist}|${e.album}`), (e) => ({ id: e.albumId, title: e.album, artist: e.albumArtist || e.artist, art: e.art }), 12).filter((a) => a.title),
    days: [...byDay.entries()].map(([date, count]) => ({ date, count })).sort((a, b) => (a.date < b.date ? -1 : 1)),
    ...habits(list, mine.filter((e) => e.at < since))
  };
}

/** Habitudes d'une liste d'écoutes : plus longue série de jours, moment de la journée, artistes découverts (jamais écoutés avant). */
function habits(list, before) {
  const fold = (s) => String(s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim();
  const hours = Array(24).fill(0); const days = new Set();
  for (const e of list) { const d = new Date(e.at); hours[d.getHours()]++; days.add(new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime()); }
  const sorted = [...days].sort((a, b) => a - b);
  let streak = 0; let run = 0; let prev = 0;
  for (const t of sorted) { run = prev && Math.round((t - prev) / DAY) === 1 ? run + 1 : 1; streak = Math.max(streak, run); prev = t; }
  const slots = [['night', [0, 1, 2, 3, 4, 5]], ['morning', [6, 7, 8, 9, 10, 11]], ['afternoon', [12, 13, 14, 15, 16, 17]], ['evening', [18, 19, 20, 21, 22, 23]]]; // identifiants : texte choisi par le lecteur (player.slot_*)
  const moment = list.length ? slots.map(([l, hs]) => [l, hs.reduce((n, h) => n + hours[h], 0)]).sort((a, b) => b[1] - a[1])[0][0] : null;
  const known = new Set(before.map((e) => fold(e.albumArtist || e.artist)));
  const discovered = new Set(list.map((e) => fold(e.albumArtist || e.artist)).filter((a) => a && !known.has(a))).size;
  return { streak, moment, discovered, ids: [...new Set(list.map((e) => e.id))] };
}

/** « Il y a un an tu écoutais… » : titres les plus écoutés autour de la même date l'an dernier (± 15 jours). */
function yearAgo({ profile = '' } = {}) {
  const center = Date.now() - 365 * DAY;
  const list = forProfile(profile).filter((e) => Math.abs(e.at - center) <= 15 * DAY);
  return top(list, (e) => e.id, trackOf, 20);
}

/**
 * Récap d'une année (comme un « bilan de l'année ») : écoutes, temps, artistes / titres / albums préférés, mois le plus
 * chargé, moment de la journée, plus longue série de jours d'écoute, artistes découverts dans l'année.
 */
function recap({ year, profile = '' } = {}) {
  const y = Number(year) || new Date().getFullYear();
  const mine = forProfile(profile);
  const list = mine.filter((e) => new Date(e.at).getFullYear() === y);
  const fold = (s) => String(s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim();
  const months = Array(12).fill(0); const hours = Array(24).fill(0); const days = new Set();
  for (const e of list) {
    const d = new Date(e.at); months[d.getMonth()] += e.duration || 0; hours[d.getHours()]++;
    days.add(`${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`);
  }
  // Plus longue série de jours consécutifs avec au moins une écoute
  const sorted = [...days].map((k) => { const [a, b, c] = k.split('-').map(Number); return new Date(a, b, c).getTime(); }).sort((a, b) => a - b);
  let streak = 0; let run = 0; let prev = 0;
  for (const t of sorted) { run = prev && Math.round((t - prev) / DAY) === 1 ? run + 1 : 1; streak = Math.max(streak, run); prev = t; }
  // Moment de la journée préféré
  const slots = [['night', [0, 1, 2, 3, 4, 5]], ['morning', [6, 7, 8, 9, 10, 11]], ['afternoon', [12, 13, 14, 15, 16, 17]], ['evening', [18, 19, 20, 21, 22, 23]]]; // identifiants : texte choisi par le lecteur (player.slot_*)
  const moment = slots.map(([l, hs]) => [l, hs.reduce((n, h) => n + hours[h], 0)]).sort((a, b) => b[1] - a[1])[0];
  // Artistes découverts : écoutés cette année, jamais avant
  const before = new Set(mine.filter((e) => new Date(e.at).getFullYear() < y).map((e) => fold(e.albumArtist || e.artist)));
  const discovered = new Set(list.map((e) => fold(e.albumArtist || e.artist)).filter((a) => a && !before.has(a)));
  const best = months.indexOf(Math.max(...months));
  return {
    year, count: list.length, seconds: list.reduce((n, e) => n + (e.duration || 0), 0), days: days.size, streak,
    first: mine.length ? mine[0].at : null,
    artistCount: new Set(list.map((e) => fold(e.albumArtist || e.artist)).filter(Boolean)).size, discovered: discovered.size,
    month: list.length ? { index: best, seconds: months[best] } : null,
    moment: list.length ? moment[0] : null,
    artists: top(list, (e) => fold(e.albumArtist || e.artist), (e) => ({ name: e.albumArtist || e.artist, art: e.art, trackId: e.id }), 5),
    tracks: top(list, (e) => e.id, trackOf, 5),
    albums: top(list, (e) => e.albumId || fold(`${e.albumArtist}|${e.album}`), (e) => ({ id: e.albumId, title: e.album, artist: e.albumArtist || e.artist, art: e.art }), 5).filter((a) => a.title),
    ids: [...new Set(list.map((e) => e.id))]
  };
}

/** Artistes et titres les plus écoutés ces 90 derniers jours (base de « Recommandés pour toi »). */
function favourites({ profile = '', artists = 8, tracks = 10 } = {}) {
  const list = forProfile(profile).filter((e) => e.at >= Date.now() - 90 * DAY);
  return { tracks: top(list, (e) => e.id, trackOf, tracks), artists: top(list, (e) => String(e.albumArtist || e.artist).toLowerCase(), (e) => ({ name: e.albumArtist || e.artist }), artists) };
}

/** Artistes déjà écoutés (noms en minuscules), depuis toujours : pour la part « découverte » des recommandations. */
function knownArtists(profile = '') {
  const s = new Set();
  for (const e of forProfile(profile)) { if (e.artist) s.add(String(e.artist).toLowerCase()); if (e.albumArtist) s.add(String(e.albumArtist).toLowerCase()); }
  return s;
}
/** Titres écoutés depuis `days` jours (identifiants), pour ce profil seulement. */
function recentIds(profile = '', days = 14) {
  const from = Date.now() - days * DAY;
  return forProfile(profile).filter((e) => e.at >= from).map((e) => e.id);
}

/** Artistes de tout le journal, avec leur nombre d'écoutes (les plus récentes pèsent davantage) : base des découvertes. */
function artistWeights(profile = '') {
  const m = new Map(); const now = Date.now();
  for (const e of forProfile(profile)) {
    const name = e.albumArtist && !/^(various( artists)?|va|artistes? divers|divers)$/i.test(e.albumArtist) ? e.albumArtist : e.artist; if (!name) continue;
    const k = name.toLowerCase(); const c = m.get(k) || { name, weight: 0, count: 0 };
    c.count++; c.weight += now - e.at < 90 * DAY ? 1 : now - e.at < 365 * DAY ? 0.35 : 0.1;
    m.set(k, c);
  }
  return [...m.values()].sort((a, b) => b.weight - a.weight);
}

/**
 * Ce qu'on écoute en ce moment : artistes et titres des 30 derniers jours (la dernière semaine compte double). Moins de 5 artistes sur
 * 30 jours : on remonte à 60, puis 90 jours. { days, artists: [{ name, weight }], tracks: [{ title, artist }] }.
 */
function recentTaste(profile = '') {
  const now = Date.now(); const mine = forProfile(profile); let out = { days: 30, artists: [], tracks: [] };
  for (const days of [30, 60, 90]) {
    const artists = new Map(); const tracks = new Map();
    for (const e of mine) {
      if (now - e.at > days * DAY) continue;
      const w = now - e.at < 7 * DAY ? 2 : 1;
      const name = e.albumArtist && !/^(various( artists)?|va|artistes? divers|divers)$/i.test(e.albumArtist) ? e.albumArtist : e.artist; if (!name) continue;
      const k = name.toLowerCase(); const a = artists.get(k) || { name, weight: 0 }; a.weight += w; artists.set(k, a);
      const t = tracks.get(e.id) || { title: e.title, artist: e.artist, weight: 0 }; t.weight += w; tracks.set(e.id, t);
    }
    const sorted = (m) => [...m.values()].sort((a, b) => b.weight - a.weight);
    out = { days, artists: sorted(artists), tracks: sorted(tracks) };
    if (out.artists.length >= 5) break;
  }
  return out;
}

module.exports = { recentTaste, importMany, removeImported, importedCount, artistWeights, recap, record, stats, yearAgo, favourites, knownArtists, recentIds, _all: all };
