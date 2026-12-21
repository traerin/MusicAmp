/**
 * Recherches sans résultat (« Échecs » de la page Téléchargements).
 *
 * Quand aucune source n'est trouvée sur Soulseek pour un morceau / un album demandé, on le garde ici pour le réessayer plus tard
 * (réglages : délai entre deux essais, nombre d'essais, relance activée ou non — voir settingsStore.getRetrySettings).
 * L'utilisateur peut retirer une entrée, modifier le texte de recherche des prochains essais, ou relancer tout de suite.
 *
 * Fichier : data/failed-searches.json (dossier du projet, conservé entre deux redémarrages).
 * Le prochain essai n'est pas enregistré : il est CALCULÉ (dernier essai + délai des réglages), donc un changement de réglage
 * s'applique tout de suite à toutes les entrées.
 */
const i18n = require('./i18n');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { log } = require('./logger');
const { transition, afterRestart } = require('./stateMachines'); // états : voir src/stateMachines.js
const settings = require('./settingsStore');
const { norm } = require('./trackNames');

const FAILURES_FILE = process.env.FAILURES_FILE || path.join(__dirname, '..', 'data', 'failed-searches.json');
// Demandes qui étaient en échec et ont fini par être téléchargées (alimente le résumé par mail ; 90 jours, 300 au plus)
const RESOLVED_FILE = process.env.FAILURES_RESOLVED_FILE || path.join(__dirname, '..', 'data', 'failed-resolved.json');
const RESOLVED_KEEP_MS = 90 * 24 * 3600 * 1000;
const RESOLVED_MAX = 300;
const MAX_ENTRIES = 500;
const MAX_QUERY_LENGTH = 200;

let entries = load();
const listeners = [];

function load() {
  try {
    const parsed = JSON.parse(fs.readFileSync(FAILURES_FILE, 'utf8'));
    // un essai « en cours » au moment d'un arrêt de l'appli ne peut plus l'être : on le remet en attente
    return Array.isArray(parsed)
      ? parsed.filter((e) => e && typeof e.id === 'string').map((e) => {
        if (afterRestart('failure', e.status) === e.status) return e;
        const { downloadKey, downloadingSince, ...rest } = e; // (plus de téléchargement en cours après un redémarrage)
        return { ...rest, status: afterRestart('failure', e.status) };
      })
      : [];
  } catch (err) {
    if (err.code !== 'ENOENT') log(`${i18n.t('log.failures_list_ignored_x_can_t', FAILURES_FILE, err.message)}`);
    return [];
  }
}

function persist() {
  try {
    fs.mkdirSync(path.dirname(FAILURES_FILE), { recursive: true });
    const tmp = `${FAILURES_FILE}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(entries, null, 2));
    fs.renameSync(tmp, FAILURES_FILE); // écriture atomique
  } catch (err) {
    log(`${i18n.t('log.failures_list_can_t_save_x', err.message)}`);
  }
  listeners.forEach((fn) => { try { fn(); } catch (e) { /* un écouteur fautif ne doit pas bloquer */ } });
}

let resolvedLog = loadResolved();

function loadResolved() {
  try {
    const parsed = JSON.parse(fs.readFileSync(RESOLVED_FILE, 'utf8'));
    return Array.isArray(parsed) ? parsed.filter((e) => e && Number.isFinite(e.resolvedAt)) : [];
  } catch (err) {
    return [];
  }
}

function persistResolved() {
  try {
    const limit = Date.now() - RESOLVED_KEEP_MS;
    resolvedLog = resolvedLog.filter((e) => e.resolvedAt >= limit).slice(-RESOLVED_MAX);
    fs.mkdirSync(path.dirname(RESOLVED_FILE), { recursive: true });
    const tmp = `${RESOLVED_FILE}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(resolvedLog, null, 2));
    fs.renameSync(tmp, RESOLVED_FILE);
  } catch (err) {
    log(`${i18n.t('log.resolved_failures_history_can_t_save', err.message)}`);
  }
}

/** Demandes d'abord en échec puis téléchargées depuis `since` (ms), la plus récente d'abord. */
const resolvedSince = (since = 0) => resolvedLog.filter((e) => e.resolvedAt > since).sort((a, b) => b.resolvedAt - a.resolvedAt);

/** Appelle `fn` après chaque modification (sert à prévenir les navigateurs ouverts). */
const onChange = (fn) => { listeners.push(fn); };

/** Identité d'une demande : même type, qualité, artiste et titre (ou album) = même entrée. */
const keyOf = ({ mode, qualityMode, artist, title, album, query }) => {
  const name = norm(mode === 'album' ? (album || title) : title);
  // Recherche par texte libre (ni artiste ni titre connus) : c'est le texte qui distingue deux demandes
  return [mode, qualityMode, norm(artist), name || norm(query)].join('|');
};

/** Informations utiles pour relancer (sans les listes de pistes, volumineuses : elles sont redemandées à Deezer au besoin). */
function slimMeta(meta = {}) {
  const { id, source, title, artist, album, year, cover, albumSlot } = meta;
  const out = { id: id || null, title: title || '', artist: artist || '', album: album || '', year: year || null, cover: cover || null };
  // Catalogue d'où vient l'identifiant (deezer, musicbrainz…) : avec lui, l'identifiant relie sûrement ce titre au lecteur
  if (id && source) out.source = String(source).slice(0, 40);
  // Piste manquante d'un album déjà rangé : son album, sa place et le dossier où elle doit aller
  if (albumSlot && typeof albumSlot === 'object') {
    out.albumSlot = {
      album: String(albumSlot.album || '').slice(0, 300), albumArtist: String(albumSlot.albumArtist || '').slice(0, 300),
      year: Number(albumSlot.year) || null, track: Number(albumSlot.track) || null, trackCount: Number(albumSlot.trackCount) || null,
      albumDir: String(albumSlot.albumDir || '').slice(0, 1000)
    };
  }
  return out;
}

/**
 * Enregistre un échec « rien trouvé ».
 * - `retryOf` = id de l'entrée réessayée : on compte l'essai en plus ;
 * - sinon, nouvelle demande : si la même existe déjà, elle repart de 1 essai avec le nouveau texte.
 */
function record(request, { message = '', code = '', retryOf = null, available, usedQuality = '' } = {}) {
  const now = Date.now();
  const key = keyOf(request);
  const query = String(request.query || '').trim().slice(0, MAX_QUERY_LENGTH);

  let entry = retryOf ? entries.find((e) => e.id === retryOf) : null;
  if (entry) {
    entry.attempts += 1;
  } else {
    entry = entries.find((e) => e.key === key);
    if (entry) {
      entry.attempts = 1;
      delete entry.attemptLimit; // nouvelle demande : on repart du réglage général
      if (query) entry.query = query;
      if (request.telegramChatId) entry.telegramChatId = request.telegramChatId;
      if (request.profileId) entry.profileId = request.profileId;
    } else {
      entry = {
        id: crypto.randomBytes(6).toString('hex'),
        key,
        mode: request.mode || 'track',
        qualityMode: request.qualityMode || 'greater',
        profileId: request.profileId || null, // profil de bibliothèque où ranger le fichier (null : profil actif)
        artist: request.artist || '',
        title: request.title || '',
        album: request.album || '',
        query,
        meta: slimMeta(request.meta),
        origin: request.origin || 'web',
        byWords: Boolean(request.byWords),
        rawAlbum: Boolean(request.rawAlbum),
        telegramChatId: request.telegramChatId || null,
        createdAt: now,
        attempts: 1
      };
      entries.push(entry);
      log(`${i18n.t('log.new_failure_recorded_x_x', describe(entry), entries.some((e) => e !== entry && e.mode === entry.mode && norm(e.artist) === norm(entry.artist) && norm(e.title) === norm(entry.title)) ? ` — ${i18n.t('server.the_same_request_also_exists_in')}` : '')}`);
      if (entries.length > MAX_ENTRIES) entries = entries.slice(-MAX_ENTRIES);
    }
  }
  entry.lastAttemptAt = now;
  // Qualité de ce dernier essai, si un repli automatique l'a changée pour cet essai seulement (la qualité demandée ne bouge pas)
  // usedQuality : qualité réellement essayée quand la demande (request.qualityMode) garde la qualité demandée au départ
  const tried = usedQuality || request.qualityMode;
  if (tried && tried !== entry.qualityMode) entry.lastQuality = tried; else delete entry.lastQuality;
  entry.lastMessage = String(message || '').slice(0, 300);
  entry.code = code;
  // Qualités trouvées au dernier essai (['greater','exact','lower'] ; [] = rien ; absent = inconnu) : filtres de la page Échecs
  if (Array.isArray(available)) entry.available = QUALITY_MODES.filter((q) => available.includes(q)); else delete entry.available;
  transition('failure', entry, 'waiting');
  clearDownloadMarks(entry);
  persist();
  require('./plugins').emit('download:failed', { // plugins : une recherche n'a rien donné (elle sera réessayée plus tard)
    mode: entry.mode, artist: entry.artist, title: entry.title, album: entry.album, query: entry.query,
    message: entry.lastMessage, attempts: entry.attempts, origin: entry.origin
  });
  return entry;
}

/** Entrée correspondant à une demande (même clé). */
const findByKey = (key) => entries.find((e) => e.key === key) || null;

/**
 * Entrées « Échecs » d'un titre ou d'un album affiché par le lecteur, quelle que soit la page d'où il avait été demandé
 * (recherche du site, import par lot, Telegram, lecteur…) et sa qualité. Jamais de ressemblance approchée :
 *   1. même catalogue et même identifiant (sûr) ; s'il y en a, seulement celles-là ;
 *   2. sinon même type, même artiste et même titre (casse, accents et ponctuation ignorés ; les mots de version restent :
 *      « (Remix) », « Live »… distinguent deux versions). Morceau : un album différent des deux côtés écarte l'entrée.
 * Plusieurs entrées (deux qualités, deux versions) : le lecteur fait choisir, il ne relance rien seul.
 */
function findMatching({ mode = 'track', artist, title, album, source, id }) {
  const same = (e) => (e.mode || 'track') === mode;
  const recent = (list) => list.sort((x, y) => (y.lastAttemptAt || 0) - (x.lastAttemptAt || 0));
  if (id && source) {
    const byId = entries.filter((e) => same(e) && e.meta && e.meta.source === source && String(e.meta.id) === String(id));
    if (byId.length) return recent(byId);
  }
  const a = norm(artist); const t = norm(title); const al = norm(album);
  if (!a || !t) return [];
  return recent(entries.filter((e) => same(e) && norm(e.artist) === a && norm(mode === 'album' ? (e.album || e.title) : e.title) === t
    && (mode === 'album' || !al || !norm(e.album) || norm(e.album) === al)));
}

/**
 * Une source a été choisie et le transfert démarre : l'entrée RESTE dans la liste (état « downloading ») jusqu'à la fin du téléchargement.
 * Identifiée par `id` (relance) ou par la clé de la demande. Sans effet si aucune entrée ne correspond.
 */
function markDownloading({ id, key } = {}) {
  const entry = (id && get(id)) || (key && findByKey(key)) || null;
  if (!entry) return null;
  transition('failure', entry, 'downloading');
  entry.lastMessage = 'Source trouvée : téléchargement en cours.';
  // Clé du téléchargement lancé : elle peut différer de celle de l'entrée (ex. texte de recherche modifié à la main).
  // C'est par elle que la fin du téléchargement retrouve l'entrée (finishDownloading).
  if (key) entry.downloadKey = key; else delete entry.downloadKey;
  entry.downloadingSince = Date.now();
  persist();
  return entry;
}

/** Entrée d'un téléchargement en cours : par la clé du téléchargement, sinon par la clé de la demande. */
const findDownloading = (key) => entries.find((e) => e.status === 'downloading' && e.downloadKey === key) || findByKey(key);

const clearDownloadMarks = (entry) => { delete entry.downloadKey; delete entry.downloadingSince; };

/**
 * Filet de sécurité : entrées restées « téléchargement en cours » alors que leur téléchargement n'existe plus
 * (arrêté ou perdu sans que la fin soit signalée). Elles repassent « en attente » pour être relancées.
 * @param {(entry: object) => boolean} isAlive vrai si le téléchargement de l'entrée existe encore
 * @param {number} graceMs délai avant de vérifier une entrée qui vient de passer « en cours »
 * @returns {object[]} entrées remises en attente
 */
function releaseStuckDownloads(isAlive, graceMs) {
  const now = Date.now();
  const released = [];
  for (const entry of entries) {
    if (entry.status !== 'downloading') continue;
    if (now - (entry.downloadingSince || entry.lastAttemptAt || 0) < graceMs) continue;
    if (isAlive(entry)) continue;
    transition('failure', entry, 'waiting');
    entry.lastMessage = 'Le téléchargement s\'est arrêté sans aboutir : nouvel essai prévu.';
    clearDownloadMarks(entry);
    released.push(entry);
  }
  if (released.length) persist();
  return released;
}

/** Téléchargement terminé (ou annulé) : retire l'entrée (`done` = terminé) ou la remet en attente d'un nouvel essai (annulé). */
function finishDownloading(key, { done = true, quality = '' } = {}) {
  const entry = key ? findDownloading(key) : null;
  if (!entry) return false;
  if (done) {
    entries = entries.filter((e) => e !== entry);
    // Profil de rangement : celui figé à la demande, sinon le profil actif (là où le fichier vient d'être rangé)
    let profileId = entry.profileId || null;
    if (!profileId) { try { profileId = require('./libraryProfiles').current().id; } catch (e) { /* profils indisponibles */ } }
    resolvedLog.push({ profileId, mode: entry.mode, artist: entry.artist, title: entry.title, album: entry.album, query: entry.query, qualityMode: entry.qualityMode, attempts: (entry.attempts || 0) + 1, quality: String(quality || '').slice(0, 40), resolvedAt: Date.now() });
    persistResolved();
  } else if (entry.status === 'downloading') {
    transition('failure', entry, 'waiting');
    clearDownloadMarks(entry);
  }
  persist();
  return true;
}

/** Une source a été trouvée : l'entrée correspondante disparaît (par identifiant ou par demande identique). */
function resolve({ id, request } = {}) {
  const key = request ? keyOf(request) : null;
  const before = entries.length;
  entries = entries.filter((e) => e.id !== id && (!key || e.key !== key));
  if (entries.length !== before) persist();
  return before - entries.length;
}

const get = (id) => entries.find((e) => e.id === id) || null;

function remove(id) {
  const before = entries.length;
  const gone = entries.find((e) => e.id === id);
  if (gone) log(`${i18n.t('log.failure_removed_from_the_list_x', describe(gone))}`);
  entries = entries.filter((e) => e.id !== id);
  if (entries.length !== before) persist();
  return entries.length !== before;
}

/** Nouveau texte de recherche pour les prochains essais. */
function updateQuery(id, query) {
  const entry = get(id);
  if (!entry) return null;
  const text = String(query || '').replace(/\s+/g, ' ').trim().slice(0, MAX_QUERY_LENGTH);
  if (!text) return false;
  // Texte corrigé à la main : gardé pour toutes les relances, et le choix du fichier se fera sur SES mots (voir retryFailure),
  // plus sur le titre d'origine (qui peut contenir un label, ex. « Wildest Word【useless seconds】 »)
  const auto = `${entry.artist || ''} ${entry.mode === 'album' ? (entry.album || entry.title || '') : (entry.title || '')}`.replace(/\s+/g, ' ').trim();
  if (text !== entry.query) entry.queryEdited = text.toLowerCase() !== auto.toLowerCase();
  entry.query = text;
  persist();
  return entry;
}

const QUALITY_MODES = ['greater', 'exact', 'lower'];
const QUALITY_LABELS = { greater: 'Lossless', exact: 'MP3 320', lower: 'MP3 < 320' };
/** « Artiste - Titre (Lossless, web, id abc123) » : pour les logs (retrouver d'où vient une demande en échec). */
const describe = (e) => `« ${[e.artist, e.mode === 'album' ? (e.album || e.title) : e.title].filter(Boolean).join(' - ') || e.query} » (${e.mode === 'album' ? 'album, ' : ''}${QUALITY_LABELS[e.qualityMode] || e.qualityMode}, ${e.origin || 'web'}, id ${e.id})`;

/**
 * Qualité utilisée pour les prochains essais (automatiques et manuels).
 * @returns {object|null|false|'conflict'} l'entrée ; null si introuvable ; false si qualité invalide ; 'conflict' si la même demande existe déjà dans cette qualité
 */
function updateQuality(id, qualityMode) {
  const entry = get(id);
  if (!entry) return null;
  if (!QUALITY_MODES.includes(qualityMode)) return false;
  if (entry.qualityMode === qualityMode) return entry;
  const key = keyOf({ ...entry, qualityMode });
  const twin = entries.find((e) => e.id !== id && e.key === key);
  if (twin) return mergeInto(twin, entry);
  log(`${i18n.t('log.failure_x_next_attempts_in_x', describe(entry), QUALITY_LABELS[qualityMode])}`);
  entry.qualityMode = qualityMode;
  entry.key = key; // la clé contient la qualité : sinon un nouvel échec créerait une seconde entrée
  persist();
  return entry;
}

/**
 * Changement de qualité vers une demande qui existe déjà dans cette qualité (même morceau demandé deux fois, dans deux
 * qualités) : les deux sont réunies. On garde celle qui est déjà dans la bonne qualité, avec le plus d'essais restants des
 * deux, la date de la plus ancienne, et le texte de recherche / profil de l'autre s'ils lui manquent ; le double est retiré.
 * Rien n'est fusionné si l'une des deux est en cours d'essai ou de téléchargement (« conflict », comme avant).
 * @returns {{ merged: object }|'conflict'}
 */
function mergeInto(keep, gone) {
  const busy = (e) => e.status === 'retrying' || e.status === 'downloading';
  if (busy(keep) || busy(gone)) return 'conflict';
  const retry = settings.getRetrySettings();
  const left = (e) => limitOf(e, retry) - (e.attempts || 0);
  if (left(gone) > left(keep)) { keep.attempts = Math.min(keep.attempts || 0, gone.attempts || 0); if (Number.isInteger(gone.attemptLimit)) keep.attemptLimit = Math.max(keep.attemptLimit || 0, gone.attemptLimit); }
  keep.createdAt = Math.min(keep.createdAt || Date.now(), gone.createdAt || Date.now());
  if (!keep.profileId && gone.profileId) keep.profileId = gone.profileId;
  if (!keep.telegramChatId && gone.telegramChatId) keep.telegramChatId = gone.telegramChatId;
  entries = entries.filter((e) => e !== gone);
  log(`${i18n.t('log.failures_merged_x_removed_x_kept', describe(gone), describe(keep))}`);
  persist();
  return { merged: keep };
}

/** Profil de bibliothèque où sera rangé le fichier à la réussite d'un prochain essai (null = suivre le profil actif). */
function updateProfile(id, profileId) {
  const entry = get(id);
  if (!entry) return null;
  entry.profileId = profileId || null;
  persist();
  return entry;
}

function setStatus(id, status) {
  const entry = get(id);
  if (!entry) return;
  transition('failure', entry, status);
  persist();
}

/** Nombre d'essais permis pour cette entrée : celui choisi à la main (« Relancer pour X essais »), sinon le réglage général. */
// « Sans limite » l'emporte sur tout, y compris sur une limite individuelle (« Relancer pour X essais ») ; sinon la limite
// individuelle passe avant le réglage général
const limitOf = (entry, retry = settings.getRetrySettings()) => (retry.unlimited ? Infinity : Number.isInteger(entry.attemptLimit) && entry.attemptLimit > 0 ? entry.attemptLimit : retry.maxAttempts);

/**
 * Délai avant le prochain essai (minutes). Rythme « progressif » : les délais s'allongent, et dépendent de la raison de l'échec.
 *   - aucun résultat sur Soulseek : le morceau n'y est sans doute pas encore → 1 h, 3 h, 6 h, 12 h, puis une fois par jour ;
 *   - des sources trouvées mais aucune n'a envoyé (file trop longue, refus, pair parti) → 30 min, 1 h, 3 h, 6 h, puis 12 h au plus.
 * Rythme « fixe » : le délai réglé, à chaque fois.
 */
const PROGRESSIVE_NO_RESULTS = [60, 180, 360, 720, 1440];
const PROGRESSIVE_SOURCES = [30, 60, 180, 360, 720];
function retryDelayMinutes(entry, retry = settings.getRetrySettings()) {
  if (retry.schedule === 'fixed') return retry.intervalMinutes;
  const steps = entry.code === 'NO_RESULTS' ? PROGRESSIVE_NO_RESULTS : PROGRESSIVE_SOURCES;
  return steps[Math.min(Math.max(0, (entry.attempts || 1) - 1), steps.length - 1)];
}

/**
 * « Relancer pour X essais » : l'entrée a droit à X essais de plus à partir de maintenant (celui qui va être lancé compte), puis elle
 * est de nouveau abandonnée. Remplace le réglage général pour cette entrée seulement.
 */
function allowMoreAttempts(id, extra) {
  const entry = get(id);
  const n = Number(extra);
  if (!entry || !Number.isInteger(n) || n < 1 || n > 50) return null;
  entry.attemptLimit = entry.attempts + n;
  persist();
  return entry;
}

/** Retire plusieurs entrées (hors essai ou téléchargement en cours). @returns {{removed: number, skipped: number}} */
function removeMany(ids) {
  const wanted = new Set(Array.isArray(ids) ? ids : []);
  const busy = (e) => e.status === 'retrying' || e.status === 'downloading';
  const toRemove = entries.filter((e) => wanted.has(e.id) && !busy(e));
  if (toRemove.length) {
    toRemove.forEach((e) => log(`${i18n.t('log.failure_removed_from_the_list_x', describe(e))}`));
    const gone = new Set(toRemove);
    entries = entries.filter((e) => !gone.has(e));
    persist();
  }
  return { removed: toRemove.length, skipped: entries.filter((e) => wanted.has(e.id)).length };
}

/** Date du prochain essai automatique (ms), ou null : relance désactivée, essais épuisés ou essai en cours. */
function nextAttemptAt(entry, retry = settings.getRetrySettings()) {
  if (!retry.enabled || entry.status === 'retrying' || entry.status === 'downloading' || entry.attempts >= limitOf(entry, retry)) return null;
  return entry.lastAttemptAt + retryDelayMinutes(entry, retry) * 60 * 1000;
}

/** Entrées à réessayer maintenant. */
function due(now = Date.now()) {
  const retry = settings.getRetrySettings();
  return entries.filter((e) => e.status === 'waiting' && (nextAttemptAt(e, retry) || Infinity) <= now);
}

/**
 * Qualités disponibles connues pour une entrée : celles notées au dernier essai, sinon (échecs plus anciens que ce suivi) celles
 * citées dans son message (« … : disponible en MP3 320k, MP3 < 320k. »). null si on ne sait pas.
 */
function availableOf(e) {
  if (Array.isArray(e.available)) return e.available;
  if (e.code === 'NO_RESULTS') return [];
  const m = String(e.lastMessage || '').match(/disponible en ([^.]+)\./);
  if (!m) return null;
  const found = new Set();
  for (const part of m[1].split(',').map((x) => x.trim())) {
    if (/^(FLAC|ALAC|WAV|AIFF)$/i.test(part)) found.add('greater');
    else if (/^MP3 320k$/i.test(part)) found.add('exact');
    else if (/^MP3 < 320k$/i.test(part)) found.add('lower');
  }
  return QUALITY_MODES.filter((q) => found.has(q));
}

/** Plusieurs entrées passent à une autre qualité (sélection de la page Échecs). Une entrée en cours d'essai est laissée de côté. */
function updateQualityMany(ids, qualityMode) {
  if (!QUALITY_MODES.includes(qualityMode)) return false;
  const out = { updated: 0, merged: 0, unchanged: 0, busy: 0, conflicts: 0, missing: 0 };
  for (const id of Array.isArray(ids) ? ids : []) {
    const entry = get(id);
    if (!entry) { out.missing++; continue; }
    if (entry.status === 'retrying' || entry.status === 'downloading') { out.busy++; continue; }
    if (entry.qualityMode === qualityMode) { out.unchanged++; continue; }
    const result = updateQuality(id, qualityMode);
    if (result === 'conflict') out.conflicts++; else if (result && result.merged) out.merged++; else if (result) out.updated++;
  }
  return out;
}

/** Liste pour l'interface : les plus récentes d'abord, avec le prochain essai et l'état « abandonné ». */
function list() {
  const retry = settings.getRetrySettings();
  return [...entries]
    .sort((a, b) => b.lastAttemptAt - a.lastAttemptAt)
    .map((e) => ({
      id: e.id,
      mode: e.mode,
      qualityMode: e.qualityMode,
      profileId: e.profileId || null,
      artist: e.artist,
      title: e.title,
      album: e.album,
      query: e.query,
      cover: e.meta?.cover || null,
      origin: e.origin,
      createdAt: e.createdAt,
      lastAttemptAt: e.lastAttemptAt,
      attempts: e.attempts,
      maxAttempts: Number.isFinite(limitOf(e, retry)) ? limitOf(e, retry) : null, // null : sans limite
      customLimit: !retry.unlimited && Number.isInteger(e.attemptLimit) && e.attemptLimit > 0, // sans limite : la limite individuelle ne compte plus
      lastMessage: i18n.tr(e.lastMessage), // gardé en français (filtres de qualité : voir availableOf), affiché dans la langue de l'installation
      code: e.code || '',
      lastQuality: e.lastQuality || null,
      available: availableOf(e),
      status: e.status,
      exhausted: e.attempts >= limitOf(e, retry),
      nextAttemptAt: nextAttemptAt(e, retry)
    }));
}

const count = () => entries.length;

module.exports = { findMatching, FAILURES_FILE, resolvedSince, allowMoreAttempts, updateQualityMany, availableOf, removeMany, onChange, keyOf, findByKey, findDownloading, markDownloading, finishDownloading, releaseStuckDownloads, record, resolve, get, remove, updateQuery, updateQuality, updateProfile, setStatus, nextAttemptAt, due, list, count };
