'use strict';
const i18n = require('./i18n');
/**
 * Proximité entre morceaux, pour le mélange (shuffle) et la lecture automatique du lecteur.
 *
 * Caractéristiques d'un morceau, lues dans les tags de son fichier (node-taglib-sharp, déjà utilisé par MusicAmp) :
 * genres, BPM, tonalité (initialKey), année ; plus son artiste. Fichier introuvable dans le dossier de musique : genres
 * et année de l'album chez Plex (Genre, Style). Gardées dans data/track-features.json (on ne relit pas un fichier déjà lu).
 *
 * Distance entre deux morceaux (0 = très proches, 1 = rien à voir), moyenne pondérée de ce qui est connu des deux :
 * genres 40 %, BPM 25 % (demi / double tempo compris), année 15 %, tonalité 10 % (roue de Camelot), artiste 10 %.
 *
 * Mélange « par petits groupes » : on part d'un morceau, on enchaîne 3 à 5 morceaux proches (au hasard parmi les plus
 * proches), puis on saute vers un morceau moyennement proche pour démarrer le groupe suivant : des passages cohérents,
 * sans écouter tout le temps la même chose. Jamais deux fois le même artiste d'affilée quand on peut l'éviter.
 */
const fs = require('fs');
const path = require('path');
const { log } = require('./logger');

const FILE = process.env.TRACK_FEATURES_FILE || path.join(path.dirname(process.env.SETTINGS_FILE || path.join(__dirname, '..', 'data', 'settings.json')), 'track-features.json');
const MAX_ENTRIES = 200000;

let store = null; let dirty = false; let timer = null;
let version = 0; // augmente à chaque changement : les calculs faits sur la liste des titres sont gardés tant qu'elle ne change pas
function load() {
  if (store) return store;
  try { store = JSON.parse(fs.readFileSync(FILE, 'utf8')) || {}; } catch (e) { store = {}; }
  return store;
}
function save() {
  dirty = true; version++;
  if (timer) return;
  timer = setTimeout(() => {
    timer = null; if (!dirty) return; dirty = false;
    const keys = Object.keys(store);
    if (keys.length > MAX_ENTRIES) for (const k of keys.slice(0, keys.length - MAX_ENTRIES)) delete store[k];
    try { fs.mkdirSync(path.dirname(FILE), { recursive: true }); fs.writeFileSync(`${FILE}.tmp`, JSON.stringify(store)); fs.renameSync(`${FILE}.tmp`, FILE); } catch (e) { /* disque plein ou en lecture seule : on garde en mémoire */ }
  }, 5000);
  if (timer.unref) timer.unref();
}

const artistCountry = require('./artistCountry');
const fold = (x) => String(x || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().trim();
/** Genres → mots (« Deep House » et « Tech House » partagent « house » ; « Hip-Hop/Rap » → hip, hop, rap). */
const GENRE_SAME = { hiphop: 'rap', 'hip hop': 'rap', 'rnb': 'r&b', 'drum and bass': 'dnb', 'drum & bass': 'dnb', 'd&b': 'dnb', electronica: 'electronic', electro: 'electronic' };
function genreWords(list) {
  const out = new Set();
  for (const g of list || []) {
    let x = fold(g).replace(/[-_]/g, ' ');
    for (const [k, v] of Object.entries(GENRE_SAME)) if (x.includes(k)) x += ` ${v}`;
    for (const w of x.split(/[^a-z0-9&]+/)) if (w.length > 1 && !['and', 'the', 'music', 'of'].includes(w)) out.add(w);
  }
  return [...out];
}
/** Ambiances (« Moods » de Plex : Mellow, Energetic, Aggressive…) → mots en minuscules. */
function moodWords(list) { return [...new Set((list || []).map((m) => fold(m).replace(/[-_/]+/g, ' ').trim()).filter(Boolean))]; }
/**
 * Genres d'un morceau, toutes sources confondues (tags du fichier, genres et styles de l'album chez Plex) ; s'il n'en a
 * aucun, ceux de son artiste chez MusicBrainz. Pour l'utilisateur, « genre » et « style » sont la même chose.
 */
const artistG = { at: 0, map: new Map() };
function gOf(v) {
  if (v.g && v.g.length) return v.g;
  if (!v.ar) return [];
  if (Date.now() - artistG.at > 60000) { artistG.at = Date.now(); artistG.map = new Map(); }
  const k = artistCountry.mainName(v.ar);
  if (!artistG.map.has(k)) artistG.map.set(k, genreWords(artistCountry.genresOf(v.ar)));
  return artistG.map.get(k);
}
/** Tonalité → position sur la roue de Camelot ({ n: 1..12, m: 'A' mineur | 'B' majeur }), ou null. */
const NOTES = { c: 0, 'c#': 1, db: 1, d: 2, 'd#': 3, eb: 3, e: 4, f: 5, 'f#': 6, gb: 6, g: 7, 'g#': 8, ab: 8, a: 9, 'a#': 10, bb: 10, b: 11 };
const MAJOR = [8, 3, 10, 5, 12, 7, 2, 9, 4, 11, 6, 1]; // Camelot B pour C, C#, D…
const MINOR = [5, 12, 7, 2, 9, 4, 11, 6, 1, 8, 3, 10]; // Camelot A pour Cm, C#m, Dm…
function camelot(k) {
  const s = String(k || '').trim();
  let m = s.match(/^(\d{1,2})\s*([ABab])$/);
  if (m) return { n: Number(m[1]), m: m[2].toUpperCase() };
  m = s.match(/^\d{1,2}\s*([dmDM])$/); // notation Open Key (1d, 1m) : rare, ignorée
  if (m) return null;
  m = fold(s).replace('♯', '#').replace('♭', 'b').match(/^([a-g])\s*([#b]?)\s*(m|min|minor|moll|mineur)?\b/);
  if (!m) return null;
  const note = NOTES[m[1] + m[2]];
  if (note == null) return null;
  return m[3] ? { n: MINOR[note], m: 'A' } : { n: MAJOR[note], m: 'B' };
}

/** Lecture des tags d'un fichier (null si illisible). */
function readTags(file) {
  let taglib; try { taglib = require('./taglibFix')(); } catch (e) { return null; }
  let f = null;
  try {
    f = taglib.File.createFromPath(file);
    const t = f.tag;
    const bpm = Number(t.beatsPerMinute) || 0;
    return { g: genreWords(t.genres || []), b: bpm > 30 && bpm < 300 ? Math.round(bpm) : 0, k: t.initialKey || '', y: Number(t.year) || 0 };
  } catch (e) { return null; } finally { try { if (f) f.dispose(); } catch (e) { /* déjà fermé */ } }
}

/**
 * Caractéristiques des morceaux (tracks : { id, albumId, artist }), en les lisant au besoin, dans la limite de budgetMs.
 * helpers : { server, filesOfAlbum(albumId) → [{ id, files }], localFile(path) → chemin ou null, albumMeta(albumId) → { genres, year } }.
 */
/** Ajoute à un morceau les genres, styles, ambiances et l'année de son album (Plex). */
function mergeAlbum(ft, mt) {
  if (!mt) return ft;
  const g = genreWords(mt.genres || []);
  if (g.length) ft.g = [...new Set([...(ft.g || []), ...g])];
  const m = moodWords(mt.moods);
  if (m.length) ft.m = m;
  if (!ft.y) ft.y = Number(mt.year) || 0;
  ft.al = 1; // album lu
  return ft;
}
/** Album déjà lu : ajoute ses genres / styles / ambiances aux morceaux connus qui ne les ont pas encore. */
function enrichAlbum(server, ids, mt) {
  if (!mt) return 0;
  const st = load(); let n = 0;
  for (const id of ids) { const e = st[`${server}:${id}`]; if (e && !e.al) { mergeAlbum(e, mt); n++; } }
  if (n) save();
  return n;
}
async function featuresOf(tracks, helpers, budgetMs = 6000) {
  const st = load(); const start = Date.now();
  const key = (id) => `${helpers.server}:${id}`;
  const todo = new Map(); // albumId → [ids]
  // À lire : jamais lu, ou lu sans rien trouver (ancienne version, ou il y a plus de 7 jours : les tags ont pu changer)
  const stale = (e) => !e || (!(e.g && e.g.length) && !e.b && !e.y && !(e.v === 2 && Date.now() - (e.at || 0) < 7 * 24 * 3600 * 1000));
  for (const t of tracks) if (stale(st[key(t.id)]) && t.albumId) { delete st[key(t.id)]; if (!todo.has(t.albumId)) todo.set(t.albumId, []); todo.get(t.albumId).push(t.id); }
  // Nom de l'artiste : gardé avec les caractéristiques (playlist sur mesure : pays, exclusions), sans relire le fichier
  let named = 0;
  for (const t of tracks) { const e = st[key(t.id)]; if (e && t.artist && e.ar !== t.artist) { e.ar = String(t.artist); named++; } }
  if (named) save();
  let read = 0;
  const diag = { local: 0, noFile: 0, tagged: 0, plexGenres: 0, errors: [] };
  const artistOf = new Map(tracks.filter((t) => t.artist).map((t) => [String(t.id), String(t.artist)])); // pour le journal : d'où viennent les infos
  // Demandes groupées (Plex) : 50 titres par requête, puis les genres / années de leurs albums, 50 par requête
  if (helpers.filesOfTracks && todo.size) {
    const ids = [...todo.values()].flat();
    for (let i = 0; i < ids.length && Date.now() - start <= budgetMs; i += 50) {
      let items = []; try { items = await helpers.filesOfTracks(ids.slice(i, i + 50)); } catch (e) { items = []; diag.errors.push(`titres : ${e.message}`); }
      const lacking = [];
      for (const it of items) {
        const local = (it.files || []).map((x) => helpers.localFile(x)).find(Boolean);
        if (local) diag.local++; else diag.noFile++;
        const tags = local && readTags(local);
        if (tags && (tags.g.length || tags.b || tags.y)) diag.tagged++;
        const ft = { ...(tags || { g: [], b: 0, k: '', y: 0 }), v: 2, at: Date.now(), ...(artistOf.get(it.id) ? { ar: artistOf.get(it.id) } : {}) };
        st[key(it.id)] = ft; read++;
        if (it.albumId) lacking.push([it.id, it.albumId]); // genres, styles et ambiances de l'album : toujours ajoutés
      }
      const albumIds = [...new Set(lacking.map(([, a]) => a))];
      for (let j = 0; j < albumIds.length; j += 50) {
        let metas = new Map(); try { metas = await helpers.albumMetaMany(albumIds.slice(j, j + 50)); } catch (e) { metas = new Map(); diag.errors.push(`albums : ${e.message}`); }
        for (const mt of metas.values()) if ((mt.genres || []).length) diag.plexGenres++;
        for (const [id, a] of lacking) {
          const mt = metas.get(a); if (!mt) continue;
          const ft = st[key(id)];
          mergeAlbum(ft, mt);
        }
      }
    }
    for (const [al, w] of [...todo]) if (w.every((id) => st[key(id)])) todo.delete(al); // album entièrement lu : pas de second passage
  }
  for (const [albumId, wanted] of todo) {
    if (Date.now() - start > budgetMs) break; // le reste : une autre fois (mélange avec ce qu'on sait déjà)
    let files = [];
    try { files = await helpers.filesOfAlbum(albumId); } catch (e) { files = []; }
    let meta = null;
    for (const it of files) {
      const local = (it.files || []).map((f) => helpers.localFile(f)).find(Boolean);
      let ft = local ? readTags(local) : null;
      if (!meta) { try { meta = (await helpers.albumMeta(albumId)) || {}; } catch (e) { meta = {}; } }
      if (!ft || (!ft.g.length && !ft.y)) {
        ft = { g: (ft && ft.g.length) ? ft.g : [], b: ft ? ft.b : 0, k: ft ? ft.k : '', y: (ft && ft.y) || 0 };
      }
      if (meta) mergeAlbum(ft, meta);
      st[key(it.id)] = { ...ft, v: 2, at: Date.now(), ...(artistOf.get(String(it.id)) ? { ar: artistOf.get(String(it.id)) } : {}) }; read++;
    }
    for (const id of wanted) if (!st[key(id)]) st[key(id)] = { g: [], b: 0, k: '', y: 0, v: 2, at: Date.now() }; // introuvable : pas avant 7 jours
  }
  if (read) save();
  if (read || diag.errors.length) {
    const first = diag.errors[0] ? ` Erreur Plex : ${diag.errors[0]}${diag.errors.length > 1 ? ` (et ${diag.errors.length - 1} autres)` : ''}.` : '';
    const sample = diag.noFile && helpers.sampleMiss ? ` Exemple de fichier introuvable : ${helpers.sampleMiss()}.` : '';
    log(`${i18n.t('log.analysis_x_tracks_read_file_found', read, diag.local, diag.tagged, diag.noFile, diag.plexGenres, first, sample)}`);
  }
  const out = new Map();
  for (const t of tracks) {
    const f = st[key(t.id)] || {};
    out.set(t.id, prep({ g: gOf({ g: f.g, ar: f.ar || t.artist }), m: f.m || [], b: f.b || 0, c: camelot(f.k), y: f.y || 0, a: fold(t.artist) }));
  }
  return out;
}

/** Ajoute l'ensemble des genres (calcul de distance plus rapide). */
function prep(x) { x.gs = new Set(x.g); return x; }
const EMPTY = prep({ g: [], m: [], b: 0, c: null, y: 0, a: '' });

/** Distance 0..1 entre deux morceaux (caractéristiques de featuresOf). Inconnu des deux côtés : neutre. */
function distance(x, z) {
  let sum = 0; let w = 0;
  const part = (weight, d) => { sum += weight * d; w += weight; };
  if (x.g.length && z.g.length) {
    const a = x.gs || new Set(x.g); let inter = 0; for (const g of z.g) if (a.has(g)) inter++;
    part(0.4, 1 - inter / (a.size + z.g.length - inter));
  }
  if (x.b && z.b) {
    const d = Math.min(Math.abs(x.b - z.b), Math.abs(x.b - 2 * z.b), Math.abs(2 * x.b - z.b));
    part(0.25, Math.min(1, d / 16));
  }
  if (x.y && z.y) part(0.15, Math.min(1, Math.abs(x.y - z.y) / 15));
  if (x.c && z.c) {
    const step = Math.min(Math.abs(x.c.n - z.c.n), 12 - Math.abs(x.c.n - z.c.n));
    part(0.1, Math.min(1, step / 6 + (x.c.m === z.c.m ? 0 : 0.25)));
  }
  if (x.a && z.a) part(0.1, x.a === z.a ? 0 : 1);
  if (x.m && x.m.length && z.m && z.m.length) { // ambiance (Plex) : même humeur ou pas
    let inter = 0; for (const m of z.m) if (x.m.includes(m)) inter++;
    const e1 = moodLevel(x.m); const e2 = moodLevel(z.m);
    part(0.15, e1 && e2 && e1 !== e2 ? 1 : 1 - inter / (x.m.length + z.m.length - inter));
  }
  return w ? sum / w : 0.5;
}

const rnd = (n) => Math.floor(Math.random() * n);
function shuffleArr(a) { const x = a.slice(); for (let i = x.length - 1; i > 0; i--) { const j = rnd(i + 1); [x[i], x[j]] = [x[j], x[i]]; } return x; }

const GROUP_MAX = 0.32; // au-delà, deux morceaux ne sont plus « proches » : le groupe s'arrête là

/**
 * Un ordre « par petits groupes ». Dans un groupe : chaque morceau est l'un des 2 plus proches du précédent, et le
 * groupe s'arrête plus tôt que prévu si plus rien n'est assez proche (distance > GROUP_MAX). Entre deux groupes : un
 * morceau d'un style voisin (ni le même style, ni un grand écart), d'un autre artiste : une transition douce.
 */
function oneOrder(ids, feats, first) {
  const f = (id) => feats.get(id) || EMPTY;
  const left = shuffleArr(ids);
  const take = (id) => { const i = left.indexOf(id); if (i >= 0) { left[i] = left[left.length - 1]; left.pop(); } };
  const out = [];
  let cur = first && feats.has(first) ? first : null;
  const nearest = (from, n, extra) => { // n plus proches (un seul passage, sans tout trier), d'un AUTRE artiste si possible
    const fc = f(from); const best = [];
    const others = fc.a ? left.some((id) => f(id).a !== fc.a) : true;
    for (const id of left) {
      const fi = f(id);
      if (others && fc.a && fi.a === fc.a) continue; // même artiste que le précédent : exclu tant qu'il y a d'autres artistes
      const d = distance(fc, fi) + (extra ? extra(id) : 0);
      if (best.length < n || d < best[best.length - 1].d) { best.push({ id, d }); best.sort((p, q) => p.d - q.d); if (best.length > n) best.pop(); }
    }
    return best;
  };
  let opening = Boolean(cur); // le titre en cours ouvre le premier groupe : on le prolonge, sans transition
  while (left.length) {
    let seed;
    if (opening) seed = null;
    else if (!cur) seed = left[rnd(left.length)];
    else {
      // Transition : un style voisin (distance entre 0,25 et 0,5 : deep house → tech house, rap → trap), pas le même
      // style (les groupes se fondraient en un long bloc) ni un grand écart. Sinon, le plus proche au-delà de 0,25.
      const fc = f(cur); const band = []; const above = [];
      for (const id of left) {
        const fi = f(id); if (fi.a && fi.a === fc.a) continue;
        const d = distance(fc, fi);
        if (d >= 0.25 && d <= 0.5) band.push(id); else if (d > 0.5) above.push({ id, d });
      }
      const sameGenre = (id) => { const g = f(id).g; return fc.g.length > 0 && g.length === fc.g.length && g.every((x) => (fc.gs || new Set(fc.g)).has(x)); };
      const otherGenre = band.filter((id) => !sameGenre(id)); // de préférence un genre réellement différent
      if (otherGenre.length) seed = otherGenre[rnd(otherGenre.length)];
      else if (band.length) seed = band[rnd(band.length)];
      else if (above.length) { above.sort((p, q) => p.d - q.d); seed = above[rnd(Math.min(3, above.length))].id; }
      else { const nb = nearest(cur, 3); seed = nb.length ? nb[rnd(nb.length)].id : left[rnd(left.length)]; }
    }
    if (seed) { take(seed); out.push(seed); cur = seed; }
    opening = false;
    const size = 3 + rnd(3);
    // Dans un groupe : au moins un genre en commun quand les deux morceaux en ont (même époque et même BPM ne suffisent pas)
    const shareGenre = (x, z) => !x.g.length || !z.g.length || z.g.some((g) => (x.gs || new Set(x.g)).has(g));
    for (let n = 1; n < size && left.length; n++) {
      const best = nearest(cur, 6);
      const ok = best.filter((x) => x.d <= GROUP_MAX && shareGenre(f(cur), f(x.id))).slice(0, 2);
      if (!ok.length) break; // rien d'assez proche : groupe plus court, plutôt qu'un morceau qui détonne
      const next = ok[rnd(ok.length)].id;
      take(next); out.push(next); cur = next;
    }
  }
  return out;
}

/**
 * Note d'un ordre (plus bas = mieux), comme Spotify qui génère plusieurs ordres et garde le meilleur :
 * enchaînements (distance moyenne entre deux titres qui se suivent), même artiste à moins de 3 titres d'écart, même
 * album à moins de 3 titres (hors suite directe), titres écoutés ces derniers jours placés tôt (fraîcheur).
 */
function score(order, feats, recent, albumOf) {
  const f = (id) => feats.get(id) || EMPTY;
  let s = 0; const n = order.length;
  for (let i = 1; i < n; i++) s += distance(f(order[i - 1]), f(order[i]));
  s /= Math.max(1, n - 1);
  let pen = 0;
  for (let i = 0; i < n; i++) {
    const fa = f(order[i]).a; const al = albumOf(order[i]);
    for (let j = i + 1; j < Math.min(n, i + 3); j++) {
      if (fa && f(order[j]).a === fa) pen += j === i + 1 ? 1 : 0.4;
      if (j > i + 1 && al && albumOf(order[j]) === al) pen += 0.2;
    }
    if (recent && recent.has(order[i])) pen += 2 * (1 - i / n); // écouté récemment : à repousser
  }
  return s + pen / n;
}

/**
 * Ordre final : plusieurs ordres candidats (autant que le permet la taille de la liste : 40 jusqu'à 150 titres, 1 au-delà
 * de 800), notés, le meilleur gardé. recent : ids écoutés ces derniers jours ; albumOf : id → album.
 */
function clusterOrder(idsIn, feats, first, recent = null, albumOf = () => '') {
  const ids = [...new Set(idsIn)].filter((id) => id !== first);
  if (ids.length < 7) return shuffleArr(ids);
  if (ids.length > 1500) { // longue liste : par tranches de 1000 tirées au hasard (le calcul grandit avec le carré du nombre)
    const mixed = shuffleArr(ids); const out = [];
    for (let i = 0; i < mixed.length; i += 1000) out.push(...clusterOrder(mixed.slice(i, i + 1000), feats, out.length ? out[out.length - 1] : first, recent, albumOf));
    return out;
  }
  const tries = ids.length <= 150 ? 40 : ids.length <= 400 ? 12 : ids.length <= 800 ? 4 : 1;
  let best = null; let bestScore = Infinity;
  for (let k = 0; k < tries; k++) {
    const o = spreadArtists(oneOrder(ids, feats, first), feats, first);
    const sc = tries > 1 ? score(first ? [first, ...o] : o, feats, recent, albumOf) : 0;
    if (sc < bestScore) { best = o; bestScore = sc; }
  }
  return best;
}

/**
 * Dernière passe, comme Spotify (répartition des artistes) : un même artiste n'apparaît pas deux fois à moins de
 * 3 titres d'écart. Un titre trop proche de son précédent du même artiste est échangé avec le premier titre plus loin
 * qui ne crée pas le même problème. Si l'artiste occupe presque toute la liste, on fait au mieux.
 */
function spreadArtists(order, feats, first) {
  const a = (id) => (feats.get(id) || EMPTY).a;
  const out = order.slice(); const GAP = 3;
  const clash = (arr, i) => { const x = a(arr[i]); if (!x) return false; for (let k = 1; k < GAP; k++) { const j = i - k; const prev = j >= 0 ? arr[j] : (j === -1 ? first : null); if (prev && a(prev) === x) return true; } return false; };
  for (let i = 0; i < out.length; i++) {
    if (!clash(out, i)) continue;
    for (let j = i + 1; j < out.length; j++) {
      const tmp = out.slice(); [tmp[i], tmp[j]] = [tmp[j], tmp[i]];
      if (!clash(tmp, i) && !clash(tmp, j) && (j + 1 >= tmp.length || !clash(tmp, j + 1)) && (j + 2 >= tmp.length || !clash(tmp, j + 2))) { out[i] = tmp[i]; out[j] = tmp[j]; break; }
    }
  }
  return out;
}

/**
 * Mixes de l'accueil, à partir de ce que l'analyse a lu : par style (les genres les plus présents dans les tags) et par
 * énergie (tranches de BPM). Renvoie les ids de chaque mix ; seulement ceux d'au moins 20 titres.
 */
const STYLE_SKIP = new Set(['deep', 'tech', 'progressive', 'new', 'old', 'classic', 'classics', 'contemporary', 'modern', 'vocal', 'nu', 'uk', 'us', 'hip', 'hop', 'and', 'music', 'misc', 'other', 'various', 'general', 'unknown', 'genre', 'soundtrack', 'score', 'original', 'mix', 'remix', 'edit', 'version', 'live', 'radio']);
const STYLE_LABEL = { 'r&b': 'R&B', dnb: 'Drum & Bass', edm: 'EDM', ebm: 'EBM', idm: 'IDM', mpb: 'MPB', rap: 'Rap', 'trip': 'Trip-Hop' };
const ENERGY = [
  // title / sub : clés de traduction (texte choisi à l'affichage, dans la langue de l'installation)
  { id: 'calm', title: 'server.calm', sub: 'server.under_95_bpm', min: 0, max: 95 },
  { id: 'chill', title: 'server.quiet', sub: 'server.95_to_115_bpm', min: 95, max: 115 },
  { id: 'groove', title: 'server.upbeat', sub: 'server.115_to_128_bpm', min: 115, max: 128 },
  { id: 'energy', title: 'server.full_blast', sub: 'server.over_128_bpm', min: 128, max: 400 }
];
/** Énergie d'après les genres : 'high' (rap, techno, metal…), 'low' (ambient, jazz, folk…), ou '' (neutre ou inconnu). */
const GENRE_HIGH = new Set(['rap', 'trap', 'drill', 'grime', 'crunk', 'hardcore', 'hardstyle', 'gabber', 'techno', 'metal', 'metalcore', 'deathcore', 'punk', 'dnb', 'jungle', 'dubstep', 'industrial', 'ebm', 'thrash', 'hard', 'rave', 'breakcore', 'grindcore', 'screamo', 'phonk']);
const GENRE_LOW = new Set(['ambient', 'chill', 'chillout', 'downtempo', 'lounge', 'jazz', 'folk', 'acoustic', 'classical', 'piano', 'bossa', 'ballad', 'ballads', 'singer', 'songwriter', 'lofi', 'lo', 'easy', 'listening', 'meditation', 'relaxation', 'sleep', 'neoclassical', 'orchestral', 'choral', 'trip', 'soft', 'smooth', 'slowcore', 'dream']);
function energyOfGenres(g) {
  let hi = 0; let lo = 0;
  for (const w of g) { if (GENRE_HIGH.has(w)) hi++; if (GENRE_LOW.has(w)) lo++; }
  return hi > lo ? 'high' : lo > hi ? 'low' : '';
}
// Ambiances Plex : énergiques / posées
const MOOD_HIGH = new Set(['aggressive', 'angry', 'energetic', 'rowdy', 'fiery', 'intense', 'boisterous', 'raucous', 'volatile', 'hostile', 'brash', 'rebellious', 'confrontational', 'menacing', 'manic', 'explosive', 'visceral', 'thrilling', 'exuberant', 'rousing', 'driving', 'harsh', 'party time', 'celebratory', 'wild']);
const MOOD_LOW = new Set(['mellow', 'calm', 'peaceful', 'relaxed', 'soothing', 'gentle', 'laid back', 'dreamy', 'tender', 'warm', 'reflective', 'wistful', 'melancholy', 'sentimental', 'romantic', 'soft', 'intimate', 'atmospheric', 'serene', 'tranquil', 'quiet', 'meditative', 'ethereal', 'delicate', 'yearning', 'bittersweet', 'elegant', 'sweet', 'lazy', 'hypnotic', 'sad', 'calm peaceful']);
function moodLevel(m) {
  let hi = 0; let lo = 0;
  for (const w of m || []) { if (MOOD_HIGH.has(w)) hi++; if (MOOD_LOW.has(w)) lo++; }
  return hi > lo ? 'high' : lo > hi ? 'low' : '';
}
/** Énergie d'un morceau : son ambiance (Plex) d'abord, sinon ses genres. */
function energyOf(v) { return moodLevel(v.m) || energyOfGenres(gOf(v)); }
function mixGroups(server, max = 10) { // max : nombre de mix par style (accueil 10, « Tout afficher » 40)
  const st = load(); const pre = `${server}:`;
  const byWord = new Map(); const energy = new Map(ENERGY.map((e) => [e.id, []])); let total = 0;
  for (const [k, v] of Object.entries(st)) {
    if (!k.startsWith(pre)) continue;
    const id = k.slice(pre.length); total++;
    for (const w of new Set(gOf(v))) {
      if (STYLE_SKIP.has(w) || (w.length < 3 && !STYLE_LABEL[w]) || /^\d+$/.test(w)) continue;
      if (!byWord.has(w)) byWord.set(w, []); byWord.get(w).push(id);
    }
    if (v.b) {
      const e = ENERGY.find((x) => v.b >= x.min && v.b < x.max);
      // Le BPM ne suffit pas (un rap énervé tourne souvent à 85-95 BPM) : le genre écarte ce qui jure avec la tranche
      // : genre énergique sous 115 BPM (rap, trap en demi-tempo) → « Entraînant » ; genre posé au-dessus de 115 → « Tranquille »
      const lvl = energyOf(v);
      let to = e && e.id;
      if (lvl === 'high' && (to === 'calm' || to === 'chill')) to = 'groove';
      else if (lvl === 'low' && (to === 'groove' || to === 'energy')) to = 'chill';
      if (to) energy.get(to).push(id);
    }
  }
  const label = (w) => STYLE_LABEL[w] || w.charAt(0).toUpperCase() + w.slice(1);
  const styles = [...byWord.entries()]
    .filter(([, ids]) => ids.length >= 20 && ids.length <= total * 0.45) // ni trop rare, ni trop large (« electronic »)
    .sort((a, b) => b[1].length - a[1].length)
    .reduce((kept, [w, ids]) => { // presque les mêmes titres qu'un mix déjà retenu (« Soul » / « R&B ») : écarté
      const set = new Set(ids);
      if (kept.length < max && !kept.some((k) => { let n = 0; for (const id of k.ids) if (set.has(id)) n++; return n >= 0.8 * Math.min(k.ids.length, ids.length); })) kept.push({ w, ids });
      return kept;
    }, [])
    .map(({ w, ids }) => ({ id: `style:${w}`, title: i18n.t('server.mix_x', label(w)), sub: i18n.n('common.count_titles', ids.length), ids }));
  const energies = ENERGY.map((e) => ({ id: `energy:${e.id}`, title: i18n.t(e.title), sub: i18n.t(e.sub), ids: energy.get(e.id) })).filter((e) => e.ids.length >= 20);
  return { styles, energies };
}
/** Caractéristiques déjà lues de ces titres (sans rien lire de nouveau). */
function knownFeatures(server, ids) {
  const st = load(); const out = new Map();
  for (const id of ids) { const f = st[`${server}:${id}`]; if (f) out.set(id, prep({ g: gOf(f), m: f.m || [], b: f.b || 0, c: camelot(f.k), y: f.y || 0, a: '' })); }
  return out;
}

/** État de l'analyse pour un serveur (page statistiques) : titres lus, titres avec des infos, albums parcourus. */
function summary(server) {
  const st = load(); let tracks = 0; let withInfo = 0; let albums = 0;
  const pre = `${server}:`; const apre = `@album3:${server}:`;
  for (const [k, v] of Object.entries(st)) {
    if (k.startsWith(apre)) albums++;
    else if (k.startsWith(pre)) { tracks++; if ((v.g && v.g.length) || v.b || v.y || (v.m && v.m.length)) withInfo++; }
  }
  return { tracks, withInfo, albums };
}

/** Albums déjà analysés (lecture de fond) : on ne les relit pas avant 30 jours. */
const albumKey = (server, id) => `@album3:${server}:${id}`; // v3 : genres, styles et ambiances de l'album ajoutés // v2 : noms d'artistes notés (playlist sur mesure)
function albumDone(server, id) { const v = load()[albumKey(server, id)]; return Boolean(v && Date.now() - v < 30 * 24 * 3600 * 1000); }
function markAlbum(server, id) { load()[albumKey(server, id)] = Date.now(); save(); }

/** Les `count` meilleurs candidats pour suivre `seed` (lecture automatique), dans un ordre qui s'enchaîne bien. */
function bestFollowers(seed, candidates, feats, count) {
  const f = (id) => feats.get(id) || EMPTY;
  // Les plus proches du morceau de départ, avec un peu de hasard (pas toujours les mêmes suggestions)
  const ranked = candidates.map((id) => ({ id, d: distance(f(seed), f(id)) + Math.random() * 0.08 })).sort((p, q) => p.d - q.d);
  const keep = ranked.slice(0, Math.max(count, Math.ceil(count * 1.5))).map((x) => x.id);
  // Puis enchaînés de proche en proche à partir du morceau de départ
  const out = []; const left = new Set(keep); let cur = seed;
  while (left.size && out.length < count) {
    const s = [...left].map((id) => ({ id, d: distance(f(cur), f(id)) })).sort((p, q) => p.d - q.d);
    const other = s.filter((x) => f(x.id).a !== f(cur).a);
    const next = (other.length && other[0].d <= s[0].d + 0.15 ? other : s)[0].id;
    left.delete(next); out.push(next); cur = next;
  }
  return out;
}

// --- Lecture automatique variée ---------------------------------------------------------------------------------------
/** Artiste principal, pour ne pas répéter quelqu'un sous un autre libellé (« Médine feat. Soolking », « Médine x Booba »). */
const mainArtist = (name) => {
  const x = fold(name); if (/^(various( artists)?|va|artistes? divers|multi-interpretes)$/.test(x)) return '';
  return x.split(/\s*[([]?\b(?:feat|ft|featuring)\b|\s+(?:x|vs\.?|with|avec|et|and|&|\/)\s+|\s*[,;]\s+/)[0].trim() || x;
};
const shareGenre = (x, z) => !x.g.length || !z.g.length || z.g.some((g) => (x.gs || new Set(x.g)).has(g));
const noArtist = (f) => prep({ ...f, a: '' }); // l'artiste ne doit pas rapprocher deux titres ici : on cherche à en changer
/**
 * Titres de toute la bibliothèque analysée proches de `seed` (genres, BPM, année, tonalité, ambiance), du plus proche au
 * moins proche avec un peu de hasard ; `perArtist` titres au plus par artiste. Sans genre ni BPM connu pour `seed` : rien.
 */
function nearInLibrary(server, seed, { exclude = new Set(), avoid = new Set(), count = 60, perArtist = 2 } = {}) {
  const list = entries(server); const e = (list.find(([id]) => id === String(seed)) || [])[1];
  if (!e || !(e.g.length || e.b)) return [];
  const of = (v) => ({ g: v.g, m: v.m || [], b: v.b || 0, c: camelot(v.k), y: v.y || 0, a: '' });
  const from = prep(of(e)); const own = mainArtist(e.ar); const ranked = [];
  for (const [id, v] of list) {
    if (id === String(seed) || exclude.has(id) || (own && mainArtist(v.ar) === own)) continue; // même artiste : fourni à part
    if (!v.g.length && !v.b) continue;
    const f = of(v); if (!shareGenre(from, f)) continue;
    ranked.push({ id, ar: mainArtist(v.ar), d: distance(from, f) + Math.random() * 0.12 + (avoid.has(id) ? 0.15 : 0) });
  }
  ranked.sort((p, q) => p.d - q.d);
  const n = new Map(); const out = [];
  for (const x of ranked) {
    if (out.length >= count) break;
    if (x.ar && (n.get(x.ar) || 0) >= perArtist) continue;
    n.set(x.ar, (n.get(x.ar) || 0) + 1); out.push(x.id);
  }
  return out;
}
/**
 * Suite variée après `seed` : des titres proches, mais pas plus de 2 du même artiste ni 1 du même album par dizaine, et
 * jamais le même artiste à moins de 3 titres d'écart (`before` : artistes des derniers titres de la file, `seed` compris).
 * Ces limites s'assouplissent un peu avant de partir vers un tout autre style, et tombent s'il n'y a rien d'autre.
 * `candidates` : [{ id, artist, albumId, bonus }] (bonus : retiré de la distance ; négatif : titre à éviter).
 */
function variedFollowers(seed, candidates, feats, count, before = []) {
  const F = new Map(); const f = (id) => { if (!F.has(id)) F.set(id, noArtist(feats.get(id) || EMPTY)); return F.get(id); };
  const from = f(seed); const tens = Math.max(1, count / 10);
  const left = candidates.map((c) => ({ ...c, ar: c.artist || `?${c.id}`, d: distance(from, f(c.id)) - (c.bonus || 0) + Math.random() * 0.06, near: shareGenre(from, f(c.id)) && distance(from, f(c.id)) <= 0.6 }));
  const nArt = new Map(); const nAlb = new Map(); const out = []; const trail = before.slice(); let cur = seed;
  const PASSES = [ // [titres par artiste, par album (pour 10), écart entre deux titres du même artiste, seulement les titres proches]
    [2, 1, 3, true], [3, 2, 2, true], [2, 1, 3, false], [3, 2, 1, false], [Infinity, Infinity, 1, false]];
  while (left.length && out.length < count) {
    let best = -1;
    for (const [perArt, perAlb, gap, near] of PASSES) {
      let bestD = Infinity; const last = gap > 1 ? new Set(trail.slice(1 - gap)) : new Set();
      left.forEach((c, i) => {
        if ((near && !c.near) || last.has(c.ar) || (nArt.get(c.ar) || 0) >= perArt * tens || (c.albumId && (nAlb.get(c.albumId) || 0) >= perAlb * tens)) return;
        const d = c.d + 0.5 * distance(f(cur), f(c.id)) + (trail.includes(c.ar) ? 0.12 : 0);
        if (d < bestD) { bestD = d; best = i; }
      });
      if (best >= 0) break;
    }
    const [c] = left.splice(best, 1);
    out.push(c.id); cur = c.id; trail.push(c.ar);
    nArt.set(c.ar, (nArt.get(c.ar) || 0) + 1); if (c.albumId) nAlb.set(c.albumId, (nAlb.get(c.albumId) || 0) + 1);
  }
  return out;
}

/** Toutes les entrées d'un serveur : [id, { g, b, y, k, ar }] (playlist sur mesure). */
// Liste [id, infos] des titres analysés d'un serveur : reconstruite seulement après un changement (avant : à chaque
// appel, soit toute la bibliothèque relue et ses genres recalculés à chaque affichage de l'accueil, par mix)
const entriesCache = new Map(); // serveur → { version, list }
function entries(server) {
  const c = entriesCache.get(server);
  if (c && c.version === version) return c.list;
  const pre = `${server}:`;
  const list = Object.entries(load()).filter(([k]) => k.startsWith(pre)).map(([k, v]) => [k.slice(pre.length), v.g && v.g.length ? v : { ...v, g: gOf(v) }]);
  entriesCache.set(server, { version, list });
  return list;
}
/**
 * Titres qui n'existent plus sur le serveur (fichier déplacé : nouveau numéro ; ou supprimé) : retirés de l'analyse.
 * keep : numéros actuels du serveur. Ce qu'on retire se relit vite (tags du fichier) sous le nouveau numéro. Garde-fou :
 * si le serveur renvoie bien moins de titres que l'analyse n'en connaît (serveur indisponible, bibliothèque en cours de
 * scan), rien n'est retiré.
 */
function prune(server, keep) {
  const st = load(); const pre = `${server}:`;
  const known = Object.keys(st).filter((k) => k.startsWith(pre));
  const gone = known.filter((k) => !keep.has(k.slice(pre.length)));
  if (!known.length || !gone.length) return { known: known.length, removed: 0 };
  if (keep.size < 100 || keep.size < (known.length - gone.length) * 0.5 || gone.length > known.length * 0.6) return { known: known.length, removed: 0, skipped: true, gone: gone.length, serverTracks: keep.size };
  for (const k of gone) delete st[k];
  save(); // enregistré 5 s plus tard, comme le reste de l'analyse
  return { known: known.length, removed: gone.length };
}

/** Morceau modifié dans le lecteur : artiste, et si demandé genres et année, repris de son fichier. Morceau jamais analysé : rien. */
function edited(server, id, { artist, file } = {}) {
  const e = load()[`${server}:${id}`]; if (!e) return;
  if (artist) e.ar = String(artist);
  const tags = file && readTags(file);
  if (tags) { if (tags.g.length) e.g = tags.g; if (tags.y) e.y = tags.y; }
  save();
}

/** Version des données (change à chaque analyse) : sert de clé aux résultats gardés en mémoire. */
const dataVersion = () => version;

module.exports = { edited, prune, dataVersion, entries, energyOfGenres, energyOf, moodLevel, enrichAlbum, moodWords, gOf, mixGroups, knownFeatures, summary, featuresOf, distance, clusterOrder, score, albumDone, markAlbum, bestFollowers, mainArtist, nearInLibrary, variedFollowers, camelot, genreWords, _shuffle: shuffleArr };
