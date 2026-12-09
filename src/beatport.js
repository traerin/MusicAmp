/**
 * Source de recherche « Beatport » (morceaux : musiques électroniques, avec le nom du mix et un extrait audio).
 *
 * Beatport n'ouvre son API que sur demande : on lit la page de résultats du site (beatport.com/search/tracks), qui embarque ses
 * données dans un bloc JSON (« __NEXT_DATA__ »). Conséquences :
 *   - le bloc est parcouru sans dépendre de son arborescence exacte (on y cherche les objets qui ressemblent à des morceaux) ;
 *   - si Beatport change sa page ou bloque la requête, la source renvoie une liste vide (un message explicite dans les logs) ;
 *   - une erreur ou une lenteur de cette source ne bloque jamais les autres (délai maximum + pause d'une minute après un échec) ;
 *   - seule la première page est lue.
 * Si des identifiants Beatport sont configurés (BEATPORT_USERNAME / BEATPORT_PASSWORD, voir beatportAuth.js), l'API v4 est utilisée à
 * la place (la lecture de page reste le repli). Désactivable dans Réglages > Sources de recherche.
 */
const i18n = require('./i18n');
const { getCachedCoverUrl, proxyPreviewUrl } = require('./helpers');
const { createScraper } = require('./scrapeUtils');
const auth = require('./beatportAuth');

const scraper = createScraper('Beatport');
const SEARCH_URL = 'https://www.beatport.com/search/tracks';
const MAX_RESULTS = 15;
const MAX_NODES = 200000; // garde-fou du parcours du JSON

const text = (value) => (typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '');

/** Le bloc JSON de la page (null si absent ou illisible). */
function readNextData(html) {
  const match = String(html || '').match(/<script[^>]*id=["']__NEXT_DATA__["'][^>]*>([\s\S]*?)<\/script>/i);
  if (!match) return null;
  try { return JSON.parse(match[1]); } catch (err) { return null; }
}

/** Objets du JSON qui ressemblent à un morceau Beatport : un nom, une liste d'artistes, et un nom de mix ou un identifiant de morceau. */
function findTrackObjects(root) {
  const found = [];
  const seen = new Set();
  let visited = 0;
  const walk = (node) => {
    if (!node || typeof node !== 'object' || visited++ > MAX_NODES) return;
    if (Array.isArray(node)) { node.forEach(walk); return; }
    const hasName = typeof node.track_name === 'string' || (typeof node.name === 'string' && 'mix_name' in node);
    if (hasName && Array.isArray(node.artists) && node.artists.length > 0) {
      const id = node.track_id ?? node.id;
      if (id !== undefined && !seen.has(String(id))) { seen.add(String(id)); found.push(node); }
      return;
    }
    Object.values(node).forEach(walk);
  };
  walk(root);
  return found;
}

/** Adresse d'image Beatport : les adresses « dynamiques » contiennent {w}x{h} à remplacer par une taille. */
function imageUrl(...candidates) {
  for (const candidate of candidates) {
    const url = text(candidate);
    if (url) return url.replace('{w}x{h}', '500x500').replace('{w}', '500').replace('{h}', '500');
  }
  return null;
}

/** Premier texte non vide parmi des valeurs qui peuvent être un texte, un objet { name } ou une liste de ceux-ci. */
function nameOf(...candidates) {
  for (const candidate of candidates) {
    const list = Array.isArray(candidate) ? candidate : [candidate];
    for (const entry of list) {
      const value = typeof entry === 'string' ? text(entry) : text(entry?.genre_name || entry?.label_name || entry?.key_name || entry?.name);
      if (value) return value;
    }
  }
  return '';
}

/**
 * BPM, tonalité, genres et label d'un morceau Beatport. Les noms des champs varient selon la version de la page : on essaie
 * plusieurs écritures, et chaque information absente reste simplement vide (null).
 */
function electroInfo(node, release) {
  const bpmValue = Number(node.bpm ?? node.tempo);
  const keyObj = node.key && typeof node.key === 'object' ? node.key : {};
  const camelot = keyObj.camelot_number && keyObj.camelot_letter ? `${keyObj.camelot_number}${keyObj.camelot_letter}` : '';
  const keyName = nameOf(node.key_name, keyObj.key_name, keyObj.name, typeof node.key === 'string' ? node.key : '', camelot);
  const genres = [nameOf(node.genre, node.genre_name), nameOf(node.sub_genre, node.subgenre, node.sub_genre_name)].filter(Boolean);
  return {
    bpm: Number.isFinite(bpmValue) && bpmValue > 0 ? Math.round(bpmValue) : null,
    keyName: keyName || null,
    genres: [...new Set(genres)],
    label: nameOf(node.label, node.label_name, release.label, release.label_name) || null
  };
}

/** Un objet « morceau » Beatport -> fiche au format des autres sources (null si inexploitable). */
function toTrack(node) {
  const name = text(node.track_name || node.name);
  const artists = (Array.isArray(node.artists) ? node.artists : []).map((a) => text(a?.artist_name || a?.name)).filter(Boolean);
  if (!name || artists.length === 0) return null;

  // Le nom du mix fait partie de ce que l'on cherche (« Extended Mix », « X Remix ») ; « Original Mix » est le cas par défaut : omis
  const mix = text(node.mix_name);
  const title = mix && !/^original mix$/i.test(mix) ? `${name} (${mix})` : name;

  const id = node.track_id ?? node.id;
  const release = node.release && typeof node.release === 'object' ? node.release : {};
  const cover = imageUrl(
    release.release_image_dynamic_uri, release.image?.dynamic_uri, release.release_image_uri, release.image?.uri,
    node.track_image_dynamic_uri, node.image?.dynamic_uri, node.track_image_uri, node.image?.uri
  );
  const sample = text(node.sample_url);
  const info = electroInfo(node, release);
  const year = (text(node.publish_date || node.new_release_date || release.release_date).match(/^(19|20)\d{2}/) || [])[0] || null;

  return {
    id: `bp_${id}`,
    type: 'track',
    source: 'beatport',
    title,
    artist: artists[0],
    artistId: null, // pas d'identifiant commun avec Deezer / MusicBrainz : la fiche artiste est cherchée par nom
    album: text(release.release_name || release.name) || 'Single / Inconnu',
    year,
    cover: getCachedCoverUrl(cover),
    preview: sample ? proxyPreviewUrl(sample) : null,
    featuring: artists.length > 1 ? artists.slice(1).join(', ') : null,
    ...info, // bpm, tonalité, genres, label (pour le mode de recherche électro)
    sourceUrl: node.slug ? `https://www.beatport.com/track/${node.slug}/${id}` : null
  };
}

/**
 * Page de résultats Beatport -> fiches de morceau.
 * @returns {{items: object[], found: number, hasData: boolean}} `hasData` = false : bloc JSON absent (page changée ou bloquée)
 */
function parseBeatportSearch(html) {
  const data = readNextData(html);
  if (!data) return { items: [], found: 0, hasData: false };
  const nodes = findTrackObjects(data);
  return { items: nodes.map(toTrack).filter(Boolean).slice(0, MAX_RESULTS), found: nodes.length, hasData: true };
}


// =============================================================================
// API Beatport v4 (jeton automatique : voir beatportAuth.js) — utilisée quand des identifiants Beatport sont configurés ;
// sinon, ou en cas d'échec de l'API, on retombe sur la lecture de la page ci-dessus.
// =============================================================================

/** Morceaux de l'API -> fiches (mêmes champs que pour la page : le format d'un morceau est identique). */
const fromApi = (nodes) => (Array.isArray(nodes) ? nodes : []).map(toTrack).filter(Boolean).slice(0, MAX_RESULTS);

async function searchApi(q) {
  const res = await auth.apiGet('/v4/catalog/search/', { q });
  if (res.status !== 200 || !res.data || typeof res.data !== 'object') throw new Error(`API Beatport : HTTP ${res.status}`);
  return fromApi(res.data.tracks);
}

// Tonalités Beatport (« A Minor », « F# Minor », « Gb Minor »…) d'un code Camelot (« 8A ») : les deux écritures (dièse / bémol)
const PITCH_NAMES = [['C'], ['C#', 'Db'], ['D'], ['D#', 'Eb'], ['E'], ['F'], ['F#', 'Gb'], ['G'], ['G#', 'Ab'], ['A'], ['A#', 'Bb'], ['B']];
const CAMELOT_MINOR = [5, 12, 7, 2, 9, 4, 11, 6, 1, 8, 3, 10]; // même table que electro.js (indexée par la note)
const CAMELOT_MAJOR = [8, 3, 10, 5, 12, 7, 2, 9, 4, 11, 6, 1];

function camelotToBeatportKeys(codes) {
  const names = [];
  for (const code of [].concat(codes || [])) {
    const m = /^(\d{1,2})([AB])$/.exec(code);
    if (!m) continue;
    const table = m[2] === 'A' ? CAMELOT_MINOR : CAMELOT_MAJOR;
    const index = table.indexOf(Number(m[1]));
    if (index >= 0) PITCH_NAMES[index].forEach((n) => names.push(`${n} ${m[2] === 'A' ? 'Minor' : 'Major'}`));
  }
  return [...new Set(names)];
}

// Genres et sous-genres Beatport (une seule requête : chaque genre renvoie ses sous-genres), gardés 24 h
let genreList = null; // { at, byName: Map(nom en minuscules -> [{ kind: 'genre' | 'sub', id }]), names: string[] }
async function loadGenres() {
  if (genreList && Date.now() - genreList.at < 24 * 3600 * 1000) return genreList;
  const byName = new Map();
  const names = new Map(); // minuscules -> nom affiché
  const add = (name, kind, id) => {
    const key = String(name).toLowerCase();
    if (!names.has(key)) names.set(key, String(name));
    byName.set(key, [...(byName.get(key) || []), { kind, id }]);
  };
  for (let page = 1; page <= 5; page++) {
    const res = await auth.apiGet('/v4/catalog/genres/', { per_page: 100, page });
    if (res.status !== 200) throw new Error(`genres : HTTP ${res.status}`);
    for (const g of res.data?.results || []) {
      if (g && g.name && Number.isFinite(g.id)) add(g.name, 'genre', g.id);
      for (const sub of (g && Array.isArray(g.sub_genres) ? g.sub_genres : [])) {
        if (sub && typeof sub === 'object' && sub.name && Number.isFinite(sub.id)) add(sub.name, 'sub', sub.id);
      }
    }
    if (!res.data?.next) break;
  }
  if (!byName.size) throw new Error('liste de genres vide');
  genreList = { at: Date.now(), byName, names: [...names.values()].sort((a, b) => a.localeCompare(b, 'fr', { sensitivity: 'base' })) };
  return genreList;
}

/** Noms des genres et sous-genres Beatport (null si l'API n'est pas configurée ou ne répond pas). */
async function beatportGenreNames() {
  if (!auth.isConfigured()) return null;
  try { return (await loadGenres()).names; } catch (err) { scraper.warn(`${i18n.t('log.genre_list_unavailable_x', err.message)}`); return null; }
}

/**
 * Textes saisis -> identifiants de genres / sous-genres Beatport : nom exact s'il existe, sinon tous ceux dont le nom contient le texte
 * (« techno » -> tous les genres Techno). `missing` : au moins un texte ne correspond à rien (on ne filtre alors pas par genre ici).
 */
async function resolveGenres(texts) {
  const { byName } = await loadGenres();
  const out = { genre: new Set(), sub: new Set(), missing: false };
  for (const text of texts) {
    const key = text.toLowerCase();
    let entries = byName.get(key);
    if (!entries) entries = [...byName].filter(([name]) => name.includes(key)).flatMap(([, list]) => list);
    if (!entries.length) { out.missing = true; continue; }
    entries.forEach((e) => out[e.kind].add(e.id));
  }
  return { genre: [...out.genre], sub: [...out.sub], missing: out.missing };
}

/**
 * Recherche électro filtrée par Beatport lui-même (BPM, tonalités, label, genre), via /v4/catalog/tracks/.
 * @param {{q?:string,labels?:string[],genres?:string[],bpmMin?:number|null,bpmMax?:number|null}} c critères (voir electro.js)
 * @param {string[]} keyCodes codes Camelot acceptés (liste vide = pas de filtre)
 */
async function searchBeatportFiltered(c, keyCodes = []) {
  const labels = c.labels || [];
  const genres = c.genres || [];
  const fallbackQuery = [c.q, labels[0], genres[0]].filter(Boolean).join(' ');
  const cacheKey = 'f:' + JSON.stringify([c.q, labels, genres, c.bpmMin, c.bpmMax, keyCodes]).toLowerCase();
  try {
    return await scraper.remember(cacheKey, async () => {
      const base = { per_page: 25, order_by: '-publish_date' };
      if (c.bpmMin || c.bpmMax) base.bpm = `${c.bpmMin || 40}:${c.bpmMax || 250}`;
      const keys = camelotToBeatportKeys(keyCodes);
      if (keys.length) base.key_name = keys.join(',');
      if (labels.length) base.label_name = labels.map((l) => l.replace(/,/g, ' ')).join(','); // « a,b » = a OU b
      // Genres : un genre et un sous-genre ne se combinent pas en « ou » dans une même requête -> une requête pour chacun
      let genreVariants = [{}];
      if (genres.length) {
        try {
          const found = await resolveGenres(genres);
          const variants = [];
          if (found.genre.length) variants.push({ genre_id: found.genre.join(',') });
          if (found.sub.length) variants.push({ sub_genre_id: found.sub.join(',') });
          // Un genre inconnu de Beatport ne doit pas restreindre les autres : on ne filtre pas par genre ici (le tri se fait ensuite)
          if (!found.missing && variants.length) genreVariants = variants;
        } catch (err) { scraper.warn(`${i18n.t('log.unresolved_genres_x_filtered_here_afterwards', err.message)}`); }
      }
      // Le texte libre peut être un titre ou un artiste : deux requêtes (l'API ne propose pas de « ou » entre deux filtres)
      const textVariants = c.q ? [{ name: c.q }, { artist_name: c.q }] : [{}];
      const calls = textVariants.flatMap((t) => genreVariants.map((g) => ({ ...base, ...t, ...g })));
      const settled = await Promise.allSettled(calls.map((params) => auth.apiGet('/v4/catalog/tracks/', params)));
      const ok = settled.filter((r) => r.status === 'fulfilled' && r.value.status === 200);
      if (!ok.length) {
        const why = settled[0].status === 'rejected' ? settled[0].reason.message : `HTTP ${settled[0].value.status}`;
        throw new Error(`API Beatport : ${why}`);
      }
      const seen = new Set();
      const nodes = ok.flatMap((r) => r.value.data?.results || []).filter((n) => (seen.has(n.id) ? false : seen.add(n.id)));
      return nodes.map(toTrack).filter(Boolean).slice(0, MAX_RESULTS * 2);
    });
  } catch (err) {
    scraper.warn(`${i18n.t('log.x_falling_back_to_text_search', err.message)}`);
    return searchBeatport(fallbackQuery);
  }
}

/**
 * @param {string} q       texte de recherche
 * @param {number} offset  seule la première page est disponible (offset > 0 : liste vide)
 * @returns {Promise<object[]>}
 */
async function searchBeatport(q, offset = 0) {
  if (offset > 0) return [];
  const query = text(q);
  if (!query) return [];

  if (auth.isConfigured()) {
    try { return await scraper.remember('api:' + query.toLowerCase(), () => searchApi(query)); }
    catch (err) { scraper.warn(`${i18n.t('log.x_falling_back_to_reading_the', err.message)}`); }
  }

  return scraper.remember(query.toLowerCase(), async () => {
    const html = await scraper.getHtml(SEARCH_URL, { q: query });
    const { items, found, hasData } = parseBeatportSearch(html);
    if (!hasData) scraper.warn(i18n.t('log.the_page_received_doesn_t_contain'));
    else if (found > 0 && items.length === 0) scraper.warn(i18n.t('log.tracks_were_found_but_their_format'));
    return items;
  });
}

// =============================================================================
// Nouveautés des artistes du lecteur (« Nouveautés de tes artistes ») : sorties d'un artiste sur Beatport, par l'API v4
// (seulement avec un compte Beatport configuré), avec la route des morceaux du mode électro.
// =============================================================================
const normName = (x) => text(x).toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/&/g, 'and').replace(/[^a-z0-9]+/g, '');

/**
 * Sorties récentes d'un artiste, par la même route que le mode électro (/v4/catalog/tracks/, déjà éprouvée) : ses 100
 * derniers morceaux, regroupés par sortie. Une seule requête par artiste, BPM, genre et label compris.
 * Seulement les morceaux où l'artiste figure sous ce nom exact (le filtre artist_name de l'API est approximatif).
 * @returns {Promise<{id: string, albums: Array}|null>} albums : { id: 'bp-…', title, cover, release_date, type, label,
 *   genre, bpmMin, bpmMax, bpUrl } ; null si l'API n'est pas configurée
 */
async function artistReleases(name) {
  if (!auth.isConfigured()) return null;
  const res = await auth.apiGet('/v4/catalog/tracks/', { artist_name: name, per_page: 100, order_by: '-publish_date' });
  if (res.status !== 200) throw new Error(`API Beatport : HTTP ${res.status}`);
  const wanted = normName(name);
  const groups = new Map();
  for (const n of res.data?.results || []) {
    const artists = [...(n.artists || []), ...(n.remixers || [])].map((a) => normName(a?.artist_name || a?.name));
    if (!artists.includes(wanted)) continue;
    const rel = n.release && typeof n.release === 'object' ? n.release : {};
    const rid = rel.id ?? rel.release_id;
    const title = text(rel.name || rel.release_name);
    if (!rid || !title) continue;
    const g = groups.get(rid) || { rid, title, rel, tracks: [] };
    g.tracks.push(n); groups.set(rid, g);
  }
  const albums = [...groups.values()].map(({ rid, title, rel, tracks }) => {
    const first = tracks[0];
    const bpms = tracks.map((t) => Math.round(Number(t.bpm))).filter((b) => b >= 40 && b <= 250);
    const date = text(first.new_release_date || first.publish_date || rel.new_release_date || rel.publish_date).slice(0, 10);
    const info = electroInfo(first, rel);
    return {
      id: `bp-${rid}`, title, release_date: date,
      type: tracks.length >= 7 ? 'album' : tracks.length >= 3 ? 'ep' : 'single',
      cover: getCachedCoverUrl(imageUrl(rel.image?.dynamic_uri, rel.release_image_dynamic_uri, rel.image?.uri, rel.release_image_uri)) || '',
      label: info.label || '', genre: info.genres[0] || '', subGenre: info.genres[1] || '',
      ...(bpms.length ? { bpmMin: Math.min(...bpms), bpmMax: Math.max(...bpms) } : {}),
      bpUrl: rel.slug ? `https://www.beatport.com/release/${rel.slug}/${rid}` : ''
    };
  });
  return { id: wanted, albums };
}

/** Une sortie Beatport au format de la page album du catalogue du lecteur (titre, artiste, année, pochette, morceaux). */
async function releaseDetails(id) {
  const rid = String(id).replace(/^bp-/, '');
  if (!/^\d+$/.test(rid)) throw new Error('Sortie Beatport inconnue');
  // Même route que le mode électro (morceaux filtrés par sortie), puis la route propre aux sorties en repli
  let res = await auth.apiGet('/v4/catalog/tracks/', { release_id: rid, per_page: 100 });
  let nodes = res.status === 200 ? (res.data?.results || []).filter((n) => String(n.release?.id ?? n.release?.release_id) === rid) : [];
  if (!nodes.length) {
    res = await auth.apiGet(`/v4/catalog/releases/${rid}/tracks/`, { per_page: 100 });
    if (res.status !== 200) throw new Error(`API Beatport : HTTP ${res.status}`);
    nodes = res.data?.results || [];
  }
  const rel = (nodes[0] && nodes[0].release) || {};
  const tracks = nodes.map((t, i) => {
    const mix = text(t.mix_name); const name = text(t.name || t.track_name);
    const artists = (t.artists || []).map((a) => text(a?.artist_name || a?.name)).filter(Boolean);
    return { index: Number(t.number) || i + 1, title: mix && !/^original mix$/i.test(mix) ? `${name} (${mix})` : name, featuring: artists.slice(1).join(', '), duration: Math.round((Number(t.length_ms) || 0) / 1000), preview: t.sample_url ? proxyPreviewUrl(text(t.sample_url)) : '' };
  }).filter((t) => t.title);
  const first = nodes[0] || {};
  return {
    id: `bp-${rid}`, title: text(rel.name || rel.release_name), artist: (first.artists || []).map((a) => text(a?.artist_name || a?.name)).filter(Boolean)[0] || '',
    year: (text(first.new_release_date || first.publish_date).match(/^\d{4}/) || [''])[0],
    cover: getCachedCoverUrl(imageUrl(rel.image?.dynamic_uri, rel.release_image_dynamic_uri, rel.image?.uri, rel.release_image_uri)) || '',
    label: electroInfo(first, rel).label || '', source: 'Beatport', tracks
  };
}

module.exports = { artistReleases, releaseDetails, searchBeatport, searchBeatportFiltered, beatportGenreNames, camelotToBeatportKeys, apiReady: () => auth.isConfigured(), electroInfo, parseBeatportSearch, findTrackObjects, toTrack };
