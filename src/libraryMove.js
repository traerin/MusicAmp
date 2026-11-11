/**
 * Changer de profil de bibliothèque : déplace des fichiers déjà rangés d'un dossier de bibliothèque vers un autre.
 *
 *   1. chaque fichier garde son sous-chemin (Artiste/Album/…) dans le dossier du profil cible ; jamais d'écrasement ;
 *   2. les pochettes qui restent seules dans l'ancien dossier d'album suivent, puis les dossiers vides sont retirés ;
 *   3. Beets : les morceaux sont retirés de la base du profil d'origine et ajoutés à celle du profil cible (si Beets échoue,
 *      les fichiers sont quand même déplacés : seul un avertissement est journalisé) ;
 *   4. Plex / Jellyfin rescanne les deux bibliothèques.
 */
const path = require('path');
const fs = require('fs-extra');
const { execFile } = require('child_process');
const { promisify } = require('util');
const { log } = require('./logger');
const profiles = require('./libraryProfiles');

const execFileAsync = promisify(execFile);
const SIDECAR_ART_REGEX = /^(cover|folder|front|albumart|album)\.(jpe?g|png)$/i;
const BEETS_TIMEOUT_MS = 10 * 60 * 1000;

let busy = false;
const isBusy = () => busy;

/** Supprime les dossiers vides en remontant jusqu'à la racine de la bibliothèque (jamais la racine elle-même). */
async function pruneEmptyDirs(dir, root) {
  let current = path.resolve(dir);
  const stop = path.resolve(root);
  while (current !== stop && current.startsWith(stop + path.sep)) {
    try {
      const entries = await fs.readdir(current);
      if (entries.length > 0) break;
      await fs.rmdir(current);
    } catch (err) { break; }
    current = path.dirname(current);
  }
}

/**
 * @param {string[]} files chemins complets des fichiers (dans la bibliothèque d'un profil)
 * @param {string} targetId profil cible
 * @returns {Promise<{moved: Array<{from: string, to: string}>, skipped: Array<{file: string, reason: string}>}>}
 */
async function moveFiles(files, targetId) {
  const target = profiles.byId(targetId);
  if (!target) throw new profiles.ProfileError('Profil cible introuvable.');
  if (busy) throw new profiles.ProfileError('Un déplacement est déjà en cours, patiente.');
  busy = true;
  const moved = [];
  const skipped = [];
  const touchedSources = new Map(); // profil source → { profile, dirs:Set }
  try {
    for (const file of [...new Set(files)]) {
      const source = profiles.ownerOf(file);
      if (!source) { skipped.push({ file, reason: 'hors de toute bibliothèque' }); continue; }
      if (source.id === target.id) { skipped.push({ file, reason: 'déjà dans ce profil' }); continue; }
      if (!(await fs.pathExists(file))) { skipped.push({ file, reason: 'fichier introuvable' }); continue; }
      const rel = path.relative(source.musicDir, file);
      const dest = path.join(target.musicDir, rel);
      if (await fs.pathExists(dest)) { skipped.push({ file, reason: 'un fichier du même nom existe déjà dans le profil cible' }); continue; }
      try {
        await fs.ensureDir(path.dirname(dest));
        await fs.move(file, dest, { overwrite: false });
      } catch (err) {
        skipped.push({ file, reason: err.message });
        continue;
      }
      moved.push({ from: file, to: dest, source: source.id });
      if (!touchedSources.has(source.id)) touchedSources.set(source.id, { profile: source, dirs: new Set() });
      touchedSources.get(source.id).dirs.add(path.dirname(file));
    }

    // Pochettes restées seules dans l'ancien dossier d'album : elles suivent, puis on nettoie les dossiers vides
    for (const { profile, dirs } of touchedSources.values()) {
      for (const dir of dirs) {
        try {
          const left = await fs.readdir(dir);
          if (left.length > 0 && left.every((n) => SIDECAR_ART_REGEX.test(n))) {
            const destDir = path.join(target.musicDir, path.relative(profile.musicDir, dir));
            for (const n of left) {
              if (!(await fs.pathExists(path.join(destDir, n)))) await fs.move(path.join(dir, n), path.join(destDir, n));
              else await fs.remove(path.join(dir, n));
            }
          }
        } catch (err) { /* dossier absent ou illisible */ }
        await pruneEmptyDirs(dir, profile.musicDir);
      }
    }

    // Beets : base d'origine (retrait) puis base du profil cible (ajout), à leur tour dans la file des imports
    if (moved.length > 0) {
      const { runBeetsExclusive } = require('./postProcess');
      await runBeetsExclusive(async () => {
        for (const m of moved) {
          const source = profiles.byId(m.source);
          try { await execFileAsync('beet', ['-c', source.beetsConfig, 'remove', '-f', `path:${m.from}`], { timeout: BEETS_TIMEOUT_MS }); }
          catch (err) { log(`⚠️ Entrée Beets non retirée pour ${m.from} : ${err.message}`); }
        }
        for (const dir of new Set(moved.map((m) => path.dirname(m.to)))) {
          // « sur place » : les fichiers ne bougent pas, ils sont seulement enregistrés dans la base du profil cible
          try { await execFileAsync('beet', ['-c', profiles.inPlaceConfig(target), 'import', '-q', '-A', '-C', '-W', dir], { timeout: BEETS_TIMEOUT_MS }); }
          catch (err) { log(`⚠️ Ajout à la base Beets du profil « ${target.name} » impossible pour ${dir} : ${err.message}`); }
        }
      });

      // Plex / Jellyfin : les deux bibliothèques (sans doublon si elles sont identiques)
      const { triggerLibraryScan } = require('./postProcess');
      const { serverOf } = require('./mediaServer');
      const scanned = new Set();
      for (const prof of [...[...touchedSources.values()].map((x) => x.profile), target]) {
        const scanKey = serverOf(prof) === 'navidrome' ? 'navidrome:*' : `${serverOf(prof)}:${prof.sectionId}`; // Navidrome : un scan pour tout
        if (scanned.has(scanKey)) continue;
        scanned.add(scanKey);
        await triggerLibraryScan(prof);
      }
    }
    log(`📦 Changement de profil vers « ${target.name} » : ${moved.length} fichier(s) déplacé(s), ${skipped.length} ignoré(s).`);
    if (moved.length) require('./plugins').emit('library:moved', { profile: target.name, moved: moved.map(({ from, to }) => ({ from, to })) });
    return { moved: moved.map(({ from, to }) => ({ from, to })), skipped };
  } finally {
    busy = false;
  }
}

module.exports = { moveFiles, isBusy };
