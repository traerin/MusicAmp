'use strict';
/**
 * « Dernières sorties », par genre. Deezer n'a plus de liste toute faite : /editorial/{genre}/releases répond toujours, mais vide (vérifié le
 * 30/12/2026). La liste est donc construite ici, à partir de ce qui répond vraiment :
 *  1. les artistes en vue d'un genre : classements d'albums et de titres (100 chacun), playlists de nouveautés de l'équipe Deezer, radios du genre ;
 *     /genre/{id}/artists et /chart/{id}/artists donnent les mêmes artistes quel que soit le genre : utilisés seulement pour « tous les genres » ;
 *  2. leurs sorties des 90 derniers jours (/artist/{id}/albums, qui donne la date, le type et le style).
 * Une sortie est rangée selon son propre style, pas selon le genre qui a mené à l'artiste : chaque genre construit complète donc aussi les autres.
 * Environ 200 artistes par genre, soit une demi-minute la première fois ; gardé dans data/latest-releases.json et refait au bout de 12 h, sans attente.
 */
const fs = require('fs');
const path = require('path');
const axios = require('axios');
const { getCachedCoverUrl } = require('./helpers');

const FILE = process.env.LATEST_RELEASES_FILE || path.join(path.dirname(process.env.SETTINGS_FILE || path.join(__dirname, '..', 'data', 'settings.json')), 'latest-releases.json');
const DAY = 24 * 3600 * 1000;
const KEEP = 90 * DAY;            // sorties proposées
const FRESH = 12 * 3600 * 1000;   // au-delà, un genre (et un artiste) est revérifié
const FORGET = 10 * DAY;          // artiste plus revu : oublié
const MOST = 240;                 // artistes vérifiés par genre
const PER_ARTIST = 4;             // sorties d'un même artiste, au plus
const RETRY = 60 * 1000;          // après un échec
const GROUP = 8; const PAUSE = Number(process.env.LATEST_RELEASES_PAUSE) || 1100; // quelqu'un attend : 7 demandes par seconde (limite de Deezer : 10)
const GROUP_SLOW = 4;             // mise à jour en arrière-plan
/** Playlists de nouveautés tenues par l'équipe de Deezer. Une playlist disparue est simplement ignorée. */
const PLAYLISTS = { 0: [1478649355], 116: [1071669561], 106: [2143562442, 13098300343], 113: [2249258602], 85: [1402845615], 152: [8639817662], 169: [1746835762], 52: [957995855] };
const VARIOUS = /^(various( artists)?|va|artistes? divers|divers|unknown artist|artiste inconnu)$/i;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const fold = (s) => String(s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

let state = null;
const load = () => { if (!state) { try { state = JSON.parse(fs.readFileSync(FILE, 'utf8')); } catch (e) { state = null; } if (!state || !state.artists || !state.genres) state = { artists: {}, genres: {} }; } return state; };
function save() {
  const s = load(); const now = Date.now(); for (const [id, a] of Object.entries(s.artists)) if (now - a.at > FORGET) delete s.artists[id];
  try { fs.mkdirSync(path.dirname(FILE), { recursive: true }); fs.writeFileSync(`${FILE}.tmp`, JSON.stringify(s)); fs.renameSync(`${FILE}.tmp`, FILE); } catch (e) { /* gardé en mémoire */ }
}
async function deezer(route, params, tries = 4) {
  const { data } = await axios.get(`https://api.deezer.com${route}`, { params, timeout: 10000 });
  if (data && data.error && Number(data.error.code) === 4 && tries > 0) { await sleep(2000); return deezer(route, params, tries - 1); }
  if (data && data.error) throw new Error(`Deezer : ${data.error.message || data.error.code}`);
  return data || {};
}

/** Artistes en vue d'un genre : [id, nom], les plus porteurs de nouveautés d'abord. */
async function artistsOf(genre) {
  const out = new Map(); let failed = null; let ok = 0;
  const add = (a) => { if (a && a.id && a.name && !out.has(String(a.id)) && !VARIOUS.test(a.name.trim())) out.set(String(a.id), a.name); };
  const from = async (route, params, artistOf) => { try { const d = await deezer(route, params); ok++; for (const x of d.data || []) add(artistOf(x)); } catch (e) { failed = e; } };
  for (const id of PLAYLISTS[genre] || []) await from(`/playlist/${id}/tracks`, { limit: 200 }, (t) => t.artist);
  await from(`/chart/${genre}/albums`, { limit: 100 }, (al) => al.artist);
  await from(`/chart/${genre}/tracks`, { limit: 100 }, (t) => t.artist);
  if (!genre) { await from('/genre/0/artists', { limit: 100 }, (a) => a); await from('/chart/0/artists', { limit: 100 }, (a) => a); } else if (out.size < MOST) {
    let radios = []; try { radios = (await deezer(`/genre/${genre}/radios`)).data || []; } catch (e) { failed = e; }
    for (const r of radios.slice(0, 6)) if (out.size < MOST) await from(`/radio/${r.id}/tracks`, { limit: 100 }, (t) => t.artist);
  }
  if (!ok && failed) throw failed;
  return [...out].slice(0, MOST);
}
/** Sorties récentes d'un artiste ; style non renseigné : son style le plus fréquent. */
async function scan(id, name) {
  const list = (await deezer(`/artist/${id}/albums`, { limit: 100 })).data || []; const now = Date.now();
  const count = new Map(); for (const al of list) if (al.genre_id > 0) count.set(al.genre_id, (count.get(al.genre_id) || 0) + 1);
  const usual = ([...count].sort((a, b) => b[1] - a[1])[0] || [0])[0];
  const recent = list.filter((al) => { const t = Date.parse(al.release_date || ''); return al.id && al.title && t && t <= now + DAY / 2 && now - t <= KEEP && al.record_type !== 'compile'; });
  load().artists[id] = { at: now, name, rel: recent.map((al) => [String(al.id), al.title, al.release_date, al.record_type || 'album', al.genre_id > 0 ? al.genre_id : usual, al.cover_big || al.cover_medium || (al.md5_image ? `https://cdn-images.dzcdn.net/images/cover/${al.md5_image}/500x500-000000-80-0-0.jpg` : '')]) };
}

const queue = []; let running = null; const errors = new Map(); // genre -> { at, error }
let urgent = null; const gaveWay = new Set(); // genre ouvert sur la page : celui en cours lui laisse la place (une fois), puis reprend où il en était
const built = (g) => Boolean(load().genres[g]);
async function build(g) {
  const slow = built(g); running = { genre: g, done: 0, total: 0, waited: !slow };
  const list = await artistsOf(g); const s = load(); const todo = list.filter(([id]) => !(s.artists[id] && Date.now() - s.artists[id].at < FRESH));
  running.total = todo.length; let failed = 0; let last = null;
  while (todo.length) {
    const quick = running.waited || queue.some((x) => !built(x)); const part = todo.splice(0, quick ? GROUP : GROUP_SLOW);
    const t0 = Date.now(); const done = await Promise.allSettled(part.map(([id, name]) => scan(id, name)));
    for (const r of done) if (r.status === 'rejected') { failed++; last = r.reason; } else failed = 0;
    running.done += part.length; if (failed >= 16) throw last; // Deezer ne répond plus : on n'insiste pas
    if (todo.length && urgent !== null && urgent !== g && !built(urgent) && queue.includes(urgent) && !gaveWay.has(g)) { gaveWay.add(g); queue.push(g); save(); return; }
    if (todo.length) await sleep(Math.max(0, PAUSE - (Date.now() - t0)));
  }
  s.genres[g] = { at: listFor([g]).length ? Date.now() : Date.now() - FRESH + 3600 * 1000 }; save(); // rien trouvé : nouvel essai dans une heure
}
async function work() {
  if (running) return;
  while (queue.length) {
    const g = queue.shift(); running = { genre: g, done: 0, total: 0 };
    try { await build(g); errors.delete(g); } catch (e) { errors.set(g, { at: Date.now(), error: e }); }
  }
  running = null;
}
/** Demande un genre : rien à faire s'il est récent ; jamais construit, il passe devant les mises à jour (work() lance la file). */
function ask(g) {
  const kept = load().genres[g]; if (kept && Date.now() - kept.at < FRESH) return;
  const err = errors.get(g); if (err && Date.now() - err.at < RETRY) return;
  if ((running && running.genre === g) || (queue.includes(g) && kept)) return;
  const k = queue.indexOf(g); if (k >= 0) queue.splice(k, 1);
  if (kept) queue.push(g); else queue.unshift(g);
}

/** Toutes les sorties connues de ces genres (0 : tous), les plus récentes d'abord ; chacune une fois, quatre par artiste au plus. */
function listFor(genres) {
  const all = genres.includes(0); const want = new Set(genres.map(Number)); const now = Date.now(); const out = [];
  for (const [artistId, a] of Object.entries(load().artists)) for (const [id, title, date, type, genreId, cover] of a.rel) if ((all || want.has(genreId)) && now - Date.parse(date) <= KEEP) out.push({ id, title, artist: a.name, artistId, date, type, genreId, cover });
  out.sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : Number(b.id) - Number(a.id)));
  const ids = new Set(); const names = new Set(); const per = new Map();
  return out.filter((x) => {
    const k = `${fold(x.artist)}|${fold(x.title)}`; const n = per.get(x.artistId) || 0; // même disque en double : version censurée, autre distributeur
    if (ids.has(x.id) || names.has(k) || n >= PER_ARTIST) return false; ids.add(x.id); names.add(k); per.set(x.artistId, n + 1); return true;
  }).map((x) => ({ ...x, cover: getCachedCoverUrl(x.cover) }));
}
/** Ce qu'on a pour ces genres, tout de suite, en lançant ce qui manque. busy : { percent } tant qu'un genre n'a jamais été construit. */
function get(genres) {
  const list = genres.map(Number); if (list.length === 1) urgent = list[0]; for (const g of [...list].reverse()) ask(g); work(); // à l'envers : le premier demandé finit en tête
  const missing = list.filter((g) => !built(g)); const waiting = missing.filter((g) => (running && running.genre === g) || queue.includes(g));
  const items = listFor(list); const err = missing.length && !waiting.length ? (errors.get(missing[0]) || {}).error : null; if (err && !items.length) throw err;
  const part = running && running.total && waiting.includes(running.genre) ? running.done / running.total : 0;
  return { items, busy: waiting.length ? { percent: Math.round(((list.length - missing.length + part) / list.length) * 100) } : null };
}
/** Pour les recommandations (src/discovery.js) : attend ces genres, mais pas plus de `wait` ms ; rend alors ce qui est déjà trouvé. */
async function ready(genres, wait = 45000) {
  const end = Date.now() + wait; let r = get(genres); while (r.busy && Date.now() < end) { await sleep(500); r = get(genres); }
  return r.items;
}

module.exports = { get, ready };
