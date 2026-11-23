/**
 * Surveillance des transferts (boucle de 5 s) : état de chaque fichier chez slskd, place dans la file, fins de
 * téléchargement (import Beets) et échecs ; vitesse et avancement en temps réel.
 *
 * Partie du moteur de téléchargement (voir src/downloader.js pour la vue d'ensemble).
 */
const config = require('../config');
const { log } = require('../logger');
const { transition } = require('../stateMachines'); // états : voir src/stateMachines.js
const { normalizePath } = require('../helpers');
const { processWithBeets } = require('../postProcess');
const settings = require('../settingsStore');
const { activeDownloadsTracker, emitProgress, formatWait, groupIdOf, slskdApi } = require('./core');
const { recordInHistory, schedulePurge } = require('./cleanup');
const { buildSearchQuery, setSearchQuery } = require('./search');
const { checkJobState, handleJobTrackFailure } = require('./albumJobs');

// SURVEILLANCE DES TRANSFERTS (boucle de 5 s)
// =============================================================================

/**
 * Un fichier progresse : on « rafraîchit » aussi les fichiers frères (même peer et même dossier). Leur attente en file chez la source
 * repart aussi de zéro : un album téléchargé piste par piste chez la même personne n'est pas abandonné tant qu'il avance.
 */
function updateGroupProgressTime(tracked, now) {
  tracked.lastProgressTime = now;
  tracked.queuedSince = 0;
  for (const sibling of activeDownloadsTracker.values()) {
    if (
      sibling.username?.toLowerCase() === tracked.username?.toLowerCase() &&
      ((tracked.albumId && sibling.albumId === tracked.albumId) ||
       (tracked.parentDir && sibling.parentDir === tracked.parentDir) ||
       tracked.mode === 'track')
    ) {
      sibling.lastProgressTime = now;
      sibling.queuedSince = 0;
    }
  }
}

/**
 * Compare le tracker à l'état réel des transferts slskd.
 * @returns {{failures: Array, completions: Array}} fichiers en échec / terminés
 */
function scanTransfers(downloads, now) {
  const failures = [];
  const completions = [];
  const isStalled = (tracked) => now - tracked.lastProgressTime > config.DOWNLOAD_TIMEOUT_MS;
  const timeoutSeconds = config.DOWNLOAD_TIMEOUT_MS / 1000;

  for (const [key, tracked] of activeDownloadsTracker.entries()) {
    if (tracked.status === 'completed' || tracked.virtual) continue; // (un transfert échoué est retiré du suivi : pas d'état « échoué »)

    const fail = (reason) => failures.push({ key, tracked, reason });

    // 1. Le peer n'apparaît plus dans slskd
    const userTransfer = downloads.find((u) => u.username?.toLowerCase() === tracked.username.toLowerCase());
    if (!userTransfer) {
      if (isStalled(tracked)) {
        log(`⏱️ Peer ${tracked.username} introuvable depuis plus de ${timeoutSeconds}s. Annulation de ${tracked.filename}`);
        fail('Peer non répondant / Timeout');
      }
      continue;
    }

    // 2. Le fichier n'apparaît plus chez ce peer
    const wantedPath = normalizePath(tracked.rawFilename);
    const fileTransfer = (userTransfer.directories || [])
      .flatMap((d) => d.files || [])
      .find((f) => normalizePath(f.filename) === wantedPath);

    if (!fileTransfer) {
      if (isStalled(tracked)) {
        log(`⏱️ Fichier ${tracked.filename} disparu de la liste Slskd de ${tracked.username}`);
        fail('Fichier introuvable en cours de transfert');
      }
      continue;
    }

    tracked.transferId = fileTransfer.id;

    // 3. Le transfert avance-t-il ?
    const state = fileTransfer.state || '';
    const bytesTransferred = fileTransfer.bytesTransferred || 0;
    if (bytesTransferred > tracked.lastBytesTransferred) {
      tracked.lastBytesTransferred = bytesTransferred;
      updateGroupProgressTime(tracked, now);
    }

    // Avancement en octets pour l'affichage (la vitesse est calculée par groupe : voir sampleGroupSpeeds)
    if (Number(fileTransfer.size) > 0) tracked.totalBytes = Number(fileTransfer.size);
    tracked.bytes = state.startsWith('Completed, Succeeded') ? (tracked.totalBytes || bytesTransferred) : bytesTransferred;
    noteTransferState(tracked, fileTransfer);
    if (tracked.remoteQueued) askQueuePlace(tracked, fileTransfer, now);

    // En file d'attente chez la source (« Queued ») : on patiente jusqu'au délai réglé (Réglages › Téléchargements, 90 s par défaut,
    // comme avant), puis source suivante. Les 90 s sans progression ne comptent qu'une fois le téléchargement démarré.
    if (state.startsWith('Queued')) {
      // 0 = illimitée : réglage, ou « Attendre sans limite » sur la carte (page Téléchargements) pour ce téléchargement
      const waitMs = tracked.waitForever || tracked.albumMetadata?.waitForever ? 0
        : settings.getQueueLimitSettings(tracked.albumMetadata?.queueKind || tracked.queueKind || 'direct').maxWaitSeconds * 1000;
      const patience = formatWait(waitMs / 1000);
      if (!tracked.queuedSince) {
        tracked.queuedSince = tracked.lastProgressTime || now; // depuis le lancement, ou la dernière progression (du fichier ou d'un frère)
        if ((waitMs === 0 || waitMs > config.DOWNLOAD_TIMEOUT_MS) && !tracked.queueLogged) {
          tracked.queueLogged = true;
          log(`⏳ ${tracked.filename} : en file d'attente chez ${tracked.username}${Number.isFinite(fileTransfer.placeInQueue) ? ` (place ${fileTransfer.placeInQueue})` : ''}, ${waitMs ? `patience jusqu'à ${patience}` : 'patience illimitée'}.`);
        }
      }
      if (waitMs === 0 || now - tracked.queuedSince < waitMs) {
        tracked.lastProgressTime = now;
        continue;
      }
      log(`⏱️ ${tracked.filename} toujours en file d'attente chez ${tracked.username} après ${patience} : abandon de cette source.`);
      fail(`Toujours en file d'attente chez la source après ${patience}`);
      continue;
    }

    if (state === 'Completed, Succeeded' || fileTransfer.isSucceeded) {
      log(`🎉 Téléchargement Slskd réussi : ${tracked.filename}`);
      updateGroupProgressTime(tracked, now);
      completions.push({ key, tracked });
    } else if (['Rejected', 'Cancelled', 'Errored', 'Aborted'].some((s) => state.includes(s))) {
      log(`❌ Téléchargement rejeté/échoué pour ${tracked.filename} (État : ${state})`);
      fail(`Échec du téléchargement (${state})`);
    } else if (isStalled(tracked)) {
      log(`⏱️ Timeout de téléchargement détecté pour ${tracked.filename} chez ${tracked.username}`);
      fail(`Téléchargement bloqué / Timeout (${timeoutSeconds}s sans progression)`);
    }
  }

  return { failures, completions };
}

/**
 * État du transfert chez slskd, pour la page Téléchargements : « en file d'attente chez la source » (Queued, rien reçu) ou
 * « en cours ». La place dans la file (placeInQueue) n'est gardée que si slskd la donne : jamais devinée.
 *
 * slskd distingue « Queued, Locally » (la demande n'est pas encore partie : slskd attend son tour de son côté, la source
 * ne connaît pas encore le fichier) et « Queued, Remotely » (le fichier est dans la file de la source). La place ne se
 * demande que dans le second cas : avant, la source ne peut pas répondre. Dès que le fichier arrive dans sa file, la
 * place est demandée tout de suite (sans attendre le délai entre deux demandes).
 */
/**
 * Rythme de la file de la source : première et dernière place connues (avec l'heure). La page Téléchargements en déduit
 * quand le fichier passera, et prévient si ce sera après l'abandon de la source (bouton « Sans limite »).
 */
function notePlace(tracked, place, now = Date.now()) {
  if (!tracked.placeFirstAt || place > (tracked.placeFirst || 0)) { tracked.placeFirst = place; tracked.placeFirstAt = now; } // départ, ou recul dans la file
  tracked.placeLast = place; tracked.placeLastAt = now;
}

function noteTransferState(tracked, file) {
  const state = String(file.state || '');
  tracked.transferState = state; // état brut de slskd (Requested, Initializing, InProgress…) : étapes détaillées sur la page
  tracked.transferQueued = state.startsWith('Queued');
  const remote = tracked.transferQueued && !/Locally/i.test(state); // « Queued, Remotely » (ou « Queued » seul, anciennes versions de slskd)
  if (remote && !tracked.remoteQueued) { tracked.queuePlaceNextAt = 0; tracked.knownPlace = 0; tracked.placeFirstAt = 0; } // nouvelle entrée dans la file de la source
  tracked.remoteQueued = remote;
  const place = Number(file.placeInQueue);
  if (remote && Number.isFinite(place) && place > 0) { tracked.knownPlace = place; notePlace(tracked, place); }
  tracked.placeInQueue = remote && tracked.knownPlace > 0 ? tracked.knownPlace : null;
}

/**
 * slskd ne connaît la place dans la file que si on la demande à la source (message « PlaceInQueue » du protocole Soulseek,
 * comme le fait Nicotine+) : GET /transfers/downloads/{user}/{id}/position (réponse : un nombre). Demandée dès que le fichier
 * est dans la file de la source, puis toutes les 2 minutes (1 minute, puis 5 minutes, si la source n'a pas répondu), jamais
 * plus de 4 demandes à la fois. Sans réponse : « En file », sans place.
 */
const QUEUE_PLACE_EVERY_MS = 2 * 60 * 1000;
const QUEUE_PLACE_RETRY_MS = [60 * 1000, 5 * 60 * 1000]; // après un 1er échec, puis après les suivants
const QUEUE_PLACE_MAX_IN_FLIGHT = 4;
let queuePlaceInFlight = 0;
function askQueuePlace(tracked, file, now = Date.now()) {
  if (!file?.id || !tracked.username || queuePlaceInFlight >= QUEUE_PLACE_MAX_IN_FLIGHT) return;
  if (tracked.queuePlaceNextAt && now < tracked.queuePlaceNextAt) return;
  tracked.queuePlaceNextAt = now + QUEUE_PLACE_EVERY_MS;
  queuePlaceInFlight += 1;
  slskdApi.get(`/api/v0/transfers/downloads/${encodeURIComponent(tracked.username)}/${encodeURIComponent(file.id)}/position`, { timeout: 30000 })
    .then(({ data }) => {
      const place = Number(typeof data === 'object' && data !== null ? data.placeInQueue : data);
      if (!Number.isFinite(place) || place <= 0) return;
      if (!tracked.knownPlace) log(`📍 ${tracked.filename} : place ${place} dans la file de ${tracked.username}.`);
      tracked.knownPlace = place;
      notePlace(tracked, place);
      tracked.queuePlaceFailures = 0;
      if (tracked.remoteQueued) tracked.placeInQueue = place;
    })
    .catch((err) => { // source qui ne répond pas : on réessaie plus tard ; noté une fois dans les logs, pour comprendre une place absente
      tracked.queuePlaceFailures = (tracked.queuePlaceFailures || 0) + 1;
      tracked.queuePlaceNextAt = Date.now() + QUEUE_PLACE_RETRY_MS[Math.min(tracked.queuePlaceFailures, QUEUE_PLACE_RETRY_MS.length) - 1];
      if (tracked.queuePlaceFailures === 1) {
        const why = err.response ? `slskd a répondu ${err.response.status}${typeof err.response.data === 'string' && err.response.data ? ` : ${err.response.data.slice(0, 160)}` : ''}` : err.message;
        log(`📍 ${tracked.filename} : ${tracked.username} n'a pas donné la place dans sa file (${why}). Nouvel essai dans 1 minute.`);
      }
    })
    .finally(() => { queuePlaceInFlight -= 1; });
}

/** Traite les échecs : un seul traitement par album / morceau en échec. */
async function processFailures(failures) {
  const handled = new Set();

  for (const { key, tracked, reason } of failures) {
    if (tracked.cancelled) continue; // annulé par l'utilisateur entre-temps : pas de relance
    if (tracked.albumMetadata?.job) { await handleJobTrackFailure(key, tracked, reason || 'Échec du transfert'); continue; }
    const failureKey = `${tracked.username}:${tracked.albumId || tracked.parentDir || tracked.filename}`;
    if (handled.has(failureKey)) continue;
    handled.add(failureKey);

    const artist = tracked.meta?.artist || '';
    const title = tracked.meta?.title || '';

    // Critères de recherche : ceux mémorisés à la sélection, ou reconstruits depuis l'entrée du tracker
    const albumMeta = tracked.albumMetadata || {
      mode: tracked.mode,
      meta: tracked.meta,
      officialTracks: tracked.meta?.tracks || [],
      qualityMode: tracked.qualityMode || 'greater',
      parentDir: tracked.parentDir,
      albumId: tracked.albumId
    };

    const query = buildSearchQuery(
      tracked.searchQuery || albumMeta.searchQuery || albumMeta.query, artist, title
    );
    if (query) setSearchQuery(albumMeta, query);

    await require('./retries').handleAlbumDownloadFailure(tracked.username, albumMeta, reason || 'Échec d un morceau en cours de téléchargement');
  }
}

/** Traite les téléchargements terminés : import Beets du morceau, ou de l'album quand TOUTES ses pistes sont là. */
async function processCompletions(completions) {
  completions = completions.filter(({ tracked }) => !tracked.cancelled); // annulé par l'utilisateur entre-temps
  for (const { tracked } of completions) transition('transfer', tracked, 'completed');

  const processedAlbums = new Set();
  const jobsToCheck = new Set();

  for (const { key, tracked } of completions) {
    // --- Morceau seul : import immédiat ---
    if (tracked.mode === 'track') {
      if (!tracked.beetsProcessed) {
        tracked.beetsProcessed = true;
        const imported = await processWithBeets(tracked);
        tracked.libraryFiles = imported?.files || [];
        recordInHistory([[key, tracked]], imported); // le morceau passe dans l'historique
        // On retient CETTE entrée : si le même fichier est retéléchargé entre-temps (même clé), le nouvel élément ne sera pas purgé
        schedulePurge(`du track ${key}`, (k, t) => t === tracked);
      }
      continue;
    }

    // --- Album suivi piste par piste : la piste est notée, le rangement se décide dans checkJobState ---
    if (tracked.albumMetadata?.job) {
      const job = tracked.albumMetadata;
      const slot = job.slots[tracked.slot];
      if (slot && slot.status === 'downloading') transition('albumTrack', slot, 'completed');
      jobsToCheck.add(job);
      continue;
    }

    // --- Album : on attend que toutes les pistes soient terminées ---
    if (tracked.mode !== 'album' || processedAlbums.has(tracked.albumId)) continue;
    processedAlbums.add(tracked.albumId);

    const albumTracks = Array.from(activeDownloadsTracker.values())
      .filter((t) => t.mode === 'album' && t.albumId === tracked.albumId);

    const remaining = albumTracks.filter((t) => t.status !== 'completed');
    if (remaining.length > 0) {
      log(`⏳ Album (${tracked.parentDir}) en cours : encore ${remaining.length} morceau(x) en attente...`);
      continue;
    }

    if (albumTracks[0] && !albumTracks[0].beetsProcessed) {
      albumTracks.forEach((t) => {
        t.beetsProcessed = true;
        t.beetsProcessing = true; // l'interface affiche « Traitement Beets »
      });
      emitProgress();

      log(`💿 Tous les morceaux de l'album (${tracked.parentDir}) sont téléchargés ! Lancement de Beets...`);
      const imported = await processWithBeets(tracked);

      albumTracks.forEach((t) => {
        t.beetsProcessing = false;
        t.libraryFiles = t === albumTracks[0] ? (imported?.files || []) : []; // la liste est portée par une seule piste
      });
      // L'album passe dans l'historique
      recordInHistory(Array.from(activeDownloadsTracker.entries()).filter(([, t]) => albumTracks.includes(t)), imported);
      // Seules les pistes de CE téléchargement sont purgées (pas celles d'une relance du même album)
      schedulePurge(`de l'album ${tracked.albumId}`, (k, t) => albumTracks.includes(t));
    }
  }
  for (const job of jobsToCheck) await checkJobState(job);
}

// =============================================================================
// VITESSE ET AVANCEMENT EN TEMPS RÉEL
// =============================================================================

// slskd ne donne la vitesse (averageSpeed) d'un fichier qu'une fois terminé, et un fichier de 30 Mo chez un peer rapide
// se termine en 1 à 2 s. On calcule donc le débit réel de chaque téléchargement : octets reçus (fichiers terminés compris)
// sur une fenêtre glissante de 15 s.
const SPEED_WINDOW_MS = 15000;
const speedSamples = new Map(); // groupId -> [{ t, bytes }]
const groupSpeeds = new Map();  // groupId -> octets/s

/** Octets déjà reçus d'un fichier suivi. */
const receivedBytes = (t) => {
  const size = t.totalBytes || t.expectedBytes || 0;
  return t.status === 'completed' ? size : Math.min(t.bytes || 0, size || Infinity);
};

function sampleGroupSpeeds(now) {
  const totals = new Map();
  for (const [key, tracked] of activeDownloadsTracker.entries()) {
    const id = groupIdOf(key, tracked);
    totals.set(id, (totals.get(id) || 0) + receivedBytes(tracked));
  }

  for (const [id, bytes] of totals) {
    const samples = speedSamples.get(id) || [];
    samples.push({ t: now, bytes });
    while (samples.length > 2 && now - samples[1].t >= SPEED_WINDOW_MS) samples.shift(); // on garde l'échantillon le plus ancien de la fenêtre
    speedSamples.set(id, samples);

    const oldest = samples[0];
    const seconds = (now - oldest.t) / 1000;
    if (seconds >= 1) groupSpeeds.set(id, Math.max(0, Math.round((bytes - oldest.bytes) / seconds)));
    else if (!groupSpeeds.has(id)) groupSpeeds.set(id, 0);
  }

  for (const id of Array.from(speedSamples.keys())) {
    if (!totals.has(id)) { speedSamples.delete(id); groupSpeeds.delete(id); }
  }
}

/** Relevé rapide : met à jour les octets reçus et la vitesse sans toucher à la logique de fin / d'échec. */
let refreshingProgress = false;
async function refreshProgress() {
  if (refreshingProgress) return;
  if (!Array.from(activeDownloadsTracker.values()).some((t) => t.status === 'downloading')) return;

  refreshingProgress = true;
  try {
    const { data } = await slskdApi.get('/api/v0/transfers/downloads', { timeout: 4000 });
    const now = Date.now();

    // transferts slskd indexés par peer + fichier (un transfert encore actif prime sur un ancien terminé)
    const byFile = new Map();
    for (const user of data || []) {
      for (const dir of user.directories || []) {
        for (const file of dir.files || []) {
          const key = `${String(user.username || '').toLowerCase()}:${normalizePath(file.filename)}`;
          const known = byFile.get(key);
          if (!known || (String(known.state).startsWith('Completed') && !String(file.state).startsWith('Completed'))) byFile.set(key, file);
        }
      }
    }

    for (const tracked of activeDownloadsTracker.values()) {
      if (tracked.status !== 'downloading') continue;
      const file = byFile.get(`${tracked.username.toLowerCase()}:${normalizePath(tracked.rawFilename)}`);
      if (!file) continue;
      if (Number(file.size) > 0) tracked.totalBytes = Number(file.size);
      const done = String(file.state).startsWith('Completed, Succeeded');
      tracked.bytes = done ? (tracked.totalBytes || file.bytesTransferred || 0) : (file.bytesTransferred || 0);
      noteTransferState(tracked, file);
    }

    sampleGroupSpeeds(now);
    emitProgress();
  } catch (err) { /* slskd injoignable : le tour de surveillance normal s'en occupe */ }
  finally { refreshingProgress = false; }
}

/** Un « tour » de surveillance. */
async function checkDownloads() {
  if (activeDownloadsTracker.size === 0) return;

  try {
    const { data } = await slskdApi.get('/api/v0/transfers/downloads');
    const { failures, completions } = scanTransfers(data || [], Date.now());

    if (failures.length > 0) {
      // Priorité aux échecs : les succès seront traités au tour suivant
      await processFailures(failures);
    } else {
      await processCompletions(completions);
    }
    sampleGroupSpeeds(Date.now());
    emitProgress();
  } catch (err) {
    log(`❌ Erreur tracker : ${err.stack || err.message}`);
  }
}

/** Démarre la surveillance périodique des transferts. */
function startDownloadWatcher() {
  setInterval(checkDownloads, config.WATCHER_INTERVAL_MS);
  setInterval(refreshProgress, 1500).unref(); // avancement et vitesse plus fluides (les fichiers rapides se terminent entre deux tours)
}

// =============================================================================

module.exports = {
  startDownloadWatcher,
  groupSpeeds
};
