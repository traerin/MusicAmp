/**
 * Ménage autour des transferts : annulation chez slskd, fichiers temporaires, purge du tracker après 1 h, et
 * enregistrement d'un téléchargement terminé dans l'historique.
 *
 * Partie du moteur de téléchargement (voir src/downloader.js pour la vue d'ensemble).
 */
const path = require('path');
const fs = require('fs-extra');
const config = require('../config');
const { log } = require('../logger');
const { normalizePath, cleanTrackTitle } = require('../helpers');
const history = require('../downloadHistory');
const failures = require('../failedStore');
const { PURGE_DELAY_MS, activeDownloadsTracker, emitDownloadEvent, emitProgress, slskdApi } = require('./core');

/**
 * Inscrit un téléchargement terminé dans l'historique (fichier JSON) et le marque `archived` :
 * la page le retire du bloc « Téléchargements » pour le montrer dans « Historique ».
 * Le tracker, lui, ne change pas (même purge après 1 h qu'avant) : les notifications (toasts) reçoivent donc
 * exactement les mêmes états qu'avant, y compris « terminé ».
 * Ne lève jamais d'exception.
 * @param {Array<[string, object]>} entries paires [clé, entrée du tracker] du téléchargement
 */
/** Sources d'un téléchargement, avec leur nombre de pistes, la plus fournie d'abord (une seule pour un téléchargement habituel). */
function sourcesOf(entries) {
  const counts = new Map();
  for (const [, t] of entries) counts.set(t.username || '', (counts.get(t.username || '') || 0) + 1);
  return [...counts.entries()].map(([username, tracks]) => ({ username, tracks })).sort((a, b) => b.tracks - a.tracks);
}
function recordInHistory(entries, imported) {
  try {
    const first = entries[0][1];
    const meta = first.meta || {};
    const isAlbum = first.mode === 'album';
    history.add({
      mode: isAlbum ? 'album' : 'track',
      title: isAlbum ? (meta.title || meta.album || first.parentDir) : (meta.title || cleanTrackTitle(first.filename || '')),
      artist: meta.artist || first.artist || '',
      album: meta.album || (isAlbum ? (meta.title || '') : ''),
      year: meta.year || '',
      trackCount: entries.length,
      tracks: entries.map(([, t]) => t.filename),
      username: sourcesOf(entries)[0]?.username || first.username, // la source qui a fourni le plus de pistes
      sources: sourcesOf(entries),
      completedAt: new Date().toISOString(),
      destination: imported?.destination || null,
      libraryFiles: imported?.files || [],
      imported: Boolean(imported?.imported)
    });
    entries.forEach(([, t]) => { t.archived = true; }); // la page Téléchargements ne l'affiche plus dans « en cours »
    // Téléchargé en entier : la demande peut enfin sortir de la liste « Échecs » (si elle y était)
    failures.finishDownloading(first.albumMetadata?.failureKey, { done: true, quality: first.obtainedQuality || '' });
    emitDownloadEvent('finished', first.albumMetadata?.failureKey, { quality: first.obtainedQuality || '', imported: Boolean(imported?.imported) });
    return true;
  } catch (err) {
    log(`⚠️ Historique des téléchargements : enregistrement impossible (${err.message})`);
    return false;
  }
}
/** Programme la suppression d'entrées du tracker une heure après la fin du téléchargement. */
function schedulePurge(label, shouldPurge) {
  setTimeout(() => {
    let purged = 0;
    for (const [key, tracked] of activeDownloadsTracker.entries()) {
      if (shouldPurge(key, tracked)) {
        activeDownloadsTracker.delete(key);
        purged++;
      }
    }
    if (purged > 0) {
      emitProgress();
      log(`🧹 Purge automatique ${label} après 1h.`);
    }
  }, PURGE_DELAY_MS);
}
/**
 * Annule dans slskd les transferts d'un peer (annulation puis retrait de la liste de slskd).
 * @param {Array} trackedList entrées du tracker de CE peer
 */
async function cancelSlskdTransfers(username, trackedList) {
  let remoteFiles = [];
  try {
    const { data } = await slskdApi.get(`/api/v0/transfers/downloads/${encodeURIComponent(username)}`);
    remoteFiles = (data?.directories || []).flatMap((d) => d.files || []);
  } catch (e) {
    // Peer inconnu de slskd (transfert pas encore créé) : on se rabat sur les ids déjà connus
  }

  for (const tracked of trackedList) {
    const wanted = normalizePath(tracked.rawFilename);
    const id = tracked.transferId || remoteFiles.find((f) => normalizePath(f.filename) === wanted)?.id;
    if (!id) continue;

    const url = `/api/v0/transfers/downloads/${encodeURIComponent(username)}/${id}`;
    try {
      await slskdApi.delete(url);                       // 1er appel : annule le transfert en cours
    } catch (e) {
      log(`[Slskd] Note : annulation du transfert ${id} de ${username} impossible : ${e.message}`);
    }
    try {
      await slskdApi.delete(url, { params: { remove: true } }); // 2e appel : le retire de la liste de slskd
    } catch (e) {
      // Déjà retiré : sans importance
    }
  }
  log(`[Slskd] ${trackedList.length} transfert(s) de ${username} annulé(s).`);
}
/**
 * Supprime les fichiers (même partiels) déjà déposés par slskd dans le dossier de téléchargement,
 * puis le dossier lui-même s'il est vide. Ne touche jamais à un fichier d'un autre téléchargement en cours.
 */
async function removeTemporaryFiles(trackedList) {
  const root = path.resolve(config.DOWNLOADS_DIR);
  const nfc = (s) => s.normalize('NFC');
  const stillUsed = new Set(Array.from(activeDownloadsTracker.values()).map((t) => nfc(normalizePath(t.rawFilename))));
  const folders = new Set();

  for (const tracked of trackedList) {
    const remote = normalizePath(tracked.rawFilename);
    const folderName = path.basename(path.dirname(remote));
    const fileName = path.basename(remote);
    if (!folderName || folderName === '.' || !fileName) continue;

    const folder = path.resolve(root, folderName);
    if (folder === root || !folder.startsWith(root + path.sep)) continue; // jamais en dehors du dossier de téléchargement
    if (stillUsed.has(nfc(remote))) continue;                              // même fichier redemandé depuis : on n'y touche pas

    let names;
    try {
      names = await fs.readdir(folder);
    } catch (e) {
      continue; // dossier pas encore créé : rien à nettoyer
    }
    folders.add(folder);

    // Le fichier lui-même, et ses variantes partielles éventuelles (« nom.flac.incomplete »…)
    for (const name of names.filter((n) => nfc(n) === nfc(fileName) || nfc(n).startsWith(`${nfc(fileName)}.`))) {
      try {
        await fs.remove(path.join(folder, name));
        log(`🧹 Fichier temporaire supprimé : ${path.join(folder, name)}`);
      } catch (e) {
        log(`⚠️ Impossible de supprimer ${path.join(folder, name)} : ${e.message}`);
      }
    }
  }

  for (const folder of folders) {
    try {
      if ((await fs.readdir(folder)).length === 0) {
        await fs.rmdir(folder);
        log(`🧹 Dossier temporaire vide supprimé : ${folder}`);
      }
    } catch (e) {
      // dossier non vide (fichiers d'un autre téléchargement) ou déjà supprimé : on le laisse
    }
  }
}

module.exports = {
  cancelSlskdTransfers,
  recordInHistory,
  removeTemporaryFiles,
  schedulePurge
};
