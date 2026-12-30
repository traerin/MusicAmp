'use strict';
/**
 * « Recommandés pour toi » : des artistes et des titres que la bibliothèque n'a pas, proches de ce qu'on écoute.
 *
 *  1. Points de départ : d'abord les artistes écoutés ces 30 derniers jours, puis quelques-uns plus anciens ou des titres aimés. Une moitié
 *     sont les premiers, l'autre est tirée au sort : la liste ne tourne pas toujours autour des mêmes noms.
 *     70 % au moins de la liste, à n'importe quel endroit où on la coupe, viennent des écoutes récentes (voir balance). Le reste alterne :
 *     anciens artistes beaucoup écoutés, styles préférés (artistes présents dans plusieurs playlists Deezer de ce style), titres aimés.
 *     Au plus 3 artistes par point de départ ; un artiste proposé par plusieurs pistes, ou présent aussi dans un style préféré, remonte.
 *  2. Artistes proches de chacun : Deezer (sans clé) et / ou Last.fm (clé réservée aux abonnés Last.fm Pro), selon Réglages › Recommandations.
 *     Un artiste proposé par plusieurs points de départ remonte. Ceux qu'on a déjà, ou qu'on a écartés, sont ignorés.
 *  3. Par artiste : sa dernière sortie si elle a moins d'un an (album ou EP proposé en entier, single : son titre), et un de ses titres les plus
 *     écoutés. Sans sortie récente : deux titres, ou un titre et son album le plus suivi, une fois sur deux. Les nouveautés passent devant.
 *     Les autres artistes laissent leur album le plus suivi en réserve (spare) : la page s'en sert pour finir ses rangées, jamais l'accueil.
 *     Chacun avec sa date de sortie. Avec Last.fm, aussi les titres proches de nos titres préférés.
 *     Titres, pochettes et extraits viennent de Deezer (d'où la page artiste et le téléchargement).
 *
 * La liste est refaite une fois par jour, en arrière-plan, sans presse (une demande toutes les 150 ms) ; en attendant, la précédente reste
 * affichée. Un artiste montré récemment passe après les autres. Gardé dans data/discovery.json. Seuls des noms d'artistes et de titres
 * partent vers Last.fm et Deezer : ni compte, ni historique.
 */
const fs = require('fs');
const path = require('path');
const axios = require('axios');
const i18n = require('./i18n');
const { log } = require('./logger');
const settings = require('./settingsStore');
const { getCachedCoverUrl, pickCover } = require('./helpers');

const FILE = process.env.DISCOVERY_FILE || path.join(path.dirname(process.env.SETTINGS_FILE || path.join(__dirname, '..', 'data', 'settings.json')), 'discovery.json');
const DAY = 24 * 3600 * 1000;
const DROPPED_FOR = 90 * DAY; const MORE = 14; const MOST = 600; const SCAN = 90; /* artistes regardés au plus par recherche */ // « Voir plus » : artistes par clic, et en tout
 const FRESH = DAY; const RETRY = 30 * 60 * 1000; const SHOWN_FOR = 7 * DAY;
const SEEDS = 24; const RECENT_SEEDS = 17; const RECENT_SHARE = 0.7; const PER_SEED = 3; const STYLES = 2; const ARTISTS = 26; const TRACKS = 50; const PER_ARTIST = 2; const PAUSE = 150; const QUOTA_WAIT = 5000;
const BROAD = /^(pop|rock|electronic|electronica|electro|dance|alternative|indie|international|world|other|soundtrack|vocal|chanson|french|francais|variete)$/i;
const REISSUE = /\b(remaster(ed)?|anniversary|deluxe|expanded|live|best of|greatest hits|karaoke|instrumentals?|reissue|édition|edition)\b/i;
const VARIOUS = /^(various( artists)?|va|artistes? divers|divers|unknown artist|artiste inconnu|soundtrack|b\.?o\.?)$/i;

const fold = (s) => String(s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/&/g, ' and ').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let state = null;
const load = () => { if (!state) { try { state = JSON.parse(fs.readFileSync(FILE, 'utf8')) || {}; } catch (e) { state = {}; } } return state; };
function save() { try { fs.mkdirSync(path.dirname(FILE), { recursive: true }); fs.writeFileSync(`${FILE}.tmp`, JSON.stringify(state)); fs.renameSync(`${FILE}.tmp`, FILE); } catch (e) { /* gardé en mémoire */ } }
const mine = (pid) => { const s = load(); return s[pid] || (s[pid] = { at: 0, tracks: [], artists: [], shown: {}, hidden: [] }); };

// --- Sources ----------------------------------------------------------------------------------------------------------
/** Erreur de Last.fm, sans l'adresse de la demande (elle contient la clé). */
async function lastfm(method, params) {
  let r;
  try {
    r = await axios.get('https://ws.audioscrobbler.com/2.0/', { params: { method, ...params, api_key: settings.getLastfmKey(), format: 'json', autocorrect: 1 }, timeout: 10000, validateStatus: () => true, headers: { 'User-Agent': 'MusicAmp' } });
  } catch (e) { throw Object.assign(new Error(`Last.fm : ${e.code || 'injoignable'}`), { network: true }); }
  if (r.data && r.data.error) throw Object.assign(new Error(`Last.fm : ${r.data.message || r.data.error}`), { code: Number(r.data.error) });
  if (r.status !== 200) throw Object.assign(new Error(`Last.fm : HTTP ${r.status}`), { network: r.status >= 500 });
  return r.data || {};
}
const listOf = (x) => (Array.isArray(x) ? x : x ? [x] : []); // un seul résultat : Last.fm renvoie l'objet, pas une liste
/** Deezer accepte 50 demandes par tranche de 5 s, partagées avec le reste (nouveautés de tes artistes…) : dépassé (code 4), on attend et on redemande. */
async function deezer(route, params, tries = 3) {
  const { data } = await axios.get(`https://api.deezer.com${route}`, { params, timeout: 10000 });
  if (data && data.error && Number(data.error.code) === 4 && tries > 0) { await sleep(QUOTA_WAIT); return deezer(route, params, tries - 1); }
  if (data && data.error) throw Object.assign(new Error(`Deezer : ${data.error.message || data.error.code}`), { code: data.error.code });
  return data || {};
}
const asArtist = (a) => ({ id: String(a.id), name: a.name, picture: a.picture_big || a.picture_medium || '', fans: Number(a.nb_fan) || 0 });
/** Artiste de Deezer au nom identique (le plus suivi) : jamais un homonyme approximatif. */
async function deezerArtist(name) {
  const hits = ((await deezer('/search/artist', { q: name, limit: 10 })).data || []).filter((a) => fold(a.name) === fold(name)).sort((a, b) => (b.nb_fan || 0) - (a.nb_fan || 0));
  return hits.length ? asArtist(hits[0]) : null;
}
const asTrack = (t, extra) => ({ id: String(t.id), title: t.title, artist: (t.artist || {}).name || '', artistId: String((t.artist || {}).id || ''), album: (t.album || {}).title || '', albumId: String((t.album || {}).id || ''), cover: getCachedCoverUrl(pickCover(t.album || {}, ['cover_big', 'cover_medium'])), duration: Number(t.duration) || 0, preview: Boolean(t.preview), ...extra });

/** Style d'une sortie (numéro du genre Deezer, 0 : inconnu) ; son nom est ajouté à l'affichage (playerLibrary.discovery). */
const genreOf = (al) => { const n = Number((al || {}).genre_id); return n > 0 ? n : 0; };
const asAlbum = (al, dz, extra) => ({ id: String(al.id), title: al.title, type: ['album', 'ep'].includes(al.record_type) ? al.record_type : 'album', artist: dz.name, artistId: dz.id, cover: getCachedCoverUrl(pickCover(al, ['cover_big', 'cover_medium'])), date: al.release_date || '', ...extra });

/** Sources en service : Last.fm seulement avec une clé ; choisi sans clé, Deezer prend le relais. */
function sources() {
  const want = settings.getDiscoverySource(); const key = Boolean(settings.getLastfmKey());
  const lf = key && want !== 'deezer';
  return { lastfm: lf, deezer: want !== 'lastfm' || !key };
}

// --- Construction -----------------------------------------------------------------------------------------------------
/** Tirage sans remise, chacun avec une chance proportionnelle à son poids. */
function draw(list, n) {
  const left = list.slice(); const out = [];
  while (left.length && out.length < n) {
    let r = Math.random() * left.reduce((s, x) => s + x.weight, 0); let i = 0;
    while (i < left.length - 1 && (r -= left[i].weight) > 0) i++;
    out.push(left.splice(i, 1)[0]);
  }
  return out;
}
/** Points de départ : 17 artistes des écoutes récentes (recent: true), et 7 parmi les autres artistes écoutés et ceux des titres aimés. */
function seedsOf({ recent = {}, listened = [], liked = [] }) {
  const group = () => { const m = new Map(); return { m, add(name, w) { const k = fold(name); if (!k || VARIOUS.test(String(name).trim())) return; const c = m.get(k) || { name, weight: 0 }; c.weight += w; m.set(k, c); }, list: () => [...m.values()].sort((x, y) => y.weight - x.weight) }; };
  const pick = (list, n) => { const first = list.slice(0, Math.ceil(n / 2)); return [...first, ...draw(list.slice(first.length, 120), n - first.length)]; };
  const now = group(); for (const a of recent.artists || []) now.add(a.name, Math.log2(1 + a.weight));
  const seeds = pick(now.list(), RECENT_SEEDS).map((x) => ({ ...x, kind: 'recent' }));
  // Beaucoup écoutés avant, plus en ce moment ; puis artistes des titres aimés qui ne sont dans aucun des deux
  const loved = group(); for (const a of listened) if (!now.m.has(fold(a.name)) && (a.count || 0) >= 3) loved.add(a.name, Math.log2(1 + a.count));
  const likes = new Map(); for (const t of liked) if (t.artist) likes.set(t.artist, (likes.get(t.artist) || 0) + 1);
  const fav = group(); for (const [name, n] of likes) if (!now.m.has(fold(name)) && !loved.m.has(fold(name))) fav.add(name, Math.log2(1 + n));
  const left = seeds.length ? SEEDS - RECENT_SEEDS : SEEDS;
  const more = pick(loved.list(), Math.ceil(left * 0.55)).map((x) => ({ ...x, kind: 'loved' }));
  return [...seeds, ...more, ...pick(fav.list(), left - more.length).map((x) => ({ ...x, kind: 'liked' }))];
}
/** Styles à explorer : tirés parmi les préférés, les mots trop larges (« pop », « rock »…) seulement s'il n'y a rien de plus précis. */
function stylesFor(list = []) {
  const known = list.filter((x) => x && x.name && x.count > 0); const precise = known.filter((x) => !BROAD.test(x.name));
  return draw((precise.length >= STYLES ? precise : known).slice(0, 8).map((x) => ({ name: x.name, weight: x.count })), STYLES);
}
/**
 * Garde l'ordre, mais ne laisse jamais les éléments sans lien avec les écoutes récentes dépasser 30 % du début de la liste, où qu'on la
 * coupe ; ceux qui n'entrent pas sont laissés. Aucune écoute récente : la liste telle quelle.
 */
function balance(list) {
  if (!list.some((x) => x.recent)) return list;
  const yes = list.filter((x) => x.recent); const no = list.filter((x) => !x.recent); const out = []; let others = 0;
  while (yes.length || no.length) {
    if (no.length && (others + 1) <= (1 - RECENT_SHARE) * (out.length + 1) + 1e-9) { out.push(no.shift()); others++; } else if (yes.length) out.push(yes.shift()); else break;
  }
  return out;
}

/**
 * @param {object} o
 * @param {Array} o.seeds    [{ name, weight }]
 * @param {Array} o.songs    titres préférés [{ title, artist }] (Last.fm : titres proches)
 * @param {(name) => boolean} o.owned  artiste déjà dans la bibliothèque (ou déjà connu)
 * @param {object} o.have    liste déjà proposée ({ artists, tracks }) : « Voir plus » n'y revient pas ; o.limit : artistes à trouver
 */
async function compute({ seeds, songs, styles = [], owned, hidden, shown, have, own = [], genres = [], limit = ARTISTS }) {
  const src = sources(); const cands = new Map(); let asked = 0; let failed = 0; let lastError = ''; let warning = '';
  const skip = (name) => { const k = fold(name); return !k || VARIOUS.test(String(name).trim()) || hidden.has(k) || owned(name); };
  const vote = (name, points, seed, extra) => {
    if (skip(name)) return;
    const k = fold(name); const c = cands.get(k) || { name, score: 0, from: [] };
    c.score += points; if (!c.from.some((f) => f.name === seed.name)) c.from.push({ name: seed.name, points, kind: seed.kind });
    if (extra) c.dz = extra;
    cands.set(k, c);
  };
  const attempt = async (fn) => { asked++; try { return await fn(); } catch (e) { failed++; lastError = e.message; if (e.code === 10) { src.lastfm = false; warning = e.message; } return null; } finally { await sleep(PAUSE); } };
  const max = {}; for (const x of seeds) max[x.kind] = Math.max(max[x.kind] || 0.001, x.weight); // comparés entre eux, dans leur groupe
  for (const seed of seeds) {
    const w = 0.4 + 0.6 * (seed.weight / max[seed.kind]);
    if (src.lastfm) {
      const d = await attempt(() => lastfm('artist.getsimilar', { artist: seed.name, limit: 40 }));
      for (const a of listOf(d && d.similarartists && d.similarartists.artist)) vote(a.name, w * (Number(a.match) || 0), seed);
    }
    if (src.deezer) {
      const me = await attempt(() => deezerArtist(seed.name));
      const d = me && await attempt(() => deezer(`/artist/${me.id}/related`, { limit: 25 }));
      listOf(d && d.data).forEach((a, i) => vote(a.name, w * Math.max(0.2, 0.9 - i * 0.03), seed, asArtist(a)));
    }
  }
  // Styles préférés : les artistes qui reviennent dans plusieurs playlists Deezer de ce style
  for (const style of styles) {
    const found = new Map();
    const lists = listOf((await attempt(() => deezer('/search/playlist', { q: style.name, limit: 5 })) || {}).data).filter((p) => p && p.id);
    for (const p of lists) {
      const inThis = new Set();
      for (const t of listOf((await attempt(() => deezer(`/playlist/${p.id}/tracks`, { limit: 80 })) || {}).data)) {
        const by = t.artist || {}; const k = fold(by.name); if (!by.id || !k || inThis.has(k)) continue;
        inThis.add(k); const c = found.get(k) || { by, n: 0 }; c.n++; found.set(k, c);
      }
    }
    for (const [k, { by, n }] of [...found].sort((a, b) => b[1].n - a[1].n).slice(0, 60)) {
      if (n < Math.min(2, lists.length)) continue;
      if (cands.has(k)) cands.get(k).score *= 1.35; // déjà proche d'un artiste écouté, et dans le style : valeur sûre
      else vote(by.name, 0.25 * n, { name: style.name, kind: 'style' }, asArtist(by));
    }
  }
  const songHits = [];
  if (src.lastfm) {
    for (const s of songs) {
      const d = await attempt(() => lastfm('track.getsimilar', { artist: s.artist, track: s.title, limit: 30 }));
      let n = 0;
      for (const t of listOf(d && d.similartracks && d.similartracks.track)) {
        const by = (t.artist || {}).name; if (!by || skip(by) || songHits.some((x) => fold(x.artist) === fold(by))) continue;
        songHits.push({ title: t.name, artist: by, because: s.title, recent: Boolean(s.recent) }); if (++n >= 2) break;
      }
    }
  }
  if (asked && failed === asked) throw new Error(lastError);

  const now = Date.now();
  // Un peu de hasard (la liste change d'un jour à l'autre) ; montré il y a peu : plus tard ; presque personne ne le suit : sans doute une fiche en double
  const ranked = [...cands.values()].map((c) => {
    c.from.sort((a, b) => Number(b.kind === 'recent') - Number(a.kind === 'recent') || b.points - a.points);
    const seen = now - (shown[fold(c.name)] || 0) < SHOWN_FOR; const lost = c.dz && c.dz.fans > 0 && c.dz.fans < 200;
    return { ...c, recent: c.from[0].kind === 'recent', kind: c.from[0].kind, rank: c.score * (0.75 + Math.random() * 0.5) * (seen ? 0.35 : 1) * (lost ? 0.3 : 1) };
  }).sort((a, b) => b.rank - a.rank);
  // 70 % au moins proches d'un artiste écouté récemment ; les autres pistes à tour de rôle ; 3 artistes au plus par point de départ
  const lines = ['loved', 'style', 'liked'].map((k) => ranked.filter((c) => c.kind === k)); const others = [];
  while (lines.some((l) => l.length)) for (const l of lines) if (l.length) others.push(l.shift());
  const r = await harvest(balance([...ranked.filter((x) => x.recent), ...others]), { limit, songHits, have, attempt, pool: { own: own.filter((a) => !hidden.has(fold(a.artist))), genres, skip } });
  return { ...r, warning, lastError };
}

/** Sorties du moment sur Deezer, dans les genres donnés (les plus écoutés d'abord, à tour de rôle) ; un artiste proche des siens passe devant. */
async function releaseFeed(genres, { near, skip, since }) {
  const latest = require('./latestReleases'); const asked = (genres.length ? genres : [{ id: 0, name: '' }]).slice(0, 4);
  const found = await latest.ready(asked.map((g) => Number(g.id))).catch(() => []); const seen = new Set();
  const lists = asked.map((g) => found.filter((al) => (!g.id || al.genreId === Number(g.id)) && Date.parse(al.date) >= since && !REISSUE.test(al.title) && !(skip && skip(al.artist)) && !seen.has(al.artistId) && seen.add(al.artistId))
    .map((al) => ({ id: al.id, kind: 'feed', because: g.name, genreId: Number(g.id) || al.genreId, recent: Boolean(g.recent), near: near.has(fold(al.artist)) })));
  const out = []; const ids = new Set(); while (lists.some((l) => l.length)) for (const l of lists) { const x = l.shift(); if (x && !ids.has(x.id)) { ids.add(x.id); out.push(x); } }
  return [...out.filter((x) => x.near), ...out.filter((x) => !x.near)];
}
/** Une nouveauté : sortie depuis moins de N mois (réglage, un an par défaut). Part voulue : null (automatique) ou de 0 à 1. */
const newAge = () => { const m = settings.getDiscoveryMonths(); return (m < 1 ? 7 : Math.round(m * 30.44)) * DAY; };
const isRecent = (date) => { const t = Date.parse(date || ''); return Boolean(t) && Date.now() - t < newAge() + DAY; }; // + 1 jour : la date est celle du matin de la sortie
const wantedShare = () => { const f = settings.getDiscoveryFresh(); return f === 'auto' ? null : f / 100; };
/** Mêle nouveautés et sorties plus anciennes pour que la part voulue tienne où qu'on coupe la liste (l'ordre de chaque groupe est gardé). */
function ratio(list, p) {
  const news = list.filter((t) => t.isNew); const olds = list.filter((t) => !t.isNew); const out = []; let n = 0;
  while (news.length || olds.length) { if (news.length && (n < p * (out.length + 1) - 1e-9 || !olds.length)) { out.push(news.shift()); n++; } else out.push(olds.shift()); }
  return out;
}
/** Deux titres du même artiste à la suite : le second change de place avec un titre plus loin, du même genre (nouveauté ou non, écoutes récentes ou non). */
function spread(list) {
  const l = list.slice(); const who = (i) => (l[i] ? fold(l[i].artist) : '');
  for (let i = 1; i < l.length; i++) if (who(i) === who(i - 1)) {
    const j = l.findIndex((t, k) => k > i && Boolean(t.isNew) === Boolean(l[i].isNew) && Boolean(t.recent) === Boolean(l[i].recent) && who(k) !== who(i - 1) && who(k) !== who(i + 1) && ![who(k - 1), who(k + 1)].includes(who(i)));
    if (j > 0) [l[i], l[j]] = [l[j], l[i]];
  }
  return l;
}
/**
 * Des artistes trouvés aux propositions : pour chacun, sa dernière sortie, ses titres connus, un album. S'arrête à `limit` artistes ; les
 * suivants sont rendus (rest), pour « Voir plus » : quelques secondes au lieu de tout recommencer.
 */
async function harvest(order, { limit, songHits = [], have = {}, pool = {}, attempt }) {
  const now = Date.now(); const rest = []; const already = have.artists || [];
  const artists = []; const albumsOut = []; const spares = []; const tracks = []; const taken = new Set((have.tracks || []).map((t) => `${fold(t.artist)}|${fold(t.title)}`)); const perArtist = new Map();
  const put = (t) => {
    const k = `${fold(t.artist)}|${fold(t.title)}`; const a = fold(t.artist);
    if (!t.id || taken.has(k) || (perArtist.get(a) || 0) >= PER_ARTIST) return false;
    taken.add(k); perArtist.set(a, (perArtist.get(a) || 0) + 1); tracks.push(t); return true;
  };
  const perSeed = new Map(); const room = (f) => (perSeed.get(f.name) || 0) < PER_SEED;
  // Part de nouveautés choisie : comptée au fil de l'eau (albums et titres à part) ; un artiste qui n'a pas ce qu'il faut est passé
  const p = wantedShare(); const fixed = p !== null; const NEW = newAge() + DAY; let scanned = 0; const full = limit >= ARTISTS ? [16, 24] : [8, 12]; // albums et titres voulus au moins
  const later = { albums: [], tracks: [] }; // pas assez de nouveautés (fenêtre courte) : des sorties plus anciennes, gardées pour compléter
  const tally = (l) => ({ t: (l || []).length, n: (l || []).filter((x) => x.isNew).length }); const nAl = tally(have.albums); const nTr = tally(have.tracks);
  const wantNew = (c) => c.n < p * (c.t + 1) - 1e-9; const noted = (c, isNew) => { c.t++; if (isNew) c.n++; };
  const recentDate = (d) => { const t = Date.parse(d || ''); return Boolean(t) && now - t < NEW; };
  /**
   * Autres nouveautés que celles d'artistes proches : les sorties récentes de ses propres artistes (pool.own), puis, s'il en manque encore,
   * les sorties du moment sur Deezer dans ses genres (pool.feed). Une demande par sortie : elle donne son type et ses titres.
   */
  const done = new Set([...(have.albums || []).map((a) => a.id), ...(have.tracks || []).map((t) => t.albumId)]); let ownUsed = 0;
  async function addRelease(rel, always = false) {
    if (done.has(rel.id) || albumsOut.some((a) => a.id === rel.id)) return false; done.add(rel.id);
    const al = await attempt(() => deezer(`/album/${rel.id}`)); const by = (al && al.artist) || {};
    if (!by.id || !recentDate(al.release_date) || al.record_type === 'compile' || REISSUE.test(al.title || '') || VARIOUS.test(String(by.name).trim())) return false;
    const dz = { id: String(by.id), name: by.name }; const tag = { because: rel.because || by.name, why: 'artist', kind: rel.kind, recent: Boolean(rel.recent), genreId: genreOf(al) || rel.genreId || 0, isNew: true }; let used = false;
    if (['album', 'ep'].includes(al.record_type) && (always || wantNew(nAl))) { albumsOut.push(asAlbum(al, dz, tag)); noted(nAl, true); used = true; }
    if (always ? !used : wantNew(nTr)) {
      const t = listOf(al.tracks && al.tracks.data).filter((x) => fold((x.artist || {}).name) === fold(by.name)).sort((x, y) => (y.rank || 0) - (x.rank || 0))[0];
      if (t && put(asTrack({ ...t, album: al }, { ...tag, date: al.release_date, albumType: al.record_type }))) { noted(nTr, true); used = true; }
    }
    return used;
  }
  const own = pool.own || []; const ownMost = fixed ? Math.ceil(p * (full[0] + full[1]) * 0.4) : 6; // sinon elles prendraient toute la place des artistes à découvrir
  const nextOwn = async () => { while (own.length) if (await addRelease(own.shift(), !fixed)) { ownUsed++; return true; } return false; };
  const nextFeed = async () => {
    if (!pool.feed) pool.feed = await releaseFeed(pool.genres || [], { near: new Set(order.map((c) => fold(c.name))), skip: pool.skip, since: now - NEW });
    while (pool.feed.length) if (await addRelease(pool.feed.shift())) return true;
    return false;
  };
  for (const c of order) {
    // Un artiste connu pour deux artistes à découvrir, tant qu'une nouveauté manque
    if (fixed && scanned % 2 === 0 && ownUsed < ownMost && own.length && artists.length < limit && (wantNew(nAl) || wantNew(nTr))) await nextOwn();
    if (artists.length >= limit || scanned >= SCAN) { rest.push(c); continue; }
    const from = c.from.find((f) => f.kind === c.kind && room(f)); if (!from) { rest.push(c); continue; }
    const dz = c.dz || await attempt(() => deezerArtist(c.name)); if (!dz || [...artists, ...already].some((a) => a.id === dz.id)) continue;
    const because = from.name; const tag = { because, why: 'artist', kind: c.kind, recent: c.recent };
    scanned++;
    const mineOnly = (d) => listOf(d && d.data).filter((t) => fold((t.artist || {}).name) === fold(dz.name)); // un « feat. » d'un autre artiste : pas ici
    const top = p === 1 ? [] : mineOnly(await attempt(() => deezer(`/artist/${dz.id}/top`, { limit: 6 })));
    // Dernière sortie (moins d'un an) : ni compilation, ni réédition, ni concert
    const albums = listOf((await attempt(() => deezer(`/artist/${dz.id}/albums`, { limit: 100 })) || {}).data);
    const dates = new Map(albums.map((al) => [String(al.id), al.release_date || ''])); const types = new Map(albums.map((al) => [String(al.id), al.record_type || '']));
    // Style de chaque sortie ; non renseigné : le plus fréquent chez cet artiste
    const genres = new Map(albums.map((al) => [String(al.id), genreOf(al)])); const count = new Map(); for (const g of genres.values()) if (g) count.set(g, (count.get(g) || 0) + 1);
    const usual = ([...count].sort((x, y) => y[1] - x[1])[0] || [0])[0]; const styleOf = (id) => genres.get(String(id)) || usual;
    const fresh = albums.filter((al) => { const d = Date.parse(al.release_date || ''); return d && d <= now && now - d < NEW && al.record_type !== 'compile' && !REISSUE.test(al.title || ''); }).sort((x, y) => (x.release_date < y.release_date ? 1 : -1))[0];
    const whole = fresh && ['album', 'ep'].includes(fresh.record_type);
    const news = fresh && (fixed ? wantNew(nTr) : !whole) ? mineOnly(await attempt(() => deezer(`/album/${fresh.id}/tracks`, { limit: 50 }))).sort((x, y) => (y.rank || 0) - (x.rank || 0)) : [];
    if (!top.length && !news.length && !whole) continue;
    const chosen = () => { artists.push({ ...dz, picture: getCachedCoverUrl(dz.picture), because, kind: c.kind, recent: c.recent }); perSeed.set(from.name, (perSeed.get(from.name) || 0) + 1); };
    if (fixed) {
      let used = false; const about = (id) => ({ ...tag, date: dates.get(String(id)) || '', albumType: types.get(String(id)) || '', genreId: styleOf(id) });
      let kept = false; const once = () => { if (!kept) { kept = true; chosen(); } };
      const old = p === 1 ? null : albums.filter((al) => al.record_type === 'album' && !REISSUE.test(al.title || '') && !recentDate(al.release_date)).sort((x, y) => (y.fans || 0) - (x.fans || 0))[0];
      const oldAlbum = () => { albumsOut.push(asAlbum(old, dz, { ...tag, genreId: styleOf(old.id) })); noted(nAl, false); };
      if (wantNew(nAl)) { if (whole) { albumsOut.push(asAlbum(fresh, dz, { ...tag, genreId: styleOf(fresh.id), isNew: true })); noted(nAl, true); used = true; } else if (old) later.albums.push(() => { oldAlbum(); once(); }); } else if (old) { oldAlbum(); used = true; }
      const olds = top.filter((t) => !recentDate(dates.get(String((t.album || {}).id)))); const news1 = news.slice(0, 1);
      for (let k = 0; k < PER_ARTIST; k++) {
        const isNew = wantNew(nTr); const t = (isNew ? news1 : olds).shift();
        if (!t) { const o = isNew && olds.shift(); if (o) later.tracks.push(() => { if (put(asTrack(o, about((o.album || {}).id)))) { noted(nTr, false); once(); } }); break; }
        if (put(asTrack(isNew ? { ...t, album: fresh } : t, { ...about(isNew ? fresh.id : (t.album || {}).id), ...(isNew ? { isNew: true } : {}) }))) { noted(nTr, isNew); used = true; }
      }
      if (used) once();
      continue;
    }
    chosen();
    if (whole) albumsOut.push(asAlbum(fresh, dz, { ...tag, genreId: styleOf(fresh.id), isNew: true }));
    if (news.length) put(asTrack({ ...news[0], album: fresh }, { ...tag, date: fresh.release_date, albumType: fresh.record_type, genreId: styleOf(fresh.id), isNew: true }));
    // Pas de sortie récente : une fois sur deux, l'album le plus suivi de l'artiste plutôt qu'un deuxième titre
    const best = whole ? null : albums.filter((al) => al.record_type === 'album' && !REISSUE.test(al.title || '')).sort((x, y) => (y.fans || 0) - (x.fans || 0))[0];
    const classic = best && !fresh && Math.random() < 0.5 ? best : null;
    if (classic) albumsOut.push(asAlbum(classic, dz, { ...tag, genreId: styleOf(classic.id) })); else if (best) spares.push(asAlbum(best, dz, { ...tag, genreId: styleOf(best.id), spare: true }));
    const known = [...top.slice(0, 1), ...draw(top.slice(1).map((x) => ({ x, weight: 1 })), 1).map((d) => d.x)];
    for (const t of news.length || whole || classic ? known.slice(0, 1) : known) put(asTrack(t, { ...tag, date: dates.get(String((t.album || {}).id)) || '', albumType: types.get(String((t.album || {}).id)) || '', genreId: styleOf((t.album || {}).id) }));
  }
  if (!fixed) while (ownUsed < ownMost && own.length) await nextOwn();
  // Il manque des albums ou des titres : d'autres nouveautés tant que leur part n'est pas atteinte ; à défaut, des sorties plus anciennes
  else for (const [list, count, kind, want] of [[albumsOut, nAl, 'albums', full[0]], [tracks, nTr, 'tracks', full[1]]]) {
    for (let k = 0; k < 120 && list.length < want; k++) {
      if (wantNew(count) && (await nextOwn() || await nextFeed())) continue;
      const old = later[kind].shift(); if (old) old(); else if (!wantNew(count) || (!own.length && !(pool.feed || []).length)) break;
    }
  }
  for (const s of p === 1 ? [] : songHits.slice(0, 14)) {
    const d = await attempt(() => deezer('/search', { q: `artist:"${s.artist.replace(/"/g, '')}" track:"${s.title.replace(/"/g, '')}"`, limit: 5 }));
    const t = listOf(d && d.data).find((x) => fold((x.artist || {}).name) === fold(s.artist));
    if (t) put(asTrack(t, { because: s.because, why: 'track', kind: s.recent ? 'recent' : 'liked', recent: s.recent }));
  }
  // Date de sortie des titres dont l'album n'était pas dans la liste de l'artiste
  for (const t of tracks) if (!t.date && t.albumId) { const al = await attempt(() => deezer(`/album/${t.albumId}`)); t.date = (al && al.release_date) || ''; t.albumType = (al && al.record_type) || ''; t.genreId = genreOf(al) || t.genreId || 0; }
  // Les sorties récentes d'abord ; jamais deux titres du même artiste à la suite : un titre de chacun, puis les seconds
  const rounds = [[], []]; const seen = new Set();
  for (const t of tracks) { const k = fold(t.artist); rounds[seen.has(k) ? 1 : 0].push(t); seen.add(k); }
  const mix = (l) => { for (let i = l.length - 1; i > 0; i--) { const j = Math.max(0, i - Math.floor(Math.random() * 6)); [l[i], l[j]] = [l[j], l[i]]; } return l; };
  const newFirst = (l) => [...mix(l.filter((t) => t.isNew)), ...mix(l.filter((t) => !t.isNew))];
  // Part choisie : mêlée sur toute la liste (les premiers titres des artistes sont surtout des nouveautés, les seconds surtout des anciens)
  const arrange2 = ([a, b]) => [true, false].flatMap((r) => ratio([...mix(a.filter((t) => Boolean(t.recent) === r)), ...mix(b.filter((t) => Boolean(t.recent) === r))], p));
  const arrange = (l) => (fixed ? [...ratio(mix(l.filter((t) => t.recent)), p), ...ratio(mix(l.filter((t) => !t.recent)), p)] : newFirst(l));
  return { artists: balance(artists), albums: balance([...arrange(albumsOut), ...spares]), tracks: spread(balance(fixed ? arrange2(rounds) : [...arrange(rounds[0]), ...arrange(rounds[1])])).slice(0, TRACKS),
    rest: rest.slice(0, 150).map(({ name, kind, recent, from, dz }) => ({ name, kind, recent, from: from.slice(0, 4), dz })),
    pool: { own: own.slice(0, 60), feed: (pool.feed || []).slice(0, 200), genres: pool.genres || [] } };
}

const building = new Map(); // profil -> promesse
/** Refait la liste d'un profil. `input()` : { listened, liked, songs, owned } (lus au serveur multimédia, seulement ici). */
function build(pid, input) {
  if (building.has(pid)) return building.get(pid);
  const run = (async () => {
    const me = mine(pid); const made = signature(); // réglages du départ : changés pendant la recherche, la liste sera refaite
    try {
      const d = await input(); const seeds = seedsOf(d); const days = (d.recent || {}).days || 0;
      if (!seeds.length) { Object.assign(me, { at: Date.now(), tracks: [], albums: [], artists: [], empty: true, error: '' }); log(i18n.t('log.discovery_no_plays')); return; }
      const r = await compute({ seeds, songs: d.songs || [], styles: stylesFor(d.styles), owned: d.owned, hidden: new Set(me.hidden.map(fold)), shown: me.shown, own: d.own, genres: d.genres });
      if (!r.tracks.length && r.lastError) throw new Error(r.lastError); // rien trouvé à cause d'une panne : ce n'est pas la liste du jour
      const now = Date.now();
      for (const [k, at] of Object.entries(me.shown)) if (now - at > SHOWN_FOR) delete me.shown[k];
      for (const a of r.artists) me.shown[fold(a.name)] = now;
      Object.assign(me, { at: now, tracks: r.tracks, albums: r.albums, artists: r.artists, rest: r.rest, pool: r.pool, moreEnd: false, moreError: '', empty: false, error: r.warning, source: made, days });
      log(i18n.t('log.discovery_x_x', r.artists.length, r.tracks.length, share([...r.tracks, ...r.albums]), r.albums.filter((a) => !a.spare).length));
    } catch (e) { me.error = String(e.message).slice(0, 200); me.triedAt = Date.now(); log(i18n.t('log.discovery_failed_x', me.error)); }
  })().finally(() => { building.delete(pid); save(); });
  building.set(pid, run);
  return run;
}
/**
 * « Voir plus » : d'autres propositions, ajoutées à la suite de la liste du jour. Les artistes déjà trouvés d'abord (rest) ; quand il n'en
 * reste plus assez proches des écoutes récentes, une nouvelle recherche, sans ceux qui sont déjà dans la liste.
 */
const extending = new Map();
function more(pid, input) {
  if (extending.has(pid) || building.has(pid)) return;
  const me = mine(pid); const { at } = me;
  const run = (async () => {
    try {
      const names = new Set([...me.hidden, ...me.artists.map((a) => a.name)].map(fold)); const left = (me.rest || []).filter((c) => !names.has(fold(c.name)));
      let r; let lastError = ''; const attempt = async (fn) => { try { return await fn(); } catch (e) { lastError = e.message; return null; } finally { await sleep(PAUSE); } };
      if (left.length >= 6 && (left.filter((c) => c.recent).length >= 4 || !me.tracks.some((t) => t.recent))) r = { ...await harvest(balance(left), { limit: MORE, have: me, attempt, pool: { ...(me.pool || {}), feed: ((me.pool || {}).feed || []).length ? me.pool.feed : null } }), lastError };
      else { const d = await input(); const seeds = seedsOf(d); r = await compute({ seeds, songs: d.songs || [], styles: stylesFor(d.styles), owned: d.owned, hidden: names, shown: me.shown, have: me, own: d.own, genres: d.genres, limit: MORE }); }
      if (me.at !== at) return; // la liste a été refaite entre-temps
      if (!r.tracks.length && !r.albums.length && r.lastError) throw new Error(r.lastError);
      const ids = new Set(me.albums.map((a) => a.id)); const now = Date.now();
      me.tracks.push(...r.tracks); me.albums.push(...r.albums.filter((a) => !ids.has(a.id))); me.artists.push(...r.artists); me.rest = r.rest; me.pool = r.pool;
      for (const a of r.artists) me.shown[fold(a.name)] = now;
      Object.assign(me, { moreError: '', moreEnd: (!r.tracks.length && !r.albums.length && !r.rest.length) || me.artists.length >= MOST });
    } catch (e) { me.moreError = String(e.message).slice(0, 200); log(i18n.t('log.discovery_failed_x', me.moreError)); }
  })().finally(() => { extending.delete(pid); save(); });
  extending.set(pid, run);
}
/** Part (en %) des titres qui viennent des écoutes récentes. */
const share = (list) => (list.length ? Math.round((list.filter((t) => t.recent).length / list.length) * 100) : 0);
const signature = () => { const s = sources(); const f = settings.getDiscoveryFresh(); const m = settings.getDiscoveryMonths(); return `7${s.lastfm ? 'l' : ''}${s.deezer ? 'd' : ''}${f === 'auto' ? '' : `-${f}`}${m === 12 ? '' : `-${m}m`}`; };

/** Liste du moment ; refaite derrière si elle a plus d'un jour, ou si les sources ont changé. */
function get(pid, input, { refresh = false } = {}) {
  const me = mine(pid);
  // Pas encore d'écoute, ou rien trouvé : on n'attend pas le lendemain pour réessayer
  const old = Date.now() - me.at > (me.empty || !me.tracks.length ? RETRY : FRESH) || (!me.empty && me.source !== signature());
  if (refresh || (old && Date.now() - (me.triedAt || 0) > RETRY)) build(pid, input);
  const hidden = new Set(me.hidden.map(fold)); const kept = (kind) => (x) => !hidden.has(fold(x.artist)) && !isDropped(me, kind, x.id);
  return { at: me.at, building: building.has(pid), empty: Boolean(me.empty), error: me.error || '', more: { busy: extending.has(pid), end: Boolean(me.moreEnd), error: me.moreError || '' }, prefs: { source: settings.getDiscoverySource(), fresh: settings.getDiscoveryFresh(), months: settings.getDiscoveryMonths(), key: Boolean(settings.getLastfmKey()) }, sources: sources(), days: me.days || 0, artists: me.artists.filter((a) => !hidden.has(fold(a.name))), tracks: me.tracks.filter(kept('track')), albums: (me.albums || []).filter(kept('album')), dropped: (kind, id) => isDropped(me, kind, id), hidden: me.hidden };
}
/** « Pas intéressé » : cet artiste ne sera plus proposé (off : il peut l'être à nouveau). */
function hide(pid, name, on = true) {
  const me = mine(pid); const n = String(name || '').trim().slice(0, 200); if (!n) return { hidden: me.hidden };
  me.hidden = me.hidden.filter((x) => fold(x) !== fold(n)); if (on) me.hidden.push(n);
  save(); return { hidden: me.hidden };
}
/** « Enlever cette recommandation » : ce titre ou cette sortie, pas l'artiste. Pas reproposé avant 90 jours. */
const isDropped = (me, kind, id) => Date.now() - ((me.dropped || {})[`${kind}:${id}`] || 0) < DROPPED_FOR;
function drop(pid, kind, id) {
  const me = mine(pid); if (!/^[\w:-]{1,60}$/.test(String(id || ''))) return {};
  me.dropped = Object.fromEntries(Object.entries(me.dropped || {}).filter(([, at]) => Date.now() - at < DROPPED_FOR));
  me.dropped[`${kind === 'album' ? 'album' : 'track'}:${id}`] = Date.now(); save(); return {};
}
/** Adresse de l'extrait d'un titre, demandée au moment de l'écouter (celles de Deezer ne durent que quelques heures). */
async function previewOf(id) { return /^\d{1,20}$/.test(String(id)) ? (await deezer(`/track/${id}`)).preview || '' : ''; }
/** La clé est-elle bonne ? null : oui ; sinon le message. Last.fm injoignable : la clé est gardée sans vérification. */
async function checkKey(key) {
  try {
    const r = await axios.get('https://ws.audioscrobbler.com/2.0/', { params: { method: 'artist.getsimilar', artist: 'Daft Punk', limit: 1, api_key: key, format: 'json' }, timeout: 8000, validateStatus: () => true });
    return r.data && Number(r.data.error) === 10 ? i18n.t('server.lastfm_key_refused') : null;
  } catch (e) { return null; }
}

/** Écoutes importées de Plex : la liste est à refaire avec elles. */
function stale(pid) { const me = mine(pid); me.at = 0; me.triedAt = 0; save(); }

module.exports = { get, build, more, stale, balance, share, hide, drop, isRecent, previewOf, checkKey, used: () => Object.keys(load()).filter((k) => load()[k].at), _internals: { stylesFor, seedsOf, compute, fold, sources } };
