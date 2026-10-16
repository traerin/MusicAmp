/**
 * Nettoyage du cache des pochettes (src/cache/covers) : supprime celles qui n'ont pas été affichées depuis X jours.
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
      log(`⚠️ Nettoyage des pochettes : suppression de ${name} impossible (${e.message})`);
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
  if (result.removed > 0) log(`🧹 Cache des pochettes (manuel) : ${result.removed} fichier(s) inutilisé(s) depuis ${coverMaxAgeDays} jours supprimé(s) (${(result.bytes / 1048576).toFixed(1)} Mo libérés).`);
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
      log(`⚠️ Cache des pochettes : suppression de ${name} impossible (${e.message})`);
    }
  }
  if (result.removed > 0) log(`🧹 Cache des pochettes vidé (manuel) : ${result.removed} fichier(s) supprimé(s) (${(result.bytes / 1048576).toFixed(1)} Mo libérés).`);
  return result;
}

async function runCleanup() {
  const { coverMaxAgeDays } = settings.getCacheSettings(); // relu à chaque passage : tient compte des changements de réglage
  if (!coverMaxAgeDays) return;
  try {
    const { removed, bytes } = await cleanCoverCache(coverMaxAgeDays);
    if (removed > 0) log(`🧹 Cache des pochettes : ${removed} fichier(s) inutilisé(s) depuis ${coverMaxAgeDays} jours supprimé(s) (${(bytes / 1048576).toFixed(1)} Mo libérés).`);
  } catch (err) {
    log(`⚠️ Nettoyage du cache des pochettes impossible : ${err.message}`);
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
    log('ℹ️ Nettoyage du cache des pochettes désactivé (durée à 0 dans les réglages).');
    return;
  }
  log(`🧹 Cache des pochettes : suppression des pochettes inutilisées depuis ${coverMaxAgeDays} jours, vérification toutes les ${cleanupIntervalHours} h.`);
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

module.exports = { startCoverCleanup, rescheduleCoverCleanup, cleanCoverCache, cleanCoverCacheNow, clearCoverCacheNow, getCoverCacheStats, markCoverUsed };
