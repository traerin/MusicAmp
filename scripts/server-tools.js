#!/usr/bin/env node
const i18n = require('../src/i18n');
'use strict';
/**
 * Outils du serveur multimédia (Plex, Jellyfin ou Navidrome, celui du profil de bibliothèque).
 *
 *   node scripts/server-tools.js <action> [--profil <id>] [options]
 *
 * Actions :
 *   connexion            Vérifie la connexion, la bibliothèque du profil et ce que le serveur en voit (Navidrome :
 *                        réglage « Report Real Path »).
 *   comparer             Beets et le serveur comparés, album par album : albums que le serveur ne montre pas, albums du
 *                        serveur inconnus de Beets (fichiers disparus ou rangés hors Beets), nombres de morceaux différents.
 *   doublons             Albums présents deux fois (ou plus) sur le serveur sous le même nom et le même artiste.
 *   scanner              Demande un scan de la bibliothèque (Navidrome : scan rapide).
 *   actualiser [--recherche "texte"]
 *                        Actualise les métadonnées (pochettes, informations) : de toute la bibliothèque, ou seulement des
 *                        albums et artistes dont le nom contient ce texte. Navidrome : scan complet (il lit les tags).
 *   entretien --tache <t>
 *                        Plex : corbeille (vider la corbeille), nettoyer (fichiers inutiles), optimiser (base de données).
 *                        Jellyfin : RefreshLibrary, CleanCollectionsAndPlaylists, DeleteCacheFiles (tâches planifiées).
 *                        Navidrome : scan-complet.
 *   playlists            Playlists modifiables, nombre de morceaux, playlists vides.
 *
 * Rien n'est jamais supprimé de la bibliothèque par ce script. Termine par une ligne « @@résumé {…} » (page Outils).
 */
const axios = require('axios');
const { execFile } = require('child_process');
const { promisify } = require('util');
const path = require('path');
const fs = require('fs-extra');

const config = require('../src/config');
const profiles = require('../src/libraryProfiles');
const mediaServer = require('../src/mediaServer');

const execFileAsync = promisify(execFile);
const argv = process.argv.slice(2);
const action = argv[0];
const option = (name) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : undefined; };

const wanted = option('--profil');
const PROFILE = wanted ? profiles.list().find((p) => p.id === wanted || p.name === wanted) : profiles.current();
if (!PROFILE) { console.error(`Profil « ${wanted} » introuvable.`); process.exit(1); }
const SERVER = mediaServer.serverOf(PROFILE);
const LABEL = mediaServer.labelOf(SERVER);
const LIB = PROFILE.sectionId;

const say = (l) => console.log(l);
const summary = (level, text, extra = {}) => console.log(`@@résumé ${JSON.stringify({ level, text, ...extra })}`);
const norm = (t) => String(t || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/&/g, ' and ').replace(/['’`]/g, '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const mainArtist = (a) => norm(String(a || '').split(/\s+(?:feat\.?|ft\.?|featuring|with|avec|x|vs\.?)\s+|\s*[,;/&]\s*/i)[0]);
const keyOf = (artist, album) => `${mainArtist(artist)}|${norm(album)}`;

// --- Accès aux serveurs ---------------------------------------------------
const plexBase = () => String(config.PLEX_URL).replace(/\/+$/, '');
async function plex(method, route, params = {}) {
  const { data } = await axios.request({ method, url: `${plexBase()}${route}`, params: { 'X-Plex-Token': config.PLEX_TOKEN, ...params }, headers: { Accept: 'application/json' }, timeout: 60000 });
  return data?.MediaContainer || {};
}
const jf = (...a) => require(SERVER === 'emby' ? '../src/emby' : '../src/jellyfin')._internals.jf(...a); // Jellyfin ou Emby : même API
const nd = (...a) => require('../src/navidrome')._internals.sub(...a);
const list = (v) => (Array.isArray(v) ? v : v ? [v] : []);
const HEALTH_DIR = process.env.LIBRARY_HEALTH_DIR || path.join(__dirname, '..', 'data', 'library-health');
const EMBEDDED_ART_DIR = path.join(HEALTH_DIR, 'pochettes-integrees'); // pochettes intégrées aux fichiers, proposées par « Choisir et réunir… »

function requireServer() {
  if (!mediaServer.isConfigured(SERVER)) { summary('error', `${i18n.t('stored.x_is_not_set_up', LABEL)}`); console.error(`${i18n.t('server.x_is_not_configured_x', LABEL, mediaServer.backend(SERVER).envHint)}`); process.exit(1); }
  if (SERVER !== 'navidrome' && !LIB) { summary('error', i18n.t('tools.no_library_chosen_for_this_profile')); console.error(`Le profil « ${PROFILE.name} » n'a pas de bibliothèque ${LABEL} (Réglages › Bibliothèque).`); process.exit(1); }
}

let beetsPy;
// Beets installé en « egg » (commande beet à en-tête EASY-INSTALL) : importable seulement après pkg_resources.require
const BEETS_IMPORT = 'try:\n import beets\nexcept ImportError:\n import pkg_resources; pkg_resources.require("beets"); import beets';
/**
 * Python qui sait importer Beets (scripts beets-album-info.py et beets-merge-albums.py) : celui de la commande « beet »
 * (sa première ligne), sinon python3. Dans certaines images Docker, python3 ne connaît pas Beets.
 */
async function beetsPython() {
  if (beetsPy !== undefined) return beetsPy;
  const candidates = []; let beetPath = '';
  try {
    beetPath = (await execFileAsync('sh', ['-c', 'command -v beet'])).stdout.trim();
    const m = /^#!\s*(\S+)(?:\s+(\S+))?/.exec((await fs.readFile(beetPath, 'utf8')).split('\n')[0]);
    if (m) candidates.push(/\/env$/.test(m[1]) && m[2] ? m[2] : m[1]);
  } catch (e) { /* beet introuvable : python3 seulement */ }
  candidates.push('python3', '/usr/bin/python3');
  beetsPy = null;
  const works = async (c, env) => { try { await execFileAsync(c, ['-c', BEETS_IMPORT], { timeout: 20000, env }); return true; } catch (e) { return false; } };
  for (const c of [...new Set(candidates)]) if (await works(c)) { beetsPy = { py: c, env: process.env }; return beetsPy; }
  // Dernier recours : demander à « beet » où il charge Beets (python -v affiche chaque fichier importé)
  if (beetPath) {
    for (const c of [...new Set(candidates)]) {
      let out = '';
      try { const r = await execFileAsync(c, ['-v', beetPath, 'version'], { timeout: 30000, maxBuffer: 64 * 1024 * 1024 }); out = `${r.stdout}${r.stderr}`; } catch (e) { out = `${e.stdout || ''}${e.stderr || ''}`; }
      const init = (out.match(/\/[^ ']*\/beets\/__init__\.py/) || [])[0];
      if (!init) continue;
      const env = { ...process.env, PYTHONPATH: [path.dirname(path.dirname(init)), process.env.PYTHONPATH].filter(Boolean).join(':') };
      if (await works(c, env)) { beetsPy = { py: c, env }; return beetsPy; }
    }
  }
  return beetsPy;
}
async function beetsScript(name, args) {
  const found = await beetsPython();
  if (!found) throw Object.assign(new Error('Aucun Python ne sait charger Beets ici (ni celui de la commande « beet », ni python3).'), { noPython: true });
  return execFileAsync(found.py, [path.join(__dirname, name), ...args], { maxBuffer: 16 * 1024 * 1024, env: found.env });
}

/** Albums vus par le serveur : [{ artist, album, tracks, id }] */
async function serverAlbums() {
  const out = [];
  if (SERVER === 'plex') {
    for (let start = 0; ; start += 500) {
      const c = await plex('get', `/library/sections/${LIB}/all`, { type: 9, 'X-Plex-Container-Start': start, 'X-Plex-Container-Size': 500 });
      const page = c.Metadata || [];
      page.forEach((m) => out.push({ id: String(m.ratingKey), artist: m.parentTitle || '', album: m.title || '', year: Number(m.year) || null, tracks: Number(m.leafCount) || 0 }));
      if (page.length < 500) break;
    }
  } else if (SERVER === 'jellyfin' || SERVER === 'emby') {
    for (let start = 0; ; start += 500) {
      const data = await jf('get', '/Items', { params: { ParentId: LIB, IncludeItemTypes: 'MusicAlbum', Recursive: true, Fields: 'ChildCount', StartIndex: start, Limit: 500 } });
      const page = data?.Items || [];
      page.forEach((m) => out.push({ id: m.Id, artist: m.AlbumArtist || (m.AlbumArtists || [])[0]?.Name || '', album: m.Name || '', year: Number(m.ProductionYear) || null, tracks: Number(m.ChildCount) || 0 }));
      if (page.length < 500) break;
    }
  } else {
    for (let offset = 0; ; offset += 500) {
      const body = await nd('getAlbumList2', { type: 'alphabeticalByName', size: 500, offset });
      const page = list(body.albumList2?.album);
      page.forEach((m) => out.push({ id: m.id, artist: m.artist || '', album: m.name || '', year: Number(m.year) || null, tracks: Number(m.songCount) || 0 }));
      if (page.length < 500) break;
    }
  }
  return out;
}

/**
 * Plex, après une réécriture des tags : un scan ne rattache pas à une autre fiche un morceau déjà classé. Une fois le scan
 * fini, les fiches sont actualisées (Plex relit les tags) ; si elles restent séparées, elles sont fusionnées (les
 * fichiers portent maintenant les mêmes tags). `prefer(fiche)` : la fiche à garder ({ artist, title, tracks }).
 * Rien à faire pour Jellyfin, Emby et Navidrome : leur scan suffit.
 */
async function waitAndMergePlex(backend, fiches, prefer) {
  const failed = []; let plexStep = ''; let kept = null;
  if (SERVER !== 'plex' || fiches.length < 2) return { plexStep, failed, kept };
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const waitScan = async () => { await sleep(3000); for (let i = 0; i < 60; i++) { if ((await backend.isScanning(LIB).catch(() => false)) !== true) return; await sleep(3000); } };
  const alive = async () => (await Promise.all(fiches.map(async (f) => {
    try { const m = (await plex('get', `/library/metadata/${f.id}`)).Metadata?.[0]; return m && Number(m.leafCount) > 0 ? { id: String(f.id), artist: m.parentTitle || '', title: m.title || '', tracks: Number(m.leafCount) } : null; } catch (e) { return null; }
  }))).filter(Boolean);
  say(i18n.t('tools.waiting_for_the_scan_to_finish')); await waitScan();
  let left = await alive();
  if (left.length > 1) {
    say(`${i18n.t('tools.refreshing_the_x_entries_in_plex', left.length)}`);
    for (const f of left) await plex('put', `/library/metadata/${f.id}/refresh`, { force: 1 }).catch(() => {});
    await waitScan(); await sleep(5000);
    left = await alive();
  }
  if (left.length > 1) {
    left.sort((a, b) => prefer(b) - prefer(a) || b.tracks - a.tracks);
    const [target, ...rest] = left;
    try {
      await plex('put', `/library/metadata/${target.id}/merge`, { ids: rest.map((f) => f.id).join(',') });
      say(`${i18n.t('tools.entries_merged_in_plex_entry_x', target.id)}`); kept = target.id;
      plexStep = ` Les ${left.length} fiches de Plex ont été fusionnées en une.`;
    } catch (e) {
      failed.push(`Plex n'a pas accepté la fusion des fiches (${e.response?.status || e.message}). Dans Plex, sélectionne les deux albums puis « Fusionner ».`);
    }
  } else { plexStep = ' Plex a réuni les fiches.'; kept = left[0] ? left[0].id : null; }
  return { plexStep, failed, kept };
}

/** Albums connus de Beets : Map clé -> { artist, album, tracks, dirs } */
async function beetsAlbums() {
  const SEP = '\u001f';
  const { stdout } = await execFileAsync('beet', ['-c', PROFILE.beetsConfig, 'ls', '-f', ['$albumartist', '$artist', '$album', '$path'].join(SEP)], { maxBuffer: 512 * 1024 * 1024 });
  const map = new Map();
  for (const line of stdout.split('\n').filter(Boolean)) {
    const [albumartist, artist, album, p] = line.split(SEP).map((s) => (s || '').trim());
    if (!album) continue;
    const k = keyOf(albumartist || artist, album);
    if (!map.has(k)) map.set(k, { artist: albumartist || artist, album, tracks: 0, dirs: new Set() });
    const a = map.get(k); a.tracks++; a.dirs.add(require('path').dirname(p));
  }
  return map;
}

// --- Actions ----------------------------------------------------------------
const ACTIONS = {
  async connexion() {
    requireServer();
    const b = mediaServer.backend(SERVER);
    const all = await b.listMusicSections();
    const mine = all.find((s) => String(s.id) === String(LIB));
    say(`${i18n.t('tools.x_answers_music_libraries_x', LABEL, all.map((s) => s.title).join(', ') || 'aucune')}`);
    if (SERVER !== 'navidrome') say(mine ? `${i18n.t('tools.profile_library_x', mine.title)}` : `${i18n.t('tools.the_profile_s_library_x_no', LIB, LABEL)}`);
    const albums = await serverAlbums();
    say(`${albums.length} album(s), ${albums.reduce((n, a) => n + a.tracks, 0)} morceau(x) vus par ${LABEL}.`);
    if (SERVER === 'navidrome') {
      const st = await require('../src/navidrome').checkRealPath();
      say(st && st.state === 'ok' ? i18n.t('tools.report_real_path_is_enabled') : `${i18n.t('tools.report_real_path_x', st?.message || i18n.t('tools.cannot_be_checked'))}`);
    }
    summary(SERVER !== 'navidrome' && !mine ? 'warn' : 'ok', `${i18n.t('tools.x_connected_x_albums', LABEL, albums.length)}`);
  },

  async comparer() {
    requireServer();
    say(`${i18n.t('tools.reading_the_albums_of_x_and', LABEL)}`);
    const [srv, beets] = await Promise.all([serverAlbums(), beetsAlbums()]);
    const srvMap = new Map();
    for (const a of srv) { const k = keyOf(a.artist, a.album); if (!srvMap.has(k)) srvMap.set(k, []); srvMap.get(k).push(a); }
    const notOnServer = [...beets].filter(([k]) => !srvMap.has(k)).map(([, a]) => a);
    const notInBeets = [...srvMap].filter(([k]) => !beets.has(k)).map(([, l]) => l[0]);
    const counts = [...beets].filter(([k]) => srvMap.has(k)).map(([k, a]) => ({ ...a, server: srvMap.get(k).reduce((n, s) => n + s.tracks, 0) })).filter((a) => a.server !== a.tracks);
    say(`
${i18n.t('tools.in_beets_but_not_in_x', LABEL, notOnServer.length)}`);
    notOnServer.slice(0, 300).forEach((a) => say(`  ${i18n.t('tools.x_x_x_track_s_x', a.artist, a.album, a.tracks, [...a.dirs][0])}`));
    say(`
${i18n.t('tools.in_x_but_not_in_beets', LABEL, notInBeets.length)}`);
    notInBeets.slice(0, 300).forEach((a) => say(`  ${i18n.t('tools.x_x_x_track_s', a.artist, a.album, a.tracks)}`));
    say(`
${i18n.t('tools.different_number_of_tracks_x', counts.length)}`);
    counts.slice(0, 300).forEach((a) => say(`  ${i18n.t('tools.x_x_beets_x_x_x', a.artist, a.album, a.tracks, LABEL, a.server)}`));
    if (notOnServer.length) say(`
${i18n.t('tools.albums_missing_from_x_run_scan', LABEL, LABEL)}`);
    if (notInBeets.length) say(i18n.t('tools.albums_unknown_to_beets_run_files'));
    const n = notOnServer.length + notInBeets.length + counts.length;
    summary(n ? 'warn' : 'ok', n ? `${notOnServer.length} absent(s) de ${LABEL}, ${notInBeets.length} inconnu(s) de Beets, ${counts.length} compte(s) différent(s)` : `${i18n.t('tools.beets_and_x_agree_x_albums', LABEL, beets.size)}`, { count: n });
  },

  async doublons() {
    requireServer();
    const srv = await serverAlbums();
    const groups = new Map();
    for (const a of srv) { const k = keyOf(a.artist, a.album); if (!groups.has(k)) groups.set(k, []); groups.get(k).push(a); }
    const dups = [...groups.values()].filter((l) => l.length > 1);
    // Plex : pour chaque fiche en double, son vrai nombre de morceaux et le dossier de ses fichiers (comprendre pourquoi elle reste)
    if (SERVER === 'plex') {
      for (const l of dups) for (const a of l) {
        try {
          const c = await plex('get', `/library/metadata/${a.id}/children`);
          const tracks = c.Metadata || [];
          a.tracks = tracks.length;
          a.dirs = [...new Set(tracks.map((t) => t.Media?.[0]?.Part?.[0]?.file).filter(Boolean).map((f) => path.dirname(f)))];
        } catch (e) { a.dirs = []; }
      }
    }
    await fs.emptyDir(EMBEDDED_ART_DIR).catch(() => {});
    // Même artiste, nom d'album écrit autrement : les albums Beets de chaque nom (choix de la destination, du nom, de l'année, de la pochette)
    for (const l of dups) {
      const titles = [...new Set(l.map((a) => a.album).filter(Boolean))];
      if (titles.length < 2 || new Set(l.map((a) => mainArtist(a.artist))).size > 1) continue;
      try {
        const { stdout } = await beetsScript('beets-album-info.py', [PROFILE.beetsConfig, l[0].artist, ...titles, '--art-dir', EMBEDDED_ART_DIR]);
        const info = JSON.parse(stdout.trim().split('\n').pop() || '{}');
        l.beets = info.albums || []; l.orphans = info.orphans || [];
      } catch (e) { l.beets = []; l.beetsError = e.noPython ? e.message : String(e.stderr || e.message).trim().split('\n').pop(); }
    }
    // Résultat détaillé pour la page Outils (vue « Résultat » : fiches, cause probable, suite)
    try {
      const dir = process.env.LIBRARY_HEALTH_DIR || path.join(__dirname, '..', 'data', 'library-health');
      await fs.ensureDir(dir);
      await fs.writeJson(path.join(dir, 'serverdupes.json'), { createdAt: new Date().toISOString(), profile: PROFILE.id, server: SERVER, label: LABEL,
        groups: dups.map((l) => ({ artist: l[0].artist, album: l[0].album, ...(l.beets ? { beets: l.beets, orphans: l.orphans || [] } : {}), ...(l.beetsError ? { beetsError: l.beetsError } : {}), fiches: l.map((a) => ({ id: a.id, tracks: a.tracks, artist: a.artist, album: a.album, year: a.year || null, dirs: a.dirs || [] })) })) }, { spaces: 1 });
    } catch (e) { /* résultat détaillé facultatif */ }
    dups.forEach((l) => {
      say(`${i18n.t('tools.x_x_x_entries', l[0].artist, l[0].album, l.length)}`);
      l.forEach((a) => say(`   #${a.id}  artiste « ${a.artist} »  ${a.tracks} morceau(x)${a.dirs && a.dirs.length ? `  ${a.dirs.join(' ; ')}` : ''}`));
    });
    if (dups.length) say(SERVER === 'plex'
      ? `
${i18n.t('tools.most_frequent_cause_the_tracks_are_2')}`
      : `
${i18n.t('tools.most_frequent_cause_the_tracks_are', LABEL)}`);
    summary(dups.length ? 'warn' : 'ok', dups.length ? `${i18n.t('tools.x_album_x_in_several_entries', dups.length, dups.length > 1 ? 's' : '', LABEL)}` : `${i18n.t('tools.no_duplicate_album_in_x', LABEL)}`, { count: dups.length });
  },

  /**
   * Album affiché en plusieurs fiches parce que ses morceaux n'ont pas le même artiste d'album : met --garder à tous les
   * morceaux de l'album --album qui portent un des artistes --autres (séparés par « ||| »). Beets réécrit les tags (et range
   * les fichiers d'après eux), puis le serveur est rescanné.
   */
  async harmoniser() {
    requireServer();
    const album = option('--album'); const keep = option('--garder');
    const others = String(option('--autres') || '').split('|||').map((x) => x.trim()).filter((x) => x && x !== keep);
    if (!album || !keep || !others.length) { console.error('Album, artiste à garder et autres artistes attendus.'); process.exit(1); }
    const rx = (t) => `^${t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`;
    const beet = (...a) => execFileAsync('beet', ['-c', PROFILE.beetsConfig, ...a], { maxBuffer: 64 * 1024 * 1024 });
    const quiet = (p) => p.catch((err) => { if (!/No matching/i.test(String(err.stderr || err.message))) throw err; });
    const pl = (n, s, p) => `${n} ${n > 1 ? p : s}`;
    say(`${i18n.t('tools.x_album_artist_x_for_all', album, keep)}`);
    // 1. La base Beets : les morceaux de l'album qui portent un des autres artistes (l'album entier d'abord, puis les morceaux seuls)
    for (const o of others) {
      await quiet(beet('modify', '-a', '-y', `album::${rx(album)}`, `albumartist::${rx(o)}`, `albumartist=${keep}`));
      await quiet(beet('modify', '-y', `album::${rx(album)}`, `albumartist::${rx(o)}`, `albumartist=${keep}`));
    }
    // 2. Les fichiers : Beets peut déjà avoir le bon artiste alors qu'un fichier garde l'ancien tag (c'est lui que lit le serveur).
    //    « write -f » réécrit les tags même quand Beets ne voit pas de différence.
    const mine = [`album::${rx(album)}`, `albumartist::${rx(keep)}`];
    const { stdout: listed } = await beet('ls', '-f', '$path', ...mine).catch(() => ({ stdout: '' }));
    const files = listed.split('\n').filter(Boolean);
    if (!files.length) {
      summary('error', i18n.t('tools.album_not_found_in_beets'), { report: { did: [], untouched: i18n.t('tools.nothing_was_changed'),
        failed: [`${i18n.t('tools.beets_knows_no_track_of_x', album, keep, others.map((o) => `« ${o} »`).join(', '))}`],
        next: i18n.t('tools.run_files_outside_beets_library_tab') } });
      process.exit(1);
    }
    await beet('write', '-f', ...mine);
    say(`${pl(files.length, i18n.t('tools.file_rewritten'), i18n.t('tools.files_rewritten'))}.`);
    // 3. Vérification dans les fichiers eux-mêmes (extension « info » de Beets)
    let wrong = null;
    try {
      const { stdout } = await beet('-p', 'info', 'info', '-i', 'albumartist', ...mine);
      const tags = stdout.split('\n').filter((l) => /^\s*albumartist:/.test(l)).map((l) => l.replace(/^\s*albumartist:\s*/, '').trim());
      if (tags.length) wrong = tags.filter((t) => t !== keep).length;
    } catch (e) { /* vérification impossible : on le dit plus bas */ }
    // Morceaux vus par le serveur mais absents de Beets (non modifiables ici)
    let serverTracks = 0; let fiches = [];
    try {
      const g = ((await fs.readJson(path.join(HEALTH_DIR, 'serverdupes.json'))).groups || []).find((x) => x.album === album);
      fiches = g ? g.fiches : [];
      serverTracks = fiches.reduce((n, f) => n + (Number(f.tracks) || 0), 0);
    } catch (e) { /* résultat d'analyse absent */ }
    const outside = Math.max(0, serverTracks - files.length);
    const backend = mediaServer.backend(SERVER);
    await backend.requestScan(LIB);
    say(`${i18n.t('tools.x_scan_requested', LABEL)}`);
    const failed = [];
    const merged = wrong !== null && !wrong ? await waitAndMergePlex(backend, fiches, (f) => f.artist === keep) : { plexStep: '', failed: [] };
    const plexStep = merged.plexStep; failed.push(...merged.failed);
    if (wrong) failed.push(`${pl(wrong, 'fichier garde', 'fichiers gardent')} un autre artiste d'album malgré la réécriture : vérifie qu'ils ne sont pas en lecture seule.`);
    if (outside) failed.push(`${pl(outside, 'morceau vu', 'morceaux vus')} par ${LABEL} ${outside > 1 ? 'ne sont' : 'n\'est'} pas dans Beets, donc pas ${outside > 1 ? 'modifiés' : 'modifié'} : lance « Fichiers hors Beets » (onglet Bibliothèque).`);
    const checked = wrong === 0 ? ' Vérifié dans les fichiers.' : wrong === null ? ' (Vérification des fichiers impossible ici.)' : '';
    summary(failed.length ? 'warn' : 'ok', failed.length ? i18n.t('tools.partly_done') : `${i18n.t('tools.artist_x_for_the_whole_album', keep)}`, { report: {
      did: [`${i18n.t('tools.x_of_x_album_artist_x', pl(files.length, 'morceau', 'morceaux'), album, keep, checked, LABEL, plexStep)}`],
      untouched: i18n.t('tools.no_file_was_deleted'), failed,
      next: `${i18n.t('tools.run_the_analysis_again_in_a_2', LABEL, LABEL)}` } });
  },

  /**
   * Album affiché en plusieurs fiches parce que son nom n'est pas écrit pareil d'un morceau à l'autre (« "LIES" » et
   * « LIES ») : réunion d'après les choix de l'utilisateur (--plan, JSON) :
   *   { artist, titles: [noms vus par le serveur], keep: id Beets de l'album de destination, keepTitle: son nom actuel,
   *     others: [ids Beets],
   *     items: [ids Beets de morceaux orphelins à rattacher], album, year (0 : sans année), albumartist,
   *     cover: { file } | { server: id de fiche } | null }
   * Les morceaux des autres albums rejoignent la destination (son dossier, ses références MusicBrainz, label…) avec le
   * nom, l'année, l'artiste d'album et la pochette choisis ; Beets réécrit les tags et range les fichiers, puis le
   * serveur est rescanné et, pour Plex, les fiches réunies (et la pochette choisie envoyée à la fiche gardée).
   */
  async reunir() {
    requireServer();
    let plan;
    try { plan = JSON.parse(option('--plan') || ''); } catch (e) { plan = null; }
    const keepId = Number(plan && plan.keep);
    const otherIds = (plan && Array.isArray(plan.others) ? plan.others : []).map(Number).filter((n) => Number.isInteger(n) && n > 0 && n !== keepId);
    const itemIds = (plan && Array.isArray(plan.items) ? plan.items : []).map(Number).filter((n) => Number.isInteger(n) && n > 0);
    const album = String((plan && plan.album) || '').trim();
    const albumartist = String((plan && plan.albumartist) || '').trim();
    const year = Number(plan && plan.year) || 0;
    if (!Number.isInteger(keepId) || keepId <= 0 || !album || !albumartist || year < 0 || year > 9999) {
      console.error('Choix incomplets : album de destination, nom et artiste d\'album attendus.'); process.exit(1);
    }
    const titles = (Array.isArray(plan.titles) ? plan.titles : []).map(String);
    const pl = (n, s, p) => `${n} ${n > 1 ? p : s}`;
    say(`${i18n.t('tools.x_merged_under_x_x', albumartist, album, year ? ` (${year})` : ` ${i18n.t('tools.no_year')}`)}`);
    // 1. La pochette choisie : une image de la bibliothèque, ou celle d'une fiche du serveur (téléchargée)
    let coverFile = ''; let coverNote = ''; let coverData = null; let tmp = '';
    const cover = plan.cover || null;
    if (cover && cover.file) {
      const f = path.resolve(String(cover.file));
      const inside = (dir) => f.startsWith(path.resolve(dir) + path.sep);
      if (!/\.(jpe?g|png|webp)$/i.test(f) || !(inside(PROFILE.musicDir || config.MUSIC_DIR || '/') || inside(EMBEDDED_ART_DIR)) || !(await fs.pathExists(f))) {
        console.error(`Pochette refusée : ${f} (une image de la bibliothèque est attendue).`); process.exit(1);
      }
      coverFile = f; coverNote = f.startsWith(path.resolve(EMBEDDED_ART_DIR)) ? 'pochette intégrée à un des fichiers' : `pochette ${path.basename(f)}`;
    } else if (cover && cover.server) {
      try {
        const pm = require('../src/playlistManager')._player;
        const img = await pm.OPS[pm.target(PROFILE.id).server].art(String(cover.server), 1400);
        if (!img || !img.data.length || !/^image\//.test(img.type)) throw new Error('pas d\'image');
        coverData = img;
        tmp = path.join(require('os').tmpdir(), `pochette-${process.pid}.${/png/.test(img.type) ? 'png' : 'jpg'}`);
        await fs.writeFile(tmp, img.data); coverFile = tmp; coverNote = `pochette de la fiche ${LABEL}`;
        say(`${i18n.t('tools.cover_of_entry_x_x_downloaded', LABEL, cover.server)}`);
      } catch (e) { console.error(`Pochette de la fiche ${LABEL} introuvable (${e.message}).`); process.exit(1); }
    }
    // 2. Réunion dans Beets
    const args = [PROFILE.beetsConfig, String(keepId), ...otherIds.map(String),
      '--album', album, '--year', String(year), '--albumartist', albumartist, ...(coverFile ? ['--cover', coverFile] : []), ...(itemIds.length ? ['--items', itemIds.join(',')] : [])];
    let r;
    try {
      const { stdout } = await beetsScript('beets-merge-albums.py', args);
      r = JSON.parse(stdout.trim().split('\n').pop() || '{}');
    } catch (e) {
      const out = String(e.stdout || '').trim().split('\n').pop();
      let msg = String(e.stderr || e.message).trim().split('\n').pop();
      try { msg = JSON.parse(out).error || msg; } catch (x) { /* pas de bilan JSON */ }
      summary('error', i18n.t('tools.merge_impossible_in_beets'), { report: { did: [], untouched: i18n.t('tools.nothing_was_changed'), failed: [msg], next: i18n.t('tools.run_the_analysis_again_the_beets') } });
      process.exit(1);
    } finally { if (tmp) fs.remove(tmp).catch(() => {}); }
    say(`${i18n.t('tools.x_the_destination_album_x', pl(r.moved || 0, i18n.t('tools.track_joined'), i18n.t('tools.tracks_joined')), r.dir ? ` (${r.dir})` : '')}`);
    const failed = (r.failed || []).map((m) => `Non rangé : ${m}`);
    if (r.artError) failed.push(`Pochette non posée (${r.artError}).`);
    const renamedNote = (r.renamed || []).length ? ` Autre${r.renamed.length > 1 ? 's' : ''} pochette${r.renamed.length > 1 ? 's' : ''} du dossier renommée${r.renamed.length > 1 ? 's' : ''} (${r.renamed.join(', ')}) pour que ${LABEL} prenne la choisie (rien n'est supprimé).` : '';
    // 3. Vérification dans les fichiers eux-mêmes
    const beet = (...a) => execFileAsync('beet', ['-c', PROFILE.beetsConfig, ...a], { maxBuffer: 64 * 1024 * 1024 });
    const mine = [`album_id:${keepId}`];
    const { stdout: listed } = await beet('ls', '-f', '$path', ...mine).catch(() => ({ stdout: '' }));
    const files = listed.split('\n').filter(Boolean);
    let wrong = null;
    try {
      const { stdout } = await beet('-p', 'info', 'info', '-i', 'album', ...mine);
      const tags = stdout.split('\n').filter((l) => /^\s*album:/.test(l)).map((l) => l.replace(/^\s*album:\s*/, '').trim());
      if (tags.length) wrong = tags.filter((t) => t !== album).length;
    } catch (e) { /* vérification impossible : on le dit plus bas */ }
    if (wrong) failed.push(`${pl(wrong, 'fichier garde', 'fichiers gardent')} un autre nom d'album malgré la réécriture : vérifie qu'ils ne sont pas en lecture seule.`);
    const leftNote = (r.left || []).map((d) => ` L'ancien dossier ${d.dir} reste${d.files.length ? ` (il contient : ${d.files.join(', ')})` : ' (vide)'} : « Dossiers sans musique » (onglet Bibliothèque) le met de côté.`).join('');
    // 4. Le serveur : rescan, réunion des fiches Plex, pochette de la fiche gardée
    let fiches = [];
    try {
      const g = ((await fs.readJson(path.join(HEALTH_DIR, 'serverdupes.json'))).groups || []).find((x) => (x.fiches || []).some((f) => titles.includes(f.album)) && norm(x.artist) === norm(plan.artist || albumartist));
      fiches = g ? g.fiches : [];
    } catch (e) { /* résultat d'analyse absent */ }
    const backend = mediaServer.backend(SERVER);
    await backend.requestScan(LIB);
    say(`${i18n.t('tools.x_scan_requested', LABEL)}`);
    const keepTitle = String(plan.keepTitle || '');
    const merged = wrong === 0 || wrong === null ? await waitAndMergePlex(backend, fiches, (f) => (f.title === album ? 2 : f.title === keepTitle ? 1 : 0)) : { plexStep: '', failed: [], kept: null };
    failed.push(...merged.failed);
    let posterStep = '';
    if (SERVER === 'plex' && coverFile !== '' && merged.kept) {
      try {
        const data = coverData ? coverData.data : await fs.readFile(coverFile);
        await axios.post(`${plexBase()}/library/metadata/${merged.kept}/posters`, data, { params: { 'X-Plex-Token': config.PLEX_TOKEN }, headers: { 'Content-Type': coverData ? coverData.type : 'image/jpeg' }, timeout: 60000, maxBodyLength: Infinity });
        posterStep = ' Pochette envoyée à la fiche de Plex.';
      } catch (e) { failed.push(`Plex n'a pas accepté la pochette (${e.response?.status || e.message}) : dans Plex, sur l'album, « Modifier › Affiche ».`); }
    } else if (coverFile && SERVER !== 'plex') posterStep = ` ${LABEL} lit la pochette dans le dossier de l'album à son scan.`;
    const checked = wrong === 0 ? ' Vérifié dans les fichiers.' : wrong === null ? ' (Vérification des fichiers impossible ici.)' : '';
    summary(failed.length ? 'warn' : 'ok', failed.length ? i18n.t('tools.partly_done') : `${i18n.t('tools.album_x_merged', album)}`, { report: {
      did: [`${i18n.t('tools.x_merged_in_x_x_album', pl(files.length, 'morceau', 'morceaux'), album, year ? ` (${year})` : ` ${i18n.t('tools.no_year')}`, albumartist, coverNote ? `, ${coverNote}` : '', r.dir ? `dossier ${r.dir}` : i18n.t('tools.tags_rewritten'), checked, LABEL, merged.plexStep, posterStep, renamedNote)}`],
      untouched: `${i18n.t('tools.no_music_file_was_deleted_x', leftNote)}`, failed,
      next: `${i18n.t('tools.run_the_analysis_again_in_a', LABEL)}` } });
  },

  /** Album découpé par le serveur parce que les tags des fichiers diffèrent : Beets réécrit les tags de l'album, puis scan. */
  async reecrire() {
    requireServer();
    const album = option('--album');
    if (!album) { console.error('Album attendu.'); process.exit(1); }
    const rx = `^${album.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`;
    await execFileAsync('beet', ['-c', PROFILE.beetsConfig, 'write', '-f', `album::${rx}`], { maxBuffer: 64 * 1024 * 1024 });
    await mediaServer.backend(SERVER).requestScan(LIB);
    say(`${i18n.t('tools.tags_of_x_rewritten_from_beets', album, LABEL)}`);
    console.log(`@@résumé ${JSON.stringify({ level: 'ok', text: i18n.t('tools.tags_rewritten_2'), report: {
      did: [`${i18n.t('tools.the_tags_of_the_files_of', album, LABEL)}`],
      untouched: i18n.t('tools.no_file_was_moved_or_deleted_2'), failed: [],
      next: `${i18n.t('tools.run_the_analysis_again_in_a', LABEL)}` } })}`);
  },

  async scanner() {
    requireServer();
    await mediaServer.backend(SERVER).requestScan(LIB);
    say(`${i18n.t('tools.scan_requested_from_x_it_continues', LABEL, LABEL)}`);
    summary('ok', `${i18n.t('tools.scan_requested_from_x', LABEL)}`);
  },

  async actualiser() {
    requireServer();
    const text = norm(option('--recherche') || '');
    if (SERVER === 'navidrome') {
      await nd('startScan', { fullScan: true });
      say(i18n.t('tools.navidrome_reads_metadata_from_the_tags'));
      return summary('ok', i18n.t('tools.full_scan_requested_from_navidrome'));
    }
    if (!text) {
      if (SERVER === 'plex') await plex('get', `/library/sections/${LIB}/refresh`, { force: 1 });
      else await jf('post', `/Items/${LIB}/Refresh`, { params: { Recursive: true, MetadataRefreshMode: 'FullRefresh', ImageRefreshMode: 'FullRefresh', ReplaceAllMetadata: false, ReplaceAllImages: false } });
      say(`${i18n.t('tools.metadata_refresh_of_the_whole_library', LABEL)}`);
      return summary('ok', i18n.t('tools.refresh_of_the_whole_library_requested'));
    }
    const albums = (await serverAlbums()).filter((a) => norm(`${a.artist} ${a.album}`).includes(text));
    if (!albums.length) { say(`${i18n.t('tools.no_album_by_x_contains_x', LABEL, option('--recherche'))}`); return summary('warn', i18n.t('tools.no_album_found')); }
    for (const a of albums.slice(0, 50)) {
      if (SERVER === 'plex') await plex('put', `/library/metadata/${a.id}/refresh`, { force: 1 });
      else await jf('post', `/Items/${a.id}/Refresh`, { params: { Recursive: true, MetadataRefreshMode: 'FullRefresh', ImageRefreshMode: 'FullRefresh', ReplaceAllMetadata: true, ReplaceAllImages: true } });
      say(`  ↻ ${a.artist} — ${a.album}`);
    }
    if (albums.length > 50) say(`  ${i18n.t('tools.x_more_not_refreshed_narrow_the', albums.length - 50)}`);
    summary('ok', `${Math.min(albums.length, 50)} album(s) actualisé(s)`);
  },

  async entretien() {
    requireServer();
    const t = option('--tache') || '';
    const PLEX = { corbeille: ['put', `/library/sections/${LIB}/emptyTrash`, 'Corbeille vidée'], nettoyer: ['put', '/library/clean/bundles', 'Nettoyage des fichiers inutiles lancé'], optimiser: ['put', '/library/optimize', 'Optimisation de la base lancée', { async: 1 }] };
    if (SERVER === 'plex') {
      if (!PLEX[t]) throw new Error(`Tâche inconnue pour Plex : ${t} (corbeille, nettoyer, optimiser)`);
      const [m, r, label, params] = PLEX[t];
      await plex(m, r, params);
      say(`${label}.`);
      return summary('ok', label);
    }
    if (SERVER === 'jellyfin' || SERVER === 'emby') {
      const tasks = await jf('get', '/ScheduledTasks');
      const task = (tasks || []).find((x) => x.Key === t);
      if (!task) throw new Error(`${i18n.t(`tools.${SERVER}_task_not_found_x_available`, t, (tasks || []).map((x) => x.Key).join(', '))}`);
      await jf('post', `/ScheduledTasks/Running/${task.Id}`);
      say(`${i18n.t(`tools.task_x_started_in_${SERVER}`, task.Name)}`);
      return summary('ok', `${i18n.t('tools.task_x_started', task.Name)}`);
    }
    await nd('startScan', { fullScan: true });
    say(i18n.t('tools.full_scan_requested_from_navidrome_2'));
    summary('ok', i18n.t('tools.full_scan_requested'));
  },

  async playlists() {
    requireServer();
    const { playlists, skippedSmart } = await mediaServer.backend(SERVER).listPlaylists();
    playlists.forEach((p) => say(`  ${i18n.t('tools.x_x_x_track_s_2', p.count ? ' ' : '⚠', p.title, p.count)}`));
    if (skippedSmart) say(`  ${skippedSmart} playlist(s) intelligente(s) non comptée(s).`);
    const empty = playlists.filter((p) => !p.count).length;
    summary(empty ? 'warn' : 'ok', `${playlists.length} playlist(s)${empty ? `, ${empty} vide(s)` : ''}`, { count: empty });
  }
};

(async () => {
  if (!ACTIONS[action]) {
    console.log(require('fs').readFileSync(__filename, 'utf8').split('*/')[0].replace(/^#!.*\n'use strict';\n\/\*\*\n?/, '').replace(/^ \* ?/gm, ''));
    process.exit(action ? 1 : 0);
  }
  say(`${i18n.t('tools.x_profile_x_x', LABEL, PROFILE.name, SERVER !== 'navidrome' ? ` · ${i18n.t('server.library_x', LIB || '?')}` : '')}`);
  await ACTIONS[action]();
  process.exit(0);
})().catch((err) => { console.error(err.message); console.log(`@@résumé ${JSON.stringify({ level: 'error', text: err.message })}`); process.exit(1); });
