/**
 * Albums suivis piste par piste (albums avec liste officielle des pistes) : assemblage à partir de plusieurs sources,
 * remplacement d'une piste qui échoue, pistes déjà reçues gardées pour la relance, rangement à la fin.
 *
 * Partie du moteur de téléchargement (voir src/downloader.js pour la vue d'ensemble).
 */
const path = require('path');
const fs = require('fs-extra');
const fuzzball = require('fuzzball');
const config = require('../config');
const { log } = require('../logger');
const { transition } = require('../stateMachines'); // états : voir src/stateMachines.js
const { sleep, normalizePath, titleMatchKey, simplifyArtist } = require('../helpers');
const { processWithBeets } = require('../postProcess');
const libraryProfiles = require('../libraryProfiles'); // profil de bibliothèque (Plex + dossier) figé à la demande
const { sendTelegramMessage } = require('../telegramBot');
const settings = require('../settingsStore');
const failures = require('../failedStore');
const activity = require('../activity'); // « Recherches en cours » de la page Téléchargements
const { activeDownloadsTracker, describeRequest, emitDownloadEvent, emitProgress, getIo, isBackgroundDownload } = require('./core');
const { cancelSlskdTransfers, recordInHistory, removeTemporaryFiles, schedulePurge } = require('./cleanup');
const { blacklistPeer, isPeerBlacklisted, notBlacklisted, pollSearchResponses, setSearchQuery, startSlskdSearch } = require('./search');
const { cleanForCompare, formatQuality, formatSpeed, groupAlbumFolders, hasExtraVersion, obtainedQuality, queueKindOf, reportCandidates, scorePeer, selectBestTrack, sourceFacts, titleFitsTrack, versionWordsOf, withQueueFallback, wordsOf } = require('./selection');
const { createTrackedDownload, enqueueTransfers } = require('./transfers');

// ALBUMS SUIVIS PISTE PAR PISTE (albums avec liste officielle des pistes)
// =============================================================================
//
// Un album dont on connaît la liste officielle des pistes est suivi piste par piste (« job ») :
//   - choix : un dossier complet chez une source ; sinon, si le réglage le permet (Réglages › Téléchargements › Albums), l'album
//     est réuni à partir de plusieurs sources (au plus N, parmi les 5 meilleures pour cet album, même format) ;
//   - une piste qui échoue est seule retéléchargée : d'abord chez une autre des 5 meilleures sources, sinon par une recherche de
//     cette seule piste ; les pistes déjà reçues sont gardées ;
//   - fin : toutes les pistes là -> rangement (Beets). Album réuni / pistes remplacées / pistes d'un essai précédent : les fichiers
//     sont d'abord réunis dans downloads/_import/<id>/ avec les tags d'album de la liste officielle ;
//   - une piste reste introuvable : « attendre » (défaut) -> l'album va dans « Échecs », les pistes reçues sont gardées pour la
//     relance (data/partial-albums.json) ; « ranger » -> l'album est rangé sans elle, elle va seule dans « Échecs ».
// Les albums cherchés en texte libre (pas de liste officielle) gardent le fonctionnement d'avant (tout ou rien).

const crypto = require('crypto');
const POOL_SIZE = 5;
const PARTIAL_FILE = process.env.PARTIAL_ALBUMS_FILE
  || path.join(path.dirname(process.env.SETTINGS_FILE || path.join(__dirname, '..', '..', 'data', 'settings.json')), 'partial-albums.json');

// --- Pistes déjà reçues d'un album resté incomplet (gardées pour la relance) ---
function readPartials() {
  try { return JSON.parse(fs.readFileSync(PARTIAL_FILE, 'utf8')) || {}; } catch (e) { return {}; }
}
function writePartials(all) {
  try {
    fs.mkdirSync(path.dirname(PARTIAL_FILE), { recursive: true });
    const tmp = `${PARTIAL_FILE}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(all, null, 2));
    fs.renameSync(tmp, PARTIAL_FILE);
  } catch (err) {
    log(`⚠️ Pistes gardées : enregistrement impossible (${err.message})`);
  }
}
function savePartial(key, job) {
  if (!key) return;
  const all = readPartials();
  all[key] = {
    title: job.meta?.title || '',
    files: job.slots.map((s, i) => (s.status === 'completed' && s.localPath && !s.fromLibrary ? { slot: i, index: s.index, path: s.localPath, username: s.username || '' } : null)).filter(Boolean),
    codec: job.codec || '',
    tracks: (job.officialTracks || []).map((t, i) => ({ index: t.index || i + 1, title: t.title })), // la relance n'a pas besoin de Deezer
    updatedAt: new Date().toISOString()
  };
  writePartials(all);
}
function dropPartial(key) {
  if (!key) return;
  const all = readPartials();
  if (all[key]) { delete all[key]; writePartials(all); }
}
/** Pistes gardées d'un essai précédent, encore présentes sur le disque : Map(n° de piste dans la liste -> chemin). */
async function loadPartial(key, trackCount) {
  const entry = key ? readPartials()[key] : null;
  const have = new Map();
  const haveUsers = new Map(); // n° de piste -> source qui l'avait envoyée (pour l'historique)
  if (!entry || !Array.isArray(entry.files)) return { have, haveUsers, codec: '' };
  for (const f of entry.files) {
    if (Number.isInteger(f.slot) && f.slot >= 0 && f.slot < trackCount && f.path && await fs.pathExists(f.path)) {
      have.set(f.slot, f.path);
      haveUsers.set(f.slot, String(f.username || ''));
    }
  }
  return { have, haveUsers, codec: entry.codec || '' };
}

/** Pistes officielles <-> fichiers d'un dossier, sans exiger qu'il soit complet : Map(n° de piste -> fichier). */
function matchAlbumTracks(officialTracks, remoteFiles) {
  const pairs = [];
  officialTracks.forEach((official, trackIndex) => {
    const trackNum = official.index || (trackIndex + 1);
    const officialTitle = cleanForCompare(official.title);
    const numberRegex = new RegExp(`(^|[^0-9])0?${trackNum}([^0-9]|$)`);
    remoteFiles.forEach((remote, fileIndex) => {
      const filename = (remote.filename || remote.cleanName || remote.path || '').split(/[/\\]/).pop();
      if (hasExtraVersion(official.title, filename)) return; // remix, extended, live… : pas la version de l'album
      const remoteTitle = cleanForCompare(filename);
      const similarity = fuzzball.token_set_ratio(officialTitle, remoteTitle) / 100;
      const lengthPenalty = Math.abs(remoteTitle.length - officialTitle.length) * 0.03;
      const score = similarity - lengthPenalty + (numberRegex.test(filename) ? 0.4 : 0);
      if (score >= 0.4) pairs.push({ trackIndex, fileIndex, remote, score, similarity });
    });
  });
  pairs.sort((a, b) => b.score - a.score);
  const out = new Map();
  const used = new Set();
  for (const p of pairs) {
    if (out.has(p.trackIndex) || used.has(p.fileIndex)) continue;
    out.set(p.trackIndex, p);
    used.add(p.fileIndex);
  }
  return out;
}

/** Pour réunir un album : une piste prise dans un dossier incomplet doit vraiment porter le bon titre (pas seulement le bon numéro). */
const ASSEMBLY_MIN_SIMILARITY = 0.7;

/**
 * Plan de téléchargement d'un album : quelles pistes chez quelle source.
 * @param {Set<number>} have pistes déjà présentes (essai précédent) : rien à télécharger pour elles
 * @returns {{best: object, pool: Array}|{code: string}} best = { parts: [{ username, folderName, codec, ..., tracks: [{ slot, file }] }] }
 */
function planAlbumPass(responses, { qualityMode, officialTracks, maxQueue, formats = null, have = new Set(), maxSources = 1, codec = '' }) {
  const groups = groupAlbumFolders(responses, qualityMode, maxQueue, formats);
  if (groups.size === 0) return { code: 'NO_ALBUM_FOLDER' };
  // Numéros (0, 1, 2…) des pistes de l'album encore à télécharger
  const needed = officialTracks.map((_, trackIndex) => trackIndex).filter((trackIndex) => !have.has(trackIndex));
  const sameCodec = (group) => qualityMode !== 'greater' || !codec || String(group.codec).toUpperCase() === String(codec).toUpperCase();

  // Chaque dossier candidat : son groupe Soulseek, ses pistes reconnues (numéro -> fichier), celles qu'il apporte, sa note
  const folders = [];
  for (const group of groups.values()) {
    if (!sameCodec(group)) continue;
    const pairs = matchAlbumTracks(officialTracks, group.files);
    const isComplete = needed.every((trackIndex) => pairs.has(trackIndex));
    // Dossier complet : mêmes règles qu'avant. Dossier incomplet (assemblage) : seulement les pistes au titre bien reconnu
    const matched = new Map([...pairs]
      .filter(([trackIndex, pair]) => isComplete || (pair.similarity >= ASSEMBLY_MIN_SIMILARITY
        && titleFitsTrack(officialTracks[trackIndex].title, pair.remote.filename || pair.remote.cleanName || '')))
      .map(([trackIndex, pair]) => [trackIndex, pair.remote]));
    const covers = needed.filter((trackIndex) => matched.has(trackIndex));
    if (covers.length) folders.push({ group, matched, covers, score: scorePeer(group) });
  }
  if (!folders.length) return { code: 'NO_ALBUM_MATCH' };

  // Les 5 meilleures sources pour cet album : d'abord celles qui ont le plus de pistes manquantes, puis la meilleure note
  folders.sort((a, b) => b.covers.length - a.covers.length || b.score - a.score);
  const pool = folders.slice(0, POOL_SIZE);
  const asPart = (folder, slots) => ({
    username: folder.group.username, folderName: path.basename(folder.group.parentDir), parentDir: folder.group.parentDir,
    codec: folder.group.codec, isLossless: folder.group.isLossless, bitrate: folder.group.bitrate, score: folder.score,
    queueLength: folder.group.queueLength, hasFreeSlot: folder.group.hasFreeSlot, uploadSpeed: folder.group.uploadSpeed,
    tracks: slots.map((slot) => ({ slot, file: folder.matched.get(slot) }))
  });

  // 1. Une source a tout ce qui manque : la mieux notée d'entre elles (comme avant)
  const complete = folders.filter((folder) => folder.covers.length === needed.length).sort((a, b) => b.score - a.score);
  let parts = null;
  if (complete.length) {
    parts = [asPart(complete[0], needed)];
  } else if (maxSources > 1) {
    // 2. Sinon : réunir l'album à partir des 5 meilleures, au plus maxSources, même format que la première.
    //    À chaque tour, on prend la source qui apporte le plus de pistes encore manquantes (la mieux notée en cas d'égalité).
    let missing = new Set(needed);
    parts = [];
    const used = new Set();
    let firstCodec = codec;
    while (missing.size && parts.length < maxSources) {
      let bestFolder = null;
      let bestGain = 0;
      for (const folder of pool) {
        if (used.has(folder)) continue;
        if (qualityMode === 'greater' && firstCodec && String(folder.group.codec).toUpperCase() !== String(firstCodec).toUpperCase()) continue;
        const gain = folder.covers.filter((trackIndex) => missing.has(trackIndex)).length;
        if (gain > bestGain || (gain === bestGain && gain > 0 && folder.score > bestFolder.score)) { bestFolder = folder; bestGain = gain; }
      }
      if (!bestFolder || bestGain === 0) break;
      used.add(bestFolder);
      firstCodec = firstCodec || bestFolder.group.codec;
      const slots = bestFolder.covers.filter((trackIndex) => missing.has(trackIndex));
      parts.push(asPart(bestFolder, slots));
      missing = new Set([...missing].filter((trackIndex) => !slots.includes(trackIndex)));
    }
    if (missing.size) parts = null;
  }
  if (!parts) return { code: 'NO_ALBUM_MATCH', missing: needed.length };

  // Les autres bonnes sources, gardées pour remplacer une piste qui échouerait
  const poolOut = pool.map((folder) => ({
    username: folder.group.username, folderName: path.basename(folder.group.parentDir), codec: folder.group.codec,
    isLossless: folder.group.isLossless, bitrate: folder.group.bitrate, score: folder.score,
    files: Object.fromEntries([...folder.matched.entries()]
      .map(([trackIndex, file]) => [trackIndex, { filename: file.filename, cleanName: file.cleanName, size: file.size }]))
  }));
  const rows = parts.map((part) => ({
    ' ': '          ', User: part.username, Folder: part.folderName, FreeSlot: part.hasFreeSlot, Queue: part.queueLength, Speed: formatSpeed(part.uploadSpeed),
    Format: formatQuality(part), Tracks: part.tracks.length, Score: part.score
  }));
  if (parts.length > 1) {
    log(`🧩 Personne n'a l'album en entier : il sera réuni à partir de ${parts.length} sources (parmi les ${pool.length} meilleures) :`);
    console.log('\n');
    console.table(rows);
  } else {
    reportCandidates('album(s)', complete.length || 1, rows);
  }
  return { best: { parts, codec: parts[0].codec }, pool: poolOut };
}

function planAlbum(responses, options) {
  return withQueueFallback('album', (maxQueue) => planAlbumPass(responses, { ...options, maxQueue }), options.queueKind);
}

// --- Le job ---
const jobChains = new WeakMap(); // job -> promesse : les remplacements d'un même album se font un par un

function jobLabel(job) {
  const m = job.meta || {};
  return `${m.artist ? `${m.artist} - ` : ''}${m.title || job.searchQuery || 'album'}`;
}

/** Entrée « remplacement en cours » (pas de transfert slskd) : l'album reste « en cours » tant qu'elle existe. */
function setPlaceholder(job, i, text) {
  const key = `job:${job.jobId}:${i}`;
  const slot = job.slots[i];
  activeDownloadsTracker.set(key, createTrackedDownload({
    virtual: true, status: 'searching', username: '', rawFilename: key, filename: text || `${String(slot.index).padStart(2, '0')} - ${slot.title} (essai avec une autre source…)`,
    mode: 'album', albumId: job.jobId, parentDir: job.parentDir, slot: i, meta: job.meta, qualityMode: job.qualityMode,
    searchQuery: job.searchQuery, albumMetadata: job
  }));
}
function clearPlaceholder(job, i) {
  activeDownloadsTracker.delete(`job:${job.jobId}:${i}`);
}

/** Demande les pistes d'une source ; refus de la source -> elle passe en liste noire et ses pistes sont remplacées. */
async function launchPart(job, part) {
  const entries = part.tracks.map(({ slot, file }) => {
    const slotState = job.slots[slot];
    transition('albumTrack', slotState, 'downloading');
    Object.assign(slotState, { username: part.username, rawFilename: file.filename, folderName: part.folderName });
    if (!slotState.tried.includes(part.username.toLowerCase())) slotState.tried.push(part.username.toLowerCase());
    clearPlaceholder(job, slot);
    return {
      rawFilename: file.filename, filename: file.cleanName, mode: 'album', albumId: job.jobId, parentDir: part.folderName, slot,
      obtainedQuality: obtainedQuality(part), meta: job.meta, qualityMode: job.qualityMode, searchQuery: job.searchQuery, albumMetadata: job
    };
  });
  try {
    await enqueueTransfers(part.username, part.tracks.map(({ file }) => ({ filename: file.filename, size: file.size })), entries);
    return true;
  } catch (err) {
    if (!err.response) throw err; // slskd injoignable
    const why = err.response?.data?.message || err.response?.statusText || err.message;
    blacklistPeer(part.username, `refus au lancement du téléchargement (${why})`);
    for (const { slot } of part.tracks) scheduleReplacement(job, slot, `refus de ${part.username}`);
    return false;
  }
}

/** Démarre un album suivi piste par piste. `have` = pistes déjà présentes (essai précédent). */
async function startAlbumJob({ plan, pool, officialTracks, meta, qualityMode, searchQuery, payload, have, haveUsers = new Map(), codec, fromLibrary = new Set() }) {
  const job = {
    job: true,
    mode: 'album',
    jobId: `album_${crypto.randomBytes(5).toString('hex')}`,
    meta: { ...meta, tracks: officialTracks },
    officialTracks,
    qualityMode,
    failureKey: payload.failureKey,
    profileId: payload.profileId,
    queueKind: queueKindOf(payload),
    telegramChatId: meta.telegramChatId || payload.telegramChatId,
    origin: payload.origin,
    pool,
    codec: plan.codec || codec || '',
    parentDir: plan.parts[0]?.folderName || '',
    multiSource: plan.parts.length > 1 || have.size > 0,
    slots: officialTracks.map((t, i) => ({ index: t.index || i + 1, title: t.title, status: 'pending', tried: [], localPath: null }))
  };
  job.albumId = job.jobId;
  setSearchQuery(job, searchQuery);
  for (const [i, p] of have) {
    transition('albumTrack', job.slots[i], 'completed');
    Object.assign(job.slots[i], { localPath: p, preloaded: true, username: haveUsers.get(i) || '', fromLibrary: fromLibrary.has(i) });
  }

  let launched = 0;
  for (const part of plan.parts) if (await launchPart(job, part)) launched++;
  const sources = plan.parts.map((p) => p.username).join(', ');
  if (plan.parts.length) log(`🚀 Album « ${jobLabel(job)} » : ${officialTracks.length - have.size} piste(s) demandée(s) chez ${sources}${have.size - fromLibrary.size ? ` (${have.size - fromLibrary.size} déjà reçue(s) lors d'un essai précédent)` : ''}${fromLibrary.size ? ` (${fromLibrary.size} déjà dans la bibliothèque)` : ''}${plan.parts.length > 1 ? ` — album réuni à partir de ${plan.parts.length} sources` : ''}.`);
  if (plan.parts.length) {
    const plural = (n) => `${n} piste${n > 1 ? 's' : ''}`;
    activity.step(plan.parts.length > 1
      ? { tone: 'info', text: `Album réuni à partir de ${plan.parts.length} sources`, detail: plan.parts.map((p) => `${p.username} : ${plural(p.tracks.length)}`).join(' · '), facts: [obtainedQuality(plan.parts[0])] }
      : { tone: 'info', text: `Source choisie : ${plan.parts[0].username}`, detail: plan.parts[0].folderName, facts: [...sourceFacts(plan.parts[0]), plural(plan.parts[0].tracks.length)] });
  }
  if (plan.parts.length && !launched && !job.slots.some((s) => s.status === 'replacing')) throw new Error('Aucune source n\'a accepté le téléchargement.');
  emitProgress();
  return job;
}

function scheduleReplacement(job, i, reason) {
  const slot = job.slots[i];
  transition('albumTrack', slot, 'replacing');
  job.multiSource = true;
  setPlaceholder(job, i);
  const chain = (jobChains.get(job) || Promise.resolve())
    .then(() => activity.run({ label: `${jobLabel(job)} — piste ${slot.index} (${slot.title})`, labelFixed: true, kind: 'Piste d\'album', mode: 'track' },
      () => replaceSlot(job, i, reason)))
    .catch((err) => { log(`⚠️ Remplacement de la piste ${slot.index} impossible : ${err.message}`); markMissing(job, i); });
  jobChains.set(job, chain);
}

/** Une piste a échoué : elle seule est remplacée (les autres continuent). */
async function handleJobTrackFailure(key, tracked, reason) {
  const job = tracked.albumMetadata;
  const slotIndex = tracked.slot;
  activeDownloadsTracker.delete(key);
  if (job.cancelled || job.finished || !job.slots[slotIndex]) return;
  if (!isPeerBlacklisted(tracked.username)) blacklistPeer(tracked.username, reason);
  log(`⚠️ Album « ${jobLabel(job)} » : la piste ${job.slots[slotIndex].index} (« ${job.slots[slotIndex].title} ») a échoué chez ${tracked.username} (${reason}) ; les autres pistes continuent.`);
  // Le transfert et son fichier partiel sont retirés en arrière-plan (sans bloquer la surveillance)
  (async () => {
    try { await cancelSlskdTransfers(tracked.username, [tracked]); await sleep(1500); await removeTemporaryFiles([tracked]); } catch (e) { /* sans importance */ }
  })();
  scheduleReplacement(job, slotIndex, reason);
  if (getIo()) {
    const left = (job.pool || []).filter((c) => c.files[slotIndex] && !isPeerBlacklisted(c.username) && !job.slots[slotIndex].tried.includes(String(c.username).toLowerCase())).length;
    getIo().emit('download_source_switch', { query: job.searchQuery || '', meta: { ...job.meta, artist: job.meta?.artist || '', title: job.meta?.title || '' }, from: tracked.username, to: '', left });
  }
  emitProgress();
}

/** Formats acceptés pour remplacer une piste : ceux du profil, et le même format que le reste de l'album en sans perte. */
function replacementFormats(job) {
  const formats = libraryProfiles.losslessFormatsFor(job.profileId);
  if (job.qualityMode !== 'greater' || !job.codec) return formats;
  const c = String(job.codec).toLowerCase();
  return formats.includes(c) ? [c] : formats;
}

async function replaceSlot(job, i, reason) {
  if (job.cancelled || job.finished) return { success: false, message: 'Album annulé ou déjà terminé.' };
  const slot = job.slots[i];
  const tried = new Set(slot.tried);
  const formats = replacementFormats(job);
  activity.step({ tone: 'warn', text: `Piste ${slot.index} à reprendre ailleurs`, detail: reason ? `Motif : ${reason}.` : '' });

  // 1. Une autre des 5 meilleures sources de l'album a cette piste : sans nouvelle recherche
  const fromPool = (job.pool || [])
    .filter((c) => c.files[i] && !tried.has(String(c.username).toLowerCase()) && !isPeerBlacklisted(c.username)
      && (job.qualityMode !== 'greater' || !job.codec || String(c.codec).toUpperCase() === String(job.codec).toUpperCase()))
    .sort((a, b) => b.score - a.score);
  for (const c of fromPool) {
    if (job.cancelled || job.finished) return { success: false, message: 'Album annulé ou déjà terminé.' };
    const part = { username: c.username, folderName: c.folderName, codec: c.codec, isLossless: c.isLossless, bitrate: c.bitrate, tracks: [{ slot: i, file: c.files[i] }] };
    log(`↪️ Piste ${slot.index} (« ${slot.title} ») : essai chez ${c.username}, sans nouvelle recherche.`);
    activity.step({ tone: 'info', text: `Essai chez ${c.username}`, detail: 'Une autre source de l\'album a cette piste : pas besoin de nouvelle recherche.', facts: [obtainedQuality(c)] });
    if (await launchPart(job, part)) return { success: true, message: `Piste ${slot.index} relancée chez ${c.username}, sans nouvelle recherche.` };
    tried.add(String(c.username).toLowerCase());
  }

  // 2. Recherche de cette seule piste
  const artist = job.meta?.artist || '';
  const query = `${/^(various|divers|va)\b/i.test(artist) ? '' : artist} ${slot.title}`.trim();
  log(`🔎 Piste ${slot.index} (« ${slot.title} ») de « ${jobLabel(job)} » : recherche de cette seule piste (« ${query} »).`);
  activity.step({ tone: 'search', text: 'Recherche de cette seule piste', detail: `« ${query} »` });
  setPlaceholder(job, i, `${String(slot.index).padStart(2, '0')} - ${slot.title} (recherche d'une autre source…)`);
  emitProgress();
  const searchId = await startSlskdSearch(query);
  const responses = (await pollSearchResponses(searchId, { minPeers: 3, minFiles: 5 }))
    .filter(notBlacklisted).filter((r) => !tried.has(String(r.username || '').toLowerCase()));
  if (job.cancelled || job.finished) return { success: false, message: 'Album annulé ou déjà terminé.' };
  const artistWords = artist && !/^(various|divers|va)\b/i.test(artist) ? wordsOf(simplifyArtist(artist) || artist) : null;
  const { best, alternatives = [] } = selectBestTrack(responses, {
    cleanTargetTitle: titleMatchKey(slot.title), qualityMode: job.qualityMode, requireWords: artistWords, versionWords: versionWordsOf(slot.title), formats, queueKind: job.queueKind
  });
  // Pour une piste d'album : jamais un remix, un extended, un live… que le titre officiel n'a pas,
  // ni un autre morceau dont le titre contient celui-ci (« Fou d'ivresse, ivre de folie » pour « FOLIE »)
  const all = best ? [best, ...alternatives] : [];
  const candidates = all.filter((c) => !hasExtraVersion(slot.title, c.cleanFilename || c.rawFilename) && titleFitsTrack(slot.title, c.cleanFilename || c.rawFilename));
  if (candidates.length < all.length) log(`🚫 Piste ${slot.index} (« ${slot.title} ») : ${all.length - candidates.length} fichier(s) écarté(s), autre version ou autre morceau (${all.filter((c) => !candidates.includes(c)).map((c) => c.cleanFilename).slice(0, 3).join(' ; ')}).`);
  for (const c of candidates) {
    if (job.cancelled || job.finished) return { success: false, message: 'Album annulé ou déjà terminé.' };
    const part = { username: c.username, folderName: c.parentDir, codec: c.codec, isLossless: c.isLossless, bitrate: c.bitrate,
      tracks: [{ slot: i, file: { filename: c.rawFilename, cleanName: c.cleanFilename, size: c.size } }] };
    log(`↪️ Piste ${slot.index} (« ${slot.title} ») trouvée chez ${c.username} : téléchargement.`);
    activity.step({ tone: 'info', text: `Source choisie : ${c.username}`, detail: c.cleanFilename, facts: sourceFacts(c) });
    if (await launchPart(job, part)) return { success: true, message: `Piste ${slot.index} trouvée chez ${c.username} : téléchargement lancé.` };
  }
  log(`❌ Piste ${slot.index} (« ${slot.title} ») de « ${jobLabel(job)} » introuvable ailleurs.`);
  markMissing(job, i);
  return { success: false, message: `Piste ${slot.index} introuvable ailleurs.`, finalText: 'Piste introuvable' };
}

function markMissing(job, i) {
  transition('albumTrack', job.slots[i], 'missing');
  clearPlaceholder(job, i);
  emitProgress();
  checkJobState(job).catch((err) => log(`⚠️ Album « ${jobLabel(job)} » : ${err.message}`));
}

/** Entrées du tracker de cet album (sans les entrées de remplacement en cours). */
const jobEntries = (job) => Array.from(activeDownloadsTracker.entries()).filter(([, t]) => t.albumMetadata === job && !t.virtual);

/** Après chaque changement : tout est là -> rangement ; une piste introuvable et le reste fini -> selon le réglage. */
async function checkJobState(job) {
  if (job.finished || job.cancelled || job.finalizing) return;
  const slots = job.slots;
  if (slots.some((s) => ['pending', 'downloading', 'replacing'].includes(s.status))) return;
  const missing = slots.map((s, i) => (s.status === 'missing' ? i : -1)).filter((i) => i >= 0);
  job.finalizing = true;
  try {
    if (!missing.length) return await finalizeJob(job, []);
    if (settings.getAlbumSettings().incomplete === 'import' && missing.length < slots.length) return await finalizeJob(job, missing);
    return await failIncompleteJob(job, missing);
  } finally {
    job.finalizing = false;
  }
}

/** Range l'album (toutes ses pistes, ou sans les manquantes selon le réglage). */
async function finalizeJob(job, missing) {
  job.finished = true;
  const entries = jobEntries(job);
  const tracks = entries.map(([, t]) => t);
  tracks.forEach((t) => { t.beetsProcessed = true; t.beetsProcessing = true; });
  emitProgress();

  // Où sont les fichiers reçus ?
  const post = require('../postProcess');
  for (const [, tracked] of entries) {
    const slotState = job.slots[tracked.slot];
    if (slotState && slotState.status === 'completed' && !slotState.localPath) slotState.localPath = await post.locateDownloaded(tracked.rawFilename);
  }
  const present = job.slots.map((s, i) => ({ s, i })).filter(({ s }) => s.status === 'completed' && s.localPath);
  const lost = job.slots.filter((s) => s.status === 'completed' && !s.localPath);
  if (lost.length) log(`⚠️ Album « ${jobLabel(job)} » : ${lost.length} piste(s) terminée(s) introuvable(s) dans le dossier de téléchargement.`);

  let imported;
  const first = tracks[0] || { mode: 'album', meta: job.meta, albumMetadata: job, parentDir: job.parentDir };
  const singleFolder = new Set(present.map(({ s }) => path.dirname(s.localPath))).size === 1;
  if (!job.multiSource && !missing.length && !lost.length && singleFolder) {
    // Cas habituel : tout vient d'un même dossier chez une même source -> comme avant (le dossier est rangé tel quel)
    log(`💿 Tous les morceaux de l'album (${job.parentDir}) sont téléchargés ! Lancement de Beets...`);
    imported = await processWithBeets({ ...first, parentDir: path.basename(path.dirname(present[0].s.localPath)) });
  } else {
    // Album réuni / pistes remplacées / pistes gardées d'un essai précédent : un seul dossier, tags d'album officiels
    const staging = path.join(config.DOWNLOADS_DIR, post.STAGING_DIR, job.jobId);
    await fs.ensureDir(staging);
    const { applyAlbumTags } = require('../trackTags');
    const sourceDirs = new Set();
    const used = new Set();
    const untagged = []; // pistes dont les tags d'album n'ont pas pu être écrits
    for (const { s } of present) {
      let name = path.basename(s.localPath);
      if (used.has(name.toLowerCase())) name = `${String(s.index).padStart(2, '0')} - ${name}`;
      used.add(name.toLowerCase());
      const dest = path.join(staging, name);
      try {
        if (s.fromLibrary) {
          // Piste déjà dans la bibliothèque : déplacée avec les autres (pas copiée : rangée au même endroit, Beets en ferait un
          // « .1 ») ; remise à sa place si l'album ne peut pas être rangé
          s.libraryOriginal = s.localPath;
          await fs.move(s.localPath, dest, { overwrite: false });
          s.localPath = dest;
          if (!applyAlbumTags(dest, { album: job.meta?.title, albumArtist: job.meta?.artist, year: job.meta?.year, track: s.index, trackCount: job.slots.length, title: s.title, artist: job.meta?.artist })) untagged.push(s);
          continue;
        }
        sourceDirs.add(path.dirname(s.localPath));
        await fs.move(s.localPath, dest, { overwrite: true });
        s.localPath = dest;
        if (!applyAlbumTags(dest, { album: job.meta?.title, albumArtist: job.meta?.artist, year: job.meta?.year, track: s.index, trackCount: job.slots.length, title: s.title, artist: job.meta?.artist })) untagged.push(s);
      } catch (err) {
        log(`⚠️ Album « ${jobLabel(job)} » : fichier ${s.localPath} non déplacé (${err.message}).`);
      }
    }
    // Beets (import « tel quel ») prend le nom d'album, l'année… du PREMIER fichier du dossier : un fichier aux tags non réécrits
    // ne doit jamais passer en premier (sinon tout l'album part dans le dossier de son ancien album). Renommé pour passer en dernier.
    if (untagged.length && untagged.length < present.length) {
      for (const s of untagged) {
        const last = path.join(path.dirname(s.localPath), `~${path.basename(s.localPath)}`);
        try { await fs.move(s.localPath, last, { overwrite: false }); s.localPath = last; } catch (err) { log(`⚠️ ${path.basename(s.localPath)} non renommé (${err.message}).`); }
      }
      log(`⚠️ Album « ${jobLabel(job)} » : ${untagged.length} piste(s) aux tags non réécrits, placée(s) en fin de dossier pour que Beets prenne le nom d'album officiel.`);
    }
    log(`💿 Album « ${jobLabel(job)} » réuni (${present.length}/${job.slots.length} pistes${missing.length ? `, ${missing.length} manquante(s)` : ''}) : tags d'album alignés sur la liste officielle, lancement de Beets...`);
    // Pistes venues de la bibliothèque : leurs lignes Beets sont retirées d'abord (sinon Beets prendrait l'album pour un doublon)
    const originals = job.slots.filter((s) => s.fromLibrary && s.libraryOriginal).map((s) => s.libraryOriginal);
    const albumProfile = libraryProfiles.byId(job.profileId) || libraryProfiles.current();
    if (originals.length) await post.runBeetsExclusive(() => require('../libraryLookup').forgetInBeets(originals, albumProfile));
    imported = await processWithBeets({ ...first, mode: 'album', parentDir: path.join(post.STAGING_DIR, job.jobId), album: job.meta?.title || '', meta: { ...job.meta, album: job.meta?.title || '' } });
    for (const dir of sourceDirs) await post.removeIfNoAudioLeft(dir);
    if (originals.length) {
      const lookup = require('../libraryLookup');
      if (imported?.imported) {
        log(`📚 Album « ${jobLabel(job)} » : ${originals.length} piste(s) qui étai(en)t déjà dans la bibliothèque l'ont rejoint (pas de doublon).`);
        for (const file of originals) await lookup.cleanupOldFolder(file, albumProfile).catch(() => {});
      } else {
        // Album non rangé : chaque piste venue de la bibliothèque retrouve sa place d'origine
        for (const s of job.slots.filter((x) => x.fromLibrary && x.libraryOriginal)) {
          if (await fs.pathExists(s.localPath) && !(await fs.pathExists(s.libraryOriginal))) {
            await fs.move(s.localPath, s.libraryOriginal).catch((err) => log(`⚠️ ${s.libraryOriginal} non remis en place : ${err.message} (fichier dans ${s.localPath}).`));
          }
        }
        log(`⚠️ Album « ${jobLabel(job)} » non rangé : les ${originals.length} piste(s) qui étai(en)t déjà dans la bibliothèque y sont remises (absentes de la base de Beets jusqu'au prochain import).`);
      }
    }
  }

  tracks.forEach((t) => { t.beetsProcessing = false; t.libraryFiles = t === tracks[0] ? (imported?.files || []) : []; });
  dropPartial(job.failureKey);
  // Historique : les pistes de ce téléchargement + celles gardées d'un essai précédent
  const kept = job.slots.filter((s) => s.preloaded && s.status === 'completed')
    .map((s, k) => [`kept:${job.jobId}:${k}`, { mode: 'album', meta: job.meta, filename: path.basename(s.localPath || s.title), username: s.username || '', albumMetadata: job, obtainedQuality: '' }]);
  recordInHistory([...entries, ...kept], imported);
  schedulePurge(`de l'album ${job.jobId}`, (k, t) => t.albumMetadata === job);

  // Réglage « ranger tout de suite » : chaque piste manquante va seule dans « Échecs », avec la place qu'elle doit prendre
  if (missing.length) {
    const albumDir = imported?.imported ? imported.destination : '';
    for (const slotIndex of missing) {
      const slotState = job.slots[slotIndex];
      const artist = job.meta?.artist || '';
      const meta = { artist, title: slotState.title, album: job.meta?.title || '', year: job.meta?.year || null,
        albumSlot: { album: job.meta?.title || '', albumArtist: artist, year: job.meta?.year || null, track: slotState.index, trackCount: job.slots.length, albumDir } };
      const request = describeRequest({ mode: 'track', qualityMode: job.qualityMode, profileId: job.profileId, origin: job.origin, meta }, `${artist} ${slotState.title}`.trim());
      failures.record(request, { message: `Piste ${slotState.index} manquante de l'album « ${job.meta?.title || ''} » (rangé sans elle) : introuvable chez les autres sources.`, code: 'ALBUM_TRACK_MISSING' });
    }
    log(`📋 Album « ${jobLabel(job)} » rangé sans ${missing.length} piste(s) : elle(s) attend(ent) dans « Échecs ».`);
  }
  emitProgress();
}

/** Réglage « attendre l'album complet » : l'album va dans « Échecs », les pistes reçues restent pour la relance. */
async function failIncompleteJob(job, missing) {
  job.finished = true;
  const post = require('../postProcess');
  const entries = jobEntries(job);
  for (const [, tracked] of entries) {
    const slotState = job.slots[tracked.slot];
    if (slotState && slotState.status === 'completed' && !slotState.localPath) slotState.localPath = await post.locateDownloaded(tracked.rawFilename);
  }
  savePartial(job.failureKey, job);
  for (const [key] of entries) activeDownloadsTracker.delete(key);
  job.slots.forEach((_, i) => clearPlaceholder(job, i));

  const names = missing.map((i) => `${job.slots[i].index}. ${job.slots[i].title}`);
  const kept = job.slots.filter((s) => s.status === 'completed' && s.localPath).length;
  const message = `Piste(s) introuvable(s) : ${names.join(', ')}. ${kept} piste(s) déjà reçue(s) gardée(s) : la relance ne cherchera que ce qui manque.`;
  log(`📋 Album « ${jobLabel(job)} » incomplet : ${message}`);

  const meta = job.meta || {};
  const request = describeRequest({ mode: 'album', qualityMode: job.qualityMode, profileId: job.profileId, origin: job.origin, telegramChatId: job.telegramChatId,
    meta: { ...meta, album: meta.album || meta.title || '' } }, job.searchQuery || `${meta.artist || ''} ${meta.title || ''}`.trim());
  const existing = failures.findByKey(job.failureKey || failures.keyOf(request));
  const entry = failures.record(request, { message, code: 'ALBUM_INCOMPLETE', retryOf: existing ? existing.id : null });
  emitDownloadEvent('failed', job.failureKey, { reason: message });
  // Aucune piste reçue lors de cet essai (celles déjà dans la bibliothèque ne comptent pas) : toutes les sources de cette qualité ont
  // échoué. Repli de qualité tout de suite si le profil en a un ; jamais un album à moitié Lossless, à moitié MP3.
  const received = job.slots.filter((s) => s.status === 'completed' && s.localPath && !s.fromLibrary).length;
  if (!received) require('./retries').fallbackToNextQuality(entry, { profileId: job.profileId, qualityMode: job.qualityMode, what: 'l\'album' });
  if (job.telegramChatId) {
    sendTelegramMessage(job.telegramChatId, `❌ Album incomplet : *${jobLabel(job)}*. ${message}\n📋 Il est dans la liste des échecs.`).catch(() => {});
  }
  if (getIo()) {
    getIo().emit('download_failed_researching', { albumId: job.jobId, title: meta.title || job.searchQuery, artist: meta.artist || '', meta, query: job.searchQuery || '', mode: 'album', qualityMode: job.qualityMode, officialTracks: job.officialTracks || [], background: isBackgroundDownload({ albumMetadata: job }) });
  }
  emitProgress();
}

/** Téléchargement de fichiers choisis à la main par le client (route /api/slskd/download). */
async function startManualDownload({ username, files, mode = 'album', meta = {}, qualityMode = 'greater', officialTracks = [] }) {
  const folderName = path.basename(path.dirname(normalizePath(files[0].filename)));
  const albumOrTitle = meta.title || meta.album || folderName;
  const artist = meta.artist || '';
  const searchQuery = artist && !albumOrTitle.toLowerCase().includes(artist.toLowerCase())
    ? `${artist} ${albumOrTitle}`.trim()
    : albumOrTitle;

  await enqueueTransfers(username, files, files.map((f) => ({
    rawFilename: f.filename,
    filename: path.basename(normalizePath(f.filename)),
    mode,
    albumId: `${username}_${folderName}`,
    parentDir: folderName,
    meta: { ...meta, tracks: meta.tracks || officialTracks },
    qualityMode,
    searchQuery,
    profileId: libraryProfiles.current().id // profil de bibliothèque figé au moment de la demande
  })));
}

// =============================================================================

module.exports = {
  startManualDownload,
  checkJobState,
  handleJobTrackFailure,
  loadPartial,
  planAlbum,
  readPartials,
  startAlbumJob
};
