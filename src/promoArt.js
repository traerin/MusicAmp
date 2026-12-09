'use strict';
/**
 * Pochettes publicitaires : certains sites de téléchargement mettent leur propre image (« ClapCrate.net »,
 * « www.electronicfresh.com », « Hey DJ »…) à la place de la pochette, en plus de leur adresse dans les tags.
 *
 * Reconnues de deux façons :
 *   - le fichier portait l'adresse d'un site dans ses tags (filigrane, voir trackTags.withoutWatermark) : son image vient
 *     presque toujours du même site ;
 *   - la même image se retrouve dans des albums différents (au moins 3) : ce n'est pas une pochette d'album.
 * Les images reconnues sont retenues (data/promo-covers.json) : la prochaine fois, elles le sont tout de suite.
 *
 * Remplacement : la pochette officielle de Deezer si le morceau y est retrouvé, sinon l'image est seulement retirée (le
 * serveur de musique reprend alors la pochette du dossier ou de ses propres sources).
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const axios = require('axios');

const FILE = path.join(path.dirname(process.env.SETTINGS_FILE || path.join(__dirname, '..', 'data', 'settings.json')), 'promo-covers.json');
const MIN_ALBUMS = 3;
const MAX_COVER = 8 * 1024 * 1024;

const tl = () => require('./taglibFix')();
let known = null;
function load() { if (!known) { try { known = new Set(JSON.parse(fs.readFileSync(FILE, 'utf8'))); } catch (e) { known = new Set(); } } return known; }
function learn(hashes) {
  const k = load(); const before = k.size;
  for (const h of hashes || []) if (/^[a-f0-9]{32}$/.test(h)) k.add(h);
  if (k.size !== before) { try { fs.mkdirSync(path.dirname(FILE), { recursive: true }); fs.writeFileSync(FILE, JSON.stringify([...k])); } catch (e) { /* lecture seule : en mémoire */ } }
}
const isKnown = (hash) => Boolean(hash) && load().has(hash);
const hashOf = (buf) => crypto.createHash('md5').update(buf).digest('hex');

/** Image intégrée au fichier : { hash, size } ou null (aucune, ou fichier illisible). */
function pictureOf(file) {
  let f = null;
  try {
    f = tl().File.createFromPath(file);
    const p = (f.tag.pictures || [])[0];
    if (!p || !p.data || !p.data.length) return null;
    const buf = Buffer.from(p.data.toByteArray());
    return { hash: hashOf(buf), size: buf.length };
  } catch (e) { return null; } finally { if (f) try { f.dispose(); } catch (e) { /* rien */ } }
}

/** Image intégrée au fichier, telle quelle : { data, type } ou null (pour la garder avant de la remplacer). */
function pictureData(file) {
  let f = null;
  try {
    f = tl().File.createFromPath(file);
    const p = (f.tag.pictures || [])[0];
    if (!p || !p.data || !p.data.length) return null;
    return { data: Buffer.from(p.data.toByteArray()), type: p.mimeType || 'image/jpeg' };
  } catch (e) { return null; } finally { if (f) try { f.dispose(); } catch (e) { /* rien */ } }
}

/** Pochette à partir d'une adresse (Deezer, Apple, Cover Art Archive) : { data, type } ou null. */
const COVER_HOSTS = /^https:\/\/([^/]*\.)?(dzcdn\.net|deezer\.com|mzstatic\.com|coverartarchive\.org|archive\.org)\//i;
async function fetchCover(url) {
  if (!COVER_HOSTS.test(String(url || ''))) return null;
  try {
    const r = await axios.get(url, { responseType: 'arraybuffer', timeout: 20000, maxContentLength: MAX_COVER, maxRedirects: 5, headers: { 'User-Agent': UA } });
    if (!COVER_HOSTS.test(String(r.request?.res?.responseUrl || url))) return null;
    const type = String(r.headers['content-type'] || '').split(';')[0];
    if (!/^image\/(jpeg|png)$/.test(type) || !r.data || r.data.byteLength < 1000) return null;
    return { data: Buffer.from(r.data), type };
  } catch (e) { return null; }
}

/** Remplace (ou retire, sans cover) les images intégrées au fichier. true si le fichier a changé. */
function replaceArt(file, cover) { return replaceArtDetailed(file, cover).ok; }
/**
 * Pareil, avec la raison d'un échec : { ok, error } (error : 'permission' quand ce programme n'a pas le droit d'écrire le
 * fichier, sinon le message de la bibliothèque de tags).
 */
function replaceArtDetailed(file, cover) {
  try { fs.accessSync(file, fs.constants.W_OK); } catch (e) { return { ok: false, error: 'permission' }; }
  const attempt = (onlyOnDisk) => {
    let f = null;
    try {
      const T = tl();
      f = T.File.createFromPath(file);
      if (onlyOnDisk) {
        // Seconde tentative : seulement les tags déjà présents dans le fichier (+ ID3v2 pour l'image). La bibliothèque
        // crée parfois d'elle-même des blocs RIFF (MovieID, DivX) qu'elle ne sait pas réécrire
        const extra = f.tagTypes & ~f.tagTypesOnDisk & ~T.TagTypes.Id3v2;
        if (extra) f.removeTags(extra);
      }
      if (cover) {
        const pic = T.Picture.fromData(T.ByteVector.fromByteArray(new Uint8Array(cover.data)));
        pic.type = T.PictureType.FrontCover; pic.mimeType = cover.type;
        pic.description = ''; pic.filename = cover.type === 'image/png' ? 'cover.png' : 'cover.jpg'; // jamais « undefined » à l'écriture
        f.tag.pictures = [pic];
      } else {
        if (!(f.tag.pictures || []).length) return { ok: false };
        f.tag.pictures = [];
      }
      f.save();
      return { ok: true };
    } catch (e) {
      // Endroit exact dans la bibliothèque de tags (pour corriger un cas précis)
      const where = String(e && e.stack || '').split('\n').filter((l) => /node-taglib-sharp[\\/]dist[\\/]/.test(l) && !/[\\/](utils|byteVector)\.js/.test(l))
        .slice(0, 2).map((l) => l.replace(/^.*node-taglib-sharp[\\/]dist[\\/]/, '').replace(/\)?\s*$/, '')).join(' < ');
      return { ok: false, error: `${String(e && e.message || e).split('\n')[0].slice(0, 160)}${where ? ` — ${where}` : ''}` };
    } finally { if (f) try { f.dispose(); } catch (e) { /* rien */ } }
  };
  const first = attempt(false);
  if (first.ok || first.error === undefined) return first;
  const second = attempt(true);
  return second.ok ? second : { ok: false, error: first.error };
}

/**
 * Images communes à plusieurs albums : Map(hash → nombre d'albums) pour [{ hash, album }] ; les hash vus dans au moins
 * MIN_ALBUMS albums différents sont publicitaires.
 */
function sharedAcrossAlbums(list) {
  const albums = new Map();
  for (const { hash, album } of list) { if (!hash) continue; if (!albums.has(hash)) albums.set(hash, new Set()); albums.get(hash).add(String(album || '').toLowerCase()); }
  return new Set([...albums].filter(([, a]) => a.size >= MIN_ALBUMS).map(([h]) => h));
}

// ---------------------------------------------------------------------------
// Comparaison « à l'œil » : empreinte perceptive (dHash 64 bits) calculée par ffmpeg sur une vignette 9×8 en gris.
// Deux fichiers de la même pochette (tailles, compressions différentes) donnent des empreintes proches ; une image
// publicitaire et la vraie pochette, des empreintes très éloignées.
// ---------------------------------------------------------------------------
const { spawn } = require('child_process');
const UA = 'MusicAmp/2.1 (https://github.com/musicamp)';
function dhash(buf) {
  return new Promise((resolve) => {
    let ff; const out = [];
    try { ff = spawn('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-i', 'pipe:0', '-frames:v', '1', '-vf', 'scale=9:8:flags=area,format=gray', '-f', 'rawvideo', 'pipe:1'], { stdio: ['pipe', 'pipe', 'ignore'] }); } catch (e) { resolve(null); return; }
    const timer = setTimeout(() => { try { ff.kill('SIGKILL'); } catch (e) { /* rien */ } }, 15000);
    ff.on('error', () => { clearTimeout(timer); resolve(null); });
    ff.stdout.on('data', (d) => out.push(d));
    ff.on('close', () => {
      clearTimeout(timer);
      const px = Buffer.concat(out);
      if (px.length < 72) { resolve(null); return; }
      let bits = '';
      for (let y = 0; y < 8; y++) for (let x = 0; x < 8; x++) bits += px[y * 9 + x] < px[y * 9 + x + 1] ? '1' : '0';
      resolve(bits);
    });
    ff.stdin.on('error', () => {});
    ff.stdin.end(buf);
  });
}
const DIFFERENT = 18; // bits différents sur 64 au-delà desquels deux images ne sont pas la même pochette
/** true : les deux images ne sont pas la même pochette ; false : la même ; null : comparaison impossible (ffmpeg). */
async function looksDifferent(a, b) {
  const [x, y] = await Promise.all([dhash(a), dhash(b)]);
  if (!x || !y) return null;
  let d = 0; for (let i = 0; i < 64; i++) if (x[i] !== y[i]) d++;
  return d > DIFFERENT;
}

// ---------------------------------------------------------------------------
// Pochette officielle : Deezer, puis Apple (iTunes), puis MusicBrainz / Cover Art Archive. Sans clé d'API.
// L'album trouvé doit ressembler à celui demandé (nom de l'album ET artiste).
// ---------------------------------------------------------------------------
let fuzzLib = null;
const fuzz = () => { if (!fuzzLib) fuzzLib = require('fuzzball'); return fuzzLib; };
const bare = (v) => String(v || '').toLowerCase().replace(/\s*[([][^)\]]*(deluxe|edition|remaster|version|expanded|bonus)[^)\]]*[)\]]/gi, '').replace(/\s+/g, ' ').trim();
const same = (a, b, min = 85) => Boolean(a && b) && fuzz().token_set_ratio(bare(a), bare(b)) >= min;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let mbLast = 0; let mbQueue = Promise.resolve();
const SOURCES = {
  async deezer({ artist, album }) {
    const { data } = await axios.get('https://api.deezer.com/search/album', { params: { q: `artist:"${artist.replace(/"/g, '')}" album:"${album.replace(/"/g, '')}"`, limit: 10 }, timeout: 10000 });
    const hit = (data?.data || []).find((a) => same(a.title, album) && same(a.artist?.name, artist));
    return hit ? hit.cover_xl || hit.cover_big || null : null;
  },
  async apple({ artist, album }) {
    const { data } = await axios.get('https://itunes.apple.com/search', { params: { term: `${artist} ${album}`, entity: 'album', media: 'music', limit: 15 }, timeout: 10000 });
    const hit = (data?.results || []).find((a) => same(a.collectionName, album) && same(a.artistName, artist));
    return hit && hit.artworkUrl100 ? hit.artworkUrl100.replace(/\/\d+x\d+(bb)?\.(jpg|png)$/i, '/1200x1200bb.jpg') : null;
  },
  async musicbrainz({ artist, album }) {
    // 1 demande par seconde, même avec plusieurs albums cherchés en même temps (file d'attente)
    const turn = mbQueue.then(async () => { const wait = mbLast + 1100 - Date.now(); if (wait > 0) await sleep(wait); mbLast = Date.now(); });
    mbQueue = turn.catch(() => {}); await turn;
    const q = `releasegroup:"${album.replace(/"/g, '')}" AND artist:"${artist.replace(/"/g, '')}"`;
    const { data } = await axios.get('https://musicbrainz.org/ws/2/release-group/', { params: { query: q, fmt: 'json', limit: 5 }, headers: { 'User-Agent': UA }, timeout: 15000 });
    const hit = (data?.['release-groups'] || []).find((g) => g.score >= 90 && same(g.title, album) && same((g['artist-credit'] || []).map((c) => c.name).join(' '), artist));
    return hit ? `https://coverartarchive.org/release-group/${hit.id}/front-500` : null;
  }
};
const SOURCE_NAMES = { deezer: 'Deezer', apple: 'Apple Music', musicbrainz: 'Cover Art Archive' };
/**
 * Pochette officielle d'un album : { data, type, source } ou null. url : adresse déjà connue (Deezer, d'après le morceau),
 * essayée en premier. Sans album (single) : le titre sert de nom d'album.
 */
async function findCover({ artist, album, title, url } = {}) {
  if (url) { const c = await fetchCover(url); if (c) return { ...c, source: 'Deezer', url }; }
  const a = String(artist || '').trim(); const al = String(album || title || '').trim();
  if (!a || !al) return null;
  for (const [name, find] of Object.entries(SOURCES)) {
    try {
      const u = await find({ artist: a, album: al });
      const c = u ? await fetchCover(u) : null;
      if (c) return { ...c, source: SOURCE_NAMES[name], url: u };
    } catch (e) { /* source suivante */ }
  }
  return null;
}

module.exports = { replaceArtDetailed, findCover, looksDifferent, dhash, pictureOf, pictureData, fetchCover, replaceArt, sharedAcrossAlbums, learn, isKnown, hashOf, FILE };
