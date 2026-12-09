/**
 * Nettoyage du cache des pochettes (data/covers) : supprime celles qui n'ont pas été affichées depuis X jours.
 *
 * « Dernière utilisation » = date de modification du fichier, que coverRoute remet à jour quand une pochette est servie
 * (markCoverUsed, au plus une fois toutes les 6 h par pochette). On n'utilise pas la date d'accès du système de fichiers :
 * elle est souvent désactivée (noatime) sur les volumes Docker / NAS.
 *
 * Réglages : page Réglages (roue crantée → onglet Cache), sinon variables d'environnement facultatives :
 *   COVER_CACHE_MAX_AGE_DAYS        nombre de jours sans utilisation avant suppression (défaut 30 ; 0 = ne jamais nettoyer)
 *   COVER_CLEANUP_INTERVAL_HOURS    fréquence du nettoyage, en heures (défaut 24)
 * Un changement dans la page Réglages s'applique tout de suite (voir rescheduleCoverCleanup), sans redémarrage.
 *
 * Une pochette supprimée est simplement retéléchargée la prochaine fois qu'elle est affichée.
 * Sécurité : on ne touche qu'aux fichiers du cache, directement dans son dossier, dont le nom est celui
 * que crée l'appli (empreinte MD5 de l'adresse, avec ou sans « .json »).
 */
const i18n = require('./i18n');
const path = require('path');
const fs = require('fs-extra');
const config = require('./config');
const settings = require('./settingsStore');
const { log } = require('./logger');

const DAY_MS = 24 * 60 * 60 * 1000;
const CACHE_FILE = /^[0-9a-f]{32}(\.json)?$/;

/** Supprime les pochettes non utilisées depuis `maxAgeDays` jours. @returns {{removed: number, bytes: number}} */
async function cleanCoverCache(maxAgeDays, dir = config.COVER_CACHE_DIR) {
  const result = { removed: 0, bytes: 0 };
  if (!maxAgeDays || !(await fs.pathExists(dir))) return result;

  const limit = Date.now() - maxAgeDays * DAY_MS;
  const stats = new Map(); // nom -> { mtimeMs, size } des fichiers du cache
  for (const name of await fs.readdir(dir)) {
    if (!CACHE_FILE.test(name)) continue;
    try {
      const stat = await fs.lstat(path.join(dir, name));
      if (stat.isFile()) stats.set(name, stat);
    } catch (e) { /* disparu entre-temps */ }
  }

  for (const [name, stat] of stats) {
    if (stat.mtimeMs >= limit) continue;
    // Une pochette (image + .json) part en entier ; un .json orphelin ou une image sans .json aussi, s'ils sont vieux
    try {
      await fs.remove(path.join(dir, name));
      result.removed++;
      result.bytes += stat.size;
    } catch (e) {
      log(`${i18n.t('log.cover_cleanup_can_t_delete_x', name, e.message)}`);
    }
  }

  // Image encore récente mais dont le .json vient d'être supprimé (ou l'inverse) : le cache est incomplet, on retire le reste
  for (const [name] of stats) {
    const isMeta = name.endsWith('.json');
    const partner = isMeta ? name.slice(0, -5) : `${name}.json`;
    if (stats.has(partner) && !(await fs.pathExists(path.join(dir, partner))) && await fs.pathExists(path.join(dir, name))) {
      try {
        const size = stats.get(name).size;
        await fs.remove(path.join(dir, name));
        result.removed++;
        result.bytes += size;
      } catch (e) { /* sans importance */ }
    }
  }
  return result;
}

/**
 * État du cache pour la page Réglages : nombre de pochettes, place occupée, ancienneté.
 * @returns {Promise<{covers: number, bytes: number, oldestUseMs: number|null, expired: number}>}
 *   `expired` = pochettes que le nettoyage supprimerait maintenant avec le réglage actuel.
 */
async function getCoverCacheStats(dir = config.COVER_CACHE_DIR) {
  const stats = { covers: 0, bytes: 0, oldestUseMs: null, expired: 0 };
  if (!(await fs.pathExists(dir))) return stats;

  const { coverMaxAgeDays } = settings.getCacheSettings();
  const limit = coverMaxAgeDays ? Date.now() - coverMaxAgeDays * DAY_MS : null;

  for (const name of await fs.readdir(dir)) {
    if (!CACHE_FILE.test(name)) continue;
    try {
      const stat = await fs.lstat(path.join(dir, name));
      if (!stat.isFile()) continue;
      stats.bytes += stat.size;
      if (name.endsWith('.json')) continue; // une pochette = une image (son .json n'est que sa fiche)
      stats.covers++;
      if (stats.oldestUseMs === null || stat.mtimeMs < stats.oldestUseMs) stats.oldestUseMs = stat.mtimeMs;
      if (limit !== null && stat.mtimeMs < limit) stats.expired++;
    } catch (e) { /* disparu entre-temps */ }
  }
  return stats;
}

/**
 * Nettoyage avec le réglage actuel, déclenché à la main depuis la page Réglages.
 * @returns {Promise<{removed: number, bytes: number, disabled?: boolean}>}
 */
async function cleanCoverCacheNow() {
  const { coverMaxAgeDays } = settings.getCacheSettings();
  if (!coverMaxAgeDays) return { removed: 0, bytes: 0, disabled: true };
  const result = await cleanCoverCache(coverMaxAgeDays);
  if (result.removed > 0) log(`${i18n.t('log.cover_cache_manual_x_file_s', result.removed, coverMaxAgeDays, (result.bytes / 1048576).toFixed(1))}`);
  return result;
}

/**
 * Vide tout le cache des pochettes, quelle que soit leur ancienneté (bouton « Tout vider » de la page Réglages).
 * Mêmes garde-fous que le nettoyage : seuls les fichiers du cache créés par l'appli sont supprimés.
 * @returns {Promise<{removed: number, bytes: number}>}
 */
async function clearCoverCacheNow(dir = config.COVER_CACHE_DIR) {
  const result = { removed: 0, bytes: 0 };
  if (!(await fs.pathExists(dir))) return result;
  for (const name of await fs.readdir(dir)) {
    if (!CACHE_FILE.test(name)) continue;
    const file = path.join(dir, name);
    try {
      const stat = await fs.lstat(file);
      if (!stat.isFile()) continue;
      await fs.remove(file);
      result.removed++;
      result.bytes += stat.size;
    } catch (e) {
      log(`${i18n.t('log.cover_cache_can_t_delete_x', name, e.message)}`);
    }
  }
  if (result.removed > 0) log(`${i18n.t('log.cover_cache_emptied_manual_x_file', result.removed, (result.bytes / 1048576).toFixed(1))}`);
  return result;
}

async function runCleanup() {
  const { coverMaxAgeDays } = settings.getCacheSettings(); // relu à chaque passage : tient compte des changements de réglage
  if (!coverMaxAgeDays) return;
  try {
    const { removed, bytes } = await cleanCoverCache(coverMaxAgeDays);
    if (removed > 0) log(`${i18n.t('log.cover_cache_x_file_s_unused', removed, coverMaxAgeDays, (bytes / 1048576).toFixed(1))}`);
  } catch (err) {
    log(`${i18n.t('log.can_t_clean_the_cover_cache', err.message)}`);
  }
}

const TOUCH_EVERY_MS = 6 * 60 * 60 * 1000;
const lastTouched = new Map(); // fichier -> dernière mise à jour de sa date (évite d'écrire à chaque affichage)

/** Note qu'une pochette vient d'être utilisée (met à jour la date de l'image et de sa fiche .json). */
function markCoverUsed(cacheFile) {
  const now = Date.now();
  if (now - (lastTouched.get(cacheFile) || 0) < TOUCH_EVERY_MS) return;
  if (lastTouched.size > 20000) lastTouched.clear();
  lastTouched.set(cacheFile, now);

  const date = new Date(now);
  for (const file of [cacheFile, `${cacheFile}.json`]) {
    fs.utimes(file, date, date).catch(() => { /* fichier supprimé entre-temps : sans importance */ });
  }
}

let firstRunTimer = null;
let intervalTimer = null;

function schedule(firstRunDelayMs) {
  clearTimeout(firstRunTimer);
  clearInterval(intervalTimer);
  firstRunTimer = null;
  intervalTimer = null;

  const { coverMaxAgeDays, cleanupIntervalHours } = settings.getCacheSettings();
  if (!coverMaxAgeDays) {
    log(i18n.t('log.cover_cache_cleanup_turned_off_duration'));
    return;
  }
  log(`${i18n.t('log.cover_cache_deleting_covers_unused_for', coverMaxAgeDays, cleanupIntervalHours)}`);
  firstRunTimer = setTimeout(runCleanup, firstRunDelayMs);
  firstRunTimer.unref();
  intervalTimer = setInterval(runCleanup, cleanupIntervalHours * 60 * 60 * 1000);
  intervalTimer.unref();
}

/** Lance un nettoyage au démarrage (30 s après, pour laisser le serveur démarrer tranquillement), puis un par intervalle. */
function startCoverCleanup() {
  schedule(30 * 1000);
}

/** À appeler après un changement des réglages de cache : reprogramme le nettoyage (premier passage dans 5 s). */
function rescheduleCoverCleanup() {
  schedule(5 * 1000);
}

/**
 * Ancien emplacement du cache (src/cache/covers) : les pochettes qui s'y trouvent encore sont déplacées dans le nouveau
 * (data/covers), une fois, au démarrage. Rien n'est supprimé : un fichier déjà présent à l'arrivée reste à sa place.
 */
async function moveOldCoverCache(from = config.OLD_COVER_CACHE_DIR, to = config.COVER_CACHE_DIR) {
  if (!from || path.resolve(from) === path.resolve(to)) return 0;
  let names = [];
  try { names = await fs.readdir(from); } catch (e) { return 0; }
  if (!names.length) return 0;
  await fs.ensureDir(to);
  let moved = 0;
  for (const name of names) {
    const src = path.join(from, name); const dst = path.join(to, name);
    try {
      if (!(await fs.stat(src)).isFile() || await fs.pathExists(dst)) continue;
      await fs.move(src, dst); moved++;
    } catch (e) { /* fichier occupé ou illisible : laissé à sa place */ }
  }
  if (moved) log(require('./i18n').t('log.covers_cache_moved', moved, to));
  return moved;
}

module.exports = { moveOldCoverCache, startCoverCleanup, rescheduleCoverCleanup, cleanCoverCache, cleanCoverCacheNow, clearCoverCacheNow, getCoverCacheStats, markCoverUsed };
