/**
 * Bouton « poubelle » de la page Téléchargements : retrouver puis supprimer les fichiers d'un téléchargement terminé.
 *
 * Tout ce qui est nouveau est ici, pour ne rien changer au reste du fonctionnement :
 *   - `prepare` / `resolveFiles` : à l'import, mémorisent les fichiers rangés dans la bibliothèque (appelés par postProcess.js,
 *     toujours dans un try/catch : en cas de souci, le téléchargement continue normalement, seule la poubelle est indisponible) ;
 *   - `deleteLibraryFiles` : supprime ces fichiers, puis le dossier de l'album s'il est vide.
 *
 * On préfère ne rien proposer à supprimer plutôt que de risquer d'effacer un autre fichier : la liste n'est enregistrée
 * que si on est sûr qu'elle correspond à ce téléchargement.
 */
const path = require('path');
const fs = require('fs-extra');
const { execFile } = require('child_process');
const { promisify } = require('util');
const { log } = require('./logger');
const { stripAccents } = require('./helpers');

const execFileAsync = promisify(execFile);
const profiles = require('./libraryProfiles'); // dossiers et configurations Beets de tous les profils
const AUDIO_FILE_REGEX = /\.(mp3|flac|wav|aiff?|m4a|aac|ogg)$/i;
/** Images que des plugins Beets (fetchart…) peuvent laisser à côté des morceaux. */
const SIDECAR_ART_REGEX = /^(cover|folder|front|albumart|album)\.(jpe?g|png)$/i;

/** Comparaison tolérante de titres : sans accents, casse ni ponctuation. */
const looseKey = (value) => stripAccents(String(value || '').normalize('NFC')).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');

/** Date au format des requêtes Beets (heure locale) : « 2026-10-07T10:24:39 ». */
function beetsDate(timestamp) {
  const d = new Date(timestamp);
  const two = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}T${two(d.getHours())}:${two(d.getMinutes())}:${two(d.getSeconds())}`;
}

/** Fichiers audio d'un dossier (chemins relatifs), sous-dossiers compris. */
async function listAudioFiles(dir, base = dir) {
  const found = [];
  try {
    for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) found.push(...await listAudioFiles(full, base));
      else if (AUDIO_FILE_REGEX.test(entry.name)) found.push(path.relative(base, full));
    }
  } catch (e) {
    // dossier illisible : on l'ignore
  }
  return found;
}

/** À appeler AVANT l'import : ce qu'on s'apprête à importer. */
async function prepare(importTarget, isFile) {
  return {
    importStart: Date.now(),
    relativeAudio: isFile ? [] : await listAudioFiles(importTarget),
    sourceCount: isFile ? 1 : (await listAudioFiles(importTarget)).length
  };
}

/**
 * À appeler APRÈS l'import : chemins complets des fichiers rangés dans la bibliothèque (liste vide si on n'est pas sûr).
 * @param {{tracked: object, prep: object, isFile: boolean, manual?: object}} ctx `manual` = résultat du déplacement de secours
 */
async function resolveFiles({ tracked, prep, isFile, manual, beetsConfig = profiles.current().beetsConfig }) {
  // Déplacement manuel : on connaît exactement ce qui a été déplacé
  if (manual?.moved) {
    return isFile ? [manual.destination] : prep.relativeAudio.map((rel) => path.join(manual.destination, rel));
  }

  // Sinon : ce que Beets a ajouté à sa bibliothèque depuis le lancement de cet import
  const since = beetsDate(prep.importStart - 2000);
  const { stdout } = await execFileAsync('beet', ['-c', beetsConfig, 'ls', '-f', '$path\t$title', `added:${since}..`]);
  const entries = stdout.trim().split('\n').filter(Boolean).map((line) => {
    const [filePath, ...rest] = line.split('\t');
    return { filePath, title: rest.join('\t') };
  });

  let files = [];
  if (tracked.mode === 'track') {
    const wanted = [tracked.meta?.title, path.parse(tracked.filename || '').name].map(looseKey).filter(Boolean);
    const byTitle = entries.filter((e) => wanted.some((w) => looseKey(e.title) === w || looseKey(path.parse(e.filePath).name).endsWith(w)));
    if (byTitle.length === 1) files = [byTitle[0].filePath];
    else if (entries.length === 1) files = [entries[0].filePath];
  } else if (entries.length > 0) {
    const folder = path.dirname(entries[entries.length - 1].filePath);
    const sameFolder = entries.filter((e) => path.dirname(e.filePath) === folder);
    if (sameFolder.length <= Math.max(prep.sourceCount, 1)) files = sameFolder.map((e) => e.filePath);
  }

  log(files.length
    ? `🗑️ ${files.length} fichier(s) mémorisé(s) pour la suppression depuis la page Téléchargements.`
    : `🗑️ Suppression depuis la page Téléchargements indisponible : fichiers non identifiés à coup sûr (${entries.length} ajout(s) récent(s)).`);
  return files;
}

/** Vrai si `target` est strictement à l'intérieur de `root`. */
function isInside(root, target) {
  const relative = path.relative(path.resolve(root), path.resolve(target));
  return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative);
}

/** Vrai si `target` est dans le dossier de bibliothèque d'un des profils (un fichier rangé avant un changement de profil reste supprimable). */
function isInLibrary(target) {
  return profiles.allMusicDirs().some((dir) => isInside(dir, target));
}

/**
 * Supprime des fichiers de la bibliothèque, puis leur dossier d'album s'il ne reste plus rien dedans
 * (une pochette orpheline « cover.jpg » part avec lui ; le dossier de l'artiste n'est jamais touché).
 * Par sécurité : seuls des fichiers audio situés dans le dossier d'un profil de bibliothèque sont supprimés.
 * @returns {Promise<{deleted: number, missing: number, refused: number, foldersRemoved: string[]}>}
 */
async function deleteLibraryFiles(files) {
  const result = { deleted: 0, missing: 0, refused: 0, foldersRemoved: [] };
  const deletedFiles = []; // pour les plugins (événement « library:deleted »)
  const folders = new Set();
  let scanProfile = null; // bibliothèque (Plex ou Jellyfin) à rescanner (celle des fichiers supprimés)

  for (const file of files) {
    const resolved = path.resolve(file);
    if (!isInLibrary(resolved) || !AUDIO_FILE_REGEX.test(resolved)) {
      log(`🛑 Suppression refusée (hors bibliothèque ou pas un fichier audio) : ${file}`);
      result.refused++;
      continue;
    }

    let stat;
    try {
      stat = await fs.lstat(resolved);
    } catch (err) {
      result.missing++; // déjà supprimé à la main
      folders.add(path.dirname(resolved));
      continue;
    }
    if (!stat.isFile()) { result.refused++; continue; } // lien symbolique ou dossier : on n'y touche pas

    try {
      await fs.remove(resolved);
      result.deleted++;
      deletedFiles.push(resolved);
      scanProfile = profiles.forPath(resolved);
      folders.add(path.dirname(resolved));
      log(`🗑️ Fichier supprimé : ${resolved}`);
    } catch (err) {
      log(`❌ Suppression impossible : ${resolved} (${err.message})`);
      result.refused++;
      continue;
    }

    // On retire aussi l'entrée de la base Beets, sinon un nouvel import serait vu comme un doublon
    try {
      await execFileAsync('beet', ['-c', profiles.forPath(resolved).beetsConfig, 'remove', '-f', `path:${resolved}`]);
    } catch (err) {
      log(`⚠️ Entrée Beets non retirée pour ${resolved} : ${err.message}`);
    }
  }

  for (const folder of folders) {
    if (!isInLibrary(folder)) continue;
    try {
      let entries = await fs.readdir(folder);
      if (entries.length > 0 && entries.every((name) => SIDECAR_ART_REGEX.test(name))) {
        for (const name of entries) await fs.remove(path.join(folder, name));
        entries = [];
      }
      if (entries.length === 0) {
        await fs.rmdir(folder);
        result.foldersRemoved.push(folder);
        log(`🗑️ Dossier vide supprimé : ${folder}`);
      }
    } catch (err) {
      // dossier absent ou non vide : rien à faire
    }
  }

  if (result.deleted > 0) {
    require('./plugins').emit('library:deleted', { files: deletedFiles });
    try { await require('./postProcess').triggerLibraryScan(scanProfile || undefined); } catch (err) { log(`⚠️ Scan de la bibliothèque non déclenché : ${err.message}`); }
  }
  return result;
}

module.exports = { prepare, resolveFiles, deleteLibraryFiles };
