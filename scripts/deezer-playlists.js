#!/usr/bin/env node
'use strict';
/**
 * Playlists Deezer -> playlists Plex : ce qui manque, à télécharger, puis à ajouter aux playlists (usage ponctuel).
 *
 *   docker exec music-automation node scripts/deezer-playlists.js <id_deezer> [options]        (toutes tes playlists)
 *   docker exec music-automation node scripts/deezer-playlists.js <lien_playlist> [<lien> …] [options]
 *
 * <id_deezer> : le nombre de l'adresse de ton profil (https://www.deezer.com/fr/profile/123456789 -> 123456789).
 * Seules les playlists PUBLIQUES sont lisibles (Deezer : playlist > … > Rendre publique), sauf avec --token.
 *
 * Pour chaque playlist Deezer, la playlist Plex du MÊME NOM (celle créée par Soundiiz) est comparée :
 *   ✓ déjà dans la playlist Plex
 *   + dans ta bibliothèque Plex mais pas dans la playlist  -> ajoutés avec --add
 *   ✗ absent de ta bibliothèque                            -> listé dans le fichier pour la page « Import par lot »
 *
 * Marche à suivre :
 *   1. lancer le script sans --add : rapport + fichier data/deezer-playlists-manquants.json (rien n'est modifié)
 *   2. charger ce fichier dans la page « Import par lot » et lancer les téléchargements
 *   3. quand ils sont finis (et Plex à jour), relancer le script AVEC --add : tout ce qui est maintenant dans la bibliothèque
 *      est ajouté aux playlists Plex (une playlist absente de Plex est créée). Relançable sans risque : jamais de doublon.
 *
 * Options :
 *   --add                  ajoute aux playlists Plex les titres présents dans la bibliothèque (sinon : lecture seule)
 *   --only "Nom"           seulement cette playlist (répétable ; nom Deezer, sans tenir compte des majuscules)
 *   --quality flac|320|lower   qualité inscrite dans le fichier (défaut : aucune -> celle choisie dans la page d'import)
 *   --out <fichier>        fichier pour l'import par lot (défaut : data/deezer-playlists-manquants.json)
 *   --with-loved           inclut aussi « Coups de cœur » (titres likés), ignorée par défaut
 *   --with-followed        inclut aussi les playlists d'autres personnes que tu suis (ignorées par défaut)
 *   --token <jeton>        jeton d'accès Deezer, pour lire des playlists privées
 *   --details              affiche chaque titre et la correspondance trouvée
 *
 * Comparaison : la même que scripts/deezer-missing.js (sans accents ni ponctuation, « feat. » et « (Remastered) » ignorés,
 * une version — Remix, Live, Extended Mix… — doit correspondre ; au moins un nom d'artiste en commun).
 */
const fs = require('fs');
const path = require('path');
const axios = require('axios');

const ROOT = path.join(__dirname, '..');
const config = require('../src/config');
const { splitTitle, artistNames, sameArtist } = require('./deezer-missing');

const PLEX_PAGE = 1000;
const ADD_CHUNK = 100;

// ---------------------------------------------------------------------------
// Deezer
// ---------------------------------------------------------------------------

async function deezerGet(url, params, token) {
  const { data } = await axios.get(url, { params: params ? { ...params, ...(token ? { access_token: token } : {}) } : undefined, timeout: 20000 });
  if (data && data.error) {
    const e = new Error(`Deezer : ${data.error.message || data.error.type} (code ${data.error.code})`);
    e.deezer = data.error;
    throw e;
  }
  return data;
}

/** Toutes les pages d'une liste Deezer (« next » contient déjà les paramètres). */
async function deezerAll(url, token) {
  const out = [];
  let next = url;
  let params = { limit: 100, index: 0 };
  for (let page = 0; next && page < 300; page += 1) {
    const data = await deezerGet(next, params, token);
    out.push(...((data && data.data) || []));
    next = data && data.next ? data.next : null;
    params = token ? {} : undefined;
  }
  return out;
}

async function userPlaylists(userId, token, opts) {
  const all = await deezerAll(`https://api.deezer.com/user/${encodeURIComponent(userId)}/playlists`, token);
  return all.filter((p) => {
    if (p.is_loved_track) return opts.withLoved;
    if (p.creator && String(p.creator.id) !== String(userId)) return opts.withFollowed;
    return true;
  }).map((p) => ({ id: String(p.id), title: p.title, nb: p.nb_tracks, public: p.public !== false }));
}

/** Lien de playlist -> identifiant (liens courts link.deezer.com / deezer.page.link suivis). */
async function playlistIdFrom(input) {
  const direct = String(input).match(/deezer\.com\/(?:[a-z]{2}(?:-[a-z]{2})?\/)?playlist\/(\d+)/i);
  if (direct) return direct[1];
  if (/^https?:\/\/(link\.deezer\.com|deezer\.page\.link)\//i.test(input)) {
    const res = await axios.get(input, { maxRedirects: 5, timeout: 15000, validateStatus: () => true });
    const final = (res.request && res.request.res && res.request.res.responseUrl) || '';
    const m = final.match(/playlist\/(\d+)/);
    if (m) return m[1];
  }
  throw new Error(`Lien de playlist Deezer non reconnu : ${input}`);
}

async function playlistInfo(id, token) {
  const p = await deezerGet(`https://api.deezer.com/playlist/${id}`, {}, token);
  return { id: String(p.id), title: p.title, nb: p.nb_tracks, public: p.public !== false };
}

async function playlistTracks(id, token) {
  const tracks = await deezerAll(`https://api.deezer.com/playlist/${id}/tracks`, token);
  return tracks.map((t) => ({
    id: t.id, readable: t.readable !== false, title: t.title, titleShort: t.title_short,
    artist: t.artist && t.artist.name, album: t.album && t.album.title, link: t.link || `https://www.deezer.com/track/${t.id}`
  }));
}

// ---------------------------------------------------------------------------
// Plex
// ---------------------------------------------------------------------------

const plexBase = () => String(config.PLEX_URL || '').replace(/\/$/, '');

async function plex(method, route, params = {}) {
  const { data } = await axios({ method, url: `${plexBase()}${route}`, params: { ...params, 'X-Plex-Token': config.PLEX_TOKEN }, headers: { Accept: 'application/json' }, timeout: 60000 });
  return (data && data.MediaContainer) || {};
}

async function plexTracks(sectionIds) {
  const out = [];
  for (const id of sectionIds) {
    for (let start = 0; ; start += PLEX_PAGE) {
      const mc = await plex('get', `/library/sections/${id}/all`, { type: 10, 'X-Plex-Container-Start': start, 'X-Plex-Container-Size': PLEX_PAGE });
      const items = mc.Metadata || [];
      items.forEach((m) => out.push({ key: String(m.ratingKey), title: m.title, artist: m.originalTitle || m.grandparentTitle, albumArtist: m.grandparentTitle }));
      if (items.length < PLEX_PAGE) break;
    }
  }
  return out;
}

async function plexPlaylists() {
  const mc = await plex('get', '/playlists', { playlistType: 'audio' });
  return (mc.Metadata || [])
    .filter((p) => (!p.playlistType || p.playlistType === 'audio') && !(p.smart === true || String(p.smart) === '1'))
    .map((p) => ({ id: String(p.ratingKey), title: p.title || '' }));
}

async function plexPlaylistKeys(id) {
  const keys = new Set();
  for (let start = 0; ; start += 200) {
    const mc = await plex('get', `/playlists/${id}/items`, { 'X-Plex-Container-Start': start, 'X-Plex-Container-Size': 200 });
    const items = mc.Metadata || [];
    items.forEach((m) => keys.add(String(m.ratingKey)));
    if (items.length < 200) break;
  }
  return keys;
}

const itemUri = (machineId, keys) => `server://${machineId}/com.plexapp.plugins.library/library/metadata/${keys.join(',')}`;

/** Ajoute des morceaux à une playlist Plex (créée si besoin). @returns {Promise<string>} identifiant de la playlist */
async function plexAdd(machineId, playlist, title, keys) {
  const chunks = [];
  for (let i = 0; i < keys.length; i += ADD_CHUNK) chunks.push(keys.slice(i, i + ADD_CHUNK));
  let id = playlist && playlist.id;
  if (!id) {
    const mc = await plex('post', '/playlists', { type: 'audio', title, smart: 0, uri: itemUri(machineId, chunks.shift()) });
    const created = (mc.Metadata || [])[0];
    if (!created || !created.ratingKey) throw new Error(`Plex n'a pas confirmé la création de la playlist « ${title} »`);
    id = String(created.ratingKey);
  }
  for (const chunk of chunks) await plex('put', `/playlists/${id}/items`, { uri: itemUri(machineId, chunk) });
  return id;
}

// ---------------------------------------------------------------------------
// Comparaison
// ---------------------------------------------------------------------------

/** Index : titre de base -> [{ version, artists, key, label }] */
function buildIndex(tracks) {
  const index = new Map();
  for (const t of tracks) {
    const { base, version } = splitTitle(t.title);
    if (!base) continue;
    if (!index.has(base)) index.set(base, []);
    index.get(base).push({ version, artists: artistNames(t.artist, t.albumArtist), key: t.key, label: `${t.artist || t.albumArtist} — ${t.title}` });
  }
  return index;
}

/** Morceaux de la bibliothèque qui correspondent au titre Deezer (plusieurs possibles : doublons, autres albums). */
function matches(index, t) {
  const { base, version } = splitTitle(t.title);
  const artists = artistNames(t.artist);
  const candidates = [...(index.get(base) || [])];
  if (t.titleShort) {
    const short = splitTitle(t.titleShort);
    if (short.base !== base) candidates.push(...(index.get(short.base) || []));
  }
  return candidates.filter((c) => c.version === version && sameArtist(c.artists, artists));
}

// ---------------------------------------------------------------------------

function parseArgs(argv) {
  const opts = { add: false, only: [], quality: '', out: path.join(ROOT, 'data', 'deezer-playlists-manquants.json'), withLoved: false, withFollowed: false, token: '', details: false, inputs: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--add') opts.add = true;
    else if (a === '--only') opts.only.push(String(argv[++i] || '').toLowerCase());
    else if (a === '--quality') opts.quality = argv[++i];
    else if (a === '--out') opts.out = argv[++i];
    else if (a === '--with-loved') opts.withLoved = true;
    else if (a === '--with-followed') opts.withFollowed = true;
    else if (a === '--token') opts.token = argv[++i];
    else if (a === '--details') opts.details = true;
    else opts.inputs.push(a);
  }
  return opts;
}

function sectionIds() {
  let profiles = [];
  try { profiles = require('../src/libraryProfiles').list(); } catch (e) { profiles = [{ sectionId: config.PLEX_SECTION_ID }]; }
  return [...new Set(profiles.map((p) => String(p.sectionId || '')).filter(Boolean))];
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (!opts.inputs.length) {
    console.log('Usage : node scripts/deezer-playlists.js <id_deezer | lien_playlist …> [--add] [--only "Nom"] [--quality flac|320|lower] [--out fichier.json] [--details]');
    process.exit(1);
  }
  if (opts.quality && !['flac', '320', 'lower'].includes(opts.quality)) throw new Error('--quality : flac, 320 ou lower');
  if (!config.PLEX_URL || !config.PLEX_TOKEN) throw new Error('Plex non configuré (PLEX_URL / PLEX_TOKEN) : ce script compare avec tes playlists Plex.');

  // 1. Playlists Deezer
  console.log('1. Playlists Deezer…');
  let playlists = [];
  for (const input of opts.inputs) {
    if (/^\d+$/.test(input)) {
      try {
        const list = await userPlaylists(input, opts.token, opts);
        console.log(`   Profil ${input} : ${list.length} playlist(s) lisible(s).`);
        playlists.push(...list);
      } catch (err) {
        throw new Error(`${err.message}. Vérifie l'identifiant du profil (et qu'il est public).`);
      }
    } else {
      const id = await playlistIdFrom(input);
      playlists.push(await playlistInfo(id, opts.token).catch((err) => { throw new Error(`Playlist ${id} illisible (${err.message}) : rends-la publique sur Deezer, ou utilise --token.`); }));
    }
  }
  const seen = new Set();
  playlists = playlists.filter((p) => !seen.has(p.id) && seen.add(p.id));
  if (opts.only.length) playlists = playlists.filter((p) => opts.only.includes(String(p.title).toLowerCase()));
  if (!playlists.length) throw new Error('Aucune playlist à traiter (playlists privées ? Rends-les publiques sur Deezer, ou vérifie --only).');

  // 2. Bibliothèque et playlists Plex
  console.log('2. Plex…');
  const sections = sectionIds();
  const library = await plexTracks(sections);
  console.log(`   Bibliothèque${sections.length > 1 ? 's' : ''} ${sections.join(', ')} : ${library.length} morceau(x).`);
  const index = buildIndex(library);
  const plexLists = await plexPlaylists();
  const machineId = opts.add ? (await plex('get', '/')).machineIdentifier : null;
  if (opts.add && !machineId) throw new Error('Plex n\'a pas donné son identifiant de serveur.');

  // 3. Chaque playlist
  console.log(`3. Comparaison${opts.add ? ' et ajout aux playlists Plex' : ' (lecture seule : rien n\'est modifié)'}…\n`);
  const missingAll = new Map(); // titre manquant (toutes playlists) -> entrée du fichier
  const totals = { tracks: 0, inPlaylist: 0, toAdd: 0, added: 0, missing: 0 };
  for (const pl of playlists) {
    let tracks;
    try { tracks = await playlistTracks(pl.id, opts.token); } catch (err) { console.log(`⚠️ « ${pl.title} » : illisible (${err.message}) — playlist privée ?\n`); continue; }
    const target = plexLists.find((p) => p.title.toLocaleLowerCase('fr') === String(pl.title).toLocaleLowerCase('fr')) || null;
    const present = target ? await plexPlaylistKeys(target.id) : new Set();
    const inPlaylist = [];
    const toAdd = [];
    const missing = [];
    for (const t of tracks) {
      const found = matches(index, t);
      if (!found.length) { missing.push(t); continue; }
      if (found.some((f) => present.has(f.key))) inPlaylist.push(t);
      else toAdd.push({ t, key: found[0].key, label: found[0].label });
    }
    const keys = [...new Set(toAdd.map((x) => x.key))];

    console.log(`■ ${pl.title} — ${tracks.length} titre(s)${target ? '' : '   (pas de playlist Plex de ce nom' + (opts.add && keys.length ? ' : elle va être créée)' : ')')}`);
    console.log(`   ✓ ${inPlaylist.length} déjà dans la playlist Plex   + ${keys.length} dans la bibliothèque, pas dans la playlist   ✗ ${missing.length} absent(s) de la bibliothèque`);
    if (opts.details) {
      toAdd.forEach((x) => console.log(`     + ${x.t.artist} — ${x.t.title}   ≈ ${x.label}`));
      missing.forEach((t) => console.log(`     ✗ ${t.artist} — ${t.title}${t.readable ? '' : '   (retiré de Deezer)'}`));
    } else {
      missing.slice(0, 5).forEach((t) => console.log(`     ✗ ${t.artist} — ${t.title}`));
      if (missing.length > 5) console.log(`     … et ${missing.length - 5} autre(s) (--details pour tout voir)`);
    }
    if (opts.add && keys.length) {
      try {
        const id = await plexAdd(machineId, target, pl.title, keys);
        console.log(`   → ${keys.length} ajouté(s) à la playlist Plex « ${pl.title} »${target ? '' : ' (créée)'}.`);
        totals.added += keys.length;
        if (!target) plexLists.push({ id, title: pl.title }); // une autre playlist Deezer du même nom ne la recrée pas
      } catch (err) {
        console.log(`   ⚠️ Ajout impossible : ${err.message}`);
      }
    }
    console.log('');
    totals.tracks += tracks.length; totals.inPlaylist += inPlaylist.length; totals.toAdd += keys.length; totals.missing += missing.length;
    for (const t of missing) {
      const k = `${String(t.artist).toLowerCase()}|${String(t.title).toLowerCase()}`;
      if (!missingAll.has(k)) {
        missingAll.set(k, { artist: t.artist, title: t.title, ...(t.readable ? { url: t.link } : {}), ...(opts.quality ? { quality: opts.quality } : {}) });
      }
    }
  }

  // 4. Fichier pour l'import par lot
  const list = [...missingAll.values()];
  fs.mkdirSync(path.dirname(opts.out), { recursive: true });
  fs.writeFileSync(opts.out, `${JSON.stringify(list, null, 2)}\n`);

  console.log(`✅ ${playlists.length} playlist(s), ${totals.tracks} titre(s) : ${totals.inPlaylist} déjà dans les playlists Plex, ${totals.toAdd} présent(s) dans la bibliothèque mais pas dans la playlist, ${totals.missing} absent(s).`);
  if (opts.add) console.log(`   ${totals.added} ajout(s) fait(s) aux playlists Plex.`);
  else if (totals.toAdd) console.log(`   Relance avec --add pour ajouter ces ${totals.toAdd} titre(s) à leurs playlists Plex.`);
  console.log(`\nFichier pour la page « Import par lot » : ${opts.out}  (${list.length} titre(s) à télécharger, sans doublon entre playlists)`);
  if (list.length) console.log('Une fois les téléchargements terminés et Plex à jour, relance ce script avec --add pour les mettre dans les playlists.');
}

if (require.main === module) {
  main().catch((err) => { console.error(`\n❌ ${err.message}`); process.exit(1); });
}

module.exports = { buildIndex, matches, playlistIdFrom };
