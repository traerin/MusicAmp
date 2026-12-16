/**
 * Lecteur (/player), page d'un album : les morceaux de l'album qu'on n'a pas.
 *
 * La liste officielle vient de Deezer (même recherche que le reste de l'application : findDeezerAlbumCandidates, puis
 * l'édition dont le nombre de pistes est le plus proche de ce qu'on a, sans être plus courte). Elle est comparée aux
 * morceaux du serveur multimédia : titre identique (sans « feat. », « Remastered »…), puis titre sans parenthèses, puis
 * numéro de piste. Si moins de la moitié des morceaux qu'on a sont reconnus, la liste trouvée est sans doute celle d'un
 * autre album : rien n'est proposé.
 *
 * Les morceaux manquants se téléchargent par l'Import par lot (recherche Soulseek puis téléchargement, un par un), comme
 * l'outil « Albums incomplets » ; leur état (en file, recherche, téléchargement, ajouté, échec) est relu dans sa file.
 *
 * Liste officielle gardée 7 jours (fichier data/album-missing-cache.json), ou 1 jour si l'album n'a pas été trouvé.
 */

const fs = require('fs-extra');
const path = require('path');
const catalog = require('./catalog');
const batchImport = require('./batchImport');

const CACHE_FILE = path.join(path.dirname(process.env.SETTINGS_FILE || path.join(__dirname, '..', 'data', 'settings.json')), 'album-missing-cache.json');
const DAY = 864e5;
let cache = null;
let saveTimer = null;

async function loadCache() {
  if (cache) return cache;
  cache = await fs.readJson(CACHE_FILE).catch(() => ({}));
  return cache;
}
function saveCache() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    const keys = Object.keys(cache);
    if (keys.length > 5000) keys.sort((a, b) => cache[a].at - cache[b].at).slice(0, keys.length - 5000).forEach((k) => delete cache[k]);
    fs.outputJson(CACHE_FILE, cache).catch(() => {});
  }, 2000);
}

// Titres comparés (mêmes règles que l'outil « Albums incomplets », scripts/library-health.js)
const norm = (t) => String(t || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/&/g, ' and ').replace(/['’`]/g, '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const titleKey = (t) => norm(String(t || '').replace(/[([]\s*(feat|ft|featuring)\b[^)\]]*[)\]]/gi, ' ').replace(/\s+(feat|ft|featuring)\.?\s.*$/i, ''));
const SAME_VERSION = /^(original( mix| version)?|album version|(\d{4} )?remaster(ed)?( version)?( \d{4})?)$/i;
const songKey = (t) => titleKey(String(t || '')
  .replace(/\s*[([]([^)\]]*)[)\]]/g, (m, inner) => (SAME_VERSION.test(inner.trim()) ? ' ' : m))
  .replace(/\s+-\s+([^-]+)$/, (m, tail) => (SAME_VERSION.test(tail.trim()) ? '' : m)));
const loose = (t) => titleKey(String(t || '').replace(/\s*[([][^)\]]*[)\]]/g, ' ').replace(/\s+-\s+.*$/, ''));

/** Liste officielle d'un album (Deezer) : { id, url, title, tracks: [{ pos, title, duration }] } ou null. */
async function officialList(artist, title, haveCount) {
  const c = await loadCache();
  const key = `${norm(artist)}|${norm(title)}`;
  const hit = c[key];
  if (hit && Date.now() - hit.at < (hit.ref ? 7 : 1) * DAY && (!hit.ref || hit.ref.tracks.length >= haveCount)) return hit.ref;
  const cands = await catalog._findDeezerAlbumCandidates(artist, title);
  const best = catalog._pickDeezerEdition(cands, haveCount);
  let ref = null;
  if (best) {
    const d = await catalog.fetchAlbumDetails(String(best.id));
    ref = { id: String(best.id), url: `https://www.deezer.com/album/${best.id}`, title: d.title, artist: d.artist, cover: d.cover || '',
      tracks: (d.tracks || []).map((t, i) => ({ pos: i + 1, title: t.title, duration: Number(t.duration) || 0 })) };
  }
  c[key] = { at: Date.now(), ref };
  saveCache();
  return ref;
}

/**
 * Album fusionné : les morceaux qu'on a (dans l'ordre officiel quand on les reconnaît) et ceux qui manquent, grisés.
 * `lib` : les morceaux du serveur (id, title, disc, no…). Renvoie { missing: n, source, tracks } ou { missing: 0, reason }.
 */
async function merge({ artist, title }, lib) {
  if (!artist || !title || /^(various( artists)?|va|artistes divers|compilation)$/i.test(norm(artist))) return { missing: 0, reason: 'compilation' };
  const ref = await officialList(artist, title, lib.length);
  if (!ref || !ref.tracks.length) return { missing: 0, reason: 'introuvable' };
  const used = new Map(); // indice officiel → morceau de la bibliothèque
  const taken = new Set();
  const pass = (test) => ref.tracks.forEach((r, ri) => {
    if (used.has(ri)) return;
    const k = lib.findIndex((t, li) => !taken.has(li) && test(t, r));
    if (k >= 0) { used.set(ri, lib[k]); taken.add(k); }
  });
  pass((t, r) => songKey(t.title) === songKey(r.title));
  pass((t, r) => loose(t.title) === loose(r.title));
  const byTitle = used.size;
  // Numéro de piste, pour un titre écrit autrement (album sur un seul disque seulement)
  if (new Set(lib.map((t) => t.disc || 1)).size === 1) pass((t, r) => Number(t.no) === r.pos);
  if (byTitle < Math.max(1, Math.ceil(lib.length / 2))) return { missing: 0, reason: 'incertain' };
  const tracks = ref.tracks.map((r, ri) => (used.has(ri) ? { ...used.get(ri), pos: r.pos } : { missing: true, title: r.title, pos: r.pos, duration: r.duration }));
  const extra = lib.filter((t, li) => !taken.has(li)); // morceaux en plus (bonus d'une autre édition…) : à la fin
  return { missing: tracks.filter((t) => t.missing).length, source: { id: ref.id, url: ref.url, title: ref.title }, tracks: [...tracks, ...extra] };
}

/**
 * Même morceau, rangé ailleurs dans la bibliothèque ? `cands` : les morceaux de l'artiste (tous albums confondus).
 * Titre identique (sans « feat. », « Remastered »…), ou titre sans parenthèses si la durée est proche (± 6 s) :
 * « Titre (Live) » ne remplace pas « Titre » d'une durée différente.
 */
function findSame(want, cands, skip = new Set()) {
  const ok = (t) => t && t.id && !skip.has(t.id);
  const exact = cands.find((t) => ok(t) && songKey(t.title) === songKey(want.title));
  if (exact) return exact;
  const close = (t) => !want.duration || !t.duration || Math.abs(Number(t.duration) - Number(want.duration)) <= 6;
  return cands.find((t) => ok(t) && loose(t.title) && loose(t.title) === loose(want.title) && close(t)) || null;
}

/** Libellé d'une ligne de l'Import par lot pour un morceau (le même que celui de la file : « Artiste – Titre »). */
const labelOf = (artist, title) => `${String(artist || '').trim()} – ${String(title || '').trim()}`;

/** Un échec (ou une annulation) n'est plus montré sur la page de l'album 5 minutes après : les boutons reviennent. */
const FAIL_SHOWN_MS = 5 * 60 * 1000;
const FAILED = new Set(['failed', 'error', 'cancelled']);
const DONE_SHOWN_MS = 30 * 60 * 1000;

/** État, dans l'Import par lot, des morceaux demandés (la ligne la plus récente pour chacun). */
function statuses(list) {
  const want = new Map((Array.isArray(list) ? list : []).slice(0, 500).map((x) => [labelOf(x.artist, x.title).toLowerCase(), labelOf(x.artist, x.title)]));
  const st = batchImport.state({ limit: 100000 });
  const out = {};
  for (const i of st.items) {
    const k = String(i.label || '').toLowerCase();
    if (!want.has(k)) continue;
    if (FAILED.has(i.status) && (!i.endedAt || Date.now() - i.endedAt > FAIL_SHOWN_MS)) { delete out[want.get(k)]; continue; }
    // « Téléchargé » 30 min après : le morceau aurait dû arriver (s'il manque encore, il a été supprimé ou rangé ailleurs) → boutons
    if (i.status === 'done' && i.endedAt && Date.now() - i.endedAt > DONE_SHOWN_MS) { delete out[want.get(k)]; continue; }
    out[want.get(k)] = { status: i.status, message: i.message || '', endedAt: i.endedAt || null };
  }
  // Titre dans « Échecs » (demandé ici ou ailleurs : site, import par lot…), voir failedStore.findMatching. La file d'import
  // ne le suit plus : c'est l'entrée « Échecs » qui sait. Essai en cours → « Recherche » ; source trouvée →
  // « Téléchargement » ; en attente → « Dans les échecs », avec le prochain essai (un clic la relance, voir le lecteur).
  try {
    const failures = require('./failedStore');
    for (const x of (Array.isArray(list) ? list : []).slice(0, 500)) {
      const label = labelOf(x.artist, x.title);
      const cur = out[label];
      if (cur && !FAILED.has(cur.status) && cur.status !== 'done') continue; // la file d'import suit déjà ce titre
      const found = failures.findMatching({ mode: 'track', artist: x.artist, title: x.title, album: x.album });
      if (!found.length) continue;
      const busy = found.find((e) => e.status === 'retrying' || e.status === 'downloading');
      if (busy) { out[label] = { status: busy.status === 'downloading' ? 'started' : 'working', message: '', endedAt: null }; continue; }
      const e = found[0];
      out[label] = { status: 'infail', message: require('./i18n').tr(e.lastMessage || ''), endedAt: null, nextAttemptAt: failures.nextAttemptAt(e) || null, count: found.length };
    }
  } catch (e) { /* liste des échecs illisible : seulement la file d'import */ }
  return { paused: st.paused, statuses: out };
}

module.exports = { merge, statuses, labelOf, findSame, _songKey: songKey };
