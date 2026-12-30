/**
 * Page « Téléchargements » du lecteur (/player/downloads) : tout ce qui a été demandé dans MusicAmp, au même endroit.
 *
 * L'information existe déjà, à quatre endroits qui ne se connaissent pas ; ce module les réunit sans rien leur changer :
 *   - transferts en cours (downloader) ;
 *   - demandes du lecteur et des applications externes pas encore lancées (extApi) ;
 *   - lignes d'import par lot pas encore lancées (batchImport) : aussi « Compléter l'album » du lecteur ;
 *   - « Échecs » (failedStore) et historique (downloadHistory).
 * Un même morceau n'apparaît qu'une fois : transfert, puis demande, puis ligne de lot, puis échec.
 *
 *   list({ days })  → { active, failed, done, counts, days }   en cours : toujours ; le reste : les `days` derniers jours
 *   summary()       → { active, progress }                      compteur du menu
 *   states(items, profil)       → où en est chacun (« Recommandés pour toi ») : demandé, trouvé, dans la bibliothèque
 *   cancel / retry / remove / wait / open(id)                   id = « g: » transfert, « r: » demande, « b: » lot, « f: » échec, « h: » historique
 *
 * « Depuis le lecteur » : voir askedHere() ; à la fin d'un téléchargement, l'origine est notée dans l'historique (`player`).
 */
const fs = require('fs');
const path = require('path');
const i18n = require('./i18n');
const settings = require('./settingsStore');
const { HttpError, getCachedCoverUrl } = require('./helpers');
const { mainArtist } = require('./trackFeatures');

const FILE = process.env.PLAYER_DOWNLOADS_FILE || path.join(path.dirname(settings.SETTINGS_FILE), 'player-downloads.json');
const DAY = 24 * 3600 * 1000; const KEEP_MS = 30 * DAY; const KEEP_MAX = 2000;
const MAX_ROWS = 300;      // lignes renvoyées par rubrique (les compteurs, eux, comptent tout)
const QUALITY_IDS = { greater: 'flac', exact: '320', lower: 'mp3' };

const lazy = { get ext() { return require('./extApi'); }, get batch() { return require('./batchImport'); }, get failures() { return require('./failedStore'); }, get history() { return require('./downloadHistory'); }, get downloader() { return require('./downloader'); }, get library() { return require('./playerLibrary'); } };

// --- Demandé depuis le lecteur ---------------------------------------------------------------------------------------
const fold = (x) => String(x || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/\s*[([](?:feat|ft|featuring|with|avec)\b[^)\]]*[)\]]/g, '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim() || String(x || '').trim().toLowerCase(); // « ??? » : gardé tel quel
/** Même morceau ou album, malgré « feat. », accents et ponctuation (les tags rangés diffèrent souvent de la demande). */
const keyOf = (kind, artist, name) => `${kind === 'album' ? 'album' : 'track'}|${fold(mainArtist(artist))}|${fold(name)}`;

let asked = null; // clé → [première demande, dernière demande]
function load() {
  if (asked) return asked;
  asked = new Map();
  try { for (const [k, first, last] of JSON.parse(fs.readFileSync(FILE, 'utf8'))) asked.set(k, [first, last || first]); } catch (e) { /* premier usage */ }
  return asked;
}
function note(kind, artist, name) {
  if (!name) return;
  const m = load(); const k = keyOf(kind, artist, name); const now = Date.now(); const old = m.get(k);
  m.delete(k); m.set(k, [old ? old[0] : now, now]); // redemandé : ce qui est déjà arrivé depuis la première demande reste « depuis le lecteur »
  for (const [x, [, last]] of m) if (now - last > KEEP_MS || m.size > KEEP_MAX) m.delete(x); else break; // les plus anciens en tête
  try { fs.mkdirSync(path.dirname(FILE), { recursive: true }); fs.writeFileSync(`${FILE}.tmp`, JSON.stringify([...m].map(([x, t]) => [x, ...t]))); fs.renameSync(`${FILE}.tmp`, FILE); } catch (e) { /* seul le filtre « Depuis le lecteur » y perd */ }
}
const isPlayer = (r) => r.keyId === lazy.ext.PLAYER_KEY.id;
/** Ligne de lot venue du lecteur ; « Compléter l'album » du lecteur est seul à joindre la place dans l'album (lignes d'avant `from`). */
const batchIsPlayer = (b) => b.from === 'player' || b.slot;
/**
 * Tout ce qui a été demandé d'ici : clé → heure de la première demande. Le lecteur télécharge par quatre chemins : « Trouver en
 * ligne » et les pages du catalogue (demandes, gardées 30 jours par extApi, y compris celles d'avant cette page), « Ce n'est pas
 * le bon morceau » (demande aussi), une relance d'« Échecs » (note), les titres d'un artiste et « Compléter l'album » (lot).
 */
function askedHere() {
  const m = new Map([...load()].map(([k, [first]]) => [k, first]));
  const add = (k, at) => { if (at && (!m.has(k) || at < m.get(k))) m.set(k, at); };
  for (const r of lazy.ext._internals.requests) if (isPlayer(r)) add(keyOf(r.kind, r.artist, r.title), r.createdAt);
  for (const b of lazy.batch.rows()) if (batchIsPlayer(b)) add(keyOf(b.mode, b.artist, b.name), b.createdAt);
  return m;
}
/** Demandé d'ici, avant la date donnée (un téléchargement plus ancien du même morceau ne compte pas). */
const askedBefore = (m, key, at) => { const t = m.get(key); return Boolean(t && (!at || at >= t - 60000)); };
/**
 * Téléchargement terminé : demandé d'ici ? Noté dans l'historique (`player`), et donc gardé avec lui. `requestKey` suit la
 * demande même si son titre ou son artiste a été corrigé dans « Échecs » entre-temps.
 */
function cameFromPlayer(requestKey, kind, artist, name) {
  try {
    if (requestKey && (lazy.ext._internals.requests.some((r) => isPlayer(r) && r.key === requestKey) || lazy.batch.rows().some((b) => batchIsPlayer(b) && b.downloadKey === requestKey))) return true;
    return askedBefore(askedHere(), keyOf(kind, artist, name), 0);
  } catch (e) { return false; }
}

// --- Lignes ----------------------------------------------------------------------------------------------------------
const coverOf = (c) => { const x = String(c || ''); return !x || x.includes('placeholder') ? '' : /^https?:/i.test(x) ? getCachedCoverUrl(x) : x.startsWith('/') ? x : ''; };
const row = (id, kind, artist, title, more) => ({ id, kind: kind === 'album' ? 'album' : 'track', artist: artist || '', title: title || i18n.t('common.untitled'), key: keyOf(kind, artist, title), ...more });

function transfers() {
  const { activeDownloadsTracker, groupIdOf } = require('./downloads/core');
  const metas = new Map();
  for (const [key, t] of activeDownloadsTracker.entries()) { const g = groupIdOf(key, t); if (!metas.has(g)) metas.set(g, t.meta || {}); }
  return lazy.downloader.getFormattedDownloadsState().filter((g) => !g.archived).map((g) => {
    const m = metas.get(g.id) || {};
    const title = g.mode === 'album' ? (m.album || m.title || g.title) : (m.title || g.metaTitle || g.title);
    return row(`g:${g.id}`, g.mode, m.artist || g.artist, title, {
      state: g.status !== 'downloading' ? 'filing' : g.queued ? 'source' : 'downloading', cover: coverOf(m.cover),
      progress: Math.max(0, Math.min(100, g.progress || 0)), speed: g.speed || 0, bytes: g.bytes || 0, totalBytes: g.totalBytes || 0,
      tracks: g.tracks.length, tracksDone: g.tracks.filter((t) => t.status === 'completed').length,
      place: g.placeInQueue || null, giveUpAt: g.queueDeadline || g.giveUpAt || null, waitForever: Boolean(g.waitForever),
      canCancel: Boolean(g.canCancel), canWait: Boolean(g.canWaitForever && !g.waitForever)
    });
  });
}

function collect({ days = 7 } = {}) {
  const since = Date.now() - days * DAY;
  const active = []; const failed = []; const seen = new Set();
  const push = (list, r) => { if (seen.has(r.key)) return; seen.add(r.key); list.push(r); };
  for (const r of transfers()) push(active, r);
  const { requests, refresh } = lazy.ext._internals;
  const playerId = lazy.ext.PLAYER_KEY.id;
  const here = askedHere(); const isMine = (key, at) => askedBefore(here, key, at);
  const later = []; // demandes et lignes terminées en erreur : après les échecs, qui savent mieux
  for (const r of requests.slice().reverse()) {
    if (r.dismissed) continue;
    const s = ['queued', 'searching', 'downloading', 'waiting'].includes(r.status) ? refresh(r).status : r.status;
    const base = () => row(`r:${r.id}`, r.kind, r.artist, r.title, { cover: coverOf(r.cover), at: r.updatedAt, quality: r.quality, mine: r.keyId === playerId });
    if (s === 'queued') push(active, { ...base(), state: 'queued', canCancel: true });
    else if (s === 'searching') push(active, { ...base(), state: 'searching' });
    else if (s === 'downloading') push(active, { ...base(), state: 'starting' });
    else if (s === 'failed' && r.updatedAt >= since) later.push({ ...base(), state: 'error', message: i18n.tr(r.message || ''), canRetry: true, canRemove: true });
  }
  const lot = lazy.batch.rows();
  for (const b of lot) {
    if (b.dismissed) continue;
    const base = () => row(`b:${b.id}`, b.mode, b.artist, b.name, { at: b.endedAt || b.createdAt, quality: QUALITY_IDS[b.qualityMode], mine: batchIsPlayer(b) });
    if (b.status === 'pending') push(active, { ...base(), state: 'queued', canCancel: true });
    else if (b.status === 'working') push(active, { ...base(), state: 'searching' });
    else if (b.status === 'started') push(active, { ...base(), state: 'starting' });
    else if (b.status === 'error' && (b.endedAt || b.createdAt) >= since) later.push({ ...base(), state: 'error', message: i18n.tr(b.message || ''), canRetry: Boolean(b.name), canRemove: true });
  }
  let older = 0;
  for (const f of lazy.failures.list()) {
    const r = row(`f:${f.id}`, f.mode, f.artist, (f.mode === 'album' ? f.album || f.title : f.title) || f.query, {
      cover: coverOf(f.cover), at: f.lastAttemptAt, quality: QUALITY_IDS[f.qualityMode], message: f.lastMessage || '', attempts: f.attempts, nextAttemptAt: f.exhausted ? null : f.nextAttemptAt || null
    });
    if (f.status === 'retrying' || f.status === 'downloading') { push(active, { ...r, state: f.status === 'retrying' ? 'searching' : 'starting' }); continue; }
    if (f.createdAt < since && !isMine(r.key, f.lastAttemptAt)) { older++; continue; }
    push(failed, { ...r, state: f.exhausted ? 'gaveup' : 'waiting', canRetry: true, canRemove: true });
  }
  for (const r of later) push(failed, r);
  failed.sort((a, b) => (b.at || 0) - (a.at || 0));
  const done = lazy.history.list().filter((h) => Date.parse(h.completedAt) >= since).map((h) => row(`h:${h.id}`, h.mode, h.artist, h.mode === 'album' ? h.album || h.title : h.title, {
    state: 'done', mine: Boolean(h.player), album: h.mode === 'album' ? '' : h.album || '', at: Date.parse(h.completedAt), tracks: h.trackCount || 1, cover: h.libraryFiles && h.libraryFiles.length ? `/api/history/cover?id=${encodeURIComponent(h.id)}${h.mode === 'album' ? '' : '&own=1'}` : '', _h: h
  }));
  for (const r of [...active, ...failed, ...done]) r.mine = Boolean(r.mine) || isMine(r.key, r.state === 'done' ? r.at : 0);
  return { active, failed, done, older, paused: lazy.batch.isPaused() && lot.some((b) => b.status === 'pending') };
}

// --- Terminés : le morceau ou l'album de la bibliothèque ---------------------------------------------------------------
/** Recherches rapides dans l'index : titre → morceaux, titre → albums, nom → artiste (refaites avec l'index). */
const maps = new WeakMap();
function mapsOf(d) {
  if (maps.has(d)) return maps.get(d);
  const by = (l, name) => { const m = new Map(); for (const x of l) { const k = fold(x[name]); if (k) { if (m.has(k)) m.get(k).push(x); else m.set(k, [x]); } } return m; };
  const m = { tracks: by(d.tracks, 'title'), albums: by(d.albums, 'title'), artists: by(d.artists, 'name'), ids: new Set(d.tracks.map((x) => x.id)) };
  maps.set(d, m);
  return m;
}
const sameArtist = (x, artist) => { const a = fold(mainArtist(artist)); return !a || [x.artist, x.albumArtist].some((n) => n && (fold(mainArtist(n)) === a || fold(n) === fold(artist))); };
/** Titres possibles : celui de l'historique, puis celui du nom de fichier (« 01 - Artiste - Titre.flac »), s'il a été corrigé au rangement. */
function titlesOf(h) {
  const stem = path.basename(String((h.libraryFiles || [])[0] || '')).replace(/\.[^.]+$/, '').replace(/^\d+(?:-\d+)?[\s.\-_]+/, '');
  const parts = stem.split(' - ');
  return [...new Set([h.title, ...parts.map((_, i) => parts.slice(i).join(' - ')).reverse()].map(fold).filter(Boolean))];
}
function locate(d, h) {
  const m = mapsOf(d);
  if (h.mode === 'album') {
    const l = (m.albums.get(fold(h.album || h.title)) || []).filter((a) => sameArtist(a, h.artist));
    return l.length ? { album: l[0] } : null;
  }
  const done = Date.parse(h.completedAt) / 1000; const far = (x) => (x.added ? Math.abs(x.added - done) : Infinity);
  for (const t of titlesOf(h)) {
    const l = (m.tracks.get(t) || []).filter((x) => sameArtist(x, h.artist));
    if (l.length) return { track: l.find((x) => h.album && fold(x.album) === fold(h.album)) || l.slice().sort((a, b) => (far(a) === far(b) ? 0 : far(a) - far(b)))[0] };
  }
  return null;
}
/**
 * Retrouvés dans l'index ; index absent (Navidrome) ou en cours de relecture (juste après un ajout) : dernière réponse connue,
 * sinon recherche en arrière-plan sur le serveur multimédia, un morceau à la fois (affichée au passage suivant).
 */
const found = new Map(); // entrée d'historique → { lib, at }
const FOUND_MAX = 1000; const AGAIN = 60000;
const keep = (id, lib) => { found.delete(id); found.set(id, { lib, at: Date.now() }); if (found.size > FOUND_MAX) found.delete(found.keys().next().value); };
let asking = false;
async function askServer(todo) {
  if (asking) return;
  asking = true;
  try { for (const [h, profile] of todo.slice(0, 40)) { const r = await openEntry(h, profile).catch(() => null); keep(h.id, r && r.track ? { track: r.track } : r && r.album ? { album: r.album } : null); } } finally { asking = false; }
}
async function attach(done, others, profile) {
  const profiles = require('./libraryProfiles'); const several = profiles.list().length > 1;
  const here = (profile && profiles.byId(String(profile))) || profiles.current(); const indexes = new Map(); const todo = [];
  const indexFor = async (id) => { if (!indexes.has(id)) indexes.set(id, await lazy.library.downloadsIndex(id)); return indexes.get(id); };
  for (const r of done) {
    const h = r._h; const own = h.profiles || []; const pid = own.length && !own.some((p) => p.id === here.id) ? own[0].id : here.id;
    const d = await indexFor(pid); const old = found.get(h.id);
    const hit = d && locate(d, h); const kept = old && old.lib; // retrouvé par son fichier : gardé tant qu'il est dans la bibliothèque
    if (hit) keep(h.id, hit);
    else if (d && kept && !(kept.track ? mapsOf(d).ids.has(kept.track.id) : d.album.has(kept.album.id))) keep(h.id, null);
    else if (!kept && (!old || Date.now() - old.at > (d ? 10 * AGAIN : AGAIN))) todo.push([h, pid]);
    const { lib } = found.get(h.id) || {}; if (!lib) continue;
    const x = lib.track || lib.album; r[lib.track ? 'track' : 'libAlbum'] = { ...x, ...(several && pid !== here.id ? { profile: pid } : {}) };
  }
  if (todo.length) askServer(todo).catch(() => {});
  // Nom d'artiste cliquable des autres lignes : sa page s'il est dans la bibliothèque, sinon une recherche (côté lecteur)
  const d = others.length || done.some((r) => !r.track) ? await indexFor(here.id) : null;
  if (d) for (const r of [...others, ...done]) { const a = r.artist && (mapsOf(d).artists.get(fold(r.artist)) || [])[0]; if (a) r.artistId = a.id; }
}

async function list({ days, mine, profile } = {}) {
  const n = [7, 30].includes(Number(days)) ? Number(days) : 7;
  const all = collect({ days: n }); const only = (l) => (mine ? l.filter((r) => r.mine) : l);
  const out = { days: n, paused: all.paused, older: all.older, counts: {} };
  for (const k of ['active', 'failed', 'done']) { const l = only(all[k]); out.counts[k] = l.length; out[k] = l.slice(0, MAX_ROWS); }
  await attach(out.done, [...out.active, ...out.failed], profile);
  for (const k of ['active', 'failed', 'done']) out[k] = out[k].map(({ key, _h, ...r }) => r);
  return out;
}
/**
 * Où en est chaque proposition de « Recommandés pour toi » (morceau, single, EP, album), quel que soit l'endroit où elle a été
 * téléchargée (sa carte, sa page, la recherche, le site) :
 *   { state: 'lib', track | album }  dans la bibliothèque          { state: 'active', step, progress }  demandé, pas encore fini
 *   { state: 'done' }                téléchargé, pas encore connu du serveur multimédia (2 h au plus)
 *   { state: 'failed' }              dans « Échecs »                null                                 rien
 * Un morceau est aussi « demandé » quand son album l'est ; un single se télécharge comme un morceau ou comme un album.
 * @param {{kind: string, type?: string, artist: string, title: string, album?: string}[]} items
 */
const lastOwn = new Map(); // proposition → sa dernière place connue dans la bibliothèque : index en cours de relecture (juste après un ajout)
async function states(items, profile) {
  const list = (Array.isArray(items) ? items : []).slice(0, 1000).filter(Boolean);
  const all = collect({ days: 30 }); const by = (rows) => { const m = new Map(); for (const r of rows) if (!m.has(r.key) || (r.at || 0) > (m.get(r.key).at || 0)) m.set(r.key, r); return m; };
  const active = by(all.active); const failed = by(all.failed); const done = by(all.done);
  const keys = list.map((x) => (x.kind === 'album' ? [keyOf('album', x.artist, x.title), ...(x.type === 'single' || !x.type ? [keyOf('track', x.artist, x.title)] : [])]
    : [keyOf('track', x.artist, x.title), ...(x.album ? [keyOf('album', x.artist, x.album)] : [])]));
  const first = (m, ks) => ks.map((k) => m.get(k)).find(Boolean);
  const ended = keys.map((ks) => first(done, ks));
  await attach([...new Set(ended.filter(Boolean))], [], profile);
  const d = await lazy.library.downloadsIndex(profile);
  const own = (x, i, lib) => { const k = `${profile || ''}|${keys[i][0]}`; if (lib) { lastOwn.delete(k); lastOwn.set(k, lib); if (lastOwn.size > 1000) lastOwn.delete(lastOwn.keys().next().value); return lib; } if (d) lastOwn.delete(k); return lastOwn.get(k); };
  const lib = (x, i) => {
    const single = x.kind !== 'album' || x.type === 'single'; const h = ended[i];
    let track = single && ((d && ownTrack(d, x)) || (h && h.track));
    // Type inconnu (« Dernières sorties ») : un titre du même nom, rangé dans un album du même nom, c'est le single
    if (!single && !x.type && d) { const t = ownTrack(d, x); if (t && fold(t.album) === fold(x.title)) track = t; }
    if (track) return { track };
    // Album : un seul de ses morceaux dans la bibliothèque, ce n'est pas l'album
    const album = x.kind === 'album' && ((d && (mapsOf(d).albums.get(fold(x.title)) || []).find((a) => sameArtist(a, x.artist) && (single || (d.byAlbum.get(a.id) || []).length > 1))) || (h && h.libAlbum));
    return album ? { album } : null;
  };
  return list.map((x, i) => {
    const h = ended[i]; const there = own(x, i, lib(x, i)); if (there) return { state: 'lib', ...there };
    const a = first(active, keys[i]); if (a) return { state: 'active', step: a.state, progress: a.state === 'downloading' ? Math.round(a.progress || 0) : 0 };
    if (h && Date.now() - h.at < 2 * 3600 * 1000) return { state: 'done' };
    return first(failed, keys[i]) ? { state: 'failed' } : null;
  });
}
/** Morceau de la bibliothèque : même titre et même artiste ; à défaut, sans la mention de version (« Original Mix », « Radio Edit »…). */
function ownTrack(d, x) {
  const m = mapsOf(d); const hit = (m.tracks.get(fold(x.title)) || []).find((t) => sameArtist(t, x.artist)); if (hit) return hit;
  const { titleMatchKey } = require('./helpers');
  if (!m.loose) { m.loose = new Map(); for (const t of d.tracks) { const k = titleMatchKey(t.title); if (k) { if (m.loose.has(k)) m.loose.get(k).push(t); else m.loose.set(k, [t]); } } }
  return (m.loose.get(titleMatchKey(x.title)) || []).find((t) => sameArtist(t, x.artist)) || null;
}
/** Compteur du menu : léger, demandé toutes les quelques secondes tant qu'il reste quelque chose. */
function summary() {
  const { active } = collect({ days: 1 });
  return { active: active.length };
}

// --- Actions ---------------------------------------------------------------------------------------------------------
const parse = (id) => { const m = /^([grbfh]):(.+)$/.exec(String(id || '')); if (!m) throw gone(); return { type: m[1], id: m[2] }; };
const gone = () => new HttpError(404, i18n.t('player.downloads_gone'));

async function cancel(id) {
  const x = parse(id);
  if (x.type === 'g') return lazy.downloader.cancelDownloadGroup(x.id);
  if (x.type === 'r' ? lazy.ext.cancelQueued(x.id) : x.type === 'b' ? lazy.batch.cancelOne(x.id) : false) return {};
  throw new HttpError(409, i18n.t('player.downloads_too_late'));
}
/** Nouvel essai tout de suite, dans la qualité demandée (sinon la même qu'avant). */
function retry(id, quality, profileId) {
  const x = parse(id); const { PLAYER_KEY, addRequest, relaunchFailure, ApiError } = lazy.ext;
  const key = profileId ? { ...PLAYER_KEY, profileId } : PLAYER_KEY;
  try {
    if (x.type === 'f') { relaunchFailure(key, x.id, quality); return {}; }
    const src = x.type === 'r' ? lazy.ext._internals.requests.find((r) => r.id === x.id) : x.type === 'b' ? lazy.batch.rows().find((b) => b.id === x.id) : null;
    if (!src) throw gone();
    const isReq = x.type === 'r';
    addRequest(key, { kind: isReq ? src.kind : src.mode, artist: src.artist, title: isReq ? src.title : src.name, album: src.album, year: src.year, cover: src.cover, id: src.sourceId, source: src.source, quality: quality || (isReq ? src.quality : QUALITY_IDS[src.qualityMode]) });
    dismiss(x);
    return {};
  } catch (err) { if (err instanceof ApiError) throw new HttpError(err.status, err.message); throw err; }
}
const dismiss = (x) => (x.type === 'r' ? lazy.ext.dismiss(x.id) : x.type === 'b' ? lazy.batch.dismiss(x.id) : false);
/** Retire une ligne « Sans source » : de « Échecs » aussi (plus aucun essai). */
function remove(id) {
  const x = parse(id);
  if (x.type === 'f') { if (!lazy.failures.get(x.id)) throw gone(); lazy.failures.remove(x.id); return {}; }
  if (!dismiss(x)) throw gone();
  return {};
}
function wait(id) { const x = parse(id); if (x.type !== 'g') throw gone(); lazy.downloader.waitForeverGroup(x.id); return {}; }

/** Téléchargement terminé → le morceau (à lire) ou l'album (à ouvrir) dans la bibliothèque. */
async function open(id) {
  const x = parse(id); const h = x.type === 'h' && lazy.history.list().find((e) => e.id === x.id);
  if (!h) throw gone();
  return (await openEntry(h, (h.profiles && h.profiles[0] && h.profiles[0].id) || undefined)) || unknown(h);
}
/** Dans la bibliothèque : d'après le titre, l'artiste et l'album ; sinon d'après le fichier (tags différents de la demande). */
async function openEntry(h, profile) {
  if (h.mode !== 'album') {
    const { track } = await lazy.library.relocate({ title: h.title, artist: h.artist, album: h.album, profile });
    if (track) return { track };
  }
  const file = (h.libraryFiles || [])[0]; const there = Boolean(file && fs.existsSync(file));
  const byFile = there ? await lazy.library.trackOfFile(file, profile).catch(() => null) : null;
  if (byFile && h.mode !== 'album') return { track: byFile };
  if (byFile && byFile.albumId) return { albumId: byFile.albumId, album: { id: byFile.albumId, title: byFile.album, artist: byFile.albumArtist || byFile.artist, artistId: byFile.artistId, art: byFile.albumId }, profile };
  const name = h.mode === 'album' ? h.album || h.title : h.album;
  if (name && (h.mode === 'album' || !there)) {
    const { items } = await lazy.library.albums({ q: name.slice(0, 100), sort: 'name', size: 60, profile, fresh: '1' });
    const artist = fold(mainArtist(h.artist));
    const same = (items || []).filter((a) => fold(a.title) === fold(name));
    const best = same.find((a) => fold(mainArtist(a.artist)) === artist) || (same.length === 1 ? same[0] : null);
    if (best) return { albumId: best.id, album: best, profile };
  }
  return null;
}
/**
 * Inconnu du serveur multimédia. Fichier présent : analyse de la bibliothèque demandée (au plus une par minute) et, pour un morceau,
 * lecture du fichier lui-même (« dl:<ligne> », voir /api/playlists/stream). Toujours inconnu 3 min après : dit avec le chemin.
 */
const scans = new Map(); // profil → heure de la dernière analyse demandée
const firstAsk = new Map(); // ligne de l'historique → heure de la première analyse demandée pour elle
function unknown(h) {
  const file = (h.libraryFiles || [])[0]; const profiles = require('./libraryProfiles');
  if (!file || !fs.existsSync(file)) throw new HttpError(404, file ? i18n.t('player.downloads_file_gone_x', file) : i18n.t('player.downloads_not_in_library_yet'));
  const prof = profiles.ownerOf(file) || profiles.current(); const mediaServer = require('./mediaServer'); const server = mediaServer.labelOf(mediaServer.serverOf(prof));
  const asked = firstAsk.get(h.id); const now = Date.now();
  if (!asked) { firstAsk.set(h.id, now); if (firstAsk.size > 500) firstAsk.delete(firstAsk.keys().next().value); }
  if (now - (scans.get(prof.id) || 0) > 60000) { scans.set(prof.id, now); require('./postProcess').triggerLibraryScan(prof).catch(() => {}); }
  const late = asked && now - asked > 180000;
  require('./logger').log(i18n.t('log.downloads_x_does_not_know_x', server, file));
  const notice = late ? i18n.t('player.downloads_ignored_by_x_x', server, file) : i18n.t('player.downloads_unknown_to_x', server);
  if (h.mode === 'album') throw new HttpError(404, notice);
  return { track: { id: `dl:${h.id}`, title: h.title, artist: h.artist, album: h.album || '', art: `dl:${h.id}` }, notice };
}
/** Fichier d'une ligne de l'historique qui n'est plus à sa place : celui du morceau de même titre, artiste (et album) de la bibliothèque. */
async function locateFile(h, was) {
  const stem = path.basename(was);
  const one = h.mode === 'album' ? { ...h, mode: 'track', title: '', album: h.album || h.title, libraryFiles: [stem] } : { ...h, libraryFiles: [stem] };
  for (const p of (h.profiles || []).length ? h.profiles.map((x) => x.id) : [undefined]) {
    const d = await lazy.library.downloadsIndex(p); let track = d ? (locate(d, one) || {}).track : null;
    for (const title of d ? [] : [h.mode === 'album' ? '' : h.title, ...titlesOf(one)].filter(Boolean)) { track = (await lazy.library.relocate({ title, artist: h.artist, album: one.album, profile: p })).track; if (track) break; }
    const file = track ? await lazy.library.fileOfTrack(track.id, p) : null;
    if (file) return file;
  }
  return null;
}

module.exports = { states, locateFile, cameFromPlayer, note, list, summary, cancel, retry, remove, wait, open, _internals: { keyOf } };
