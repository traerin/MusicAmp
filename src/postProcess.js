/**
 * Post-traitement d'un téléchargement terminé :
 *   1. repérer le fichier / dossier téléchargé (morceau seul : isolé dans son propre dossier, tags préparés),
 *   2. l'importer dans la bibliothèque avec Beets,
 *   3. (secours) le déplacer à la main si Beets ne l'a pas fait,
 *   4. nettoyer le dossier temporaire,
 *   5. déclencher un scan Plex et prévenir l'utilisateur sur Telegram.
 */
const axios = require('axios');
const path = require('path');
const crypto = require('crypto');
const fs = require('fs-extra');
const { execFile } = require('child_process');
const { promisify } = require('util');
const config = require('./config');
const { log } = require('./logger');
const { stripAccents } = require('./helpers');
const { sendTelegramMessage } = require('./telegramBot');

const execFileAsync = promisify(execFile);

const profiles = require('./libraryProfiles'); // bibliothèque Plex + dossier + config Beets du profil actif
const AUDIO_FILE_REGEX = /\.(mp3|flac|wav|aiff?|m4a|aac|ogg)$/i;
const SINGLE_TRACK_DIRS = ['SingleTracks', 'Singles']; // noms « génériques », pas de vrai dossier d'album

// =============================================================================
// PLEX
// =============================================================================

/** Demande à Plex de rescanner la bibliothèque musicale du profil actif (ignoré si Plex n'est pas configuré). */
async function triggerPlexScan(profile = profiles.current()) {
  if (!config.PLEX_URL || !config.PLEX_TOKEN) return false;
  try {
    await axios.get(`${config.PLEX_URL}/library/sections/${profile.sectionId}/refresh?X-Plex-Token=${config.PLEX_TOKEN}`);
    log('[Plex] Scan de bibliothèque déclenché avec succès !');
    return true;
  } catch (err) {
    log(`[Plex] Erreur lors du scan Plex : ${err.message}`);
    return false;
  }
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
    log(`Erreur sanitization : ${err.message}`);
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
  if (!name) return null;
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
    log(`📦 Piste manquante rangée dans le dossier de son album : ${dest}`);
    return dest;
  } catch (err) {
    log(`⚠️ Impossible de ranger la piste dans le dossier de l'album (${err.message}) : passage par Beets.`);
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
    log(`🧹 Dossier de téléchargement vide nettoyé : ${target}`);
  } catch (e) { /* déjà supprimé ou illisible : rien à faire */ }
}

/**
 * Détermine ce qu'il faut importer : le dossier téléchargé, ou le fichier seul.
 * Peut renvoyer DOWNLOADS_DIR lui-même si on ne retrouve rien (album).
 */
async function resolveImportTarget(tracked) {
  const { parentDir, mode, filename } = tracked;
  const folder = parentDir ? path.join(config.DOWNLOADS_DIR, parentDir) : null;
  let target = '';

  // 1. Dossier de l'album/du morceau tel que slskd l'a créé
  if (folder && !SINGLE_TRACK_DIRS.includes(parentDir) && await fs.pathExists(folder)) {
    target = folder;
  }

  // 2. Sinon, on le cherche
  if (!target) {
    if (mode === 'album' && parentDir) {
      if (await fs.pathExists(folder)) {
        target = folder;
      } else {
        const found = await findFileRecursively(config.DOWNLOADS_DIR, filename);
        target = found ? path.dirname(found) : config.DOWNLOADS_DIR;
      }
    } else {
      const found = await findFileWithRetry(config.DOWNLOADS_DIR, filename);
      target = found || path.join(config.DOWNLOADS_DIR, parentDir || '', filename);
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

      log(`📍 Fallback searchQuery : ${searchQuery}`);
      output = await beetLs(searchQuery);
    }

    log(`📍 Valeur de destStdout : ${output}`);

    if (output && output.trim()) {
      const lines = output.trim().split('\n');
      const lastImportedPath = lines[lines.length - 1];
      const destination = (tracked.mode === 'track' && isFile) ? lastImportedPath : path.dirname(lastImportedPath);
      log(`📍 Emplacement identifié par Beets : ${destination}`);
      return destination;
    }
  } catch (e) {
    log(`⚠️ Impossible de vérifier la destination via 'beet ls' : ${e.message}`);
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

  log(`⚠️ Beets n'a pas déplacé l'élément. Déplacement manuel de secours vers : ${destFolder}`);

  try {
    await fs.ensureDir(isFile ? path.dirname(destFolder) : destFolder);
    const destination = isFile ? path.join(destFolder, itemName) : destFolder;
    await fs.move(importTarget, destination, { overwrite: true });
    log(`📦 Déplacement manuel réussi vers : ${destination}`);
    return { moved: true, destination };
  } catch (err) {
    log(`❌ Échec du déplacement manuel : ${err.message}`);
    return { moved: false, failed: true };
  }
}

/** Prévient l'utilisateur sur Telegram (si le téléchargement venait du bot). */
async function notifyTelegram(tracked) {
  const meta = tracked.meta || tracked.albumMetadata?.meta || {};
  const chatId = meta.telegramChatId || tracked.telegramChatId || tracked.albumMetadata?.telegramChatId;
  if (!chatId) return;

  const label = meta.artist && meta.title
    ? `${meta.artist} - ${meta.title}`
    : (meta.title || tracked.searchQuery || 'Ton média');

  try {
    await sendTelegramMessage(chatId, `🎉 *Téléchargement et import terminés !*\n*${label}* est désormais disponible sur Plex.`);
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
      log(`❌ Erreur : Fichier ou dossier introuvable à l'emplacement "${importTarget}"`);
      return;
    }

    // Morceau seul : importé seul, depuis un dossier à lui (jamais les autres fichiers de son dossier de téléchargement)
    let sourceDir = null;
    if (tracked.mode === 'track') {
      const isolated = await isolateTrack(importTarget, tracked.filename);
      if (!isolated) {
        log(`❌ Erreur : morceau « ${tracked.filename || '?'} » introuvable dans "${importTarget}"`);
        return;
      }
      importTarget = isolated.file;
      sourceDir = isolated.sourceDir;
      // Tags complétés (ou album de la demande imposé) avant Beets : voir trackTags.js et Réglages › Bibliothèque
      try { await require('./trackTags').prepareTrackTags(importTarget, tracked); } catch (err) { log(`⚠️ Tags : ${err.message}`); }

      // Piste manquante d'un album déjà rangé (réglage « ranger tout de suite ») : elle rejoint directement le dossier de l'album
      const slot = tracked.meta?.albumSlot;
      if (slot && slot.albumDir && await fs.pathExists(slot.albumDir)) {
        const placed = await placeInAlbumFolder(importTarget, slot, tracked.meta?.title);
        if (placed) {
          await fs.remove(path.dirname(importTarget)).catch(() => {});
          if (sourceDir) await removeIfNoAudioLeft(sourceDir);
          await triggerPlexScan(profile);
          await notifyTelegram(tracked);
          return { files: [placed], destination: placed, imported: true };
        }
      }
    }

    const stats = await fs.stat(importTarget);
    const isFile = stats.isFile();
    if (stats.isDirectory()) await sanitizeFolder(importTarget);

    const { artist, album } = resolveArtistAlbum(tracked);
    const beetsTarget = isFile ? path.dirname(importTarget) : importTarget;
    const importStart = Date.now();
    let trashPrep = null;
    try { trashPrep = await require('./libraryTrash').prepare(importTarget, isFile); } catch (err) { log(`⚠️ Suppression indisponible : ${err.message}`); }

    try {
      // 1. Import Beets
      log(`🎵 Lancement de Beets sur : ${beetsTarget}`);
      await execFileAsync('beet', ['-c', profile.beetsConfig, 'import', '-q', '-A', beetsTarget], { timeout: BEETS_IMPORT_TIMEOUT_MS });

      // 2. Où sont allés les fichiers ?
      let finalDestination = await findBeetsDestination(tracked, {
        isFile, artist, album, title: tracked.meta?.title, importStart, beetsConfig: profile.beetsConfig
      });

      // 3. Filet de sécurité : déplacement manuel si Beets n'a rien déplacé
      const manual = await moveManuallyIfBeetsLeftFiles(importTarget, { isFile, artist, album, musicDir: profile.musicDir });
      if (manual.failed) return;
      if (manual.moved) finalDestination = manual.destination;
      destination = finalDestination || null;
      imported = true;

      try {
        if (trashPrep) libraryFiles = await require('./libraryTrash').resolveFiles({ tracked, prep: trashPrep, isFile, manual, beetsConfig: profile.beetsConfig });
      } catch (err) {
        log(`⚠️ Suppression indisponible : ${err.message}`);
      }

      log(finalDestination
        ? `✅ Import réussi ! Musique déplacée dans : ${finalDestination}`
        : `✅ Import Beets terminé pour : ${beetsTarget}`);

      // 4. Nettoyage du dossier temporaire (jamais le dossier de téléchargements lui-même)
      const cleanupTarget = isFile ? path.dirname(importTarget) : importTarget;
      if (await fs.pathExists(cleanupTarget) && cleanupTarget !== config.DOWNLOADS_DIR) {
        await fs.remove(cleanupTarget);
        log(`🧹 Dossier temporaire nettoyé : ${cleanupTarget}`);
      }
      if (sourceDir) await removeIfNoAudioLeft(sourceDir);

      // 5. Plex + Telegram
      await triggerPlexScan(profile);
      await notifyTelegram(tracked);
    } catch (error) {
      log(`⚠️ Erreur Beets : ${error.message}`);
    }
  } catch (err) {
    log(`❌ Erreur lors du traitement Beets : ${err.message}`);
  }
  return { files: libraryFiles, destination, imported };
}

// Un seul import à la fois : deux `beet import` simultanés se disputent la base de Beets (« database is locked »)
// et brouillent l'identification des fichiers rangés (fenêtre « ajoutés depuis… »). Les suivants attendent leur tour.
const BEETS_IMPORT_TIMEOUT_MS = 15 * 60 * 1000; // un import bloqué ne doit pas geler la file indéfiniment
let beetsQueue = Promise.resolve();
function processWithBeets(tracked) {
  const run = beetsQueue.then(() => processWithBeetsNow(tracked));
  beetsQueue = run.catch(() => {});
  return run;
}

/** Exécute une opération Beets à son tour, sans chevaucher un import (même file d'attente). */
function runBeetsExclusive(fn) {
  const run = beetsQueue.then(fn);
  beetsQueue = run.catch(() => {});
  return run;
}

module.exports = { processWithBeets, triggerPlexScan, runBeetsExclusive, locateDownloaded, removeIfNoAudioLeft, STAGING_DIR };
