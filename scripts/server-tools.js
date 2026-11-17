#!/usr/bin/env node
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
const jf = (...a) => require('../src/jellyfin')._internals.jf(...a);
const nd = (...a) => require('../src/navidrome')._internals.sub(...a);
const list = (v) => (Array.isArray(v) ? v : v ? [v] : []);

function requireServer() {
  if (!mediaServer.isConfigured(SERVER)) { summary('error', `${LABEL} n'est pas configuré`); console.error(`${LABEL} n'est pas configuré (${mediaServer.backend(SERVER).envHint}).`); process.exit(1); }
  if (SERVER !== 'navidrome' && !LIB) { summary('error', 'Aucune bibliothèque choisie pour ce profil'); console.error(`Le profil « ${PROFILE.name} » n'a pas de bibliothèque ${LABEL} (Réglages › Bibliothèque).`); process.exit(1); }
}

/** Albums vus par le serveur : [{ artist, album, tracks, id }] */
async function serverAlbums() {
  const out = [];
  if (SERVER === 'plex') {
    for (let start = 0; ; start += 500) {
      const c = await plex('get', `/library/sections/${LIB}/all`, { type: 9, 'X-Plex-Container-Start': start, 'X-Plex-Container-Size': 500 });
      const page = c.Metadata || [];
      page.forEach((m) => out.push({ id: String(m.ratingKey), artist: m.parentTitle || '', album: m.title || '', tracks: Number(m.leafCount) || 0 }));
      if (page.length < 500) break;
    }
  } else if (SERVER === 'jellyfin') {
    for (let start = 0; ; start += 500) {
      const data = await jf('get', '/Items', { params: { ParentId: LIB, IncludeItemTypes: 'MusicAlbum', Recursive: true, Fields: 'ChildCount', StartIndex: start, Limit: 500 } });
      const page = data?.Items || [];
      page.forEach((m) => out.push({ id: m.Id, artist: m.AlbumArtist || (m.AlbumArtists || [])[0]?.Name || '', album: m.Name || '', tracks: Number(m.ChildCount) || 0 }));
      if (page.length < 500) break;
    }
  } else {
    for (let offset = 0; ; offset += 500) {
      const body = await nd('getAlbumList2', { type: 'alphabeticalByName', size: 500, offset });
      const page = list(body.albumList2?.album);
      page.forEach((m) => out.push({ id: m.id, artist: m.artist || '', album: m.name || '', tracks: Number(m.songCount) || 0 }));
      if (page.length < 500) break;
    }
  }
  return out;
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
    say(`${LABEL} répond. Bibliothèques musicales : ${all.map((s) => s.title).join(', ') || 'aucune'}.`);
    if (SERVER !== 'navidrome') say(mine ? `Bibliothèque du profil : « ${mine.title} ».` : `⚠ La bibliothèque du profil (${LIB}) n'existe plus dans ${LABEL}.`);
    const albums = await serverAlbums();
    say(`${albums.length} album(s), ${albums.reduce((n, a) => n + a.tracks, 0)} morceau(x) vus par ${LABEL}.`);
    if (SERVER === 'navidrome') {
      const st = await require('../src/navidrome').checkRealPath();
      say(st && st.state === 'ok' ? '« Report Real Path » est activé.' : `⚠ « Report Real Path » : ${st?.message || 'pas vérifiable'}.`);
    }
    summary(SERVER !== 'navidrome' && !mine ? 'warn' : 'ok', `${LABEL} connecté · ${albums.length} albums`);
  },

  async comparer() {
    requireServer();
    say(`Lecture des albums de ${LABEL} et de Beets…`);
    const [srv, beets] = await Promise.all([serverAlbums(), beetsAlbums()]);
    const srvMap = new Map();
    for (const a of srv) { const k = keyOf(a.artist, a.album); if (!srvMap.has(k)) srvMap.set(k, []); srvMap.get(k).push(a); }
    const notOnServer = [...beets].filter(([k]) => !srvMap.has(k)).map(([, a]) => a);
    const notInBeets = [...srvMap].filter(([k]) => !beets.has(k)).map(([, l]) => l[0]);
    const counts = [...beets].filter(([k]) => srvMap.has(k)).map(([k, a]) => ({ ...a, server: srvMap.get(k).reduce((n, s) => n + s.tracks, 0) })).filter((a) => a.server !== a.tracks);
    say(`\n■ Dans Beets mais pas dans ${LABEL} : ${notOnServer.length}`);
    notOnServer.slice(0, 300).forEach((a) => say(`  ${a.artist} — ${a.album}  (${a.tracks} morceau(x), ${[...a.dirs][0]})`));
    say(`\n■ Dans ${LABEL} mais pas dans Beets : ${notInBeets.length}`);
    notInBeets.slice(0, 300).forEach((a) => say(`  ${a.artist} — ${a.album}  (${a.tracks} morceau(x))`));
    say(`\n■ Nombre de morceaux différent : ${counts.length}`);
    counts.slice(0, 300).forEach((a) => say(`  ${a.artist} — ${a.album}  : Beets ${a.tracks}, ${LABEL} ${a.server}`));
    if (notOnServer.length) say(`\nAlbums absents de ${LABEL} : lance « Scanner ». S'ils restent absents, vérifie que ${LABEL} voit bien ce dossier.`);
    if (notInBeets.length) say('Albums inconnus de Beets : lance « Fichiers hors Beets » (bibliothèque) ou « Entrées fantômes ».');
    const n = notOnServer.length + notInBeets.length + counts.length;
    summary(n ? 'warn' : 'ok', n ? `${notOnServer.length} absent(s) de ${LABEL}, ${notInBeets.length} inconnu(s) de Beets, ${counts.length} compte(s) différent(s)` : `Beets et ${LABEL} concordent (${beets.size} albums)`, { count: n });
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
    // Résultat détaillé pour la page Outils (vue « Résultat » : fiches, cause probable, suite)
    try {
      const dir = process.env.LIBRARY_HEALTH_DIR || path.join(__dirname, '..', 'data', 'library-health');
      await fs.ensureDir(dir);
      await fs.writeJson(path.join(dir, 'serverdupes.json'), { createdAt: new Date().toISOString(), profile: PROFILE.id, server: SERVER, label: LABEL,
        groups: dups.map((l) => ({ artist: l[0].artist, album: l[0].album, fiches: l.map((a) => ({ id: a.id, tracks: a.tracks, artist: a.artist, dirs: a.dirs || [] })) })) }, { spaces: 1 });
    } catch (e) { /* résultat détaillé facultatif */ }
    dups.forEach((l) => {
      say(`■ ${l[0].artist} — ${l[0].album} : ${l.length} fiches`);
      l.forEach((a) => say(`   #${a.id}  artiste « ${a.artist} »  ${a.tracks} morceau(x)${a.dirs && a.dirs.length ? `  ${a.dirs.join(' ; ')}` : ''}`));
    });
    if (dups.length) say(SERVER === 'plex'
      ? '\nCause la plus fréquente : les morceaux sont rangés en plusieurs entités. Lance « Albums éclatés » (bibliothèque) ; pour fusionner seulement les fiches Plex : « Fusion des albums en double (Plex) ».'
      : `\nCause la plus fréquente : les morceaux sont rangés en plusieurs entités (tags différents). Lance « Albums éclatés » (bibliothèque) ; ${LABEL} n'a pas de fusion de fiches.`);
    summary(dups.length ? 'warn' : 'ok', dups.length ? `${dups.length} album${dups.length > 1 ? 's' : ''} en plusieurs fiches dans ${LABEL}` : `Aucun album en double dans ${LABEL}`, { count: dups.length });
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
    say(`« ${album} » : artiste d'album « ${keep} » pour tous ses morceaux.`);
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
      summary('error', 'Album introuvable dans Beets', { report: { did: [], untouched: 'Rien n\'a été modifié.',
        failed: [`Beets ne connaît aucun morceau de « ${album} » avec l'artiste « ${keep} » ou ${others.map((o) => `« ${o} »`).join(', ')}.`],
        next: 'Lance « Fichiers hors Beets » (onglet Bibliothèque) : ces fichiers ne sont sans doute pas dans Beets.' } });
      process.exit(1);
    }
    await beet('write', '-f', ...mine);
    say(`${pl(files.length, 'fichier réécrit', 'fichiers réécrits')}.`);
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
      const dir = process.env.LIBRARY_HEALTH_DIR || path.join(__dirname, '..', 'data', 'library-health');
      const g = ((await fs.readJson(path.join(dir, 'serverdupes.json'))).groups || []).find((x) => x.album === album);
      fiches = g ? g.fiches : [];
      serverTracks = fiches.reduce((n, f) => n + (Number(f.tracks) || 0), 0);
    } catch (e) { /* résultat d'analyse absent */ }
    const outside = Math.max(0, serverTracks - files.length);
    const backend = mediaServer.backend(SERVER);
    await backend.requestScan(LIB);
    say(`Scan de ${LABEL} demandé.`);
    const failed = [];
    // Plex : un scan ne rattache pas à un autre artiste un morceau déjà classé. Une fois le scan fini, les fiches sont
    // actualisées (Plex relit les tags) ; si elles restent séparées, elles sont fusionnées (les fichiers sont maintenant identiques).
    let plexStep = '';
    if (SERVER === 'plex' && wrong !== null && !wrong && fiches.length > 1) {
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      const waitScan = async () => { await sleep(3000); for (let i = 0; i < 60; i++) { if ((await backend.isScanning(LIB).catch(() => false)) !== true) return; await sleep(3000); } };
      const alive = async () => (await Promise.all(fiches.map(async (f) => {
        try { const m = (await plex('get', `/library/metadata/${f.id}`)).Metadata?.[0]; return m && Number(m.leafCount) > 0 ? { id: String(f.id), artist: m.parentTitle || '', tracks: Number(m.leafCount) } : null; } catch (e) { return null; }
      }))).filter(Boolean);
      say('Attente de la fin du scan…'); await waitScan();
      let left = await alive();
      if (left.length > 1) {
        say(`Actualisation des ${left.length} fiches dans Plex…`);
        for (const f of left) await plex('put', `/library/metadata/${f.id}/refresh`, { force: 1 }).catch(() => {});
        await waitScan(); await sleep(5000);
        left = await alive();
      }
      if (left.length > 1) {
        left.sort((a, b) => (b.artist === keep) - (a.artist === keep) || b.tracks - a.tracks);
        const [target, ...rest] = left;
        try {
          await plex('put', `/library/metadata/${target.id}/merge`, { ids: rest.map((f) => f.id).join(',') });
          say(`Fiches fusionnées dans Plex (fiche #${target.id}).`);
          plexStep = ` Les ${left.length} fiches de Plex ont été fusionnées en une.`;
        } catch (e) {
          failed.push(`Plex n'a pas accepté la fusion des fiches (${e.response?.status || e.message}). Dans Plex, sélectionne les deux albums puis « Fusionner ».`);
        }
      } else plexStep = ' Plex a réuni les fiches.';
    }
    if (wrong) failed.push(`${pl(wrong, 'fichier garde', 'fichiers gardent')} un autre artiste d'album malgré la réécriture : vérifie qu'ils ne sont pas en lecture seule.`);
    if (outside) failed.push(`${pl(outside, 'morceau vu', 'morceaux vus')} par ${LABEL} ${outside > 1 ? 'ne sont' : 'n\'est'} pas dans Beets, donc pas ${outside > 1 ? 'modifiés' : 'modifié'} : lance « Fichiers hors Beets » (onglet Bibliothèque).`);
    const checked = wrong === 0 ? ' Vérifié dans les fichiers.' : wrong === null ? ' (Vérification des fichiers impossible ici.)' : '';
    summary(failed.length ? 'warn' : 'ok', failed.length ? 'Fait en partie' : `Artiste « ${keep} » pour tout l'album`, { report: {
      did: [`${pl(files.length, 'morceau', 'morceaux')} de « ${album} » : artiste d'album « ${keep} », tags des fichiers réécrits.${checked} ${LABEL} a été rescanné.${plexStep}`],
      untouched: 'Aucun fichier n\'a été supprimé.', failed,
      next: `Relance l'analyse dans une minute, le temps que ${LABEL} termine son scan. S'il reste une fiche vide, vide la corbeille de ${LABEL}.` } });
  },

  /** Album découpé par le serveur parce que les tags des fichiers diffèrent : Beets réécrit les tags de l'album, puis scan. */
  async reecrire() {
    requireServer();
    const album = option('--album');
    if (!album) { console.error('Album attendu.'); process.exit(1); }
    const rx = `^${album.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`;
    await execFileAsync('beet', ['-c', PROFILE.beetsConfig, 'write', '-f', `album::${rx}`], { maxBuffer: 64 * 1024 * 1024 });
    await mediaServer.backend(SERVER).requestScan(LIB);
    say(`Tags de « ${album} » réécrits depuis Beets. Scan de ${LABEL} demandé.`);
    console.log(`@@résumé ${JSON.stringify({ level: 'ok', text: 'Tags réécrits', report: {
      did: [`Les tags des fichiers de « ${album} » ont été réécrits d'après Beets. ${LABEL} a été rescanné.`],
      untouched: 'Aucun fichier n\'a été déplacé ni supprimé.', failed: [],
      next: `Relance l'analyse dans une minute, le temps que ${LABEL} termine son scan.` } })}`);
  },

  async scanner() {
    requireServer();
    await mediaServer.backend(SERVER).requestScan(LIB);
    say(`Scan demandé à ${LABEL}. Il se poursuit dans ${LABEL} (quelques secondes à quelques minutes).`);
    summary('ok', `Scan demandé à ${LABEL}`);
  },

  async actualiser() {
    requireServer();
    const text = norm(option('--recherche') || '');
    if (SERVER === 'navidrome') {
      await nd('startScan', { fullScan: true });
      say('Navidrome lit les métadonnées dans les tags : scan complet demandé.');
      return summary('ok', 'Scan complet demandé à Navidrome');
    }
    if (!text) {
      if (SERVER === 'plex') await plex('get', `/library/sections/${LIB}/refresh`, { force: 1 });
      else await jf('post', `/Items/${LIB}/Refresh`, { params: { Recursive: true, MetadataRefreshMode: 'FullRefresh', ImageRefreshMode: 'FullRefresh', ReplaceAllMetadata: false, ReplaceAllImages: false } });
      say(`Actualisation des métadonnées de toute la bibliothèque demandée à ${LABEL} (peut être long).`);
      return summary('ok', 'Actualisation de toute la bibliothèque demandée');
    }
    const albums = (await serverAlbums()).filter((a) => norm(`${a.artist} ${a.album}`).includes(text));
    if (!albums.length) { say(`Aucun album de ${LABEL} ne contient « ${option('--recherche')} ».`); return summary('warn', 'Aucun album trouvé'); }
    for (const a of albums.slice(0, 50)) {
      if (SERVER === 'plex') await plex('put', `/library/metadata/${a.id}/refresh`, { force: 1 });
      else await jf('post', `/Items/${a.id}/Refresh`, { params: { Recursive: true, MetadataRefreshMode: 'FullRefresh', ImageRefreshMode: 'FullRefresh', ReplaceAllMetadata: true, ReplaceAllImages: true } });
      say(`  ↻ ${a.artist} — ${a.album}`);
    }
    if (albums.length > 50) say(`  … ${albums.length - 50} autres non actualisés : précise la recherche.`);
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
    if (SERVER === 'jellyfin') {
      const tasks = await jf('get', '/ScheduledTasks');
      const task = (tasks || []).find((x) => x.Key === t);
      if (!task) throw new Error(`Tâche Jellyfin introuvable : ${t}. Disponibles : ${(tasks || []).map((x) => x.Key).join(', ')}`);
      await jf('post', `/ScheduledTasks/Running/${task.Id}`);
      say(`Tâche « ${task.Name} » lancée dans Jellyfin.`);
      return summary('ok', `Tâche « ${task.Name} » lancée`);
    }
    await nd('startScan', { fullScan: true });
    say('Scan complet demandé à Navidrome.');
    summary('ok', 'Scan complet demandé');
  },

  async playlists() {
    requireServer();
    const { playlists, skippedSmart } = await mediaServer.backend(SERVER).listPlaylists();
    playlists.forEach((p) => say(`  ${p.count ? ' ' : '⚠'} ${p.title}  (${p.count} morceau(x))`));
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
  say(`${LABEL} · profil « ${PROFILE.name} »${SERVER !== 'navidrome' ? ` · bibliothèque ${LIB || '?'}` : ''}`);
  await ACTIONS[action]();
  process.exit(0);
})().catch((err) => { console.error(err.message); console.log(`@@résumé ${JSON.stringify({ level: 'error', text: err.message })}`); process.exit(1); });
