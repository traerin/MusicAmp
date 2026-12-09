/**
 * État des téléchargements envoyé à l'interface (page Téléchargements, notifications), annulation et suppression
 * d'un téléchargement depuis la page.
 *
 * Partie du moteur de téléchargement (voir src/downloader.js pour la vue d'ensemble).
 */
const i18n = require('../i18n');
const { log } = require('../logger');
const { sleep, HttpError } = require('../helpers');
const failures = require('../failedStore');
const { activeDownloadsTracker, emitDownloadEvent, emitProgress, getIo, groupIdOf, isBackgroundDownload } = require('./core');
const { cancelSlskdTransfers, removeTemporaryFiles } = require('./cleanup');
const { groupSpeeds } = require('./monitor');
const settings = require('../settingsStore');
const config = require('../config');

/**
 * Étape d'un transfert qui n'est ni en file chez la source ni en train de recevoir des octets :
 *   requested  : demande envoyée à la source (slskd « Requested ») ;
 *   connecting : connexion à la source (« Initializing ») ;
 *   starting   : transfert ouvert, mais aucun octet reçu (« InProgress » à 0).
 * Sans octet reçu pendant DOWNLOAD_TIMEOUT_MS, la source est abandonnée : giveUpAt donne ce moment.
 */
const PHASES = ['requested', 'connecting', 'starting'];
function phaseOf(track) {
  if (track.status !== 'downloading' || track.transferQueued === true || track.bytes > 0) return null;
  const s = String(track.transferState || '');
  if (!s) return null;
  if (/Requested/i.test(s)) return 'requested';
  if (/Initializing/i.test(s)) return 'connecting';
  if (/InProgress/i.test(s)) return 'starting';
  return null;
}
const giveUpAtOf = (track) => (phaseOf(track) && track.lastProgressTime ? track.lastProgressTime + config.DOWNLOAD_TIMEOUT_MS : null);

/**
 * Fin de la patience d'un morceau en file d'attente chez la source (horodatage), ou null : pas en file, patience
 * illimitée (réglage à 0), ou « Attendre sans limite » demandé pour ce téléchargement.
 */
function queueDeadlineOf(track) {
  if (track.status !== 'downloading' || track.transferQueued !== true || track.bytes > 0 || !track.queuedSince) return null;
  if (track.waitForever || track.albumMetadata?.waitForever) return null;
  const waitMs = settings.getQueueLimitSettings(track.albumMetadata?.queueKind || track.queueKind || 'direct').maxWaitSeconds * 1000;
  return waitMs > 0 ? track.queuedSince + waitMs : null;
}

/**
 * Quand le morceau devrait sortir de la file de la source, au rythme observé (horodatage), ou null : pas assez de recul
 * (moins de 3 minutes d'observation). `stuck` : la file n'a pas avancé depuis au moins 5 minutes.
 */
const QUEUE_PACE_MIN_MS = 3 * 60 * 1000;
function queuePaceOf(track) {
  if (track.status !== 'downloading' || track.remoteQueued !== true || !(track.placeLast > 0) || !track.placeFirstAt) return null;
  const span = track.placeLastAt - track.placeFirstAt;
  if (span < QUEUE_PACE_MIN_MS) return null;
  const moved = track.placeFirst - track.placeLast;
  if (moved <= 0) return span >= 5 * 60 * 1000 ? { stuck: true, eta: null } : null;
  return { stuck: false, eta: Math.round(track.placeLastAt + (track.placeLast / moved) * span) };
}

/**
 * « Attendre sans limite » : les morceaux de ce téléchargement en file d'attente chez la source y restent, quel que soit
 * le délai réglé (Réglages › Téléchargements), jusqu'à ce que la source les envoie. Vaut aussi pour les morceaux qui
 * remplaceraient l'un d'eux (album).
 */
function waitForeverGroup(groupId) {
  const entries = Array.from(activeDownloadsTracker.entries()).filter(([key, t]) => groupIdOf(key, t) === String(groupId));
  if (entries.length === 0) throw new HttpError(404, i18n.t('server.download_not_found_maybe_already_finished'));
  const live = entries.filter(([, t]) => t.status === 'downloading');
  if (live.length === 0) throw new HttpError(409, i18n.t('server.the_download_is_already_finished'));
  for (const [, t] of live) { t.waitForever = true; if (t.albumMetadata) t.albumMetadata.waitForever = true; }
  const first = live[0][1];
  log(`${i18n.t('log.unlimited_wait_requested_for_x_x', first.meta?.artist ? `${first.meta.artist} - ` : '', first.meta?.title || first.parentDir || first.filename)}`);
  emitProgress();
  return { success: true };
}

// ÉTAT ENVOYÉ À L'INTERFACE
// =============================================================================

/**
 * Arrête un téléchargement en cours : retire du tracker (donc de la page Téléchargements), annule dans slskd,
 * supprime les fichiers temporaires et prévient les navigateurs (toasts).
 * @throws {HttpError} 404 inconnu, 409 déjà terminé / en cours d'import
 */
async function cancelDownloadGroup(groupId) {
  const entries = Array.from(activeDownloadsTracker.entries()).filter(([key, t]) => groupIdOf(key, t) === String(groupId));
  if (entries.length === 0) throw new HttpError(404, i18n.t('server.download_not_found_maybe_already_finished'));
  if (entries.some(([, t]) => t.beetsProcessing)) throw new HttpError(409, i18n.t('server.import_in_progress_impossible_to_cancel'));
  if (entries.every(([, t]) => t.status === 'completed')) throw new HttpError(409, i18n.t('server.the_download_is_already_finished'));

  // Tout de suite, sans attente : le moteur de surveillance ne doit plus ni relancer ni importer ces fichiers
  const trackedList = entries.map(([, t]) => t);
  trackedList.forEach((t) => { t.cancelled = true; if (t.albumMetadata?.job) t.albumMetadata.cancelled = true; }); // plus aucun remplacement de piste
  for (const [key] of entries) activeDownloadsTracker.delete(key);

  const first = trackedList[0];
  failures.finishDownloading(first.albumMetadata?.failureKey, { done: false }); // annulé à la main : la demande redevient « en attente » dans Échecs
  emitDownloadEvent('cancelled', first.albumMetadata?.failureKey);
  const meta = first.meta || {};
  const artist = meta.artist || first.artist || '';
  const title = meta.title || first.parentDir || first.filename || '';
  log(`${i18n.t('log.download_cancelled_by_the_user_x', artist ? `${artist} - ` : '', title, trackedList.length)}`);

  emitProgress();
  if (getIo()) {
    getIo().emit('download_cancelled', {
      id: String(groupId),
      meta,
      artist,
      title,
      parentDir: first.parentDir || '',
      query: first.searchQuery || ''
    });
  }

  // Annulation côté slskd, par peer
  const byPeer = new Map();
  for (const t of trackedList) {
    if (t.virtual) continue; // remplacement en cours : pas de transfert slskd
    if (!byPeer.has(t.username)) byPeer.set(t.username, []);
    byPeer.get(t.username).push(t);
  }
  for (const [username, list] of byPeer) {
    try {
      await cancelSlskdTransfers(username, list);
    } catch (err) {
      log(`${i18n.t('log.error_during_the_slskd_cancellation_for', username, err.message)}`);
    }
  }

  // Laisse à slskd le temps de relâcher les fichiers avant de les supprimer
  await sleep(1500);
  try {
    await removeTemporaryFiles(trackedList);
  } catch (err) {
    log(`${i18n.t('log.error_while_cleaning_temporary_files_x', err.message)}`);
  }
  return { success: true };
}

/**
 * Supprime de la bibliothèque les fichiers d'un téléchargement terminé (et le dossier de l'album s'il est vide),
 * puis le retire de la liste des téléchargements.
 * @throws {HttpError} 404 inconnu, 409 pas terminé / emplacement inconnu
 */
async function deleteDownloadedGroup(groupId) {
  const entries = Array.from(activeDownloadsTracker.entries()).filter(([key, t]) => groupIdOf(key, t) === String(groupId));
  if (entries.length === 0) throw new HttpError(404, i18n.t('server.download_not_found_maybe_already_removed'));
  if (entries.some(([, t]) => t.status !== 'completed' || t.beetsProcessing)) {
    throw new HttpError(409, i18n.t('server.the_download_is_not_finished'));
  }

  const files = entries.flatMap(([, t]) => t.libraryFiles || []);
  if (files.length === 0) throw new HttpError(409, i18n.t('server.file_location_unknown_deletion_impossible'));

  const result = await require('../libraryTrash').deleteLibraryFiles(files);
  if (result.deleted === 0 && result.missing === 0) throw new HttpError(500, i18n.t('server.no_file_deleted'));

  for (const [key] of entries) activeDownloadsTracker.delete(key);
  emitProgress();
  log(`${i18n.t('log.download_deleted_from_the_library_x', result.deleted, result.foldersRemoved.length ? `, ${i18n.t('server.folder_removed')}` : '')}`);
  return result;
}

/** Fichiers rangés dans la bibliothèque pour un téléchargement terminé (playlist Plex…). */
function getLibraryFilesOfGroup(groupId) {
  const entries = Array.from(activeDownloadsTracker.entries()).filter(([key, t]) => groupIdOf(key, t) === String(groupId));
  if (entries.length === 0) throw new HttpError(404, i18n.t('server.download_not_found_maybe_already_removed'));
  if (entries.some(([, t]) => t.status !== 'completed' || t.beetsProcessing)) {
    throw new HttpError(409, i18n.t('server.the_download_is_not_finished'));
  }
  const files = entries.flatMap(([, t]) => t.libraryFiles || []);
  if (files.length === 0) throw new HttpError(409, i18n.t('server.file_location_unknown'));
  return files;
}

function getFormattedDownloadsState() {
  const groups = new Map();
  const processingGroups = new Set(); // groupes dont l'import Beets est en cours
  const archivedGroups = new Map(); // groupe -> true tant que toutes ses pistes sont dans l'historique
  const libraryFileCounts = new Map(); // groupe -> nombre de fichiers rangés dans la bibliothèque

  for (const [key, track] of activeDownloadsTracker.entries()) {
    const groupId = groupIdOf(key, track);

    if (!groups.has(groupId)) {
      groups.set(groupId, {
        id: groupId,
        title: track.parentDir || track.meta?.artist || track.artist || 'Téléchargements',
        metaTitle: track.meta?.title || '',
        artist: track.meta?.artist || track.artist || '',
        mode: track.mode,
        tracks: [],
        status: 'downloading',
        progress: 0,
        background: true
      });
    }
    // Lancé en arrière-plan (relance d'un échec, import par lot) : les notifications le regroupent avec les autres (download-toast.js)
    if (!isBackgroundDownload(track)) groups.get(groupId).background = false;

    groups.get(groupId).tracks.push({
      key,
      filename: track.filename,
      status: track.status || 'downloading',
      progress: track.progress || 0,
      bytes: track.bytes || 0,
      totalBytes: track.totalBytes || track.expectedBytes || 0,
      // En file d'attente chez la source (rien reçu) ; place dans sa file seulement si slskd la donne
      queued: track.status === 'downloading' && track.transferQueued === true && !(track.bytes > 0),
      // « Queued, Locally » : la demande n'a pas encore été acceptée par la source (pas encore dans SA file : pas de place possible)
      queuedLocally: track.status === 'downloading' && track.transferQueued === true && !track.remoteQueued && !(track.bytes > 0),
      // Dans la file de la source, mais elle n'a pas répondu à la demande de place (au moins une fois)
      placeUnknown: track.status === 'downloading' && track.remoteQueued === true && !track.placeInQueue && (track.queuePlaceFailures || 0) > 0,
      placeInQueue: track.status === 'downloading' && track.transferQueued === true ? (track.placeInQueue || null) : null,
      queueDeadline: queueDeadlineOf(track),
      phase: phaseOf(track),
      giveUpAt: giveUpAtOf(track),
      queuePace: queuePaceOf(track),
      waitForever: Boolean(track.waitForever || track.albumMetadata?.waitForever)
    });
    if (track.beetsProcessing) processingGroups.add(groupId);
    archivedGroups.set(groupId, (archivedGroups.get(groupId) ?? true) && Boolean(track.archived));
    if (track.libraryFiles?.length) libraryFileCounts.set(groupId, (libraryFileCounts.get(groupId) || 0) + track.libraryFiles.length);
  }

  return Array.from(groups.values()).map((group) => {
    const total = group.tracks.length;
    if (total === 0) return group;

    const finished = group.tracks.filter((t) => t.status === 'completed').length; // un transfert échoué est retiré du suivi (pas d'état « échoué »)
    const progressSum = group.tracks.reduce((sum, t) => sum + (t.progress || (t.status === 'completed' ? 100 : 0)), 0);

    // Avancement calculé sur les octets reçus (et non sur le nombre de morceaux terminés) quand la taille de chaque fichier est connue.
    // Plafonné à 99 % tant que tout n'est pas terminé : 100 % veut toujours dire « fini » pour les toasts.
    group.totalBytes = group.tracks.reduce((sum, t) => sum + t.totalBytes, 0);
    if (group.tracks.every((t) => t.totalBytes > 0)) {
      group.bytes = group.tracks.reduce((sum, t) => sum + (t.status === 'completed' ? t.totalBytes : Math.min(t.bytes, t.totalBytes)), 0);
      const percent = Math.round((group.bytes / group.totalBytes) * 100);
      group.progress = finished === total ? percent : Math.min(percent, 99);
    } else {
      group.progress = Math.round(progressSum / total);
    }
    group.speed = finished === total ? 0 : (groupSpeeds.get(group.id) || 0); // octets/s : débit réel du téléchargement (voir sampleGroupSpeeds)
    if (finished === total) group.status = processingGroups.has(group.id) ? 'processing' : 'completed';
    // En file : tous les morceaux restants attendent chez la source et rien n'arrive. Place : la plus proche connue.
    // queuedCount : morceaux en file chez la source, même quand d'autres arrivent déjà (album en partie en cours) ;
    // la place est alors celle du morceau le mieux placé, pour l'afficher sur la carte sans avoir à la déplier.
    const waiting = group.tracks.filter((t) => t.status !== 'completed');
    group.queued = group.status === 'downloading' && waiting.length > 0 && waiting.every((t) => t.queued) && !(group.speed > 0);
    // Tout attend, mais aucune source n'a encore accepté la demande (« Queued, Locally ») ; ou toutes celles en file taisent leur place
    group.queuedLocally = group.queued && waiting.every((t) => t.queuedLocally);
    group.placeUnknown = group.queued && !group.queuedLocally && waiting.filter((t) => !t.queuedLocally).every((t) => t.placeUnknown);
    const inQueue = group.status === 'downloading' ? waiting.filter((t) => t.queued || Number.isFinite(t.placeInQueue)) : [];
    group.queuedCount = inQueue.length;
    // Rien en file et rien reçu : l'étape la moins avancée des morceaux restants, et quand la source sera abandonnée
    const phased = group.status === 'downloading' && !group.queued && !(group.speed > 0) && !(group.bytes > 0) ? waiting.filter((t) => t.phase) : [];
    group.phase = phased.length && phased.length === waiting.filter((t) => !t.queued).length ? PHASES[Math.min(...phased.map((t) => PHASES.indexOf(t.phase)))] : null;
    group.giveUpAt = group.phase ? Math.min(...phased.map((t) => t.giveUpAt).filter(Boolean)) || null : null;
    const places = inQueue.map((t) => t.placeInQueue).filter((p) => Number.isFinite(p));
    group.placeInQueue = inQueue.length && places.length ? Math.min(...places) : null;
    // Patience : le premier morceau en file qui sera abandonné (horodatage), et le bouton « Attendre sans limite »
    const deadlines = inQueue.map((t) => t.queueDeadline).filter(Boolean);
    group.queueDeadline = deadlines.length ? Math.min(...deadlines) : null;
    // Au rythme de la file : le morceau qui va être abandonné le premier passera-t-il avant ? (sinon : « Sans limite » mis en avant)
    const first = inQueue.filter((t) => t.queueDeadline).sort((a, b) => a.queueDeadline - b.queueDeadline)[0];
    const pace = first && first.queuePace;
    group.queueEta = pace && !pace.stuck ? pace.eta : null;
    group.queueStuck = Boolean(pace && pace.stuck);
    group.queueLate = Boolean(first && pace && (pace.stuck || pace.eta > first.queueDeadline));
    group.waitForever = group.tracks.some((t) => t.waitForever);
    group.canWaitForever = group.status === 'downloading' && deadlines.length > 0;

    // Bouton « Supprimer » : seulement si tout est terminé, importé et que l'on sait où sont les fichiers
    group.fileCount = libraryFileCounts.get(group.id) || 0;
    group.canDelete = group.status === 'completed' && group.tracks.every((t) => t.status === 'completed') && group.fileCount > 0;

    // Bouton « Annuler » : tant que le téléchargement n'est ni terminé ni en import
    group.canCancel = group.status === 'downloading';

    // Déjà inscrit dans l'historique : la page ne l'affiche plus dans les téléchargements en cours
    group.archived = Boolean(archivedGroups.get(group.id));

    return group;
  });
}

module.exports = {
  getFormattedDownloadsState,
  deleteDownloadedGroup,
  getLibraryFilesOfGroup,
  cancelDownloadGroup,
  waitForeverGroup
};
