/**
 * Recherches avec repli (variantes du texte), échecs (« Échecs » de la page Téléchargements), relances automatiques
 * ou groupées, pause des relances, et gestion d'un échec de téléchargement.
 *
 * Partie du moteur de téléchargement (voir src/downloader.js pour la vue d'ensemble).
 */
const i18n = require('../i18n');
const path = require('path');
const fs = require('fs-extra');
const config = require('../config');
const { log } = require('../logger');
const { plainSearchText, simplifyTitle, simplifyArtist, insideDownloads } = require('../helpers');
const libraryProfiles = require('../libraryProfiles'); // profil de bibliothèque (Plex + dossier) figé à la demande
const { sendTelegramMessage } = require('../telegramBot');
const settings = require('../settingsStore');
const failures = require('../failedStore');
const activity = require('../activity'); // « Recherches en cours » de la page Téléchargements
const { soulseekVariants, cleanOddBrackets } = require('../trackNames');
const { activeDownloadsTracker, describeRequest, emitDownloadEvent, emitProgress, getIo, isBackgroundDownload, slskdApi } = require('./core');
const { getSoulseekState, isSoulseekOnline } = require('./soulseekConnection');
const { blacklistPeer, buildSearchQuery, setSearchQuery, startSlskdSearch } = require('./search');
const { QUALITY_LABELS, VERSION_WORDS, wordsOf } = require('./selection');
const { switchToNextSource } = require('./transfers');
const { performAutoDownload } = require('./requests');

// RECHERCHES AVEC REPLI, ÉCHECS ET RELANCES PLUS TARD
// =============================================================================

const RETRYABLE_CODES = new Set(['NO_RESULTS', 'NO_MATCH']);
const MAX_VARIANTS = 3; // 2 + la variante « sans accents » quand le texte en contient
const SCHEDULER_INTERVAL_MS = 60 * 1000;

/** Titre à retrouver dans les noms de fichiers : on garde la version (remix, edit…) si elle est précisée, sinon titre épuré. */
const titleToMatch = (title) => (VERSION_WORDS.test(title || '') ? title : (simplifyTitle(title || '') || title || ''));

/**
 * Téléchargement automatique AVEC REPLI :
 *   1. essai avec le texte d'origine ;
 *   2. si rien (aucun résultat ou aucun fichier correspondant), on relance seul avec des textes plus propres (voir soulseekVariants) ;
 *   3. si toujours rien, la demande est gardée dans la liste « Échecs » pour être réessayée plus tard.
 * Une relance depuis « Échecs » fait exactement la même chose (texte enregistré, puis les mêmes recherches de repli).
 * `payload.onRetry(texte)` (optionnel) est appelé quand une variante est lancée.
 */
/**
 * Chaque demande est suivie dans « Recherches en cours » (page Téléchargements) avec ses lignes de log, jusqu'au lancement du
 * téléchargement ou jusqu'à « Échecs » : voir activity.js.
 */
function activityKindOf(payload = {}) {
  if (payload.retryOf) return i18n.t('activity.kind_retry');
  if (payload.queueKind === 'retry') return i18n.t('activity.kind_batch');
  if (payload.origin === 'telegram') return 'Telegram';
  if (payload.origin === 'api') return i18n.t('activity.kind_external');
  if (String(payload.origin || '').startsWith('plugin:')) return 'Plugin';
  return i18n.t('activity.kind_search');
}
function activityLabelOf(payload = {}) {
  const m = payload.meta || {};
  const name = payload.mode === 'album' ? (m.title || m.album) : (m.title || '');
  return (m.artist && name ? `${m.artist} – ${name}` : '') || payload.searchText || payload.query || payload.searchQuery || name || i18n.t('activity.request');
}
function autoDownloadWithFallback(searchId, rawPayload = {}) {
  return activity.run({ label: activityLabelOf(rawPayload), kind: activityKindOf(rawPayload), mode: rawPayload.mode },
    () => autoDownloadWithFallbackNow(searchId, rawPayload));
}

async function autoDownloadWithFallbackNow(searchId, rawPayload = {}) {
  // Indications du navigateur (voir home.html) : textes de repli et « fiche SoundCloud seule » ; elles ne vont pas dans les métadonnées
  const { fallbackQueries, scOnly, rawAlbum: rawAlbumHint, ...cleanMeta } = rawPayload.meta || {};
  // Crochets « exotiques » des titres de vidéos (« Wildest Word【useless seconds】 ») : label retiré du titre (voir trackNames)
  if (cleanMeta.title) cleanMeta.title = cleanOddBrackets(cleanMeta.title);
  if (cleanMeta.album) cleanMeta.album = cleanOddBrackets(cleanMeta.album);
  const payload = { ...rawPayload, meta: cleanMeta, rawAlbum: Boolean(rawAlbumHint || rawPayload.rawAlbum) };
  // Texte de recherche corrigé à la main (page Échecs) : on exige les mots de CE texte dans le nom du fichier, pas le titre d'origine
  const edited = Boolean(payload.editedQuery);
  const byWords = Boolean(scOnly || payload.matchByWords || edited);
  const clientQueries = (Array.isArray(fallbackQueries) ? fallbackQueries : [])
    .filter((text) => typeof text === 'string' && text.trim() && text.length <= 200).slice(0, 3)
    .map((text) => ({ text: text.replace(/\s+/g, ' ').trim(), why: i18n.t('activity.why_other_wording') }));

  let original = payload.searchText || payload.query || payload.searchQuery || '';
  if (!original) {
    try { original = (await slskdApi.get(`/api/v0/searches/${searchId}`)).data?.searchText || ''; } catch (e) { /* le texte sera déduit plus loin */ }
  }
  if (activityLabelOf(rawPayload) === i18n.t('activity.request') && original) activity.setLabel(original);
  log(`${i18n.t('log.x_requested_x_x', payload.mode === 'album' ? i18n.t('common.album') : i18n.t('common.track'), original || activityLabelOf(rawPayload), { greater: i18n.t('activity.lossless'), exact: i18n.t('batch.mp3_320_2'), lower: 'MP3 < 320' }[payload.qualityMode] || payload.qualityMode || i18n.t('activity.lossless'))}`);
  activity.step({ tone: 'search', text: 'Recherche sur Soulseek', detail: `« ${original || activityLabelOf(rawPayload)} »`, facts: [i18n.t(payload.mode === 'album' ? 'activity.fact_album' : 'activity.fact_track'), QUALITY_LABELS[payload.qualityMode] || payload.qualityMode || i18n.t('activity.lossless')] });
  const base = { ...payload, silent: true, matchByWords: byWords };
  if (original) Object.assign(base, { searchText: original, query: original, searchQuery: original });

  const request = { ...describeRequest(payload, original), byWords: Boolean(scOnly || payload.matchByWords) };
  const mode = request.mode;
  if (!payload.retryOf) {
    require('../plugins').emit('request:created', { // plugins : nouvelle demande (pas une relance)
      mode, artist: request.artist || '', title: request.title || '', album: request.album || '', query: original,
      quality: payload.qualityMode || 'greater', origin: payload.origin || 'web'
    });
  }
  request.rawAlbum = mode === 'album' && payload.rawAlbum; // album cherché par texte libre (conservé pour les relances)
  // Identité de la demande dans « Échecs » : mémorisée avec le téléchargement, pour que l'entrée ne disparaisse qu'à la FIN du téléchargement
  base.failureKey = failures.keyOf(request);
  // Profil de bibliothèque : celui de l'entrée « Échecs » qu'on relance, sinon le profil actif À CET INSTANT (figé avec la demande)
  const profileId = (libraryProfiles.byId(payload.profileId) || libraryProfiles.current()).id;
  base.profileId = profileId;
  request.profileId = profileId;
  let last = await performAutoDownload(searchId, base);
  // Ce fallback n'est pertinent que si la recherche initiale n'a retourné aucun résultat.
  const initialSearchHadNoResults = last.code === 'NO_RESULTS';
  let usedQuery = original;
  // Qualités vues pour ce morceau sur toutes les recherches (texte d'origine et variantes) : gardées avec l'échec (filtres)
  const seenQualities = new Set(last.available || []);
  let explained = last.explained ? last.message : ''; // explication précise d'un essai (« existe mais pas en FLAC ») à garder si les essais suivants ne trouvent rien

  if (!last.success && RETRYABLE_CODES.has(last.code) && (mode === 'track' || mode === 'album')) {
    // Texte corrigé à la main : les variantes partent de ce texte seul (pas de l'artiste / du titre d'origine, que l'utilisateur a corrigés)
    const automatic = edited
      ? soulseekVariants({ mode, query: original })
      : soulseekVariants({ artist: request.artist, title: request.title, album: request.album, mode, query: original });
    // Si la recherche initiale est vide, reprendre exactement son texte en remplaçant uniquement le 1er caractère par '*'.
    // On part du texte original (et non de plainSearchText) pour ne modifier aucun autre caractère.
    const originalSearchText = String(original == null ? '' : original).replace(/\s+/g, ' ').trim();
    const wildcardQuery = initialSearchHadNoResults && originalSearchText.length > 1
      ? `*${originalSearchText.slice(1)}`
      : '';
    const wildcardFallback = wildcardQuery ? [{ text: wildcardQuery, why: i18n.t('activity.why_wildcard'), wildcard: true }] : [];
    // Fiche SoundCloud seule (noms peu fiables) : d'abord le texte nettoyé de la fiche puis la saisie ; sinon les versions épurées d'abord.
    // La limite MAX_VARIANTS s'applique aux fallbacks classiques uniquement : le wildcard est ajouté à part et ne peut donc pas être tronqué.
    const ordered = scOnly ? [...clientQueries, ...automatic] : [...automatic, ...clientQueries];
    const seen = new Set([plainSearchText(original).toLowerCase()]); // deux textes classiques qui ne diffèrent que par la ponctuation = même recherche
    const standardVariants = ordered.filter((v) => {
      const key = plainSearchText(v.text).toLowerCase();
      if (!key || seen.has(key)) return false;
      seen.add(key);
      return true;
    }).slice(0, MAX_VARIANTS);
    // La clé du wildcard conserve explicitement l'astérisque : plainSearchText() le supprimerait et pourrait le confondre avec une autre variante.
    const variants = [...standardVariants, ...wildcardFallback];
    for (const variant of variants) {
      if (!isSoulseekOnline(await getSoulseekState())) break;
      log(`${i18n.t('log.new_soulseek_search_x_x', variant.why, variant.text)}`);
      activity.throwIfCancelled();
      activity.step({ tone: 'search', text: `Nouvelle recherche : ${variant.why}`, detail: `« ${variant.text} »` });
      if (getIo()) getIo().emit('download_search_retry', { query: original, meta: request.meta, newQuery: variant.text });
      if (typeof payload.onRetry === 'function') {
        try { await payload.onRetry(variant.text); } catch (e) { /* un message Telegram raté ne doit pas arrêter la recherche */ }
      }
      try {
        const id = await startSlskdSearch(variant.text, {
          preserveLeadingWildcard: Boolean(variant.wildcard)
        });
        last = await performAutoDownload(id, {
          ...base,
          searchText: variant.text, query: variant.text, searchQuery: variant.text,
          matchTitle: mode === 'track' && !edited ? titleToMatch(request.title) : undefined,
          // Une variante peut perdre l'artiste (« titre seul ») ou des mots : on exige toujours l'artiste et les mots d'origine,
          // sinon n'importe quel morceau du même titre serait retenu (« Rat Race » de Phil Collins pour « DJ JM Rat Race »)
          requireWords: mode === 'track' && request.artist && !edited ? wordsOf(simplifyArtist(request.artist) || request.artist) : undefined,
          matchWordsText: mode === 'track' && byWords && (edited || !request.artist) ? original : undefined
        });
        usedQuery = variant.text;
        (last.available || []).forEach((q) => seenQualities.add(q));
        if (last.explained && !explained) explained = last.message;
        if (last.success) break;
      } catch (err) {
        log(`${i18n.t('log.fallback_search_not_possible_x', err.response?.data?.message || err.message)}`);
        activity.step({ tone: 'warn', text: 'Nouvelle recherche impossible', detail: err.response?.data?.message || err.message });
        break;
      }
      if (!RETRYABLE_CODES.has(last.code)) break;
    }
  }

  if (last.success) {
    // La demande reste dans « Échecs » (état « téléchargement en cours ») : elle en sort à la fin du téléchargement (recordInHistory)
    failures.markDownloading({ id: payload.retryOf, key: base.failureKey });
    return { ...last, usedQuery, downloadKey: base.failureKey };
  }

  if (explained && RETRYABLE_CODES.has(last.code)) last = { ...last, code: 'NO_MATCH', message: explained };

  if (RETRYABLE_CODES.has(last.code)) {
    // available : qualités trouvées (morceaux seulement ; null = inconnu, ex. album) ; aucun résultat Soulseek = liste vide
    const available = last.code === 'NO_RESULTS' && !seenQualities.size ? [] : (mode === 'track' ? ['greater', 'exact', 'lower'].filter((q) => seenQualities.has(q)) : null);
    const entry = failures.record(request, { message: last.message, code: last.code, retryOf: payload.retryOf || null, available });
    if (getIo() && last.code === 'NO_RESULTS') getIo().emit('download_no_results', { query: original, meta: request.meta });
    return { ...last, failureId: entry.id, attempts: entry.attempts, nextAttemptAt: failures.nextAttemptAt(entry) };
  }
  return last;
}

/**
 * Repli de qualité quand les SOURCES ont échoué (et pas seulement quand la recherche ne trouve rien) : une demande dont toutes les
 * sources de la qualité choisie ont échoué (file d'attente trop longue, refus, source partie…) et dont aucun fichier n'est arrivé
 * est relancée TOUT DE SUITE dans la qualité suivante du repli de son profil (ex. Lossless → 320), au lieu d'attendre la relance
 * automatique dans la même qualité. Ce repli ne vaut que pour CET essai : l'entrée « Échecs » garde la qualité demandée, et
 * chaque relance suivante repart d'elle (puis redescend la chaîne de repli si besoin).
 * Rien si le profil n'a pas de repli, si on est déjà à la dernière qualité, si les relances sont en pause, ou si le repli est réglé
 * « seulement pour les relances » et que c'était le premier essai.
 * @returns {boolean} true si un nouvel essai est lancé
 */
function fallbackToNextQuality(entry, { profileId, qualityMode, what }) {
  if (!entry || retriesPaused()) return false;
  // Repli réglé « seulement pour les relances » : rien au premier essai (attempts = 1), la demande attend sa relance dans « Échecs »
  const retry = (entry.attempts || 0) >= 2;
  const next = libraryProfiles.qualityChainFor(profileId, qualityMode || 'greater', { retry })[1];
  if (!next) return false;
  log(`${i18n.t('log.quality_fallback_no_x_source_gave', QUALITY_LABELS[qualityMode] || qualityMode, what, QUALITY_LABELS[next] || next, QUALITY_LABELS[entry.qualityMode] || entry.qualityMode)}`);
  setTimeout(() => { retryFailure(entry.id, { qualityMode: next }).catch((err) => log(`${i18n.t('log.quality_fallback_not_possible_x', err.message)}`)); }, 1500).unref?.();
  return true;
}

/** Réessaie une entrée de la liste « Échecs » avec son texte de recherche actuel. */
async function retryFailure(id, opts = {}) {
  const entry = failures.get(id);
  if (!entry) return { success: false, message: 'Entrée introuvable.' };
  if (entry.status === 'retrying') return { success: false, message: 'Un essai est déjà en cours.' };
  if (entry.status === 'downloading') return { success: false, message: 'Le téléchargement est déjà en cours.' };
  if (!isSoulseekOnline(await getSoulseekState())) {
    return { success: false, message: 'Soulseek n\'est pas connecté : réessaie quand il le sera.' };
  }

  failures.setStatus(id, 'retrying');
  try {
    const query = entry.query || `${entry.artist} ${entry.title}`.trim();
    const searchId = await startSlskdSearch(query);
    const meta = { ...entry.meta, artist: entry.artist || entry.meta?.artist, title: entry.title || entry.meta?.title, album: entry.album || entry.meta?.album };
    if (entry.telegramChatId) meta.telegramChatId = entry.telegramChatId;
    // qualityMode : celle de la demande ; un repli automatique peut en donner une autre pour CET essai seulement
    const quality = opts.qualityMode || entry.qualityMode;
    log(`${i18n.t('log.failure_retry_attempt_x_x_x', entry.attempts + 1, quality !== entry.qualityMode ? `, repli en ${QUALITY_LABELS[quality] || quality}` : '', query)}`);
    const result = await autoDownloadWithFallback(searchId, {
      mode: entry.mode, qualityMode: quality, ...(quality !== entry.qualityMode ? { requestedQuality: entry.qualityMode } : {}), meta, searchText: query, retryOf: id, origin: entry.origin, matchByWords: Boolean(entry.byWords), editedQuery: Boolean(entry.queryEdited) && entry.mode !== 'album', rawAlbum: Boolean(entry.rawAlbum), profileId: entry.profileId || undefined
    });
    if (!result.success && !result.failureId && !result.cancelled) { // arrêtée à la main : pas un essai raté
      // Échec d'un autre type (ex. liste des pistes indisponible) : l'essai compte quand même
      failures.record(describeRequest({ ...entry, meta }, query), { message: result.message, code: result.code || 'ERROR', retryOf: id });
    }
    if (result.success && entry.telegramChatId) {
      sendTelegramMessage(entry.telegramChatId, `✅ Source trouvée pour *${entry.artist} - ${entry.title || entry.album}*, le téléchargement est lancé.`)
        .catch(() => {});
    }
    return result;
  } catch (err) {
    const message = err.response?.data?.message || err.message;
    log(`${i18n.t('log.can_t_retry_a_failure_x', message)}`);
    // L'essai compte quand même, pour ne pas boucler indéfiniment sur une erreur
    failures.record(describeRequest({ ...entry, meta: entry.meta }, entry.query), { message, code: 'ERROR', retryOf: id });
    return { success: false, message };
  } finally {
    if (failures.get(id)?.status === 'retrying') failures.setStatus(id, 'waiting'); // « downloading » (source trouvée) reste tel quel
  }
}

let retryTimer = null;
let retryRunning = false;

/**
 * Pause des relances (bouton de la page Échecs) : plus aucune relance automatique ni groupée ne démarre ; celles déjà lancées
 * se terminent, et les téléchargements en cours continuent. Gardée dans data/retry-pause.json : la pause tient après un
 * redémarrage (le but : mettre à jour l'application sans relances qui repartent, puis reprendre).
 */
const RETRY_PAUSE_FILE = path.join(path.dirname(process.env.SETTINGS_FILE || path.join(__dirname, '..', '..', 'data', 'settings.json')), 'retry-pause.json');
let retryPause = (() => {
  try { const d = JSON.parse(fs.readFileSync(RETRY_PAUSE_FILE, 'utf8')); return d && d.paused ? { paused: true, since: Number(d.since) || Date.now() } : null; } catch (e) { return null; }
})();
const retriesPaused = () => Boolean(retryPause);
function setRetriesPaused(paused) {
  retryPause = paused ? { paused: true, since: retryPause ? retryPause.since : Date.now() } : null;
  try {
    if (retryPause) fs.writeFileSync(RETRY_PAUSE_FILE, JSON.stringify(retryPause)); else fs.rmSync(RETRY_PAUSE_FILE, { force: true });
  } catch (err) { log(`${i18n.t('log.retries_pause_can_t_save_the', err.message)}`); }
  if (paused) pendingBulk = null; // relance mise en file : abandonnée
  log(paused ? i18n.t('server.failure_retries_paused_those_in_progress') : i18n.t('server.failure_retries_resumed'));
  if (getIo()) getIo().emit('failures_updated', { count: failures.count() });
  return getRetryPauseState();
}
const getRetryPauseState = () => ({ paused: Boolean(retryPause), since: retryPause ? retryPause.since : null });

/** Nombre de relances menées en même temps : le réglage « Recherches en parallèle » de l'import par lot (3 par défaut). */
const retryConcurrency = () => Math.max(1, Math.min(5, settings.getBatchSettings().concurrency || 1));

/**
 * Réessaie les entrées `ids`, plusieurs à la fois (retryConcurrency), dans l'ordre de la liste.
 * @param {string[]} ids
 * @param {(id: string, result: object|null) => void} [onDone]  appelé après chaque entrée
 * @returns {Promise<{found: number, stoppedOffline: boolean}>}
 */
async function runRetryPool(ids, onDone = () => {}) {
  let next = 0;
  let found = 0;
  let stoppedOffline = false;
  const worker = async () => {
    while (!stoppedOffline && next < ids.length) {
      if (retriesPaused()) break; // pause demandée : les essais déjà lancés se terminent, les autres attendent la reprise
      const id = ids[next++];
      let result = null;
      try {
        if (failures.get(id)?.status === 'waiting') { // retirée, ou déjà relancée à la main entre-temps : on passe
          if (!isSoulseekOnline(await getSoulseekState())) { stoppedOffline = true; break; }
          result = await retryFailure(id);
          if (result?.success) found++;
        }
      } catch (err) {
        log(`${i18n.t('log.failure_retry_x', err.message)}`);
      }
      onDone(id, result);
    }
  };
  await Promise.all(Array.from({ length: Math.min(retryConcurrency(), ids.length) }, worker));
  return { found, stoppedOffline };
}

/** Toutes les minutes : réessaie les entrées dont le délai est écoulé (si la relance est activée), plusieurs à la fois. */
/**
 * Filet de sécurité de la liste « Échecs » : une entrée « téléchargement en cours » dont le téléchargement n'est plus suivi
 * (aucune ligne du suivi des téléchargements avec sa clé, hors téléchargements déjà terminés et rangés) repasse « en attente ».
 * Sans cela, une fin de téléchargement non signalée la laissait « en cours » jusqu'au prochain redémarrage, sans relance.
 * Délai de grâce de 10 minutes après le lancement. Appelé régulièrement et à chaque affichage de la liste.
 */
const STUCK_DOWNLOAD_GRACE_MS = 10 * 60 * 1000;
// Absent du suivi pendant au moins 3 minutes d'affilée : laisse le temps à une nouvelle recherche après un transfert échoué
// (les lignes du transfert échoué sont retirées, celles de la nouvelle source pas encore créées)
const STUCK_MISSING_FOR_MS = 3 * 60 * 1000;
const stuckMissingSince = new Map(); // clé -> première fois vue sans téléchargement
function releaseStuckFailures() {
  const alive = new Set();
  for (const t of activeDownloadsTracker.values()) {
    const key = t.albumMetadata && t.albumMetadata.failureKey;
    if (key && !t.archived) alive.add(key);
  }
  const now = Date.now();
  const seen = new Set();
  const released = failures.releaseStuckDownloads((entry) => {
    const key = entry.downloadKey || entry.key;
    seen.add(key);
    if (alive.has(key)) { stuckMissingSince.delete(key); return true; }
    if (!stuckMissingSince.has(key)) { stuckMissingSince.set(key, now); return true; }
    return now - stuckMissingSince.get(key) < STUCK_MISSING_FOR_MS;
  }, STUCK_DOWNLOAD_GRACE_MS);
  released.forEach((e) => stuckMissingSince.delete(e.downloadKey || e.key));
  for (const key of stuckMissingSince.keys()) if (!seen.has(key)) stuckMissingSince.delete(key); // entrée terminée ou retirée entre-temps
  if (released.length) {
    log(`${i18n.t('log.failures_x_request_x_shown_as', released.length, released.length > 1 ? 's' : '', released.length > 1 ? 's' : '', released.length > 1 ? 's' : '', released.slice(0, 3).map((e) => `« ${[e.artist, e.title || e.album].filter(Boolean).join(' - ') || e.query} »`).join(', '), released.length > 3 ? '…' : '')}`);
  }
  return released.length;
}

/**
 * Téléchargements perdus, pour les autres listes qui attendent la fin d'un téléchargement (import par lot, API externe) :
 * même règle que pour « Échecs » ci-dessus. Lancé depuis plus de 10 min, et absent du suivi depuis au moins 3 min
 * d'affilée (le suivi est en mémoire : un redémarrage du serveur le vide).
 * @returns {(key: string, launchedAt: number) => boolean} vrai quand le téléchargement de cette clé est perdu
 */
function lostDownloadWatch() {
  const missingSince = new Map();
  return (key, launchedAt) => {
    if (!key) return false;
    const alive = [...activeDownloadsTracker.values()].some((t) => !t.archived && t.albumMetadata && t.albumMetadata.failureKey === key);
    if (alive) { missingSince.delete(key); return false; }
    const now = Date.now();
    if (!missingSince.has(key)) missingSince.set(key, now);
    if (now - (launchedAt || 0) < STUCK_DOWNLOAD_GRACE_MS || now - missingSince.get(key) < STUCK_MISSING_FOR_MS) return false;
    missingSince.delete(key);
    return true;
  };
}

/**
 * Étalement des relances AUTOMATIQUES : au plus AUTO_PER_HOUR lancées par heure glissante. Sans ça, activer « Sans limite »
 * (ou monter le nombre d'essais) rendrait d'un coup tous les anciens échecs dus, et Soulseek serait occupé des heures.
 * Les échecs récents passent d'abord (ils gardent leur rythme normal), l'arriéré prend la place restante.
 * Les relances demandées à la main (« Tout relancer », cases cochées) ne sont pas comptées ni limitées.
 */
const AUTO_PER_HOUR = 12;
const autoStarts = []; // heures de lancement des relances automatiques (dernière heure)
let lastBacklogLog = 0;
function pickDue(dueEntries, now = Date.now()) {
  while (autoStarts.length && now - autoStarts[0] > 3600 * 1000) autoStarts.shift();
  const room = AUTO_PER_HOUR - autoStarts.length;
  if (room <= 0) return [];
  // le moins en retard d'abord : un échec récent passe avant un ancien échec qui reprend
  const sorted = dueEntries.slice().sort((a, b) => (failures.nextAttemptAt(b) || 0) - (failures.nextAttemptAt(a) || 0));
  const picked = sorted.slice(0, room);
  if (sorted.length > picked.length && now - lastBacklogLog > 3600 * 1000) {
    lastBacklogLog = now;
    log(`${i18n.t('log.x_failures_to_retry_staggered_resume', sorted.length, AUTO_PER_HOUR)}`);
  }
  for (let i = 0; i < picked.length; i++) autoStarts.push(now);
  return picked.map((e) => e.id);
}

function startFailureRetries() {
  if (retryTimer) return;
  retryTimer = setInterval(async () => {
    try { releaseStuckFailures(); } catch (err) { log(`${i18n.t('log.checking_in_progress_failures_x', err.message)}`); }
    if (retryRunning || retriesPaused()) return;
    const due = pickDue(failures.due());
    if (!due.length) return;
    retryRunning = true;
    try {
      if (isSoulseekOnline(await getSoulseekState())) await runRetryPool(due);
    } catch (err) {
      log(`${i18n.t('log.automatic_failure_retry_x', err.message)}`);
    } finally {
      retryRunning = false;
      startPendingBulk().catch(() => {}); // relance demandée depuis la page pendant celle-ci
    }
  }, SCHEDULER_INTERVAL_MS);
  if (retryTimer.unref) retryTimer.unref();
}

/** Relance demandée depuis la page (« Tout relancer » / cochées) : null, ou { ids, done, total } pendant qu'elle tourne. */
let bulkRetry = null;
const isBulkRetryRunning = () => Boolean(bulkRetry);
/** État pour la page : avancement et place de chaque entrée encore en file. */
function getBulkRetryState() {
  if (!bulkRetry) return null;
  const queued = bulkRetry.ids.filter((id) => !bulkRetry.finished.has(id) && failures.get(id)?.status === 'waiting');
  return { total: bulkRetry.ids.length, done: bulkRetry.finished.size, concurrency: retryConcurrency(), queue: queued };
}

/**
 * Relance des échecs en tâche de fond, plusieurs à la fois (réglage « Recherches en parallèle »).
 * Partage le verrou de la relance automatique : les deux ne tournent jamais en même temps.
 * @param {string[]|null} onlyIds  les entrées à relancer (cochées dans la page) ; null = toutes
 * @param {{ attempts?: number }} opts  attempts : « Relancer pour X essais » (voir failedStore.allowMoreAttempts)
 * @returns {Promise<{started: boolean, count?: number, message?: string}>}
 */
async function retryFailures(onlyIds = null, { attempts = 0 } = {}) {
  if (retriesPaused()) return { started: false, message: 'Les relances sont en pause : clique sur « Reprendre les relances » d\'abord.' };
  const wanted = onlyIds ? new Set(onlyIds) : null;
  const all = failures.list();
  const pool = all.filter((f) => !wanted || wanted.has(f.id));
  // Pour le résumé affiché : ce qui est laissé de côté, et pourquoi (rien n'est deviné : état réel de chaque demande)
  const planned = new Set([
    ...(bulkRetry ? bulkRetry.ids.filter((id) => !bulkRetry.finished.has(id)) : []),
    ...(pendingBulk ? pendingBulk.ids : [])
  ]);
  const skipped = {
    trying: pool.filter((f) => f.status === 'retrying').length,         // essai en cours
    downloading: pool.filter((f) => f.status === 'downloading').length, // source trouvée, téléchargement en cours
    planned: pool.filter((f) => f.status === 'waiting' && planned.has(f.id)).length, // déjà prévue (relance en cours ou en file)
    missing: wanted ? [...wanted].filter((id) => !all.some((f) => f.id === id)).length : 0 // retirée entre-temps
  };
  const ids = pool.filter((f) => f.status === 'waiting' && !planned.has(f.id)).map((f) => f.id);
  if (ids.length === 0) return { started: false, skipped, message: onlyIds ? 'Aucune des demandes sélectionnées ne peut être relancée maintenant.' : 'Aucun échec à relancer.' };
  // Essais accordés TOUT DE SUITE, même si la relance ne peut pas partir maintenant : ces demandes ne sont plus « épuisées »
  // (avant, un refus « relance automatique en cours » laissait tout tel quel, sans que rien ne change)
  if (attempts) ids.forEach((id) => failures.allowMoreAttempts(id, attempts));
  const forEach = attempts ? ` (${attempts} essai${attempts > 1 ? 's' : ''}${ids.length > 1 ? ' chacune' : ''})` : '';

  // Une relance tourne déjà (automatique, ou lancée depuis la page) : celle-ci est mise en file et partira juste après
  if (bulkRetry || retryRunning) {
    pendingBulk = { ids: [...new Set([...(pendingBulk ? pendingBulk.ids : []), ...ids])], all: !onlyIds && (!pendingBulk || pendingBulk.all) };
    log(`${i18n.t('log.retry_of_x_failure_s_x', ids.length, forEach)}`);
    if (getIo()) getIo().emit('failures_updated', { count: failures.count() });
    return { started: true, queued: true, count: ids.length, skipped, message: `${ids.length} demande${ids.length > 1 ? 's' : ''}${forEach} : relance mise en file, elle partira dès que la relance en cours sera terminée.` };
  }
  let online = false;
  try { online = isSoulseekOnline(await getSoulseekState()); } catch (err) { online = false; } // slskd injoignable = déconnecté
  if (!online) {
    if (getIo()) getIo().emit('failures_updated', { count: failures.count() });
    return attempts
      ? { started: false, applied: true, count: ids.length, skipped, message: `Essais accordés à ${ids.length} demande${ids.length > 1 ? 's' : ''}${forEach}, mais Soulseek n'est pas connecté : elle${ids.length > 1 ? 's' : ''} ser${ids.length > 1 ? 'ont' : 'a'} relancée${ids.length > 1 ? 's' : ''} automatiquement quand il le sera.` }
      : { started: false, skipped, message: 'Soulseek n\'est pas connecté : réessaie quand il le sera.' };
  }
  launchBulk(ids, { label: onlyIds ? 'des échecs cochés' : 'de tous les échecs', attempts });
  return { started: true, count: ids.length, skipped };
}

/** Relance demandée pendant qu'une autre tournait : { ids, all } ou null. */
let pendingBulk = null;

/** Lance la relance en tâche de fond (plusieurs à la fois), puis celle mise en file s'il y en a une. */
function launchBulk(ids, { label, attempts = 0 }) {
  retryRunning = true;
  bulkRetry = { ids, finished: new Set() };
  if (getIo()) getIo().emit('failures_updated', { count: failures.count() });
  log(`${i18n.t('log.retry_x_x_x_x_at', label, ids.length, attempts ? `, ${i18n.t('server.for_x_attempt_x_each', attempts, attempts > 1 ? 's' : '')}` : '', retryConcurrency())}`);
  (async () => {
    let found = 0;
    try {
      const out = await runRetryPool(ids, (id) => {
        bulkRetry?.finished.add(id);
        if (getIo()) getIo().emit('failures_updated', { count: failures.count() });
      });
      found = out.found;
      if (out.stoppedOffline) log(i18n.t('log.soulseek_disconnected_retry_interrupted'));
    } catch (err) {
      log(`${i18n.t('log.failures_retry_x', err.message)}`);
    } finally {
      retryRunning = false;
      bulkRetry = null;
      log(`${i18n.t('log.retry_finished_x_source_s_found', found, ids.length)}`);
      if (getIo()) getIo().emit('failures_updated', { count: failures.count() });
      startPendingBulk();
    }
  })();
}

/** Lance la relance mise en file (appelé quand la relance automatique ou celle de la page se termine). */
async function startPendingBulk() {
  if (!pendingBulk || bulkRetry || retryRunning || retriesPaused()) return;
  const { ids: wanted, all } = pendingBulk;
  pendingBulk = null;
  const ids = wanted.filter((id) => failures.get(id)?.status === 'waiting');
  if (!ids.length) return;
  try {
    if (!isSoulseekOnline(await getSoulseekState())) { log(i18n.t('log.queued_retry_dropped_soulseek_isn_t')); return; }
  } catch (err) { return; }
  if (bulkRetry || retryRunning) { pendingBulk = { ids, all }; return; }
  launchBulk(ids, { label: all ? 'de tous les échecs (mise en file)' : 'des échecs cochés (mise en file)' });
}

/** « Tout relancer » : réessaie tous les échecs en attente. */
const retryAllFailures = () => retryFailures(null);

// =============================================================================
// GESTION D'UN ÉCHEC DE TÉLÉCHARGEMENT
// =============================================================================

/** Annule côté slskd (et retire du tracker) les transferts du peer fautif liés à ce téléchargement. */
async function cancelPeerTransfers(username, albumMetadata) {
  try {
    const wanted = username.toLowerCase();
    const toCancel = Array.from(activeDownloadsTracker.entries()).filter(([, t]) =>
      t.username?.toLowerCase() === wanted &&
      ((albumMetadata.albumId && t.albumId === albumMetadata.albumId) ||
       (albumMetadata.parentDir && t.parentDir === albumMetadata.parentDir) ||
       t.mode === 'track')
    );

    for (const [key, tracked] of toCancel) {
      activeDownloadsTracker.delete(key);
      if (!tracked.transferId) continue;
      try {
        await slskdApi.delete(`/api/v0/transfers/downloads/${encodeURIComponent(username)}/${encodeURIComponent(tracked.transferId)}`);
        log(`${i18n.t('log.slskd_old_transfer_x_from_x', tracked.transferId, username)}`);
      } catch (e) {
        log(`${i18n.t('log.slskd_note_can_t_cancel_transfer_2', tracked.transferId, e.message)}`);
      }
    }

    // Rien de précis à annuler : on annule tous les transferts de ce peer
    if (toCancel.length === 0) {
      try {
        await slskdApi.delete(`/api/v0/transfers/downloads/${encodeURIComponent(username)}`);
        log(`${i18n.t('log.slskd_global_cancellation_applied_for_user', username)}`);
      } catch (e) {
        // Déjà annulé ou inconnu de slskd : sans importance
      }
    }
  } catch (err) {
    log(`${i18n.t('log.error_while_cleaning_the_old_slskd', err.message)}`);
  }
}

/**
 * Appelé quand un transfert échoue : bannit le peer, nettoie, prévient
 * l'utilisateur (Telegram + navigateurs) et relance une recherche.
 *
 * @param {string} username peer fautif
 * @param {object} albumMetadata critères de recherche à conserver
 * @param {string} reason motif affiché dans les logs / Telegram
 */
async function handleAlbumDownloadFailure(username, albumMetadata = {}, reason) {
  const meta = albumMetadata.meta || {};
  const artist = meta.artist || albumMetadata.artist || '';
  const title = meta.title || albumMetadata.title || '';

  const exactQuery = buildSearchQuery(
    albumMetadata.searchQuery || albumMetadata.searchText || albumMetadata.query, artist, title
  ) || albumMetadata.parentDir || 'Titre inconnu';
  setSearchQuery(albumMetadata, exactQuery);

  log(`${i18n.t('log.handling_failure_for_x_at_x', exactQuery, username, reason)}`);

  blacklistPeer(username, reason);
  await cancelPeerTransfers(username, albumMetadata);

  // Dossier temporaire incomplet
  if (albumMetadata.parentDir) {
    const tempFolder = insideDownloads(config.DOWNLOADS_DIR, albumMetadata.parentDir); // null : hors du dossier de téléchargement, jamais supprimé
    try {
      if (tempFolder && await fs.pathExists(tempFolder)) {
        await fs.remove(tempFolder);
        log(`${i18n.t('log.incomplete_temporary_folder_cleaned_x', tempFolder)}`);
      }
    } catch (err) {
      log(`${i18n.t('log.error_while_cleaning_the_folder_x', tempFolder, err.message)}`);
    }
  }

  // Sources de secours gardées au moment du choix : on passe tout de suite à la suivante (pas de nouvelle recherche)
  if (await switchToNextSource(username, albumMetadata, reason)) return;

  const tried = albumMetadata.sourcesTried || 1;
  const triedText = tried > 1 ? ` (${tried} sources essayées)` : '';
  const telegramChatId = albumMetadata.telegramChatId || meta.telegramChatId;
  if (telegramChatId) {
    await sendTelegramMessage(
      telegramChatId,
      `❌ Échec du téléchargement pour *${exactQuery}*${triedText} (dernière source : ${username}). Motif : ${reason}\n📋 La demande est dans la liste des échecs : elle sera réessayée plus tard.`
    );
  }

  if (getIo()) {
    getIo().emit('download_failed_researching', {
      albumId: albumMetadata.albumId || albumMetadata.id,
      title: title || exactQuery,
      artist,
      meta: { ...meta, artist, title },
      query: exactQuery,
      mode: albumMetadata.mode || 'album',
      qualityMode: albumMetadata.qualityMode || 'greater',
      officialTracks: albumMetadata.officialTracks || [],
      background: isBackgroundDownload({ albumMetadata })
    });
    emitProgress();
  }

  // La demande retourne dans « Échecs » : elle y sera réessayée comme n'importe quel échec (recherche + replis, délai et nombre d'essais
  // réglés dans les Réglages) ou à la main. Plus de boucle de recherches : un échec de transfert compte comme un essai.
  const request = describeRequest({
    mode: albumMetadata.mode,
    // Qualité DEMANDÉE (pas celle du repli) : l'entrée « Échecs » la garde, le repli ne vaut que pour cet essai
    qualityMode: albumMetadata.requestedQuality || albumMetadata.qualityMode,
    rawAlbum: albumMetadata.rawAlbum,
    origin: albumMetadata.origin,
    profileId: albumMetadata.profileId,
    telegramChatId: telegramChatId,
    meta: { ...meta, artist: artist || meta.artist, title: title || meta.title, album: meta.album || albumMetadata.album || '' }
  }, exactQuery);
  request.byWords = Array.isArray(albumMetadata.matchWords) && albumMetadata.matchWords.length > 0;
  // Entrée déjà dans la liste : celle dont ce téléchargement est la relance (sa clé peut différer : relance en repli), sinon même demande
  const existing = (albumMetadata.failureKey && failures.findDownloading(albumMetadata.failureKey)) || failures.findByKey(failures.keyOf(request));
  const entry = failures.record(request, {
    message: `Transfert échoué chez ${username} (${reason})${tried > 1 ? ` — ${tried} sources essayées` : ''}.`,
    code: 'TRANSFER_FAILED', usedQuality: albumMetadata.qualityMode,
    retryOf: existing ? existing.id : null // déjà dans la liste (relance) : l'essai compte en plus
  });
  emitDownloadEvent('failed', albumMetadata.failureKey, { reason: `Transfert échoué chez ${username} (${reason})` });
  log(`${i18n.t('log.x_put_back_in_failures_attempt', exactQuery, entry.attempts, failures.list().find((f) => f.id === entry.id)?.maxAttempts ?? '∞')}`);
  // Toutes les sources de cette qualité ont échoué : repli de qualité tout de suite, si le profil en a un
  fallbackToNextQuality(entry, { profileId: albumMetadata.profileId, qualityMode: albumMetadata.qualityMode, what: albumMetadata.mode === 'album' ? 'l\'album' : 'le morceau' });
}

// =============================================================================

module.exports = { _pickDue: pickDue,
  lostDownloadWatch,
  retriesPaused,
  setRetriesPaused,
  fallbackToNextQuality,
  getRetryPauseState,
  autoDownloadWithFallback,
  retryFailure,
  retryAllFailures,
  retryFailures,
  releaseStuckFailures,
  getBulkRetryState,
  isBulkRetryRunning,
  startFailureRetries,
  handleAlbumDownloadFailure
};
