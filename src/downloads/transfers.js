/**
 * Démarrage des transferts chez slskd (morceau ou album) et passage à une source de secours.
 *
 * Partie du moteur de téléchargement (voir src/downloader.js pour la vue d'ensemble).
 */
const { log } = require('../logger');
const activity = require('../activity'); // « Recherches en cours » de la page Téléchargements
const { activeDownloadsTracker, emitProgress, getIo, slskdApi } = require('./core');
const { prepareSoulseekWork } = require('./soulseekConnection');
const { blacklistPeer, isPeerBlacklisted } = require('./search');
const { obtainedQuality } = require('./selection');

// DÉMARRAGE DES TRANSFERTS
// =============================================================================

/** Crée l'entrée du tracker pour un fichier (avec les valeurs de départ communes). */
function createTrackedDownload(fields) {
  const now = Date.now();
  return {
    status: 'downloading',
    beetsProcessed: false,
    startTime: now,
    lastBytesTransferred: 0,
    lastProgressTime: now,
    ...fields
  };
}

/**
 * Demande les fichiers à slskd puis les inscrit dans le tracker.
 * @param {Array} files   corps de la requête slskd : [{ filename, size }]
 * @param {Array} entries un objet par fichier (même ordre), avec au moins `rawFilename`
 */
async function enqueueTransfers(username, files, entries) {
  activity.throwIfCancelled(); // arrêtée pendant la recherche : on ne lance pas le téléchargement
  await prepareSoulseekWork();
  // Pseudo encodé : un pseudo Soulseek peut contenir « / », « ? », « # », des espaces… (sinon slskd répond 405 ou 500)
  await slskdApi.post(`/api/v0/transfers/downloads/${encodeURIComponent(username)}`, files);

  entries.forEach((entry, i) => {
    // expectedBytes : taille annoncée par le peer, pour calculer l'avancement en octets avant même le début du transfert
    const expectedBytes = Number(files[i]?.size) > 0 ? Number(files[i].size) : 0;
    activeDownloadsTracker.set(`${username}:${entry.rawFilename}`, createTrackedDownload({ username, expectedBytes, ...entry }));
  });
  emitProgress();
  // Plugins : une source a été choisie, le transfert démarre (un événement par envoi à slskd : un morceau, un album, ou une partie d'album)
  const first = entries[0] || {};
  require('../plugins').emit('download:started', {
    mode: first.mode === 'album' ? 'album' : 'track', artist: first.meta?.artist || '', title: first.meta?.title || '', album: first.meta?.album || '',
    query: first.searchQuery || first.searchText || '', quality: first.qualityMode || '', username, files: files.length
  });
}

/**
 * Lance le téléchargement d'un morceau sélectionné.
 * `base` = meta, qualityMode, searchQuery, albumMetadata (+ `parentDir` optionnel : voir executeAutoDownloadSearch).
 */
async function startTrackDownload(best, base) {
  log(`🎯 Morceau sélectionné chez ${best.username} (${best.isLossless ? (best.codec || 'FLAC') : (best.bitrate || 'ND') + ' kbps'}) : "${best.cleanFilename}" (Score: ${best.score})`);

  await enqueueTransfers(best.username, [{ filename: best.rawFilename, size: best.size }], [{
    rawFilename: best.rawFilename,
    filename: best.cleanFilename,
    mode: 'track',
    obtainedQuality: obtainedQuality(best),
    ...base
  }]);
}

/** Lance le téléchargement d'un album sélectionné. `base` = meta, qualityMode, searchQuery, albumMetadata. */
async function startAlbumDownload(best, base) {
  const { username, folderName, albumId, matchedFiles } = best;
  log(`🎯 Album sélectionné chez ${username} : "${folderName}" (${matchedFiles.length} pistes, Score: ${best.score})`);

  await enqueueTransfers(
    username,
    matchedFiles.map((f) => ({ filename: f.filename, size: f.size })),
    matchedFiles.map((f) => ({
      rawFilename: f.filename,
      filename: f.cleanName,
      mode: 'album',
      albumId,
      parentDir: folderName,
      obtainedQuality: obtainedQuality(best),
      ...base
    }))
  );
}

/**
 * Lance le téléchargement chez `first`, ou, si slskd / la source le refuse tout de suite, chez la source de secours suivante
 * (albumMetadata.alternatives). Les sources de secours restantes sont mémorisées dans albumMetadata (pour un échec plus tard).
 * @param {'track'|'album'} kind
 * @returns {Promise<object>} la source réellement utilisée
 */
async function launchWithAlternatives(kind, first, base) {
  const albumMetadata = base.albumMetadata;
  const queue = [first, ...(albumMetadata.alternatives || [])];
  let lastError = null;
  while (queue.length) {
    const candidate = queue.shift();
    if (isPeerBlacklisted(candidate.username)) continue;
    albumMetadata.alternatives = queue.slice(); // ce qui reste si celle-ci échoue plus tard
    albumMetadata.sourcesTried = (albumMetadata.sourcesTried || 0) + 1;
    if (kind === 'album') { albumMetadata.parentDir = candidate.folderName; albumMetadata.albumId = candidate.albumId; }
    try {
      if (kind === 'album') await startAlbumDownload(candidate, base);
      else await startTrackDownload(candidate, base);
      return candidate;
    } catch (err) {
      if (!err.response) throw err; // slskd injoignable (pas un refus de la source) : inutile d'essayer les autres, ni de bannir qui que ce soit
      lastError = err;
      const why = err.response?.data?.message || err.response?.statusText || err.message;
      blacklistPeer(candidate.username, `refus au lancement du téléchargement (${why})`);
      if (queue.length) log(`↪️ Lancement refusé chez ${candidate.username} : essai avec la source suivante (${queue.length} restante${queue.length > 1 ? 's' : ''}).`);
      activity.step({ tone: 'warn', text: `${candidate.username} a refusé le téléchargement`, detail: queue.length ? `Essai avec la source suivante (${queue.length} restante${queue.length > 1 ? 's' : ''}).` : 'Plus aucune source de secours.' });
    }
  }
  throw lastError || new Error('Aucune source disponible (toutes en liste noire).');
}

/**
 * Après l'échec d'un transfert (90 s sans progression, refus, source partie…) : on passe tout de suite à la source de secours
 * suivante gardée au moment du choix, SANS nouvelle recherche. Renvoie true si un nouveau téléchargement a démarré.
 */
async function switchToNextSource(failedUser, albumMetadata, reason) {
  const remaining = (albumMetadata.alternatives || []).filter((c) => !isPeerBlacklisted(c.username)
    && String(c.username).toLowerCase() !== String(failedUser).toLowerCase());
  if (!remaining.length) return false;

  const kind = albumMetadata.mode === 'album' ? 'album' : 'track';
  // Nouvel objet : les entrées de l'ancien transfert (déjà retirées du suivi) ne le partagent pas
  const next = { ...albumMetadata, alternatives: remaining.slice(1) };
  const base = { meta: next.meta || {}, qualityMode: next.qualityMode || 'greater', searchQuery: next.searchQuery || next.query || '', albumMetadata: next };
  let used;
  try {
    used = await launchWithAlternatives(kind, remaining[0], base);
  } catch (err) {
    log(`⚠️ Aucune source de secours n'a accepté le téléchargement : ${err.message}`);
    return false;
  }
  const left = next.alternatives.length;
  log(`↪️ Source ${failedUser} en échec (${reason}) : téléchargement relancé chez ${used.username}, sans nouvelle recherche (${left} source${left > 1 ? 's' : ''} de secours restante${left > 1 ? 's' : ''}).`);
  const meta = next.meta || {};
  if (getIo()) {
    getIo().emit('download_source_switch', {
      query: next.searchQuery || next.query || '',
      meta: { ...meta, artist: meta.artist || '', title: meta.title || '' },
      from: failedUser,
      to: used.username,
      left
    });
  }
  return true;
}

// =============================================================================

module.exports = {
  createTrackedDownload,
  enqueueTransfers,
  launchWithAlternatives,
  startAlbumDownload,
  startTrackDownload,
  switchToNextSource
};
