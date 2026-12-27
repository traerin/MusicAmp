/**
 * Points d'entrée « recherche + sélection » : performAutoDownload (première demande) et executeAutoDownloadSearch
 * (ancienne relance en boucle après un échec de transfert).
 *
 * Partie du moteur de téléchargement (voir src/downloader.js pour la vue d'ensemble).
 */
const i18n = require('../i18n');
const config = require('../config');
const { log } = require('../logger');
const { plainSearchText, isUuid, titleMatchKey, simplifyArtist } = require('../helpers');
const libraryProfiles = require('../libraryProfiles'); // profil de bibliothèque (Plex + dossier) figé à la demande
const settings = require('../settingsStore');
const failures = require('../failedStore');
const activity = require('../activity'); // « Recherches en cours » de la page Téléchargements
const { getIo, slskdApi } = require('./core');
const { prepareSoulseekWork } = require('./soulseekConnection');
const { blacklistPeer, buildSearchQuery, deriveTitle, notBlacklisted, pollSearchResponses, recheckWhileSearching, resolveOfficialTracks, setSearchQuery, tracksUnavailableMsg } = require('./search');
const { QUALITY_LABELS, availableQualities, explainNoTrack, noteQualityFallback, qualityChainOf, queueKindOf, selectBestAlbum, selectBestAlbumByWords, selectBestTrack, sourceFacts, versionWordsOf, wordsOf } = require('./selection');
/** Qualité demandée au départ : celle de la demande, ou celle de l'entrée « Échecs » quand une relance part en repli. */
const askedQuality = (payload, qualityMode) => payload.requestedQuality || qualityMode;
const { launchWithAlternatives, startAlbumDownload, startTrackDownload } = require('./transfers');
const { checkJobState, loadPartial, planAlbum, readPartials, startAlbumJob } = require('./albumJobs');

// PREMIÈRE DEMANDE : performAutoDownload
// =============================================================================

/**
 * Sélectionne et lance le meilleur téléchargement pour une recherche slskd DÉJÀ créée.
 * Utilisé par le site web (/api/slskd/search/:id/auto-download) et par le bot Telegram.
 * Ne relance PAS tout seul : si rien n'est trouvé, il renvoie `{ success: false, message }`.
 *
 * @param {string} searchId id de la recherche slskd
 * @param {object} payload { mode, qualityMode, meta, officialTracks, searchText?, ... }
 * @returns {Promise<{success: boolean, message: string}>}
 */
async function performAutoDownload(searchId, payload = {}) {
  const { mode = 'track', qualityMode = 'greater' } = payload;
  const meta = payload.meta || {};

  if (mode !== 'track' && mode !== 'album') {
    return { success: false, message: `Mode de téléchargement inconnu : ${mode}` };
  }

  // Album resté incomplet : la liste des pistes a été gardée avec les pistes reçues (pas besoin de Deezer pour la relance)
  if (mode === 'album' && !payload.rawAlbum && !payload.officialTracks?.length && !meta.tracks?.length && payload.failureKey) {
    const kept = readPartials()[payload.failureKey];
    if (kept && Array.isArray(kept.tracks) && kept.tracks.length) payload.officialTracks = kept.tracks;
  }
  const officialTracks = await resolveOfficialTracks(payload, meta, mode);

  const rawAlbum = mode === 'album' && Boolean(payload.rawAlbum); // texte libre : pas de liste officielle des pistes
  if (mode === 'album' && !officialTracks.length && !rawAlbum) {
    const msg = tracksUnavailableMsg(require('../catalog').albumDetailsSource(meta.id || meta.deezerId || payload.albumId || payload.id || ''));
    log(`❌ ${msg}`);
    return { success: false, message: msg };
  }

  log(`${i18n.t('log.soulseek_analysis_and_selection_x_quality', mode.toUpperCase(), qualityMode, searchId)}`);

  let responses = (await pollSearchResponses(searchId, { minPeers: 3, minFiles: 10, attempts: payload.pollAttempts })).filter(notBlacklisted);

  if (responses.length === 0) {
    log(i18n.t('log.no_results_available_for_this_search'));
    activity.step({ key: `poll:${searchId}`, tone: 'warn', text: 'Aucun résultat sur Soulseek' });
    if (getIo() && !payload.silent) getIo().emit('download_no_results', { query: payload.query, meta });
    return { success: false, code: 'NO_RESULTS', message: 'Aucun résultat disponible pour cette recherche.' };
  }

  const artist = meta.artist || payload.artist || '';
  const losslessFormats = libraryProfiles.losslessFormatsFor(payload.profileId); // formats sans perte acceptés par le profil de la demande
  const queueKind = queueKindOf(payload); // réglage de file d'attente : recherche (premier essai) ou relances / import par lot
  const typedQuery = payload.searchText || payload.query || payload.searchQuery || payload.searchTerm || payload.term || '';

  const ctx = { searchId, payload, meta, mode, qualityMode, officialTracks, rawAlbum, responses, artist, losslessFormats, queueKind, typedQuery };
  if (mode === 'track') return downloadBestTrack(ctx);
  if (!rawAlbum && officialTracks.length) return downloadAlbumTrackByTrack(ctx);
  return downloadWholeAlbum(ctx);
}

/**
 * Morceau : choisit la meilleure source parmi les réponses (avec repli de qualité) et lance le téléchargement.
 * @param {object} ctx demande et réponses Soulseek déjà reçues (voir performAutoDownload)
 */
async function downloadBestTrack(ctx) {
  const { searchId, payload, meta, qualityMode, artist, losslessFormats, queueKind, typedQuery } = ctx;
  let { responses } = ctx;

  let inputQuery = typedQuery;
  if (!inputQuery) {
    try {
      inputQuery = (await slskdApi.get(`/api/v0/searches/${searchId}`)).data?.searchText || '';
    } catch (e) {
      log(`${i18n.t('log.can_t_get_the_search_text', e.message)}`);
    }
  }

  const title = meta.title || payload.title || deriveTitle(inputQuery, artist);
  // matchTitle : titre à retrouver dans les noms de fichiers quand on cherche avec une variante (voir autoDownloadWithFallback)
  // Artiste inconnu (fiche SoundCloud seule) : on cherche les MOTS du texte de recherche, dans n'importe quel ordre
  // matchWordsText : texte d'origine quand une variante plus courte a été cherchée (les mots de la saisie restent exigés)
  const searchWords = payload.matchByWords ? wordsOf(payload.matchWordsText || inputQuery) : [];
  const requireWords = Array.isArray(payload.requireWords) ? payload.requireWords : [];
  const cleanTargetTitle = titleMatchKey(payload.matchTitle || title);

  log(`${i18n.t('log.looking_for_a_match_for_artist', artist, title, cleanTargetTitle)}`);

  if (!cleanTargetTitle && searchWords.length === 0) {
    log(i18n.t('log.error_can_t_identify_the_searched'));
    return { success: false, message: 'Titre de la chanson indéterminé.' };
  }

  const versionWords = versionWordsOf(payload.matchTitle || title);
  const wanted = { title: payload.matchTitle || title, artist, text: searchWords.length ? (payload.matchWordsText || inputQuery) : '' }; // voir titleCheck.js
  const trackOptions = { cleanTargetTitle, qualityMode, matchWords: searchWords.length ? searchWords : null, requireWords, versionWords, wanted, formats: losslessFormats, queueKind };
  // Un seul classement (et un seul tableau des candidats dans les logs) : la source choisie ET ses sources de secours
  const checked = await recheckWhileSearching(searchId, responses, (r) => { const sel = selectBestTrack(r, trackOptions); return sel.best ? sel : null; });
  responses = checked.responses;
  let selection = checked.found;
  // Repli de qualité (réglé par profil) : mêmes réponses de la même recherche, qualités suivantes de la chaîne, une seule fois
  let usedQuality = qualityMode;
  if (!(selection && selection.best)) {
    for (const q of qualityChainOf(payload, qualityMode).slice(1)) {
      const sel = selectBestTrack(responses, { ...trackOptions, qualityMode: q });
      if (sel.best) { selection = sel; usedQuality = q; noteQualityFallback(qualityMode, q, 'morceau'); break; }
    }
  }
  const best = selection && selection.best;
  if (!best) {
    const why = explainNoTrack(responses, trackOptions);
    const available = availableQualities(responses, trackOptions);
    const chain = qualityChainOf(payload, qualityMode);
    const triedNote = chain.length > 1 ? ` ${i18n.t('log.fallback_tried_x', chain.map((q) => QUALITY_LABELS[q] || q).join(' → '))}` : '';
    log(`${i18n.t('log.no_file_contains_x_x_in', title, requireWords.length ? ` ${i18n.t('server.of_x', artist)}` : '', qualityMode, triedNote, why ? ` ${i18n.tr(why)}` : '')}`);
    activity.step({ tone: 'warn', text: 'Aucun fichier ne convient', detail: why || `Aucun nom de fichier ne contient « ${title} »${requireWords.length ? ` de « ${artist} »` : ''} en ${QUALITY_LABELS[qualityMode] || qualityMode}.` });
    return { success: false, code: 'NO_MATCH', message: why || `Aucun morceau correspondant à "${title}" trouvé.`, explained: Boolean(why), available };
  }

  const trackMeta = {
    artist,
    title,
    album: meta.album || '',
    telegramChatId: meta.telegramChatId || payload.telegramChatId,
    ...(meta.albumSlot ? { albumSlot: meta.albumSlot } : {}) // piste manquante d'un album déjà rangé : voir finalizeJob
  };
  const searchQuery = inputQuery || (artist && title ? `${artist} ${title}` : title);
  // matchWords / requireWords : mémorisés pour qu'une nouvelle recherche après un échec de transfert applique les mêmes exigences
  // alternatives : sources de secours (mêmes réponses, même classement), utilisées tout de suite si celle-ci échoue
  const { alternatives = [] } = selection;
  const albumMetadata = {
    mode: 'track', meta: trackMeta, qualityMode: usedQuality, matchWords: searchWords, matchText: wanted.text, requireWords, versionWords, failureKey: payload.failureKey, profileId: payload.profileId, queueKind,
    ...(usedQuality !== askedQuality(payload, qualityMode) ? { requestedQuality: askedQuality(payload, qualityMode) } : {}), // repli : qualité demandée au départ
    alternatives: alternatives.filter((c) => String(c.username).toLowerCase() !== String(best.username).toLowerCase())
  };
  setSearchQuery(albumMetadata, searchQuery);

  const used = await launchWithAlternatives('track', best, { meta: trackMeta, qualityMode: usedQuality, searchQuery, albumMetadata });

  log(`${i18n.t('log.download_started_for_x_x', used.cleanFilename, albumMetadata.alternatives.length ? ` ${i18n.t('server.x_backup_source_s_in_reserve', albumMetadata.alternatives.length)}` : '')}`);
  const spare = albumMetadata.alternatives.length;
  activity.step({ tone: 'info', text: `Source choisie : ${used.username}`, detail: used.cleanFilename, facts: [...sourceFacts(used), spare ? i18n.t('activity.x_spare', spare) : ''] });
  return { success: true, message: `Téléchargement lancé : ${used.cleanFilename}` };
}

/**
 * Album avec liste officielle des pistes : suivi piste par piste (assemblage de plusieurs sources, reprise des pistes manquantes).
 * @param {object} ctx demande et réponses Soulseek déjà reçues (voir performAutoDownload)
 */
async function downloadAlbumTrackByTrack(ctx) {
  const { searchId, payload, meta, qualityMode, officialTracks, artist, losslessFormats, queueKind, typedQuery } = ctx;
  let { responses } = ctx;

  const { have, haveUsers, codec: keptCodec } = await loadPartial(payload.failureKey, officialTracks.length);
  // Pistes déjà dans la bibliothèque (ex. un morceau de l'album téléchargé seul avant) : pas retéléchargées, elles
  // rejoindront l'album au rangement (voir finalizeJob et libraryLookup.js)
  const fromLibrary = new Set();
  try {
    const profile = libraryProfiles.byId(payload.profileId) || libraryProfiles.current();
    const lookup = require('../libraryLookup');
    const { found, weaker } = await lookup.albumTracksInLibrary({ artist: meta.artist || artist, album: meta.title || '',
      tracks: officialTracks.filter((_, i) => !have.has(i)).map((t) => t), qualityMode, profile });
    // (found est indexé sur la liste filtrée : on revient aux numéros de la liste complète)
    const free = officialTracks.map((_, i) => i).filter((i) => !have.has(i));
    for (const [k, file] of found) { have.set(free[k], file); haveUsers.set(free[k], 'bibliothèque'); fromLibrary.add(free[k]); }
    if (fromLibrary.size) {
      const titles = [...fromLibrary].map((i) => officialTracks[i].title);
      log(`${i18n.t('log.x_track_s_of_this_album_2', fromLibrary.size, titles.join(', '))}`);
      activity.step({ tone: 'info', text: `${fromLibrary.size} piste${fromLibrary.size > 1 ? 's' : ''} déjà dans la bibliothèque`, detail: i18n.n('activity.library_tracks_join', fromLibrary.size, titles.join(', ')) });
    }
    if (weaker.length) log(`${i18n.t('log.already_in_the_library_but_in', weaker.join(', '))}`);
  } catch (err) { log(`${i18n.t('log.tracks_already_in_the_library_x', err.message)}`); }
  if (fromLibrary.size === officialTracks.length) {
    // Tout l'album est déjà là : rien à télécharger, rien à déplacer
    log(`${i18n.t('log.album_x_all_its_tracks_are', meta.title || '')}`);
    activity.step({ tone: 'ok', text: 'Album déjà complet dans la bibliothèque', detail: 'Rien à télécharger.' });
    const entry = payload.failureKey ? failures.findByKey(payload.failureKey) : null;
    if (entry) failures.resolve({ id: entry.id });
    return { success: true, message: 'Toutes les pistes de cet album sont déjà dans la bibliothèque : rien à télécharger.' };
  }
  if (have.size === officialTracks.length) {
    // Toutes les pistes avaient déjà été reçues (ex. une piste manquante arrivée entre-temps) : rangement direct
    const job = await startAlbumJob({ plan: { parts: [], codec: keptCodec }, pool: [], officialTracks, meta, qualityMode, searchQuery: typedQuery || meta.title || '', payload, have, haveUsers, codec: keptCodec, fromLibrary });
    await checkJobState(job);
    return { success: true, message: 'Album complet avec les pistes déjà reçues : rangement.', albumId: job.jobId };
  }
  const keptBefore = have.size - fromLibrary.size; // pistes reçues lors d'un essai précédent (hors bibliothèque)
  if (keptBefore) log(`${i18n.t('log.x_track_s_of_this_album', keptBefore, officialTracks.length - have.size)}`);
  if (keptBefore) activity.step({ tone: 'info', text: `${keptBefore} piste${keptBefore > 1 ? 's' : ''} déjà reçue${keptBefore > 1 ? 's' : ''} lors d'un essai précédent`, detail: `Seules les ${officialTracks.length - have.size} autres sont cherchées.` });
  const planOptions = { qualityMode, officialTracks, formats: losslessFormats, have: new Set(have.keys()), maxSources: settings.getAlbumSettings().maxSources, codec: keptCodec, queueKind };
  const checkedPlan = await recheckWhileSearching(searchId, responses, (r) => planAlbum(r, planOptions).best);
  responses = checkedPlan.responses;
  let planned = planAlbum(responses, planOptions);
  // Repli de qualité (réglé par profil), seulement si aucune piste n'a encore été TÉLÉCHARGÉE : jamais un album à moitié Lossless,
  // à moitié MP3. Les pistes déjà dans la bibliothèque ne comptent pas (elles y sont déjà, quelle que soit leur qualité).
  let usedQuality = qualityMode;
  if (!planned.best && keptBefore === 0) {
    for (const q of qualityChainOf(payload, qualityMode).slice(1)) {
      const p2 = planAlbum(responses, { ...planOptions, qualityMode: q });
      if (p2.best) { planned = p2; usedQuality = q; noteQualityFallback(qualityMode, q, 'album'); break; }
    }
  }
  if (planned.code === 'NO_ALBUM_FOLDER') {
    log(i18n.t('log.no_album_folder_matches_the_quality'));
    activity.step({ tone: 'warn', text: 'Aucun dossier d\'album dans la qualité demandée', detail: QUALITY_LABELS[qualityMode] || qualityMode });
    return { success: false, code: 'NO_MATCH', message: 'Aucun album disponible respectant la qualité.' };
  }
  if (!planned.best) {
    const maxSources = planOptions.maxSources;
    log(maxSources > 1
      ? `${i18n.t('server.album_not_found_in_full_even', maxSources)}`
      : i18n.t('server.no_album_folder_matches_100_the'));
    activity.step({ tone: 'warn', text: 'Album incomplet chez toutes les sources', detail: maxSources > 1 ? `Même en réunissant jusqu'à ${maxSources} sources, il manque des pistes.` : 'Aucun dossier n\'a toutes les pistes attendues.' });
    return { success: false, code: 'NO_MATCH', explained: true, message: maxSources > 1
      ? `Album introuvable en entier, même en réunissant jusqu'à ${maxSources} sources.`
      : 'Aucun album ne correspond exactement à toutes les pistes attendues.' };
  }
  const albumTitle = meta.title || payload.title || planned.best.parts[0].folderName;
  const searchQuery = typedQuery || (artist ? `${artist} ${albumTitle}`.trim() : albumTitle);
  const job = await startAlbumJob({ plan: planned.best, pool: planned.pool, officialTracks, meta, qualityMode: usedQuality, searchQuery, payload, have, haveUsers, codec: keptCodec, fromLibrary });
  const users = [...new Set(planned.best.parts.map((p) => p.username))];
  const already = fromLibrary.size ? ` (${officialTracks.length - have.size} piste${officialTracks.length - have.size > 1 ? 's' : ''} sur ${officialTracks.length} : ${fromLibrary.size} déjà dans la bibliothèque)` : '';
  return { success: true, message: `${users.length > 1 ? `Album réuni à partir de ${users.length} sources, en cours de téléchargement` : `Album en cours de téléchargement chez ${users[0]}`}${already}`, albumId: job.jobId };
}

/**
 * Album en texte libre, ou sans liste officielle : un seul dossier, tout ou rien.
 * @param {object} ctx demande et réponses Soulseek déjà reçues (voir performAutoDownload)
 */
async function downloadWholeAlbum(ctx) {
  const { searchId, payload, meta, qualityMode, officialTracks, rawAlbum, artist, losslessFormats, queueKind, typedQuery } = ctx;
  let { responses } = ctx;

  const pickAlbum = (r, q = qualityMode) => (rawAlbum
    ? selectBestAlbumByWords(r, { qualityMode: q, words: wordsOf(typedQuery), formats: losslessFormats, queueKind })
    : selectBestAlbum(r, { qualityMode: q, officialTracks, formats: losslessFormats, queueKind }));
  const checkedAlbum = await recheckWhileSearching(searchId, responses, (r) => pickAlbum(r).best);
  responses = checkedAlbum.responses;
  let selection = pickAlbum(responses);
  let usedAlbumQuality = qualityMode;
  if (!selection.best) {
    for (const q of qualityChainOf(payload, qualityMode).slice(1)) {
      const sel = pickAlbum(responses, q);
      if (sel.best) { selection = sel; usedAlbumQuality = q; noteQualityFallback(qualityMode, q, 'album'); break; }
    }
  }

  if (selection.code === 'NO_ALBUM_FOLDER') {
    log(i18n.t('log.no_album_folder_matches_the_quality'));
    activity.step({ tone: 'warn', text: 'Aucun dossier d\'album dans la qualité demandée', detail: QUALITY_LABELS[qualityMode] || qualityMode });
    return { success: false, code: 'NO_MATCH', message: 'Aucun album disponible respectant la qualité.' };
  }
  if (selection.code === 'NO_ALBUM_MATCH') {
    log(rawAlbum
      ? i18n.t('server.no_album_folder_contains_the_searched')
      : i18n.t('server.no_album_folder_matches_100_the'));
    activity.step({ tone: 'warn', text: 'Aucun dossier d\'album ne convient', detail: rawAlbum ? 'Aucun ne contient les mots recherchés.' : 'Aucun n\'a toutes les pistes attendues.' });
    return { success: false, code: 'NO_MATCH', message: rawAlbum
      ? 'Aucun dossier d\'album ne correspond au texte recherché.'
      : 'Aucun album ne correspond exactement à toutes les pistes attendues.' };
  }

  const { best } = selection;
  const albumTitle = meta.title || payload.title || best.folderName;
  const searchQuery = typedQuery || (artist ? `${artist} ${albumTitle}`.trim() : albumTitle);

  const albumMeta = { ...meta, tracks: officialTracks };
  const albumMetadata = {
    mode: 'album',
    meta: albumMeta,
    officialTracks,
    qualityMode: usedAlbumQuality,
    ...(usedAlbumQuality !== askedQuality(payload, qualityMode) ? { requestedQuality: askedQuality(payload, qualityMode) } : {}),
    parentDir: best.folderName,
    albumId: best.albumId,
    failureKey: payload.failureKey,
    profileId: payload.profileId,
    queueKind,
    alternatives: selection.alternatives || [],
    ...(rawAlbum ? { rawAlbum: true } : {})
  };
  setSearchQuery(albumMetadata, searchQuery);

  const used = await launchWithAlternatives('album', best, { meta: albumMeta, qualityMode: usedAlbumQuality, searchQuery, albumMetadata });

  log(`${i18n.t('log.album_download_started_x_tracks_x', used.matchedFiles.length, albumMetadata.alternatives.length ? ` ${i18n.t('server.x_backup_source_s_in_reserve', albumMetadata.alternatives.length)}` : '')}`);
  const spareAlbums = albumMetadata.alternatives.length;
  activity.step({ tone: 'info', text: `Source choisie : ${used.username}`, detail: used.folderName, facts: [...sourceFacts(used), i18n.n('activity.count_tracks', used.matchedFiles.length), spareAlbums ? i18n.t('activity.x_spare', spareAlbums) : ''] });
  return { success: true, message: `Album en cours de téléchargement chez ${used.username}` };
}

// =============================================================================
// RELANCE AUTOMATIQUE : executeAutoDownloadSearch
// =============================================================================

/** Reprogramme la même recherche dans quelques secondes. */
function scheduleRetry(albumMetadata, delayMs = config.RETRY_DELAY_MS) {
  setTimeout(() => executeAutoDownloadSearch({ ...albumMetadata }), delayMs);
}

/**
 * Crée une NOUVELLE recherche Soulseek avec les mêmes critères qu'un téléchargement
 * échoué, sélectionne le meilleur résultat (hors peers bannis) et le lance.
 * Si rien ne convient, se reprogramme toute seule dans 10 s (jusqu'au succès).
 *
 * @param {object} albumMetadata { mode, qualityMode, meta, officialTracks, searchText, ... }
 */
async function executeAutoDownloadSearch(albumMetadata = {}) {
  const meta = albumMetadata.meta || {};
  const artist = meta.artist || albumMetadata.artist || '';
  const title = meta.title || albumMetadata.title || '';

  const searchText = buildSearchQuery(
    albumMetadata.searchText || albumMetadata.searchQuery || albumMetadata.query, artist, title
  );
  if (!searchText || isUuid(searchText)) {
    log(i18n.t('log.can_t_restart_the_search_no'));
    return;
  }

  const { mode = 'track', qualityMode = 'greater' } = albumMetadata;
  const losslessFormats = libraryProfiles.losslessFormatsFor(albumMetadata.profileId); // formats sans perte acceptés par le profil de la demande
  const rawAlbum = mode === 'album' && Boolean(albumMetadata.rawAlbum); // texte libre : pas de liste officielle des pistes
  const officialTracks = rawAlbum ? [] : await resolveOfficialTracks(albumMetadata, meta, mode);

  setSearchQuery(albumMetadata, searchText);
  albumMetadata.meta = meta;
  albumMetadata.officialTracks = officialTracks;

  /** Journalise le motif puis retente dans 10 s. */
  const retryLater = (reason) => {
    log(`${i18n.t('log.x_new_attempt_in_x_s', reason, config.RETRY_DELAY_MS / 1000)}`);
    scheduleRetry(albumMetadata);
  };

  if (mode === 'album' && !officialTracks.length && !rawAlbum) {
    return retryLater(`⚠️ ${tracksUnavailableMsg(require('../catalog').albumDetailsSource(albumMetadata.meta?.id || albumMetadata.meta?.deezerId || ''))}.`);
  }

  try {
    log(`${i18n.t('log.starting_the_soulseek_search_for_x', plainSearchText(searchText))}`);
    await prepareSoulseekWork();
    const { data: search } = await slskdApi.post('/api/v0/searches', { searchText: plainSearchText(searchText) });

    log(`${i18n.t('log.analyzing_soulseek_results_x_quality_x', mode, qualityMode, searchText)}`);
    const responses = (await pollSearchResponses(search.id, { minPeers: 2, minFiles: 5 })).filter(notBlacklisted);

    if (responses.length === 0) {
      return retryLater(`⚠️ Aucun résultat (hors liste noire) pour "${searchText}".`);
    }

    // --- MORCEAU ---
    if (mode === 'track') {
      const cleanTargetTitle = titleMatchKey(title || deriveTitle(searchText, artist));
      const matchWords = Array.isArray(albumMetadata.matchWords) && albumMetadata.matchWords.length ? albumMetadata.matchWords : null;
      const requireWords = artist ? wordsOf(simplifyArtist(artist) || artist) : null; // l'artiste doit être dans le chemin du fichier
      const versionWords = Array.isArray(albumMetadata.versionWords) ? albumMetadata.versionWords : versionWordsOf(title);
      const { best } = selectBestTrack(responses, { cleanTargetTitle, qualityMode, matchWords, requireWords, versionWords, wanted: { title: title || deriveTitle(searchText, artist), artist, text: matchWords ? albumMetadata.matchText || '' : '' }, formats: losslessFormats, queueKind: albumMetadata.queueKind });
      if (!best) return retryLater(`❌ Aucun fichier audio compatible pour "${searchText}".`);

      // NB : lors d'une relance, on mémorise aussi le dossier distant du morceau (`parentDir`).
      // Ce n'est pas le cas à la première demande (performAutoDownload) : comportement historique conservé.
      await startTrackDownload(best, {
        meta, qualityMode, searchQuery: searchText, parentDir: best.parentDir, albumMetadata: { ...albumMetadata }
      });
      return;
    }

    // --- ALBUM ---
    if (mode === 'album') {
      const selection = rawAlbum
        ? selectBestAlbumByWords(responses, { qualityMode, words: wordsOf(searchText), formats: losslessFormats, queueKind: albumMetadata.queueKind })
        : selectBestAlbum(responses, {
          qualityMode,
          officialTracks,
          formats: losslessFormats,
          queueKind: albumMetadata.queueKind,
          // Un dossier qui ne correspond pas aux pistes ne sera pas retenu aux prochains essais
          onMismatch: (candidate) => blacklistPeer(candidate.username, 'Matching 3 étapes / nombre de pistes échoué')
        });

      if (selection.code === 'NO_ALBUM_FOLDER') return retryLater(`❌ Aucun dossier d'album trouvé pour "${searchText}".`);
      if (selection.code === 'NO_ALBUM_MATCH') return retryLater(`⚠️ Aucun candidat n'a validé le matching pour "${searchText}".`);

      const { best } = selection;
      await startAlbumDownload(best, {
        meta: { ...meta, tracks: officialTracks },
        qualityMode,
        searchQuery: searchText,
        // On mémorise le dossier/album CHOISI cette fois-ci pour un éventuel nouvel échec
        albumMetadata: { ...albumMetadata, parentDir: best.folderName, albumId: best.albumId }
      });
    }
  } catch (err) {
    log(`${i18n.t('log.error_during_the_automatic_search_x', err.message)}`);
    scheduleRetry(albumMetadata);
  }
}

// =============================================================================

module.exports = {
  performAutoDownload,
  executeAutoDownloadSearch
};
