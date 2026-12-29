/**
 * Choix de la meilleure source parmi les réponses Soulseek : note des peers, file d'attente, qualité, correspondance
 * des noms de fichiers, et plan d'un album (quelles pistes chez quelle source).
 *
 * Partie du moteur de téléchargement (voir src/downloader.js pour la vue d'ensemble).
 */
const { judge, holdsWord } = require('./titleCheck');
const i18n = require('../i18n');
const path = require('path');
const fuzzball = require('fuzzball');
const config = require('../config');
const { log } = require('../logger');
const { normalizePath, fileMatchKey, cleanTrackTitle, isUnsafeRemotePath } = require('../helpers');
const libraryProfiles = require('../libraryProfiles'); // profil de bibliothèque (Plex + dossier) figé à la demande
const settings = require('../settingsStore');
const activity = require('../activity'); // « Recherches en cours » de la page Téléchargements
const { norm } = require('../trackNames');
const { AUDIO_EXTENSIONS, LOSSLESS_EXTENSIONS, MB, activeDownloadsTracker } = require('./core');
const { getFiles } = require('./search');
const rejected = require('../rejectedSources');

// SÉLECTION DU MEILLEUR MORCEAU / ALBUM
// =============================================================================

/**
 * Vérifie qu'un fichier correspond à la qualité demandée.
 *   greater : lossless (FLAC)   exact : MP3 320 kbps   lower : lossy < 320 kbps
 */
function checkQualityMatch(qualityMode, isLossless, rawBitrate, codec = '', formats = null) {
  const bitrate = rawBitrate > 2000 ? Math.round(rawBitrate / 1000) : rawBitrate; // certains peers donnent des bits/s
  // Sans perte : seulement les formats acceptés par le profil (Réglages › Bibliothèque › formats sans perte)
  if (qualityMode === 'greater') return isLossless && (!formats || formats.includes(String(codec).toLowerCase()));
  if (qualityMode === 'exact') return !isLossless && bitrate === 320;
  if (qualityMode === 'lower') return !isLossless && bitrate < 320;
  return true;
}

/**
 * Note d'un peer/fichier : plus c'est haut, mieux c'est. (Valeurs entre parenthèses = réglages par défaut, modifiables dans Réglages > Téléchargements.)
 *   + slot libre (+20000)
 *   + vitesse d'upload (+1000 par Mo/s, plafonnée à 10 Mo/s : au-delà, ça ne change plus rien)
 *   - file d'attente : dès qu'il y a une file, pénalité fixe (15000) puis (2000) par place.
 *     Un peer avec file d'attente va faire patienter (parfois très longtemps) : sa vitesse ne compte
 *     qu'une fois le téléchargement démarré. Il ne doit donc passer devant un peer sans file que si
 *     celui-ci est vraiment très inférieur (ex. : file de 14 = -43000, plus que tout ce que la vitesse peut rattraper).
 *   + FLAC (+5000) ou débit en kbps, et (pour les morceaux) un titre proche du titre voulu.
 * Nos propres demandes pas encore reçues chez ce peer (ownPending) comptent comme des places dans sa file, et il n'a plus de slot
 * libre pour nous : sans ça, un peer bien noté recevait TOUTES les demandes d'une série (relances, import par lot) et les mettait
 * en file d'attente les unes derrière les autres, au lieu de les répartir entre les sources.
 */
function scorePeer(source, extra = {}) {
  const score = baseScore(source, extra);
  // Plugins (filtre « source:score ») : ajuster la note d'une source
  const plugins = require('../plugins');
  if (!plugins.hasFilter('source:score')) return score;
  return plugins.applyFilterSync('source:score', score, {
    username: source.username || '', isLossless: Boolean(source.isLossless), bitrate: extra.bitrate || source.bitrate || 0,
    queueLength: Number(source.queueLength) || 0, hasFreeSlot: Boolean(source.hasFreeSlot), uploadSpeed: source.uploadSpeed || 0,
    kind: Array.isArray(source.files) ? 'album' : 'track', folder: source.parentDir || source.folderName || ''
  });
}

function baseScore({ hasFreeSlot, uploadSpeed, queueLength, isLossless, ownPending = 0 }, { bitrate = 0, lenDiff = 0 } = {}) {
  let score = 50000;
  queueLength = (Number(queueLength) || 0) + ownPending;
  if (hasFreeSlot && !ownPending) score += 20000;
  const { queueBasePenalty, queuePerPlacePenalty, speedCapMBs } = settings.getPeerSettings(); // réglables dans la page Réglages
  score += Math.round(Math.min(uploadSpeed / MB, speedCapMBs) * 1000);
  if (queueLength > 0) score -= queueBasePenalty + queueLength * queuePerPlacePenalty;
  if (isLossless) score += 5000;
  else if (bitrate) score += bitrate;
  return score - lenDiff * 10;
}

/** Nombre de nos téléchargements pas encore terminés chez ce peer (en file d'attente chez lui ou en cours). */
function pendingAt(username) {
  const user = String(username || '').toLowerCase();
  if (!user) return 0;
  let n = 0;
  for (const t of activeDownloadsTracker.values()) {
    if (!t.virtual && t.status === 'downloading' && String(t.username || '').toLowerCase() === user) n++;
  }
  return n;
}

/**
 * Parcourt les réponses des peers et ne renvoie que les fichiers audio
 * (en ignorant les peers dont la file d'attente est trop longue).
 */
function* iterateAudioFiles(responses, maxQueue = config.MAX_PEER_QUEUE) {
  const plugins = require('../plugins');
  const filtered = plugins.hasFilter('source:accept'); // plugins : écarter des fichiers ou des sources (filtre « source:accept »)
  for (const resp of responses) {
    const queueLength = resp.queueLength || 0;
    if (queueLength > maxQueue) continue;

    const peer = {
      username: resp.username,
      queueLength,
      hasFreeSlot: resp.hasFreeUploadSlot || false,
      uploadSpeed: resp.uploadSpeed || 0,
      ownPending: pendingAt(resp.username) // nos demandes encore en cours chez lui (voir scorePeer)
    };

    for (const file of getFiles(resp)) {
      const rawPath = file.filename || file.name || file.path || '';
      if (!rawPath || isUnsafeRemotePath(rawPath)) continue;

      const normalizedPath = normalizePath(rawPath);
      const ext = path.extname(normalizedPath).toLowerCase();
      if (!AUDIO_EXTENSIONS.has(ext)) continue;
      // Fichier signalé « Ce n'est pas le bon morceau » : jamais repris (voir rejectedSources.js)
      if (rejected.isRejected(resp.username, rawPath, file.size || file.length || 0)) continue;

      // En kbps ; certains peers donnent des bits/s (320000) : sans conversion, leur note dépassait toutes les autres et un AAC passait pour de l'ALAC
      const rawBitrate = file.bitRate || file.bitrate || file.bit_rate || file.BitRate || 0;
      const bitrate = rawBitrate >= 10000 ? Math.round(rawBitrate / 1000) : rawBitrate;
      // ALAC (sans perte) est dans un .m4a comme l'AAC (avec perte) : on le reconnaît à la profondeur de bits indiquée (16/24 bits)
      // ou à un débit très élevé ; un AAC n'a ni l'un ni l'autre (320 kbps au plus).
      const bitDepth = file.bitDepth || file.bitdepth || file.BitDepth || 0;
      const isAlac = ext === '.m4a' && (bitDepth > 0 || bitrate >= 500);
      if (filtered && !plugins.applyFilterSync('source:accept', true, {
        username: peer.username, path: normalizedPath, extension: ext.slice(1), isLossless: LOSSLESS_EXTENSIONS.has(ext) || isAlac,
        bitrate, size: file.size || file.length || 0, queueLength, hasFreeSlot: peer.hasFreeSlot, uploadSpeed: peer.uploadSpeed
      })) continue;
      yield {
        peer,
        rawPath,
        normalizedPath,
        isLossless: LOSSLESS_EXTENSIONS.has(ext) || isAlac,
        codec: isAlac ? 'ALAC' : (ext === '.aif' ? 'AIFF' : ext.slice(1).toUpperCase()),
        bitrate,
        size: file.size || file.length || 0
      };
    }
  }
}

const formatSpeed = (bytesPerSec) => `${(bytesPerSec / MB).toFixed(2)} MB/s`;
const formatQuality = ({ isLossless, bitrate, codec }) => (isLossless ? (codec || 'FLAC') : `${bitrate || '?'} kbps`);
/** Qualité du fichier obtenu, pour le résumé par mail (certains peers donnent le débit en bits/s). */
const obtainedQuality = (best) => formatQuality({ ...best, bitrate: best.bitrate > 2000 ? Math.round(best.bitrate / 1000) : best.bitrate });
/** Pastilles d'une source pour « Recherches en cours » (page Téléchargements) : format, file d'attente, vitesse. */
function sourceFacts(c) {
  const facts = [obtainedQuality(c)];
  if (c.queueLength != null) { // inconnu pour certaines sources d'album
    const queue = Number(c.queueLength) || 0;
    facts.push(queue > 0 ? `${queue} en attente chez elle` : (c.hasFreeSlot ? 'place libre' : 'pas d\'attente'));
  }
  if (c.uploadSpeed > 0) {
    const mb = c.uploadSpeed / MB;
    facts.push(mb >= 1 ? `${mb.toLocaleString('fr-FR', { maximumFractionDigits: 1 })} Mo/s` : `${Math.max(1, Math.round(c.uploadSpeed / 1024))} Ko/s`);
  }
  return facts;
}
const QUALITY_LABELS = { greater: 'Lossless', exact: 'MP3 320', lower: 'MP3 < 320' };

/** Affiche le tableau des meilleurs candidats dans la console / les logs. */
function reportCandidates(noun, total, rows) {
  log(`${i18n.t('log.x_x_candidate_s_found_showing', total, noun, rows.length)}`);
  console.log('\n'); // ligne vide : décale le tableau sous l'horodatage
  console.table(rows);
}

/** Vrai si le nom de fichier ressemble assez au titre voulu (déjà normalisés). */
const titlesMatch = (target, fileTitle) =>
  fuzzball.token_set_ratio(target, fileTitle) >= 65 || fileTitle.includes(target) || target.includes(fileTitle);

const WORD_STOP = new Set(['and', 'the', 'feat', 'ft', 'with', 'et', 'de']);

/** Mots à retrouver dans le nom d'un fichier : ceux d'un texte de recherche (sans « & », « feat. »…). */
const wordsOf = (text) => norm(text).split(' ').filter((w) => w && !WORD_STOP.has(w) && (w.length >= 2 || /\d/.test(w) || /[^\x00-\x7f]/.test(w))); // un seul caractère suffit pour les écritures non latines (爱…)

/** Tous les mots sont dans le nom du fichier ou de son dossier, quel que soit l'ordre (« Titre - Artiste » comme « Artiste - Titre »). */
function hasAllWords(words, filePath) {
  const parts = String(filePath || '').split('/').slice(-3).join(' '); // fichier + 2 dossiers (« Artiste/Album/01 Titre »)
  const haystack = norm(parts.replace(/\.[a-z0-9]{2,4}$/i, ''));
  const list = haystack.split(' ');
  return words.length > 0 && words.every((word) => holdsWord(list, word, words)); // « hank » n'est pas dans « thanks »
}

/**
 * MODE MORCEAU : choisit le meilleur fichier unique.
 * @returns {{best: object}|{code: 'NO_TRACK'}}
 */
function selectBestTrack(responses, options) {
  return withQueueFallback('morceau', (maxQueue) => selectBestTrackPass(responses, { ...options, maxQueue }), options.queueKind);
}

/**
 * Files d'attente acceptées (Réglages › Peers › « File d'attente des sources »).
 *   auto (défaut) : deux passes, d'abord les sources dont la file est raisonnable (MAX_PEER_QUEUE), puis, SEULEMENT si rien n'a été
 *                   trouvé, celles dont la file est plus longue (FALLBACK_PEER_QUEUE) : mieux vaut un téléchargement lent qu'aucun.
 *   all           : pareil, mais la seconde passe accepte n'importe quelle file.
 *   limit         : une seule passe, jamais de source dont la file dépasse le maximum réglé.
 * Deux réglages (`kind`) : 'direct' = premier essai d'une demande faite à la main ; 'retry' = relances des échecs et import par lot
 * (voir queueKindOf).
 */
function queueLimits(kind = 'direct') {
  const q = settings.getQueueLimitSettings(kind);
  if (q.mode === 'limit') return { strict: q.max, relaxed: null, hardLimit: q.max };
  if (q.mode === 'all') return { strict: config.MAX_PEER_QUEUE, relaxed: Infinity, hardLimit: Infinity };
  return { strict: config.MAX_PEER_QUEUE, relaxed: config.FALLBACK_PEER_QUEUE, hardLimit: config.FALLBACK_PEER_QUEUE };
}

/** Réglage de file d'attente d'une demande : relance d'un échec ou import par lot -> 'retry', sinon 'direct'. */
const queueKindOf = (payload = {}) => (payload.queueKind === 'retry' || payload.retryOf ? 'retry' : 'direct');

function withQueueFallback(label, run, kind = 'direct') {
  const limits = queueLimits(kind);
  const strict = run(limits.strict);
  if (strict.best) return strict;
  if (limits.relaxed === null) return strict; // limite réglée : pas de source plus chargée
  const relaxed = run(limits.relaxed);
  if (relaxed.best) {
    const upTo = limits.relaxed === Infinity ? 'sans limite' : `jusqu'à ${limits.relaxed}`;
    log(`${i18n.t('log.no_source_with_fewer_than_x', config.MAX_PEER_QUEUE, label, upTo, Number.isFinite(relaxed.best.queueLength) ? `, file de ${relaxed.best.queueLength}` : '')}`);
    activity.step({ tone: 'warn', text: 'Toutes les sources ont une longue file d\'attente', detail: `Aucune n'a moins de ${config.MAX_PEER_QUEUE} fichiers en attente : choix parmi les plus chargées (${upTo}), le début peut être long.` });
    return relaxed;
  }
  return strict;
}

/**
 * Version demandée dans un titre : « Machine Life (Roman Flügel Remix) » -> ['roman', 'flugel'].
 * Sert à refuser la version de base (ou un autre remix) quand un remix précis est demandé.
 * Sans nom propre (« Radio Edit », « Live », « Original Mix »), rien n'est exigé : les noms de fichiers varient trop.
 */
const VERSION_GENERIC = new Set(['remix', 'mix', 'edit', 'dub', 'vip', 'bootleg', 'rework', 'refix', 'flip', 'version', 'remaster', 'remastered', 'extended', 'club', 'radio', 'original', 'live', 'acoustic', 'instrumental', 'cover', 'session']);
function versionWordsOf(title) {
  const text = String(title || '');
  const groups = [...text.matchAll(/[(\[]([^()\[\]]+)[)\]]/g)].map((m) => m[1]);
  const dash = text.split(/\s+[-\u2013\u2014]\s+/).slice(1);
  const versionGroups = [...groups, ...dash].filter((g) => VERSION_WORDS.test(g) && !/^\s*original\s*(mix|version)\s*$/i.test(g));
  if (versionGroups.length === 0) return [];
  return versionGroups.flatMap((g) => wordsOf(g)).filter((w) => !VERSION_GENERIC.has(w));
}

/**
 * Version que le titre officiel n'a pas (ex. « Vida (Extended Mix By Fuvi Clan) » pour « VIDA ») : pour une piste d'album, on veut
 * la version de l'album, jamais un remix, un extended, un live ou un edit. « Original Mix », « Remastered », « Album Version » passent.
 * @param {string} officialTitle titre de la piste dans la liste officielle
 * @param {string} fileName nom du fichier chez la source
 */
function hasExtraVersion(officialTitle, fileName) {
  const tokens = (t) => String(t || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/\.[a-z0-9]{2,4}$/, '').replace(/[_]+/g, ' ').replace(/\boriginal\s+(mix|version)\b/g, ' ').split(/[^a-z0-9]+/).filter(Boolean);
  const official = new Set(tokens(officialTitle));
  return tokens(String(fileName || '').split(/[\\/]/).pop()).some((w) => OTHER_VERSION_WORDS.has(w) && !official.has(w));
}
/**
 * Le nom du fichier porte-t-il bien CE titre, et pas un autre titre qui le contient ? Pour une piste d'album prise hors de son
 * dossier (album réuni, piste reprise ailleurs). Ex. pour « FOLIE » : « 03-guizmo_da_uzi-folie-f07bff31 » et
 * « Guizmo, Da Uzi - Folie » oui ; « 27-guizmo-fou_divresse_ivre_de_folie » non (autre morceau).
 * Le nom est découpé sur les tirets (« artiste - titre », « 03-artiste-titre-code ») ; le morceau du nom qui contient tous les mots
 * du titre ne doit avoir qu'un mot en plus au maximum (parenthèses, « feat. », numéros et codes de fichier ignorés).
 * Aucun morceau ne contient le titre (ex. titre lui-même avec des tirets, « Fu-Gee-La ») : on ne refuse pas.
 */
function titleFitsTrack(officialTitle, fileName) {
  const clean = (t) => String(t || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/[(\[][^()\[\]]*[)\]]/g, ' ').replace(/\b(feat|ft|featuring)\b.*$/, ' ').replace(/['’`]/g, '');
  const words = (t) => clean(t).split(/[^a-z0-9]+/).filter((w) => w && !/^\d+$/.test(w) && !(/^[0-9a-f]{8}$/.test(w) && /\d/.test(w)));
  const wanted = words(officialTitle);
  if (!wanted.length) return true;
  const base = String(fileName || '').split(/[\\/]/).pop().replace(/\.[a-z0-9]{2,4}$/i, '').replace(/_/g, ' ');
  const segments = base.split(/\s*[-\u2013\u2014]\s*/).map(words).filter((w) => w.length);
  const holding = segments.filter((seg) => wanted.every((w) => seg.includes(w)));
  if (!holding.length) return true;
  return holding.some((seg) => seg.filter((w) => !wanted.includes(w)).length <= 1);
}

/** Mots d'une autre version que celle de l'album (« remaster », « album version » : même enregistrement, acceptés). */
const OTHER_VERSION_WORDS = new Set(['remix', 'mix', 'edit', 'dub', 'vip', 'bootleg', 'rework', 'refix', 'flip', 'extended', 'club', 'radio', 'live', 'acoustic', 'instrumental', 'cover', 'session', 'karaoke', 'acapella', 'sped', 'slowed']);

/** Le fichier correspond-il au morceau voulu (nom, artiste imposé) ? Sans tenir compte de la qualité ni de la file d'attente. */
function trackNameMatches(f, { cleanTargetTitle, matchWords, requireWords, versionWords, wanted }) {
  if (wanted && judge({ ...wanted, words: matchWords }, f.normalizedPath) === 'no') return false;
  const cleanFileTitle = fileMatchKey(path.parse(path.basename(f.normalizedPath)).name);
  if (requireWords?.length && !hasAllWords(requireWords, f.normalizedPath)) return false;
  if (versionWords?.length && !hasAllWords(versionWords, f.normalizedPath)) return false;
  if (matchWords) return hasAllWords(matchWords, f.normalizedPath);
  return !(cleanTargetTitle && !titlesMatch(cleanTargetTitle, cleanFileTitle));
}

/**
 * Pourquoi aucun morceau n'a été retenu, quand des fichiers au bon nom existent : mauvaise qualité, ou files d'attente trop longues.
 * @returns {string|null} un message précis, ou null s'il n'y a aucun fichier au bon nom
 */
function explainNoTrack(responses, { cleanTargetTitle, qualityMode, matchWords = null, requireWords = null, versionWords = null, wanted = null, formats = null, queueKind = 'direct' }) {
  const found = new Set();
  let named = 0;
  let rightQuality = 0;
  for (const f of iterateAudioFiles(responses, Infinity)) {
    if (!trackNameMatches(f, { cleanTargetTitle, matchWords, requireWords, versionWords, wanted })) continue;
    named++;
    const bitrate = f.bitrate > 2000 ? Math.round(f.bitrate / 1000) : f.bitrate;
    found.add(f.isLossless ? f.codec : bitrate === 320 ? 'MP3 320k' : 'MP3 < 320k');
    if (checkQualityMatch(qualityMode, f.isLossless, f.bitrate, f.codec, formats)) rightQuality++;
  }
  if (named === 0) return null;
  if (rightQuality > 0) {
    const { hardLimit, relaxed } = queueLimits(queueKind);
    return `Le morceau existe dans la qualité demandée mais seulement chez des sources dont la file d'attente dépasse ${hardLimit}${relaxed === null ? ` (limite réglée dans Réglages › Téléchargements › File d'attente des sources, « ${queueKind === 'retry' ? 'Relances et import par lot' : 'Recherche'} »)` : ''}.`;
  }
  const lossless = formats ? formats.map((f) => f.toUpperCase()).join(' / ') : 'FLAC';
  const asked = { greater: lossless, exact: '320k', lower: '< 320k' }[qualityMode] || qualityMode;
  const note = qualityMode === 'greater' && formats && [...found].some((c) => /^(FLAC|ALAC|WAV|AIFF)$/.test(c))
    ? ' (formats sans perte acceptés : Réglages › Bibliothèque)' : '';
  return `Le morceau existe mais pas en ${asked}${note} : disponible en ${[...found].join(', ')}. Essaie l'autre bouton de qualité.`;
}

/**
 * Qualités réellement disponibles pour un morceau : parmi les fichiers au bon nom (quelle que soit la file d'attente), lesquels
 * sont en Lossless accepté par le profil (greater), en MP3 320 (exact), ou en dessous (lower). Un débit inconnu compte comme
 * « lower » : c'est ainsi que le traite le choix du fichier (checkQualityMatch), jamais comme du 320 ni du Lossless. Un fichier
 * sans perte dans un format refusé par le profil n'est pas compté (il ne serait jamais téléchargé).
 * Sert aux filtres de la page Échecs (« qualité supérieure / inférieure disponible »).
 * @returns {string[]} sous-ensemble ordonné de ['greater', 'exact', 'lower']
 */
function availableQualities(responses, { cleanTargetTitle, matchWords = null, requireWords = null, versionWords = null, wanted = null, formats = null }) {
  const found = new Set();
  for (const f of iterateAudioFiles(responses, Infinity)) {
    if (!trackNameMatches(f, { cleanTargetTitle, matchWords, requireWords, versionWords, wanted })) continue;
    const bitrate = f.bitrate > 2000 ? Math.round(f.bitrate / 1000) : f.bitrate;
    if (f.isLossless) { if (!formats || formats.includes(String(f.codec).toLowerCase())) found.add('greater'); } else found.add(bitrate === 320 ? 'exact' : 'lower');
  }
  return ['greater', 'exact', 'lower'].filter((q) => found.has(q));
}

/** Qualités à essayer pour une demande : la qualité demandée, puis le repli réglé dans son profil (voir libraryProfiles.qualityChainFor). */
const qualityChainOf = (payload, requested) => libraryProfiles.qualityChainFor(payload.profileId, requested, { retry: Boolean(payload.retryOf) });

/** Note un repli de qualité dans les logs et dans « Recherches en cours ». */
function noteQualityFallback(requested, used, what) {
  log(`${i18n.t('log.nothing_in_x_x_taken_in', QUALITY_LABELS[requested] || requested, what, QUALITY_LABELS[used] || used)}`);
  activity.step({ tone: 'info', text: `Repli de qualité : ${QUALITY_LABELS[used] || used}`, detail: `Rien en ${QUALITY_LABELS[requested] || requested} ; repli réglé dans le profil de bibliothèque.` });
}

const DOUBT_PENALTY = 100000; // plus que tout ce qui sépare deux sources
function selectBestTrackPass(responses, { cleanTargetTitle, qualityMode, matchWords = null, requireWords = null, versionWords = null, wanted = null, maxQueue, formats = null }) {
  const candidates = [];

  for (const f of iterateAudioFiles(responses, maxQueue)) {
    const cleanFilename = path.basename(f.normalizedPath);
    const cleanFileTitle = fileMatchKey(path.parse(cleanFilename).name);

    // Artiste imposé (recherche de repli sans l'artiste) : son nom doit être dans le chemin, sinon c'est un autre morceau du même titre
    if (requireWords?.length && !hasAllWords(requireWords, f.normalizedPath)) continue;
    // Remix précis demandé (« Roman Flügel Remix ») : la version de base ou un autre remix n'est pas le bon fichier
    if (versionWords?.length && !hasAllWords(versionWords, f.normalizedPath)) continue;

    if (matchWords) {
      if (!hasAllWords(matchWords, f.normalizedPath)) continue;
    } else if (cleanTargetTitle && !titlesMatch(cleanTargetTitle, cleanFileTitle)) continue;
    if (!checkQualityMatch(qualityMode, f.isLossless, f.bitrate, f.codec, formats)) continue;

    // Bon mot au mauvais endroit (nom d'album, d'artiste…) : voir titleCheck.js. Dans le doute : après tous les autres
    const verdict = wanted ? judge({ ...wanted, words: matchWords }, f.normalizedPath) : 'ok';
    if (verdict === 'no') continue;

    const lenDiff = Math.abs(cleanFileTitle.length - cleanTargetTitle.length);

    candidates.push({
      ...f.peer,
      rawFilename: f.rawPath,
      cleanFilename,
      parentDir: path.basename(path.dirname(f.normalizedPath)) || 'SingleTracks',
      size: f.size,
      bitrate: f.bitrate,
      isLossless: f.isLossless,
      codec: f.codec,
      score: scorePeer({ ...f.peer, isLossless: f.isLossless }, { bitrate: f.bitrate, lenDiff }) - (verdict === 'doubt' ? DOUBT_PENALTY : 0)
    });
  }

  if (candidates.length === 0) return { code: 'NO_TRACK' };

  candidates.sort((a, b) => b.score - a.score);

  reportCandidates(i18n.t('log.noun_tracks'), candidates.length, candidates.slice(0, 10).map((c) => ({
    ' ': '          ', // colonne vide : aligne le tableau sous l'heure
    User: c.username,
    FreeSlot: c.hasFreeSlot,
    Queue: c.queueLength,
    Speed: formatSpeed(c.uploadSpeed),
    Format: formatQuality(c),
    Score: c.score,
    File: c.cleanFilename
  })));

  return { best: candidates[0], alternatives: nextSources(candidates) };
}

const MAX_ALTERNATIVES = 5; // sources de secours gardées au moment du choix (une par personne)

/**
 * Sources de secours : les suivantes du classement, une seule par personne (si la première échoue chez quelqu'un, une autre de
 * ses copies a peu de chances de mieux marcher), sans celle déjà choisie.
 */
function nextSources(ranked, max = MAX_ALTERNATIVES) {
  const seen = new Set([String(ranked[0]?.username || '').toLowerCase()]);
  const out = [];
  for (const c of ranked.slice(1)) {
    const user = String(c.username || '').toLowerCase();
    if (!user || seen.has(user)) continue;
    seen.add(user);
    out.push(c);
    if (out.length >= max) break;
  }
  return out;
}

/** Titre nettoyé pour la comparaison piste officielle <-> fichier : sans accents, « - » et « _ » traités comme des espaces des deux côtés. */
const cleanForCompare = (text) => cleanTrackTitle(String(text || '').replace(/[-_]+/g, ' ')).replace(/\s+/g, ' ').trim();

/**
 * Associe chaque piste officielle d'un album à UN fichier distant, en comparant
 * numéro de piste et titre (algorithme glouton : les meilleures paires d'abord).
 * @returns {Array|null} les fichiers dans l'ordre des pistes, ou null si l'album n'est pas complet
 */
function matchAlbumFiles(officialTracks, remoteFiles) {
  if (!officialTracks || !officialTracks.length) return null;
  if (remoteFiles.length < officialTracks.length) return null;

  // 1. Noter toutes les paires (piste officielle, fichier distant) plausibles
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

      if (score >= 0.4) pairs.push({ trackIndex, fileIndex, remote, score });
    });
  });

  // 2. Attribuer les meilleures paires en premier, sans réutiliser ni piste ni fichier
  pairs.sort((a, b) => b.score - a.score);

  const fileForTrack = new Map();
  const usedFiles = new Set();

  for (const pair of pairs) {
    if (fileForTrack.has(pair.trackIndex) || usedFiles.has(pair.fileIndex)) continue;
    fileForTrack.set(pair.trackIndex, pair.remote);
    usedFiles.add(pair.fileIndex);
    if (fileForTrack.size === officialTracks.length) break;
  }

  // 3. Toutes les pistes doivent avoir leur fichier
  if (fileForTrack.size !== officialTracks.length) return null;
  return officialTracks.map((_, i) => fileForTrack.get(i));
}

/** Regroupe les fichiers audio de la bonne qualité par (peer, dossier distant). */
function groupAlbumFolders(responses, qualityMode, maxQueue, formats = null) {
  const groups = new Map();

  for (const f of iterateAudioFiles(responses, maxQueue)) {
    if (!checkQualityMatch(qualityMode, f.isLossless, f.bitrate, f.codec, formats)) continue;

    const parentDir = path.dirname(f.normalizedPath);
    const groupKey = `${f.peer.username}::${parentDir}`;

    if (!groups.has(groupKey)) {
      groups.set(groupKey, { ...f.peer, parentDir, files: [], isLossless: f.isLossless, codec: f.codec, bitrate: f.bitrate });
    }
    groups.get(groupKey).files.push({
      filename: f.rawPath,
      cleanName: path.basename(f.normalizedPath),
      size: f.size
    });
  }
  return groups;
}

/**
 * ALBUM SANS LISTE OFFICIELLE (texte libre saisi par l'utilisateur) : on ne peut pas vérifier que le dossier est complet.
 * Un dossier est retenu s'il contient au moins 2 morceaux et si les mots du texte se retrouvent dans son nom ou celui de son
 * dossier parent (tous les mots jusqu'à 3 mots, sinon 75 %). Parmi eux : d'abord ceux dont le nombre de morceaux est le plus
 * courant chez les autres sources (probablement l'album complet), puis le meilleur taux de mots, puis le meilleur peer.
 */
function selectBestAlbumByWords(responses, options) {
  return withQueueFallback('album', (maxQueue) => selectBestAlbumByWordsPass(responses, { ...options, maxQueue }), options.queueKind);
}

function selectBestAlbumByWordsPass(responses, { qualityMode, words, maxQueue, formats = null }) {
  const groups = groupAlbumFolders(responses, qualityMode, maxQueue, formats);
  if (groups.size === 0) return { code: 'NO_ALBUM_FOLDER' };
  if (!words?.length) return { code: 'NO_ALBUM_MATCH' };

  const needed = words.length <= 3 ? words.length : Math.ceil(words.length * 0.75);
  const valid = [];
  for (const candidate of groups.values()) {
    if (candidate.files.length < 2) continue;
    const hay = norm(`${path.basename(path.dirname(candidate.parentDir))} ${path.basename(candidate.parentDir)}`);
    const found = words.filter((w) => hay.includes(w)).length;
    if (found >= needed) valid.push({ candidate, ratio: found / words.length });
  }
  if (valid.length === 0) return { code: 'NO_ALBUM_MATCH' };

  // Nombre de morceaux le plus répandu parmi les candidats (à égalité : le plus grand)
  const counts = new Map();
  valid.forEach(({ candidate }) => counts.set(candidate.files.length, (counts.get(candidate.files.length) || 0) + 1));
  const usual = [...counts.entries()].sort((a, b) => b[1] - a[1] || b[0] - a[0])[0][0];

  valid.forEach((v) => { v.score = scorePeer(v.candidate); v.usual = v.candidate.files.length === usual ? 1 : 0; });
  valid.sort((a, b) => b.usual - a.usual || b.ratio - a.ratio || b.score - a.score);

  reportCandidates(i18n.t('log.noun_albums_no_list'), valid.length, valid.slice(0, 5).map(({ candidate: c, ratio, score }) => ({
    ' ': '          ',
    User: c.username,
    Folder: path.basename(c.parentDir),
    FreeSlot: c.hasFreeSlot,
    Queue: c.queueLength,
    Speed: formatSpeed(c.uploadSpeed),
    Format: formatQuality(c),
    Tracks: c.files.length,
    Words: `${Math.round(ratio * 100)}%`,
    Score: score
  })));

  const asBest = ({ candidate, score }) => {
    const folderName = path.basename(candidate.parentDir);
    const matchedFiles = candidate.files.slice().sort((a, b) => a.cleanName.localeCompare(b.cleanName, undefined, { numeric: true }));
    return { username: candidate.username, folderName, albumId: `${candidate.username}_${folderName}`, matchedFiles, score, isLossless: candidate.isLossless, codec: candidate.codec, bitrate: candidate.bitrate };
  };
  const ranked = valid.map(asBest);
  return { best: ranked[0], alternatives: nextSources(ranked) };
}

/**
 * MODE ALBUM : regroupe les fichiers par (peer, dossier) et garde le meilleur
 * dossier dont les fichiers correspondent à TOUTES les pistes officielles.
 * @param {(candidate: object) => void} [options.onMismatch] appelé pour chaque dossier rejeté
 * @returns {{best: object}|{code: 'NO_ALBUM_FOLDER'|'NO_ALBUM_MATCH'}}
 */
function selectBestAlbum(responses, options) {
  return withQueueFallback('album', (maxQueue) => selectBestAlbumPass(responses, { ...options, maxQueue }), options.queueKind);
}

function selectBestAlbumPass(responses, { qualityMode, officialTracks, onMismatch, maxQueue, formats = null }) {
  const groups = groupAlbumFolders(responses, qualityMode, maxQueue, formats);

  if (groups.size === 0) return { code: 'NO_ALBUM_FOLDER' };

  const valid = [];
  for (const candidate of groups.values()) {
    const matchedFiles = matchAlbumFiles(officialTracks, candidate.files);
    if (matchedFiles && matchedFiles.length > 0) {
      valid.push({ candidate, matchedFiles, score: scorePeer(candidate) });
    } else if (onMismatch) {
      onMismatch(candidate);
    }
  }

  if (valid.length === 0) return { code: 'NO_ALBUM_MATCH' };

  valid.sort((a, b) => b.score - a.score);

  reportCandidates(i18n.t('log.noun_albums'), valid.length, valid.slice(0, 5).map(({ candidate: c, matchedFiles, score }) => ({
    ' ': '          ',
    User: c.username,
    Folder: path.basename(c.parentDir),
    FreeSlot: c.hasFreeSlot,
    Queue: c.queueLength,
    Speed: formatSpeed(c.uploadSpeed),
    Format: formatQuality(c),
    Tracks: matchedFiles.length,
    Score: score
  })));

  const ranked = valid.map(({ candidate, matchedFiles, score }) => {
    const folderName = path.basename(candidate.parentDir);
    return { username: candidate.username, folderName, albumId: `${candidate.username}_${folderName}`, matchedFiles, score, isLossless: candidate.isLossless, codec: candidate.codec, bitrate: candidate.bitrate };
  });
  return { best: ranked[0], alternatives: nextSources(ranked) };
}

// =============================================================================
const VERSION_WORDS = /\b(remix|mix|edit|dub|vip|live|acoustic|instrumental|version|cover|bootleg|rework)\b/i;

module.exports = {
  versionWordsOf,
  hasExtraVersion,
  titleFitsTrack,
  QUALITY_LABELS,
  VERSION_WORDS,
  availableQualities,
  cleanForCompare,
  explainNoTrack,
  formatQuality,
  formatSpeed,
  groupAlbumFolders,
  noteQualityFallback,
  obtainedQuality,
  qualityChainOf,
  queueKindOf,
  reportCandidates,
  scorePeer,
  selectBestAlbum,
  selectBestAlbumByWords,
  selectBestTrack,
  sourceFacts,
  withQueueFallback,
  wordsOf
};
