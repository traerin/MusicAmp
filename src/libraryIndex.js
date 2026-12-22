/**
 * Index local de la bibliothèque du serveur multimédia (Plex, Jellyfin, Emby) : la liste des titres, albums et artistes est
 * gardée ici, en mémoire et dans data/library-index. La recherche, la Bibliothèque et ses filtres, les pages d'album et
 * d'artiste répondent alors en quelques millisecondes, sans interroger le serveur.
 *
 * Jamais une réponse périmée en connaissance de cause :
 *   - get() ne rend l'index que s'il est à jour ; sinon null, et l'appelant interroge le serveur comme avant ;
 *   - « à jour » : même empreinte que le serveur (nombre de titres / albums / artistes, dernier ajout, dernière modification :
 *     quelques demandes légères), vérifiée derrière au bout d'une minute, et AVANT de répondre au bout de 10 minutes ou
 *     pendant les 5 minutes qui suivent un changement fait par MusicAmp (import, tags, suppression : changed()) ;
 *   - empreinte : « partie sûre ## dates de modification ». Seules les dates ont bougé (note, pochette, tâche du serveur) :
 *     l'index sert encore pendant sa relecture, une fois toutes les 10 minutes au plus ;
 *   - relu en entier au plus toutes les 12 h, et après chaque changement, en arrière-plan (voir serverGate).
 * Navidrome : pas d'index (déjà rapide, et il ne dit pas combien de titres il a).
 */
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');
const { promisify } = require('util');
const fs = require('fs-extra');
const { background } = require('./serverGate');

const DIR = path.join(path.dirname(process.env.SETTINGS_FILE || path.join(__dirname, '..', 'data', 'settings.json')), 'library-index');
const FORMAT = 1; const PAGE = 1000; const MAX_TRACKS = 200000;
const CHECK_AFTER = 60 * 1000; const CHECK_BEFORE = 10 * 60 * 1000; const RECENT_CHANGE = 5 * 60 * 1000; const FULL_EVERY = 12 * 3600 * 1000;
const SOFT_EVERY = 10 * 60 * 1000; const SETTLE = 20 * 1000; const RETRY = 2 * 60 * 1000;

const fold = (x) => String(x || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim();
/** Mots d'un texte, chacun précédé d'une espace : « L'école 2 » → « l ecole 2 » (toutes les écritures, pas seulement latine). */
const wordsOf = (x) => fold(x).split(/[^\p{L}\p{N}]+/u).filter(Boolean);
const breathe = () => new Promise((r) => setImmediate(r));

const all = new Map(); // clé → { key, src, data, stamp, builtAt, checkedAt, dirty, building, loading, timer, failedAt }
let lastChange = 0;

/** Tout ce qui se calcule une fois : textes repliés, rangs, albums par artiste, titres par album. Rend la main souvent. */
async function prepare(raw) {
  const d = { ...raw, tText: [], tWords: [], aText: [], aWords: [], byAlbum: new Map(), byArtist: new Map(), album: new Map(), artist: new Map(), albumRank: new Map(), artistRank: new Map(), sorted: new Map() };
  d.artists.forEach((x, i) => { d.artist.set(x.id, x); d.artistRank.set(x.id, i); });
  for (let i = 0; i < d.albums.length; i++) {
    const x = d.albums[i]; d.album.set(x.id, x); d.albumRank.set(x.id, i);
    d.aText.push([x.title, x.artist].map(fold).join('\n')); d.aWords.push(` ${[x.title, x.artist].flatMap(wordsOf).join(' ')}`);
    if (!d.byArtist.has(x.artistId)) d.byArtist.set(x.artistId, []); d.byArtist.get(x.artistId).push(x);
    if (i % 2000 === 1999) await breathe();
  }
  for (let i = 0; i < d.tracks.length; i++) {
    const x = d.tracks[i]; const f = [x.title, x.artist, x.albumArtist, x.album];
    d.tText.push(f.map(fold).join('\n')); d.tWords.push(` ${f.flatMap(wordsOf).join(' ')}`);
    if (!d.byAlbum.has(x.albumId)) d.byAlbum.set(x.albumId, []); d.byAlbum.get(x.albumId).push(x);
    if (i % 2000 === 1999) await breathe();
  }
  return d;
}

const hard = (stamp) => String(stamp).split('##')[0];
const fileOf = (key) => path.join(DIR, `${crypto.createHash('md5').update(key).digest('hex')}.json.gz`);
async function save(e) {
  const { tracks, albums, artists } = e.data; const file = fileOf(e.key); const tmp = `${file}.${process.pid}.tmp`;
  try {
    const gz = await promisify(zlib.gzip)(JSON.stringify({ format: FORMAT, key: e.key, stamp: e.stamp, builtAt: e.builtAt, tracks, albums, artists }), { level: 4 });
    await fs.outputFile(tmp, gz); await fs.move(tmp, file, { overwrite: true });
  } catch (err) { fs.remove(tmp).catch(() => {}); /* disque plein : l'index reste en mémoire */ }
}
async function load(e) {
  try {
    const d = JSON.parse(await promisify(zlib.gunzip)(await fs.readFile(fileOf(e.key))));
    if (d.format !== FORMAT || d.key !== e.key || e.data) return;
    const data = await prepare({ tracks: d.tracks, albums: d.albums, artists: d.artists });
    if (!e.data) { e.data = data; e.stamp = d.stamp; e.builtAt = Number(d.builtAt) || 0; }
  } catch (err) { /* pas d'index gardé */ }
}

async function readAll(fetchPage) {
  const out = []; const seen = new Set(); let total = null;
  for (let start = 0; start < MAX_TRACKS + PAGE; start += PAGE) {
    const r = await fetchPage(start, PAGE); if (r.total != null) total = r.total;
    if (total > MAX_TRACKS) throw new Error('bibliothèque trop grande pour l\'index');
    for (const x of r.items) if (x.id && !seen.has(x.id)) { seen.add(x.id); out.push(x); }
    if (r.items.length < PAGE || (total != null && start + PAGE >= total)) break;
  }
  if (total != null && Math.abs(total - out.length) > total * 0.01) throw new Error('la liste a changé pendant la lecture');
  return out;
}
function build(e) {
  if (e.building) return e.building;
  const started = Date.now();
  e.building = background(async () => {
    const stamp = await e.src.stamp();
    const artists = await readAll(e.src.artists); const albums = await readAll(e.src.albums); const tracks = await readAll(e.src.tracks);
    if (hard(await e.src.stamp()) !== hard(stamp)) throw new Error('la bibliothèque a changé pendant la lecture');
    const data = await prepare({ tracks, albums, artists });
    e.data = data; e.stamp = stamp; e.builtAt = Date.now(); e.checkedAt = Date.now(); e.failedAt = 0;
    e.dirty = lastChange > started; // changée par MusicAmp pendant la lecture : à relire
    save(e);
    if (e.dirty) plan(e, SETTLE);
  }).catch(() => { e.failedAt = Date.now(); plan(e, RETRY); }).finally(() => { e.building = null; });
  return e.building;
}
function plan(e, ms) {
  clearTimeout(e.timer);
  e.timer = setTimeout(() => { e.timer = null; if (!e.data || e.dirty) build(e); }, ms); if (e.timer.unref) e.timer.unref();
}
/** Empreinte comparée à celle du serveur (une seule vérification à la fois). -> true si l'index est à jour. */
function check(e, quiet) {
  if (e.checking) return e.checking;
  const go = async () => {
    const st = await e.src.stamp();
    if (st === e.stamp) { e.checkedAt = Date.now(); return true; }
    if (hard(st) === hard(e.stamp)) {
      e.checkedAt = Date.now(); if (!e.building && Date.now() - e.builtAt > SOFT_EVERY && Date.now() - (e.failedAt || 0) > SOFT_EVERY) build(e);
      return true;
    }
    e.dirty = true; if (!e.timer && !e.building) plan(e, 3000);
    return false;
  };
  e.checking = (quiet ? background(go) : go()).catch(() => false).finally(() => { e.checking = null; });
  return e.checking;
}

/**
 * Index à jour, ou null (l'appelant interroge alors le serveur). `src` : { key, stamp(), tracks(start, size), albums(…), artists(…) },
 * tracks trié par titre, albums et artistes par nom, dans l'ordre du serveur.
 */
async function get(src) {
  let e = all.get(src.key);
  if (!e) { e = { key: src.key, src, data: null, stamp: '', builtAt: 0, checkedAt: 0, dirty: false, building: null }; all.set(src.key, e); e.loading = load(e); }
  e.src = src;
  await e.loading;
  if (!e.data) { if (!e.building && !e.timer) build(e); return null; }
  if (e.dirty) { if (!e.building && !e.timer) plan(e, 3000); return null; }
  const now = Date.now(); const age = now - e.checkedAt;
  if (age > (now - lastChange < RECENT_CHANGE ? 5000 : CHECK_BEFORE)) { if (!await check(e)) return null; } else if (age > CHECK_AFTER) check(e, true);
  if (now - e.builtAt > FULL_EVERY && !e.building && now - (e.failedAt || 0) > FULL_EVERY / 12) build(e); // titres renommés ailleurs, sans que l'empreinte change
  return e.data;
}
/** La bibliothèque vient d'être modifiée par MusicAmp : l'index n'est plus utilisé jusqu'à sa relecture. */
function changed() {
  lastChange = Date.now();
  for (const e of all.values()) { if (e.data || e.building) { e.dirty = true; plan(e, SETTLE); } }
}

/**
 * Titres, albums et artistes qui contiennent tous les mots tapés (début de mot), répartis entre titre, artiste et album.
 * null si rien n'est trouvé : la recherche approchée du serveur (fautes de frappe) prend le relais.
 */
function search(d, q, maxTracks = 400) {
  const words = [...new Set(wordsOf(q))].map((w) => ` ${w}`); if (!words.length) return null;
  const hit = (text) => words.every((w) => text.includes(w));
  let tracks = []; d.tWords.forEach((x, i) => { if (hit(x)) tracks.push(d.tracks[i]); });
  const albums = []; d.aWords.forEach((x, i) => { if (hit(x)) albums.push(d.albums[i]); });
  const typed = new Set(words.map((w) => w.trim())); const f = fold(q);
  const names = d.artists.map((x) => ({ x, w: wordsOf(x.name) })).filter(({ w }) => w.length);
  let artists = names.filter(({ w }) => hit(` ${w.join(' ')}`));
  if (!artists.length) artists = names.filter(({ w }) => w.every((y) => typed.has(y))); // « orelsan sale pute » → Orelsan
  const rank = (name) => { const n = fold(name); return n === f ? 0 : n.startsWith(f) ? 1 : 2; };
  artists = artists.map(({ x }) => ({ x, r: rank(x.name) })).sort((a, b) => a.r - b.r).slice(0, 6).map(({ x }) => x);
  if (!tracks.length && !albums.length && !artists.length) return null;
  if (tracks.length > maxTracks) { // mot très courant : d'abord les titres et artistes qui commencent par lui, puis ceux dont le titre le contient
    const tier = (t) => { const a = Math.min(rank(t.title), rank(t.artist)); return a < 2 ? a : hit(` ${wordsOf(t.title).join(' ')}`) ? 2 : 3; };
    tracks = tracks.map((t) => ({ t, k: tier(t) })).sort((a, b) => a.k - b.k).map(({ t }) => t);
  }
  return { tracks: tracks.slice(0, maxTracks), albums: albums.slice(0, 300), artists, found: tracks.length };
}

/** Liste triée (gardée) : `order` compare deux éléments ; absent : ordre du serveur ; `reverse` : à l'envers. */
function sorted(d, kind, sort, order, reverse = false) {
  const key = `${kind}|${sort}`;
  if (!d.sorted.has(key)) { const list = d[kind].slice(); if (order) list.sort(order); else if (reverse) list.reverse(); d.sorted.set(key, list); }
  return d.sorted.get(key);
}
/** Éléments d'une liste dont le titre, l'artiste ou l'album contient le texte. */
function containing(d, kind, q) {
  const f = fold(q); const text = kind === 'tracks' ? d.tText : d.aText;
  return new Set(d[kind].filter((x, i) => text[i].includes(f)));
}

module.exports = { get, changed, search, sorted, containing, fold, _all: all };
