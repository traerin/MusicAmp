/**
 * Post-traitement d'un téléchargement terminé :
 *   1. repérer le fichier / dossier téléchargé (morceau seul : isolé dans son propre dossier, tags préparés),
 *   2. l'importer dans la bibliothèque avec Beets,
 *   3. (secours) le déplacer à la main si Beets ne l'a pas fait,
 *   4. nettoyer le dossier temporaire,
 *   5. déclencher un scan Plex / Jellyfin (selon le profil) et prévenir l'utilisateur sur Telegram.
 */
const i18n = require('./i18n');
const path = require('path');
const crypto = require('crypto');
const fs = require('fs-extra');
const { execFile } = require('child_process');
const { promisify } = require('util');
const config = require('./config');
const { log } = require('./logger');
const { stripAccents, insideDownloads, isUnsafeRemotePath } = require('./helpers');
const { sendTelegramMessage } = require('./telegramBot');

const execFileAsync = promisify(execFile);

const profiles = require('./libraryProfiles'); // bibliothèque (Plex ou Jellyfin) + dossier + config Beets du profil actif
const mediaServer = require('./mediaServer'); // Plex ou Jellyfin, selon le profil
const AUDIO_FILE_REGEX = /\.(mp3|flac|wav|aiff?|m4a|aac|ogg)$/i;
const SINGLE_TRACK_DIRS = ['SingleTracks', 'Singles']; // noms « génériques », pas de vrai dossier d'album

// =============================================================================
// SERVEUR MULTIMÉDIA (Plex ou Jellyfin, selon le profil : voir mediaServer.js)
// =============================================================================

/**
 * Demande au serveur multimédia du profil (Plex ou Jellyfin) de rescanner sa bibliothèque musicale (ignoré s'il n'est pas configuré).
 *
 * Plex ignore une demande de scan qui arrive pendant qu'il scanne déjà cette bibliothèque. Quand deux albums se
 * terminent presque en même temps, le second scan demandé était donc perdu et l'album n'apparaissait pas dans Plex.
 * D'où le « scan de rattrapage » : si un scan est en cours, ou si un autre a été demandé il y a peu, on attend que
 * le serveur ait fini puis on relance un seul scan, qui trouve tout ce qui est arrivé entre-temps. Même chose pour Jellyfin.
 */
const CATCH_UP = {
  recentMs: 10 * 60 * 1000, // au-delà de 10 min, un scan demandé avant est forcément fini
  checkEveryMs: Number(process.env.PLEX_CATCHUP_CHECK_MS) || 20 * 1000, // on regarde toutes les 20 s si le serveur a fini
  maxWaitMs: 30 * 60 * 1000 // au-delà, on relance quand même
};
const lastScanAt = new Map(); // « serveur:bibliothèque » -> heure du dernier scan demandé
const catchUpPending = new Set(); // bibliothèques qui ont déjà un scan de rattrapage prévu

/** Bibliothèque visée par un profil : { server, label, id, key, backend }. */
function scanTarget(profile) {
  const server = mediaServer.serverOf(profile);
  // Navidrome scanne toutes ses bibliothèques à la fois : un seul scan (et un seul rattrapage) pour tous ses profils
  const key = server === 'navidrome' ? 'navidrome:*' : `${server}:${profile.sectionId}`;
  return { server, label: mediaServer.labelOf(server), id: profile.sectionId, key, backend: mediaServer.backend(server) };
}

/** Attend la fin du scan en cours, puis relance un scan (un seul par bibliothèque, même si plusieurs albums arrivent). */
function scheduleCatchUp(target) {
  if (catchUpPending.has(target.key)) return;
  catchUpPending.add(target.key);
  const startedAt = Date.now();
  const tick = async () => {
    const scanning = await target.backend.isScanning(target.id);
    if (scanning !== false && Date.now() - startedAt < CATCH_UP.maxWaitMs) { setTimeout(tick, CATCH_UP.checkEveryMs).unref?.(); return; }
    catchUpPending.delete(target.key); // avant le scan : un album qui arrive pendant ce scan en prévoira un autre
    lastScanAt.set(target.key, Date.now());
    try {
      await target.backend.requestScan(target.id);
      log(`${i18n.t('log.x_catch_up_scan_triggered_albums', target.label)}`);
    } catch (err) {
      log(`${i18n.t('log.x_error_during_the_catch_up', target.label, err.message)}`);
    }
  };
  setTimeout(tick, CATCH_UP.checkEveryMs).unref?.();
}

/**
 * Durée d'un scan, mesurée sur les scans précédents (le serveur dit quand il a fini) : sert à regrouper les scans (voir scanAfterImports).
 * Une minute tant qu'aucun scan n'a été mesuré. Une mesure par serveur (Plex et Jellyfin ne scannent pas à la même vitesse).
 */
const scanDurations = new Map(); // serveur -> durée (ms)
const scanDurationOf = (server) => scanDurations.get(server) || 60 * 1000;
const measuring = new Set();
function measureScan(target) {
  if (measuring.has(target.key)) return;
  measuring.add(target.key);
  const startedAt = Date.now();
  let seen = false; // le serveur met parfois une seconde à signaler le scan
  const tick = async () => {
    const scanning = await target.backend.isScanning(target.id);
    if (scanning === true) seen = true;
    const elapsed = Date.now() - startedAt;
    if (scanning === null || elapsed > CATCH_UP.maxWaitMs || (!seen && elapsed > 15000)) { measuring.delete(target.key); return; }
    if (scanning) { setTimeout(tick, 5000).unref?.(); return; }
    measuring.delete(target.key);
    scanDurations.set(target.server, Math.round(scanDurationOf(target.server) * 0.5 + elapsed * 0.5)); // moyenne glissante : suit les changements sans à-coups
  };
  setTimeout(tick, 2000).unref?.();
}

async function triggerLibraryScan(profile = profiles.current()) {
  const target = scanTarget(profile);
  if (!target.backend.isConfigured()) return false;
  // Scan précédent sans doute pas encore fini (au cas où le serveur ne dirait pas qu'il scanne) : durée mesurée d'un scan + 30 s
  const recent = Date.now() - (lastScanAt.get(target.key) || 0) < Math.min(CATCH_UP.recentMs, scanDurationOf(target.server) + 30000);
  const busy = (await target.backend.isScanning(target.id)) === true;
  lastScanAt.set(target.key, Date.now());
  try {
    await target.backend.requestScan(target.id);
    log(`${i18n.t('log.x_library_scan_triggered_successfully', target.label)}`);
    const plugins = require('./plugins');
    if (target.server === 'plex') plugins.emit('plex:scan', { library: String(target.id), profile: profile.name || '' });
    plugins.emit('library:scan', { server: target.server, library: String(target.id), profile: profile.name || '' });
    try { require('./playerLibrary').libraryChanged(); } catch (e) { /* lecteur indisponible : rien à oublier */ }
    measureScan(target);
    if (busy || recent) {
      log(`${i18n.t('log.x_x_a_catch_up_scan', target.label, busy ? i18n.t('server.a_scan_was_already_in_progress') : i18n.t('server.another_scan_was_requested_recently'), target.label)}`);
      scheduleCatchUp(target);
    }
    return true;
  } catch (err) {
    log(`${i18n.t('log.x_error_during_the_x_scan', target.label, target.label, err.message)}`);
    return false;
  }
}

/**
 * Scan après un import : regroupé avec les téléchargements sur le point de finir.
 *
 * Plutôt que de scanner tout de suite, on regarde les téléchargements en cours : si l'un d'eux finira avant qu'un scan
 * ait eu le temps de se faire (durée mesurée des scans), ou si un autre import Beets attend son tour, on patiente, puis
 * on regarde de nouveau, et ainsi de suite. Un seul scan part quand plus rien n'est imminent. Au plus 5 min d'attente,
 * pour qu'un album déjà rangé finisse toujours par apparaître dans Plex / Jellyfin. Le scan de rattrapage reste le filet de sécurité.
 */
const HOLD = {
  firstCheckMs: Number(process.env.PLEX_HOLD_FIRST_MS) || 3000,  // laisse l'import en cours se terminer
  checkEveryMs: Number(process.env.PLEX_HOLD_CHECK_MS) || 10 * 1000,
  maxMs: Number(process.env.PLEX_HOLD_MAX_MS) || 5 * 60 * 1000,
  minWindowMs: 30 * 1000, maxWindowMs: 5 * 60 * 1000 // fenêtre « bientôt fini » : durée d'un scan, bornée
};
const heldScans = new Map(); // « serveur:bibliothèque » -> { profile, since }
let beetsPending = 0; // imports Beets en cours ou en attente (voir processWithBeets)

/** Ce qui va bientôt arriver dans la bibliothèque : imports en attente et téléchargements qui finiront dans la fenêtre. */
function imminentWork(server = 'plex') {
  if (beetsPending > 0) return `${beetsPending} import${beetsPending > 1 ? 's' : ''} Beets en cours`;
  const windowMs = Math.min(HOLD.maxWindowMs, Math.max(HOLD.minWindowMs, scanDurationOf(server)));
  let items = [];
  try { items = require('./downloader').getFormattedDownloadsState(); } catch (err) { return null; }
  let soonest = null;
  for (const g of items) {
    if (g.status !== 'downloading' || g.queued || !(g.totalBytes > 0)) continue; // en file chez la source : impossible de savoir quand
    const leftBytes = Math.max(0, g.totalBytes - (g.bytes || 0));
    const leftMs = leftBytes === 0 ? 0 : g.speed > 0 ? (leftBytes / g.speed) * 1000 : Infinity;
    if (leftMs <= windowMs && (!soonest || leftMs > soonest.leftMs)) soonest = { title: g.metaTitle || g.title, leftMs };
  }
  return soonest ? `« ${soonest.title} » finit dans ~${Math.max(1, Math.round(soonest.leftMs / 1000))} s` : null;
}

function scanAfterImports(profile = profiles.current()) {
  const target = scanTarget(profile);
  if (!target.backend.isConfigured()) return;
  if (heldScans.has(target.key)) return; // un scan est déjà prévu : il couvrira cet album aussi
  heldScans.set(target.key, { profile, since: Date.now() });
  let lastReason = '';
  const tick = async () => {
    const held = heldScans.get(target.key);
    const reason = imminentWork(target.server);
    if (reason && Date.now() - held.since < HOLD.maxMs) {
      if (reason !== lastReason) log(`${i18n.t('log.x_scan_put_on_hold_x', target.label, reason)}`);
      lastReason = reason;
      setTimeout(tick, HOLD.checkEveryMs).unref?.();
      return;
    }
    heldScans.delete(target.key); // avant le scan : un album rangé pendant celui-ci en prévoira un autre
    await triggerLibraryScan(held.profile);
  };
  setTimeout(tick, HOLD.firstCheckMs).unref?.();
}

// =============================================================================
// OUTILS FICHIERS
// =============================================================================

/**
 * Renomme les fichiers d'un dossier pour retirer accents et caractères
 * spéciaux (qui posent problème à Beets / aux NAS).
 */
async function sanitizeFolder(dirPath) {
  try {
    const taken = new Set((await fs.readdir(dirPath)).map((name) => name.toLowerCase())); // noms déjà présents
    for (const file of await fs.readdir(dirPath)) {
      // Les lettres de toutes les écritures sont conservées (japonais, cyrillique…) : seuls accents latins et symboles partent
      let cleanName = stripAccents(file)
        .replace(/[’']/g, "'")
        .replace(/[^\p{L}\p{N}\p{M}.\-_\s'()]/gu, '')
        .trim();

      const ext = path.extname(file);
      // Rien d'exploitable (« .flac » seul) : on garde le nom d'origine plutôt que de le perdre
      if (!cleanName || cleanName === ext || cleanName.toLowerCase() === ext.toLowerCase()) continue;
      if (file === cleanName) continue;

      // Jamais d'écrasement : « Café.mp3 » et « Cafe.mp3 » donnent « Cafe.mp3 » et « Cafe (2).mp3 »
      if (taken.has(cleanName.toLowerCase())) {
        const base = path.basename(cleanName, path.extname(cleanName));
        const cleanExt = path.extname(cleanName);
        let n = 2;
        while (taken.has(`${base} (${n})${cleanExt}`.toLowerCase())) n++;
        cleanName = `${base} (${n})${cleanExt}`;
      }
      await fs.rename(path.join(dirPath, file), path.join(dirPath, cleanName));
      taken.delete(file.toLowerCase());
      taken.add(cleanName.toLowerCase());
    }
  } catch (err) {
    log(`${i18n.t('log.sanitization_error_x', err.message)}`);
  }
}

/** Nom comparable : même caractère accentué écrit « é » ou « e + accent » (Mac/Linux), casse ignorée. */
const sameName = (value) => String(value || '').normalize('NFC').toLowerCase();
/** Nom très tolérant : sans accents ni ponctuation (« / » devenu « _ », etc.). */
const looseName = (value) => stripAccents(String(value || '').normalize('NFC')).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');

/**
 * Cherche un fichier par son nom dans `dir` et tous ses sous-dossiers.
 * Comparaison exacte d'abord (à l'accent près, quelle que soit son écriture), puis plus tolérante.
 */
async function findFileRecursively(dir, targetFilename) {
  const wanted = sameName(path.basename(targetFilename));
  const wantedLoose = looseName(path.basename(targetFilename));
  let loose = null;

  const walk = async (folder) => {
    try {
      for (const entry of await fs.readdir(folder, { withFileTypes: true })) {
        const fullPath = path.join(folder, entry.name);
        if (entry.isDirectory()) {
          const found = await walk(fullPath);
          if (found) return found;
        } else if (entry.isFile()) {
          if (sameName(entry.name) === wanted) return fullPath;
          if (!loose && wantedLoose && looseName(entry.name) === wantedLoose) loose = fullPath;
        }
      }
    } catch (e) {
      // dossier illisible : on l'ignore
    }
    return null;
  };

  return (await walk(dir)) || loose;
}

/** Le fichier peut apparaître quelques secondes après « terminé » côté slskd : on réessaie brièvement. */
async function findFileWithRetry(dir, targetFilename, attempts = 4, delayMs = 2000) {
  for (let attempt = 1; attempt <= attempts; attempt++) {
    const found = await findFileRecursively(dir, targetFilename);
    if (found) return found;
    if (attempt < attempts) await new Promise((resolve) => setTimeout(resolve, delayMs));
  }
  return null;
}

// =============================================================================
// ÉTAPES DU TRAITEMENT
// =============================================================================

/**
 * Morceau seul : on le sort de son dossier de téléchargement et on le met seul dans un dossier à lui
 * (DOWNLOADS_DIR/_import/<id>/), avant Beets.
 *
 * Pourquoi : plusieurs morceaux d'un même album téléchargés un par un (import par lot, par exemple) arrivent dans le même
 * dossier. Avant, Beets était lancé sur tout ce dossier puis le dossier était supprimé : le premier import emportait les
 * autres morceaux déjà arrivés (rangés avec lui, mais leur propre import ne les trouvait plus : « Non rangé »), et
 * supprimait ceux arrivés pendant l'import (perdus).
 * @returns {Promise<{file: string, dir: string, sourceDir: string} | null>} null si le fichier est introuvable
 */
const STAGING_DIR = '_import';
async function isolateTrack(target, filename) {
  let file = null;
  if ((await fs.stat(target)).isFile()) file = target;
  else if (filename) file = await findFileRecursively(target, filename);
  if (!file && filename) file = await findFileWithRetry(config.DOWNLOADS_DIR, filename, 2, 1000); // rangé ailleurs par slskd
  if (!file) return null;
  const dir = path.join(config.DOWNLOADS_DIR, STAGING_DIR, `${Date.now()}-${crypto.randomBytes(4).toString('hex')}`);
  await fs.ensureDir(dir);
  const staged = path.join(dir, path.basename(file));
  await fs.move(file, staged);
  return { file: staged, dir, sourceDir: path.dirname(file) };
}

/**
 * Où slskd a déposé un fichier terminé : downloads/<dossier distant>/<fichier>, sinon cherché dans tout le dossier de téléchargement.
 * @param {string} rawFilename chemin distant (Soulseek, avec « \\ » ou « / »)
 * @returns {Promise<string|null>}
 */
async function locateDownloaded(rawFilename) {
  const parts = String(rawFilename || '').split(/[\\/]+/).filter(Boolean);
  const name = parts[parts.length - 1];
  const folder = parts[parts.length - 2];
  if (!name || isUnsafeRemotePath(rawFilename)) return null;
  if (folder) {
    const direct = path.join(config.DOWNLOADS_DIR, folder, name);
    if (await fs.pathExists(direct)) return direct;
  }
  return findFileWithRetry(config.DOWNLOADS_DIR, name, 2, 1000);
}

/** « 07 - Titre.flac » : même nommage que les pistes rangées par Beets (format par défaut « $track - $title »). */
async function placeInAlbumFolder(file, slot, title) {
  try {
    const safe = (s) => String(s || '').replace(/[\\/:*?"<>|]+/g, '_').replace(/\s+/g, ' ').trim();
    const ext = path.extname(file);
    const number = String(Number(slot.track) || 0).padStart(2, '0');
    let dest = path.join(slot.albumDir, `${number} - ${safe(title) || path.basename(file, ext)}${ext}`);
    let n = 2;
    while (await fs.pathExists(dest)) dest = path.join(slot.albumDir, `${number} - ${safe(title)} (${n++})${ext}`);
    await fs.move(file, dest);
    log(`${i18n.t('log.missing_track_filed_in_its_album', dest)}`);
    return dest;
  } catch (err) {
    log(`${i18n.t('log.can_t_file_the_track_in', err.message)}`);
    return null;
  }
}

/**
 * Après l'import d'un morceau isolé : supprime son ancien dossier de téléchargement s'il ne contient plus de musique
 * (pochette, .nfo… restants). Un dossier où d'autres morceaux attendent encore leur import est laissé tel quel.
 */
async function removeIfNoAudioLeft(dir) {
  const root = path.resolve(config.DOWNLOADS_DIR);
  const target = path.resolve(dir);
  if (target === root || !target.startsWith(root + path.sep) || path.basename(target) === STAGING_DIR) return;
  try {
    const entries = await fs.readdir(target, { withFileTypes: true });
    if (entries.some((e) => e.isDirectory() || AUDIO_FILE_REGEX.test(e.name))) return;
    await fs.remove(target);
    log(`${i18n.t('log.empty_download_folder_cleaned_x', target)}`);
  } catch (e) { /* déjà supprimé ou illisible : rien à faire */ }
}

/**
 * Détermine ce qu'il faut importer : le dossier téléchargé, ou le fichier seul.
 * Peut renvoyer DOWNLOADS_DIR lui-même si on ne retrouve rien (album).
 */
async function resolveImportTarget(tracked) {
  const { parentDir, mode, filename } = tracked;
  const folder = insideDownloads(config.DOWNLOADS_DIR, parentDir); // null : pas de dossier, ou hors du dossier de téléchargement
  let target = '';

  // 1. Dossier de l'album/du morceau tel que slskd l'a créé
  if (folder && !SINGLE_TRACK_DIRS.includes(parentDir) && await fs.pathExists(folder)) {
    target = folder;
  }

  // 2. Sinon, on le cherche
  if (!target) {
    if (mode === 'album' && parentDir) {
      if (folder && await fs.pathExists(folder)) {
        target = folder;
      } else {
        const found = await findFileRecursively(config.DOWNLOADS_DIR, filename);
        target = found ? path.dirname(found) : config.DOWNLOADS_DIR;
      }
    } else {
      const found = await findFileWithRetry(config.DOWNLOADS_DIR, filename);
      target = found || path.join(folder || config.DOWNLOADS_DIR, path.basename(String(filename || '')));
    }
  }

  // 3. Dernier recours si le chemin n'existe toujours pas
  if (!(await fs.pathExists(target))) {
    const found = await findFileRecursively(config.DOWNLOADS_DIR, filename);
    if (found) target = mode === 'track' ? found : path.dirname(found);
  }

  return target;
}

/**
 * Artiste / album connus pour ce téléchargement. Si les métadonnées sont
 * incomplètes, on tente de les deviner d'après le nom du dossier
 * (« Artiste - Album » ou « Année - Artiste - Album »).
 */
function resolveArtistAlbum(tracked) {
  let artist = tracked.meta?.artist || tracked.artist || '';
  let album = tracked.meta?.album || tracked.album || '';
  const { parentDir } = tracked;

  if ((!artist || !album) && parentDir && parentDir.includes(' - ')) {
    const parts = parentDir.split(' - ');
    if (parts.length >= 3) {
      artist = artist || parts[1].trim();
      album = album || parts[2].trim();
    } else if (parts.length === 2) {
      artist = artist || parts[0].trim();
      album = album || parts[1].trim();
    }
  } else if (!album && parentDir && !SINGLE_TRACK_DIRS.includes(parentDir)) {
    album = parentDir;
  }

  return { artist, album };
}

/**
 * Demande à Beets où il a rangé les fichiers qu'il vient d'importer.
 * @returns {Promise<string>} chemin trouvé, ou '' si on ne sait pas.
 */
/**
 * Date au format attendu par les requêtes Beets (« 2026-10-07T10:24:39 », heure locale).
 * Beets ne sait pas exprimer « il y a 2 minutes » : `-2m` veut dire « il y a 2 MOIS », et sans « .. »
 * une date seule désigne un seul jour. On donne donc une date absolue suivie de « .. » (= « depuis »).
 */
function beetsDate(timestamp) {
  const d = new Date(timestamp);
  const two = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}T${two(d.getHours())}:${two(d.getMinutes())}:${two(d.getSeconds())}`;
}

async function findBeetsDestination(tracked, { isFile, artist, album, title, importStart, beetsConfig }) {
  try {
    const beetLs = (...query) =>
      execFileAsync('beet', ['-c', beetsConfig, 'ls', '-f', '$path', ...query]).then((r) => r.stdout);

    // D'abord : tout ce qui a été ajouté à la bibliothèque depuis le lancement de cet import
    let output = await beetLs(`added:${beetsDate((importStart || Date.now() - 120000) - 2000)}..`);

    // Sinon : recherche par album (ou titre, ou artiste)
    if (!output || !output.trim()) {
      // Pas de guillemets : les arguments sont transmis tels quels (sans shell), ils feraient partie de la recherche
      const quote = (value) => (value || '').replace(/"/g, '');
      const searchQuery = tracked.mode === 'album'
        ? (quote(album || tracked.parentDir) ? `album:${quote(album || tracked.parentDir)}` : `artist:${quote(artist)}`)
        : (quote(title) ? `title:${quote(title)}` : `artist:${quote(artist)}`);

      log(`${i18n.t('log.fallback_searchquery_x', searchQuery)}`);
      output = await beetLs(searchQuery);
    }

    log(`${i18n.t('log.deststdout_value_x', output)}`);

    if (output && output.trim()) {
      const lines = output.trim().split('\n');
      const lastImportedPath = lines[lines.length - 1];
      const destination = (tracked.mode === 'track' && isFile) ? lastImportedPath : path.dirname(lastImportedPath);
      log(`${i18n.t('log.location_identified_by_beets_x', destination)}`);
      return destination;
    }
  } catch (e) {
    log(`${i18n.t('log.can_t_check_the_destination_via', e.message)}`);
  }
  return '';
}

/**
 * Si Beets a laissé les fichiers audio en place, on les déplace nous-mêmes
 * vers MUSIC_DIR/<Artiste>/<Album>.
 * @returns {Promise<{moved: boolean, destination?: string, failed?: boolean}>}
 */
async function moveManuallyIfBeetsLeftFiles(importTarget, { isFile, artist, album, musicDir }) {
  if (!(await fs.pathExists(importTarget)) || importTarget === config.DOWNLOADS_DIR) return { moved: false };

  const hasAudioFiles = isFile || (await fs.readdir(importTarget)).some((f) => AUDIO_FILE_REGEX.test(f));
  if (!hasAudioFiles) return { moved: false };

  const itemName = path.basename(importTarget);
  const folderName = isFile ? '' : itemName;
  let destFolder;
  if (artist && album) destFolder = path.join(musicDir, artist, album);
  else if (artist) destFolder = path.join(musicDir, artist, folderName);
  else destFolder = path.join(musicDir, folderName);

  log(`${i18n.t('log.beets_didn_t_move_the_item', destFolder)}`);

  try {
    await fs.ensureDir(isFile ? path.dirname(destFolder) : destFolder);
    const destination = isFile ? path.join(destFolder, itemName) : destFolder;
    await fs.move(importTarget, destination, { overwrite: true });
    log(`${i18n.t('log.manual_move_succeeded_to_x', destination)}`);
    return { moved: true, destination };
  } catch (err) {
    log(`${i18n.t('log.manual_move_failed_x', err.message)}`);
    return { moved: false, failed: true };
  }
}

/**
 * Enregistrer dans la base Beets, sans les déplacer ni toucher aux tags, des fichiers que MusicAmp a rangés lui-même
 * (filet de sécurité quand Beets les a laissés, piste ajoutée dans le dossier d'un album déjà rangé). Sans ça, ils
 * n'existent pas pour Beets : impossible ensuite de modifier leurs informations depuis le lecteur.
 * Un dossier est enregistré comme un album. Un fichier seul aussi (avec son dossier) quand Beets ne connaît rien de ce
 * dossier : il garde ainsi la règle de nommage des albums. Sinon (piste ajoutée à un album déjà dans Beets), comme
 * morceau isolé, pour ne pas enregistrer une seconde fois les autres pistes. Doit tourner dans la file Beets.
 */
async function registerInBeets(profile, target, { single }) {
  try {
    const cfg = profiles.inPlaceConfig(profile, { keepDuplicates: true });
    let what = target; let asSingle = false;
    if (single) {
      const dir = path.dirname(target);
      const { stdout } = await execFileAsync('beet', ['-c', profile.beetsConfig, 'ls', '-f', '@@MA@@$id', `path:${dir}`], { timeout: 60000 }).catch(() => ({ stdout: '' }));
      const dirKnown = /^@@MA@@\d+$/m.test(String(stdout));
      if (dirKnown || dir === path.resolve(profile.musicDir || '')) asSingle = true; else what = dir;
    }
    await execFileAsync('beet', ['-c', cfg, 'import', '-q', '-A', '-C', '-W', ...(asSingle ? ['-s'] : []), what], { timeout: BEETS_IMPORT_TIMEOUT_MS });
    log(i18n.t('log.registered_in_beets_x', what));
  } catch (err) {
    log(i18n.t('log.can_t_register_in_beets_x_x', target, err.message));
  }
}

/** Prévient l'utilisateur sur Telegram (si le téléchargement venait du bot). */
async function notifyTelegram(tracked, profile = profiles.current()) {
  const meta = tracked.meta || tracked.albumMetadata?.meta || {};
  const chatId = meta.telegramChatId || tracked.telegramChatId || tracked.albumMetadata?.telegramChatId;
  if (!chatId) return;

  const label = meta.artist && meta.title
    ? `${meta.artist} - ${meta.title}`
    : (meta.title || tracked.searchQuery || 'Ton média');

  try {
    await sendTelegramMessage(chatId, `${i18n.t('server.download_and_import_finished_x_is', label, mediaServer.labelOf(mediaServer.serverOf(profile)))}`);
  } catch (err) {
    console.error('⚠️ Erreur envoi notif Telegram final:', err.message);
  }
}

// =============================================================================
// POINT D'ENTRÉE
// =============================================================================

/**
 * Importe un téléchargement terminé dans la bibliothèque (Beets), puis nettoie,
 * rescanne Plex et notifie. Ne lève jamais d'exception : tout est journalisé.
 * @param {object} tracked entrée du tracker de téléchargements
 */
async function processWithBeetsNow(tracked) {
  let libraryFiles = []; // fichiers rangés dans la bibliothèque (pour le bouton « Supprimer » ; vide si on ne sait pas)
  let destination = null; // dossier final (pour l'historique des téléchargements)
  let imported = false;   // l'import a abouti
  // Profil de bibliothèque : celui mémorisé avec la demande (figé au moment où elle a été faite), sinon le profil actif
  const profile = profiles.byId(tracked.profileId || tracked.albumMetadata?.profileId) || profiles.current();
  try {
    let importTarget = await resolveImportTarget(tracked);

    if (!(await fs.pathExists(importTarget))) {
      log(`${i18n.t('log.error_file_or_folder_not_found', importTarget)}`);
      return;
    }

    // Morceau seul : importé seul, depuis un dossier à lui (jamais les autres fichiers de son dossier de téléchargement)
    let sourceDir = null;
    if (tracked.mode === 'track') {
      const isolated = await isolateTrack(importTarget, tracked.filename);
      if (!isolated) {
        log(`${i18n.t('log.error_track_x_not_found_in', tracked.filename || '?', importTarget)}`);
        return;
      }
      importTarget = isolated.file;
      sourceDir = isolated.sourceDir;
      // Tags complétés (ou album de la demande imposé) avant Beets : voir trackTags.js et Réglages › Bibliothèque
      try { await require('./trackTags').prepareTrackTags(importTarget, tracked); } catch (err) { log(`${i18n.t('log.tags_x', err.message)}`); }

      // Piste manquante d'un album déjà rangé (réglage « ranger tout de suite ») : elle rejoint directement le dossier de l'album
      const slot = tracked.meta?.albumSlot;
      if (slot && slot.albumDir && await fs.pathExists(slot.albumDir)) {
        const placed = await placeInAlbumFolder(importTarget, slot, tracked.meta?.title);
        if (placed) {
          await registerInBeets(profile, placed, { single: true });
          await fs.remove(path.dirname(importTarget)).catch(() => {});
          if (sourceDir) await removeIfNoAudioLeft(sourceDir);
          scanAfterImports(profile);
          await notifyTelegram(tracked);
          return { files: [placed], destination: placed, imported: true };
        }
      }
    }

    const stats = await fs.stat(importTarget);
    const isFile = stats.isFile();
    if (stats.isDirectory()) await sanitizeFolder(importTarget);

    const { artist, album } = resolveArtistAlbum(tracked);
    // Plugins (filtre « import:before ») : dernier moment pour modifier les fichiers (tags…) avant que Beets les range
    const plugins = require('./plugins');
    if (plugins.hasFilter('import:before')) {
      await plugins.applyFilter('import:before', null, { mode: tracked.mode, path: importTarget, isFile, artist, album, title: tracked.meta?.title || '', profile: profile.name || '' });
    }
    const beetsTarget = isFile ? path.dirname(importTarget) : importTarget;
    const importStart = Date.now();
    let trashPrep = null;
    try { trashPrep = await require('./libraryTrash').prepare(importTarget, isFile); } catch (err) { log(`${i18n.t('log.deletion_unavailable_x', err.message)}`); }

    try {
      // 1. Import Beets
      log(`${i18n.t('log.running_beets_on_x', beetsTarget)}`);
      await execFileAsync('beet', ['-c', profile.beetsConfig, 'import', '-q', '-A', beetsTarget], { timeout: BEETS_IMPORT_TIMEOUT_MS });

      // 2. Où sont allés les fichiers ?
      let finalDestination = await findBeetsDestination(tracked, {
        isFile, artist, album, title: tracked.meta?.title, importStart, beetsConfig: profile.beetsConfig
      });

      // 3. Filet de sécurité : déplacement manuel si Beets n'a rien déplacé
      const manual = await moveManuallyIfBeetsLeftFiles(importTarget, { isFile, artist, album, musicDir: profile.musicDir });
      if (manual.failed) return;
      if (manual.moved) {
        finalDestination = manual.destination;
        await registerInBeets(profile, manual.destination, { single: isFile });
      }
      destination = finalDestination || null;
      imported = true;

      try {
        if (trashPrep) libraryFiles = await require('./libraryTrash').resolveFiles({ tracked, prep: trashPrep, isFile, manual, beetsConfig: profile.beetsConfig });
      } catch (err) {
        log(`${i18n.t('log.deletion_unavailable_x', err.message)}`);
      }

      log(finalDestination
        ? `${i18n.t('server.import_successful_music_moved_to_x', finalDestination)}`
        : `${i18n.t('server.beets_import_finished_for_x', beetsTarget)}`);

      // 4. Nettoyage du dossier temporaire (jamais le dossier de téléchargements lui-même)
      const cleanupTarget = insideDownloads(config.DOWNLOADS_DIR, path.relative(path.resolve(config.DOWNLOADS_DIR), path.resolve(isFile ? path.dirname(importTarget) : importTarget)));
      if (cleanupTarget && await fs.pathExists(cleanupTarget)) {
        await fs.remove(cleanupTarget);
        log(`${i18n.t('log.temporary_folder_cleaned_x', cleanupTarget)}`);
      }
      if (sourceDir) await removeIfNoAudioLeft(sourceDir);

      // 5. Plex / Jellyfin / Emby / Navidrome (regroupé avec les téléchargements sur le point de finir) + Telegram
      scanAfterImports(profile);
      // 6. Genres automatiques (option du profil, désactivée par défaut) : après cet import, à son tour dans la file Beets
      if (finalDestination && profiles.optionsFor(profile.id).autoGenres) {
        runBeetsExclusive(() => autoGenresAfterImport(profile, finalDestination)).catch(() => {});
      }
      await notifyTelegram(tracked, profile);
    } catch (error) {
      log(`${i18n.t('log.beets_error_x', error.message)}`);
    }
  } catch (err) {
    log(`${i18n.t('log.error_during_beets_processing_x', err.message)}`);
  }
  return { files: libraryFiles, destination, imported };
}

/**
 * Genres automatiques après un import (option « autoGenres » du profil) : l'outil Genres (scripts/beets-genres.js),
 * stratégie « Compléter », sur l'album qui vient d'arriver : rien ne change s'il a déjà un genre ; sinon MusicBrainz, puis
 * Deezer. Seul le genre est écrit (beet modify -a -M). Aperçu dans un fichier à part : celui de la page Outils n'est pas
 * touché. Genre posé : le serveur multimédia relit la bibliothèque (scan regroupé, comme après un import).
 */
async function autoGenresAfterImport(profile, destination) {
  let dir = destination;
  try { if (!(await fs.stat(destination)).isDirectory()) dir = path.dirname(destination); } catch (e) { dir = path.dirname(destination); }
  if (!dir || /["\r\n]/.test(dir) || dir === path.resolve(profile.musicDir || '')) return; // jamais toute la bibliothèque
  const script = path.join(__dirname, '..', 'scripts', 'beets-genres.js');
  const plan = path.join(path.dirname(process.env.SETTINGS_FILE || path.join(__dirname, '..', 'data', 'settings.json')), 'beets-genres', `auto-${profile.id || 'env'}.json`);
  const run = (args) => execFileAsync(process.execPath, [script, ...args, '--profil', profile.id || 'env', '--plan', plan], { timeout: 5 * 60 * 1000, maxBuffer: 16 * 1024 * 1024 });
  try {
    await run(['scan', '--query', `path:"${dir}"`, '--strategy', 'fill', '--source', 'mb-deezer', '--max', '1']);
    const changes = ((await fs.readJson(plan).catch(() => null)) || {}).changes || [];
    if (!changes.length) { await fs.remove(plan).catch(() => {}); log(i18n.t('log.auto_genres_none_x', path.basename(dir))); return; }
    await run(['apply', '--yes']);
    for (const c of changes) log(i18n.t('log.auto_genres_set_x_x', `${c.artist} – ${c.album}`, c.after));
    scanAfterImports(profile);
  } catch (err) {
    log(i18n.t('log.auto_genres_failed_x', String(err.stderr || err.message).trim().split('\n').pop().slice(0, 200)));
  }
}

// Un seul import à la fois : deux `beet import` simultanés se disputent la base de Beets (« database is locked »)
// et brouillent l'identification des fichiers rangés (fenêtre « ajoutés depuis… »). Les suivants attendent leur tour.
const BEETS_IMPORT_TIMEOUT_MS = 15 * 60 * 1000; // un import bloqué ne doit pas geler la file indéfiniment
let beetsQueue = Promise.resolve();
function processWithBeets(tracked) {
  beetsPending++;
  const run = beetsQueue.then(() => processWithBeetsNow(tracked)).finally(() => { beetsPending--; });
  beetsQueue = run.catch(() => {});
  return run;
}

/** Exécute une opération Beets à son tour, sans chevaucher un import (même file d'attente). */
function runBeetsExclusive(fn) {
  const run = beetsQueue.then(fn);
  beetsQueue = run.catch(() => {});
  return run;
}

// triggerPlexScan : ancien nom, gardé pour le code qui l'appelle encore (même fonction, Plex ou Jellyfin selon le profil)
module.exports = { registerInBeets, processWithBeets, triggerLibraryScan, triggerPlexScan: triggerLibraryScan, scanAfterImports, runBeetsExclusive, locateDownloaded, removeIfNoAudioLeft, placeInAlbumFolder, STAGING_DIR, _autoGenres: autoGenresAfterImport };
