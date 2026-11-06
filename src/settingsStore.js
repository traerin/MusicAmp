/**
 * Réglages modifiables depuis l'interface (roue crantée) : sécurité et nettoyage du cache.
 *
 * Chaque réglage a deux sources possibles :
 *   1. l'interface    → enregistré dans data/settings.json (dossier du projet, conservé entre deux redémarrages)
 *   2. l'environnement → variables du docker-compose / .env (AUTH_USER, TELEGRAM_ALLOWED_CHAT_IDS…), lues par config.js
 * Un réglage enregistré dans l'interface PRIME sur le docker-compose ; « Revenir au docker-compose » le retire.
 *
 * Le mot de passe saisi dans l'interface n'est jamais stocké en clair : seule son empreinte (scrypt, salée) est écrite.
 * Le secret qui signe les cookies de session (si AUTH_SECRET n'est pas défini) est créé automatiquement et gardé ici aussi.
 * En cas de blocage (mot de passe oublié) : supprimer data/settings.json puis redémarrer le conteneur.
 *
 * Les valeurs sont relues à chaque requête / message : aucun redémarrage n'est nécessaire après un changement.
 */
const fs = require('fs');
const path = require('path');
const net = require('net');
const crypto = require('crypto');
const config = require('./config');
const { log } = require('./logger');

const SETTINGS_FILE = process.env.SETTINGS_FILE || path.join(__dirname, '..', 'data', 'settings.json');

const DEFAULT_COVER_MAX_AGE_DAYS = 30;
const DEFAULT_CLEANUP_INTERVAL_HOURS = 24;

/** Erreur due à une saisie invalide : le message est affiché tel quel à l'utilisateur. */
class SettingsError extends Error {}

// =============================================================================
// FICHIER
// =============================================================================

function load() {
  try {
    const parsed = JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch (err) {
    if (err instanceof SyntaxError) {
      // Fichier corrompu : on en garde une copie avant qu'il soit réécrit (secret de session automatique, un réglage…)
      const backup = `${SETTINGS_FILE}.illisible-${Date.now()}`;
      try { fs.copyFileSync(SETTINGS_FILE, backup); } catch (e) { /* copie impossible : sans importance */ }
      log(`⚠️ Réglages ignorés : ${SETTINGS_FILE} est corrompu (${err.message}). Copie conservée : ${backup}`);
    } else if (err.code !== 'ENOENT') {
      log(`⚠️ Réglages ignorés : ${SETTINGS_FILE} ne peut pas être lu (${err.message}).`);
    }
    return {};
  }
}

let data = load();

// =============================================================================
// RÉGLAGES DE BASE (assistant d'installation) : slskd, dossiers, Plex, Telegram, Beatport
// =============================================================================
// Enregistrés dans data.core ; un champ vide reprend la valeur du docker-compose (.env). Ils sont recopiés dans `config`
// (et dans process.env pour les modules qui lisent l'environnement), ce qui les applique à chaud, sans redémarrage.

/** champ de data.core -> [nom de la variable, où l'appliquer] */
const CORE_FIELDS = {
  slskdUrl: ['SLSKD_URL', 'config'],
  slskdApiKey: ['SLSKD_API_KEY', 'config'],
  downloadsDir: ['DOWNLOADS_DIR', 'config'],
  musicDir: ['MUSIC_DIR', 'config'],
  plexUrl: ['PLEX_URL', 'config'],
  plexToken: ['PLEX_TOKEN', 'config'],
  plexSectionId: ['PLEX_SECTION_ID', 'config'],
  telegramToken: ['TELEGRAM_TOKEN', 'env'],
  beatportUsername: ['BEATPORT_USERNAME', 'env'],
  beatportPassword: ['BEATPORT_PASSWORD', 'env']
};
const CORE_SECRETS = new Set(['slskdApiKey', 'plexToken', 'telegramToken', 'beatportPassword']);
// Valeurs d'origine (docker-compose / valeurs par défaut), avant tout réglage de l'interface
const ORIGINAL = Object.fromEntries(Object.entries(CORE_FIELDS).map(([field, [name, where]]) =>
  [field, where === 'config' ? String(config[name] ?? '') : String(process.env[name] || (name === 'TELEGRAM_TOKEN' ? process.env.TELEGRAM_BOT_TOKEN || '' : ''))]));
// Installation déjà en service avant l'assistant : clé slskd dans le docker-compose, ou un historique de téléchargements existe
// (sauf installation « gérée » par installer.sh : la clé slskd y est fournie dès le départ, l'assistant reste nécessaire)
const MANAGED_INSTALL = process.env.MUSIC_APP_MANAGED === '1';
const LEGACY_INSTALL = !MANAGED_INSTALL && (Boolean(String(process.env.SLSKD_API_KEY || '').trim())
  || fs.existsSync(process.env.DOWNLOAD_HISTORY_FILE || path.join(path.dirname(SETTINGS_FILE), 'download-history.json')));

const coreStored = () => (data.core && typeof data.core === 'object' ? data.core : {});

/** Recopie les réglages de base dans config / process.env. */
function applyCore() {
  const stored = coreStored();
  for (const [field, [name, where]] of Object.entries(CORE_FIELDS)) {
    const value = typeof stored[field] === 'string' && stored[field] !== '' ? stored[field] : ORIGINAL[field];
    if (where === 'config') config[name] = value;
    else if (value) process.env[name] = value;
    else delete process.env[name];
  }
}
applyCore();

/** Réglages de base pour l'interface : jamais les secrets eux-mêmes, seulement s'ils sont renseignés. */
function getCoreView() {
  const stored = coreStored();
  const out = {};
  for (const field of Object.keys(CORE_FIELDS)) {
    const fromUi = typeof stored[field] === 'string' && stored[field] !== '';
    const effective = fromUi ? stored[field] : ORIGINAL[field];
    out[field] = CORE_SECRETS.has(field) ? { set: Boolean(effective), source: fromUi ? 'interface' : (effective ? 'environnement' : '') }
      : { value: effective, source: fromUi ? 'interface' : (effective ? 'environnement' : '') };
  }
  return out;
}

/**
 * Enregistre des réglages de base (déjà validés par l'appelant) et les applique tout de suite.
 * Un champ absent ne change pas ; une chaîne vide revient à la valeur du docker-compose.
 */
function setCore(patch) {
  const next = { ...coreStored() };
  for (const [field, value] of Object.entries(patch || {})) {
    if (!(field in CORE_FIELDS) || value === undefined) continue;
    const text = String(value ?? '').trim();
    if (text.length > 500 || /[\r\n\0]/.test(text)) throw new SettingsError(`Valeur invalide (${field}).`);
    if (text) next[field] = text; else delete next[field];
  }
  const previous = data;
  data = { ...data, core: next };
  try { save(); } catch (err) { data = previous; throw new SettingsError(`Impossible d'enregistrer les réglages (${err.message}).`); }
  applyCore();
}

/**
 * Installation terminée ? Oui si l'assistant a été mené à son terme, ou pour une installation existante configurée par le
 * docker-compose (clé d'API slskd présente) : l'assistant ne s'impose qu'aux nouvelles installations.
 */
const isSetupDone = () => (data.setup && typeof data.setup === 'object' ? data.setup.done === true : LEGACY_INSTALL);

function markSetupDone() {
  const previous = data;
  data = { ...data, setup: { done: true, at: new Date().toISOString() } };
  try { save(); } catch (err) { data = previous; throw new SettingsError(`Impossible d'enregistrer les réglages (${err.message}).`); }
}
let authCache = null; // objet « authentification » calculé une fois par changement (évite de recréer des fonctions à chaque requête)

function save() {
  fs.mkdirSync(path.dirname(SETTINGS_FILE), { recursive: true });
  const tmp = `${SETTINGS_FILE}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, SETTINGS_FILE); // écriture atomique : jamais de fichier à moitié écrit
  authCache = null;
}

// =============================================================================
// MOT DE PASSE
// =============================================================================

const sha256 = (value) => crypto.createHash('sha256').update(String(value)).digest();
const safeEqual = (a, b) => crypto.timingSafeEqual(sha256(a), sha256(b));

function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(String(password), salt, 64);
  return `scrypt$${salt.toString('hex')}$${hash.toString('hex')}`;
}

function verifyPasswordHash(password, stored) {
  try {
    const [algorithm, saltHex, hashHex] = String(stored).split('$');
    if (algorithm !== 'scrypt' || !saltHex || !hashHex) return false;
    const expected = Buffer.from(hashHex, 'hex');
    const actual = crypto.scryptSync(String(password), Buffer.from(saltHex, 'hex'), expected.length);
    return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
  } catch (e) {
    return false;
  }
}

// =============================================================================
// SECRET DES SESSIONS
// =============================================================================

let temporarySecret = null; // si data/settings.json est impossible à écrire : secret valable jusqu'au prochain redémarrage

/**
 * Clé qui signe les cookies de session. Ordre de priorité :
 *   1. AUTH_SECRET du docker-compose
 *   2. secret créé automatiquement et gardé dans data/settings.json (les sessions survivent aux redémarrages)
 *   3. secret temporaire, seulement si le fichier ne peut pas être écrit
 * Créé la première fois qu'on en a besoin, pas avant.
 */
function getSessionSecret() {
  if (config.AUTH_SECRET) return config.AUTH_SECRET;
  if (typeof data.sessionSecret === 'string' && data.sessionSecret.length >= 32) return data.sessionSecret;
  if (temporarySecret) return temporarySecret;

  const secret = crypto.randomBytes(32).toString('hex');
  const previous = data;
  data = { ...data, sessionSecret: secret };
  try {
    save();
    log('🔑 Secret de session créé automatiquement (enregistré dans data/settings.json) : les connexions survivront aux redémarrages.');
  } catch (err) {
    data = previous;
    authCache = null;
    temporarySecret = secret;
    log(`⚠️ Secret de session non enregistrable (${err.message}) : les connexions seront perdues au prochain redémarrage. Définis AUTH_SECRET dans le docker-compose ou rends le dossier data/ accessible en écriture.`);
  }
  return secret;
}

/**
 * D'où vient le secret : 'environnement' (docker-compose), 'automatique' (data/settings.json), 'temporaire' (fichier non
 * inscriptible) ou 'aucun' (pas encore créé : il le sera à la première connexion). Ne crée rien.
 */
function sessionSecretSource() {
  if (config.AUTH_SECRET) return 'environnement';
  if (data.sessionSecret) return 'automatique';
  return temporarySecret ? 'temporaire' : 'aucun';
}

// =============================================================================
// LECTURE DES RÉGLAGES EFFECTIFS
// =============================================================================

/**
 * Authentification en vigueur.
 * @returns {{ enabled: boolean, source: 'interface'|'environnement'|'aucun', user?: string, fingerprint?: string,
 *             check?: (user: string, password: string) => boolean }}
 *   `fingerprint` : empreinte propre aux identifiants enregistrés dans l'interface (vide pour ceux du docker-compose) ;
 *   elle entre dans la signature des cookies de session, donc changer de mot de passe déconnecte les anciennes sessions.
 */
function getAuth() {
  if (authCache) return authCache;
  const stored = data.auth;

  if (stored && typeof stored === 'object') {
    if (stored.enabled === false) {
      authCache = { enabled: false, source: 'interface' };
      return authCache;
    }
    if (stored.user && stored.passwordHash) {
      authCache = {
        enabled: true,
        source: 'interface',
        user: stored.user,
        fingerprint: crypto.createHash('sha256').update(stored.passwordHash).digest('hex'),
        // Les deux vérifications sont toujours faites (pas de sortie anticipée)
        check: (user, password) => {
          const userOk = safeEqual(user, stored.user);
          const passOk = verifyPasswordHash(password, stored.passwordHash);
          return userOk && passOk;
        }
      };
      return authCache;
    }
  }

  if (config.AUTH_USER && config.AUTH_PASSWORD) {
    authCache = {
      enabled: true,
      source: 'environnement',
      user: config.AUTH_USER,
      fingerprint: '',
      check: (user, password) => {
        const userOk = safeEqual(user, config.AUTH_USER);
        const passOk = safeEqual(password, config.AUTH_PASSWORD);
        return userOk && passOk;
      }
    };
    return authCache;
  }

  authCache = { enabled: false, source: 'aucun' };
  return authCache;
}

const hasList = (value) => Array.isArray(value);

/** Identifiants Telegram autorisés (liste vide = bot ouvert à tous). */
function getTelegramChatIds() {
  return hasList(data.telegramChatIds) ? data.telegramChatIds.map(String) : config.TELEGRAM_ALLOWED_CHAT_IDS;
}

/**
 * Infos affichées pour chaque identifiant autorisé (nom, @pseudo, titre du groupe) : { id: { name, username, groupTitle } }.
 * Purement informatif (la page Réglages les montre) : seuls les identifiants servent à autoriser.
 */
function getTelegramChatInfo() {
  return data.telegramChatInfo && typeof data.telegramChatInfo === 'object' ? data.telegramChatInfo : {};
}

/** Politique CSP bloquante (true) ou seulement en signalement (false). */
function getCspEnforce() {
  return typeof data.cspEnforce === 'boolean' ? data.cspEnforce : config.CSP_ENFORCE;
}

/** Sites supplémentaires que le serveur peut contacter (pochettes, extraits, liens collés). */
function getProxyHosts() {
  return hasList(data.proxyHosts) ? data.proxyHosts.map(String) : config.PROXY_ALLOWED_HOSTS;
}

const numberFromEnv = (name, fallback) => {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 ? value : fallback;
};

/** Nettoyage du cache des pochettes : { coverMaxAgeDays (0 = jamais), cleanupIntervalHours }. */
function getCacheSettings() {
  const stored = data.cache && typeof data.cache === 'object' ? data.cache : {};
  return {
    coverMaxAgeDays: Number.isFinite(stored.coverMaxAgeDays) ? stored.coverMaxAgeDays : numberFromEnv('COVER_CACHE_MAX_AGE_DAYS', DEFAULT_COVER_MAX_AGE_DAYS),
    cleanupIntervalHours: Number.isFinite(stored.cleanupIntervalHours) && stored.cleanupIntervalHours > 0
      ? stored.cleanupIntervalHours
      : (numberFromEnv('COVER_CLEANUP_INTERVAL_HOURS', DEFAULT_CLEANUP_INTERVAL_HOURS) || DEFAULT_CLEANUP_INTERVAL_HOURS)
  };
}

/** Choix du peer Soulseek : pénalités de file d'attente et plafond de vitesse (voir scorePeer dans downloader.js). */
const PEER_DEFAULTS = Object.freeze({ queueBasePenalty: 15000, queuePerPlacePenalty: 2000, speedCapMBs: 10 });

function getPeerSettings() {
  const stored = data.peers && typeof data.peers === 'object' ? data.peers : {};
  const pick = (key) => (Number.isFinite(stored[key]) && stored[key] >= 0 ? stored[key] : PEER_DEFAULTS[key]);
  return {
    queueBasePenalty: pick('queueBasePenalty'),
    queuePerPlacePenalty: pick('queuePerPlacePenalty'),
    speedCapMBs: Number.isFinite(stored.speedCapMBs) && stored.speedCapMBs > 0 ? stored.speedCapMBs : PEER_DEFAULTS.speedCapMBs
  };
}

/**
 * File d'attente des sources acceptée : { mode, max }.
 *   auto (défaut) : les sources avec plus de 50 fichiers en attente sont évitées, mais acceptées (jusqu'à 500) si personne d'autre
 *                   n'a le morceau ;
 *   limit : une source dont la file dépasse `max` (0 = file vide exigée) n'est jamais utilisée ; sans autre source, la demande va dans
 *           « Échecs » et sera réessayée plus tard ;
 *   all   : toutes les sources sont acceptées, quelle que soit leur file (les moins chargées restent préférées).
 * { maxWaitSeconds } : un téléchargement en file d'attente chez la source (« Queued » dans slskd) patiente jusqu'à ce délai, puis
 *   passe à la source suivante (ou dans « Échecs »). Par défaut 90 s, comme avant ; 0 = illimitée (on attend aussi longtemps qu'il
 *   faut). Une fois démarré, il échoue après 90 s sans progression.
 *   (Ancien champ maxWaitHours, éphémère : converti ; 0 h = 90 s.)
 */
const QUEUE_LIMIT_MODES = ['auto', 'limit', 'all'];
const QUEUE_LIMIT_DEFAULTS = Object.freeze({ mode: 'auto', max: 50, maxWaitSeconds: 90 });
const QUEUE_LIMIT_MAX = 100000;
const QUEUE_WAIT_MIN_SECONDS = 10;            // plus court : slskd met parfois un transfert « en file » quelques secondes avant de le démarrer
const QUEUE_WAIT_MAX_SECONDS = 30 * 24 * 3600; // 30 jours
function queueWaitSeconds(st) {
  if (st.maxWaitSeconds === 0) return 0; // illimitée
  if (Number.isInteger(st.maxWaitSeconds) && st.maxWaitSeconds >= QUEUE_WAIT_MIN_SECONDS && st.maxWaitSeconds <= QUEUE_WAIT_MAX_SECONDS) return st.maxWaitSeconds;
  if (Number.isInteger(st.maxWaitHours) && st.maxWaitHours > 0 && st.maxWaitHours <= 720) return st.maxWaitHours * 3600;
  return QUEUE_LIMIT_DEFAULTS.maxWaitSeconds;
}
/**
 * Deux réglages : 'direct' (data.queueLimit) = premier essai d'une demande faite à la main (recherche texte / lien, pages d'album,
 * Telegram, applications externes) ; 'retry' (data.queueLimitRetry) = relances de la liste « Échecs » et import par lot.
 */
const QUEUE_KINDS = { direct: 'queueLimit', retry: 'queueLimitRetry' };
function getQueueLimitSettings(kind = 'direct') {
  const field = QUEUE_KINDS[kind] || QUEUE_KINDS.direct;
  const st = data[field] && typeof data[field] === 'object' ? data[field] : {};
  return {
    mode: QUEUE_LIMIT_MODES.includes(st.mode) ? st.mode : (st.enabled === true ? 'limit' : QUEUE_LIMIT_DEFAULTS.mode),
    max: Number.isInteger(st.max) && st.max >= 0 && st.max <= QUEUE_LIMIT_MAX ? st.max : QUEUE_LIMIT_DEFAULTS.max,
    maxWaitSeconds: queueWaitSeconds(st)
  };
}

/**
 * Albums (Réglages › Téléchargements) : { maxSources, incomplete }
 *   maxSources : nombre maximum de sources pour réunir un album (1 = jamais d'assemblage, comme avant ; 5 au plus, parmi les
 *                5 meilleures sources) ;
 *   incomplete : une piste reste introuvable -> 'wait' (défaut) l'album va dans « Échecs », les pistes reçues sont gardées pour la
 *                relance ; 'import' l'album est rangé sans elle, la piste va seule dans « Échecs ».
 */
const ALBUM_DEFAULTS = Object.freeze({ maxSources: 3, incomplete: 'wait' });
const ALBUM_INCOMPLETE_MODES = ['wait', 'import'];
function getAlbumSettings() {
  const st = data.albums && typeof data.albums === 'object' ? data.albums : {};
  return {
    maxSources: Number.isInteger(st.maxSources) && st.maxSources >= 1 && st.maxSources <= 5 ? st.maxSources : ALBUM_DEFAULTS.maxSources,
    incomplete: ALBUM_INCOMPLETE_MODES.includes(st.incomplete) ? st.incomplete : ALBUM_DEFAULTS.incomplete
  };
}

/** Liste noire des sources en échec : { seconds } = durée pendant laquelle une source fautive n'est plus utilisée (0 = jamais de liste noire). */
const BLACKLIST_DEFAULTS = Object.freeze({ seconds: 30 * 60 });
const BLACKLIST_MAX_SECONDS = 30 * 24 * 3600;
function getBlacklistSettings() {
  const st = data.blacklist && typeof data.blacklist === 'object' ? data.blacklist : {};
  return { seconds: Number.isInteger(st.seconds) && st.seconds >= 0 && st.seconds <= BLACKLIST_MAX_SECONDS ? st.seconds : BLACKLIST_DEFAULTS.seconds };
}

/**
 * Relance automatique des recherches sans résultat (page Téléchargements > Échecs) :
 * { enabled, intervalMinutes (délai entre deux essais), maxAttempts (nombre total d'essais, le premier compris) }.
 */
const RETRY_DEFAULTS = Object.freeze({ enabled: true, intervalMinutes: 360, maxAttempts: 5 });

function getRetrySettings() {
  const stored = data.retry && typeof data.retry === 'object' ? data.retry : {};
  return {
    enabled: typeof stored.enabled === 'boolean' ? stored.enabled : RETRY_DEFAULTS.enabled,
    intervalMinutes: Number.isFinite(stored.intervalMinutes) && stored.intervalMinutes >= 1 ? stored.intervalMinutes : RETRY_DEFAULTS.intervalMinutes,
    maxAttempts: Number.isFinite(stored.maxAttempts) && stored.maxAttempts >= 1 ? stored.maxAttempts : RETRY_DEFAULTS.maxAttempts
  };
}

/** YouTube Music : { videos } = inclure aussi les vidéos (clips, lives, remixes) dans la recherche. Désactivé par défaut. */
const YOUTUBE_DEFAULTS = Object.freeze({ videos: false });

function getYoutubeSettings() {
  const stored = data.youtube && typeof data.youtube === 'object' ? data.youtube : {};
  return { videos: typeof stored.videos === 'boolean' ? stored.videos : YOUTUBE_DEFAULTS.videos };
}

/**
 * Résumé périodique des échecs : { enabled (envoi par mail), email (une ou plusieurs adresses, séparées par des virgules),
 * telegram (envoi par Telegram), telegramTo (identifiants Telegram destinataires, pris parmi les comptes autorisés du bot),
 * every + unit (hours | days | weeks), onlyIfAny (ne rien envoyer s'il n'y a aucun échec) }. Désactivé par défaut.
 * Mail : SMTP (voir mailer.js). Telegram : le bot du site (il ne peut écrire qu'à quelqu'un qui lui a déjà parlé).
 */
const DIGEST_UNITS = { hours: { label: 'heures', min: 1, max: 720, minutes: 60 }, days: { label: 'jours', min: 1, max: 90, minutes: 1440 }, weeks: { label: 'semaines', min: 1, max: 52, minutes: 10080 } };
const DIGEST_DEFAULTS = Object.freeze({ enabled: false, email: '', telegram: false, telegramTo: [], every: 1, unit: 'days', onlyIfAny: true, format: 'html' });
const EMAIL_RE = /^[^\s@<>",;]+@[^\s@<>",;]+\.[^\s@<>",;]+$/;

function getDigestSettings() {
  const st = data.digest && typeof data.digest === 'object' ? data.digest : {};
  const unit = DIGEST_UNITS[st.unit] ? st.unit : DIGEST_DEFAULTS.unit;
  return {
    enabled: typeof st.enabled === 'boolean' ? st.enabled : DIGEST_DEFAULTS.enabled,
    email: typeof st.email === 'string' ? st.email : DIGEST_DEFAULTS.email,
    telegram: st.telegram === true,
    telegramTo: Array.isArray(st.telegramTo) ? st.telegramTo.map(String) : [],
    every: Number.isInteger(st.every) && st.every >= 1 ? st.every : DIGEST_DEFAULTS.every,
    unit,
    onlyIfAny: typeof st.onlyIfAny === 'boolean' ? st.onlyIfAny : DIGEST_DEFAULTS.onlyIfAny,
    format: st.format === 'text' ? 'text' : 'html'
  };
}

/** Le résumé part-il par au moins un moyen (mail coché, ou Telegram coché avec au moins un destinataire) ? */
const digestActive = (d = getDigestSettings()) => Boolean((d.enabled && d.email) || (d.telegram && d.telegramTo.length));

const digestIntervalMs = (d = getDigestSettings()) => d.every * DIGEST_UNITS[d.unit].minutes * 60 * 1000;

/** Liste d'adresses valides saisies séparées par des virgules / points-virgules. */
function parseEmails(value) {
  const list = String(value ?? '').split(/[;,\n]/).map((v) => v.trim()).filter(Boolean);
  if (!list.length) throw new SettingsError('Adresse mail : saisis au moins une adresse.');
  if (list.length > 5) throw new SettingsError('Adresse mail : 5 adresses au maximum.');
  const bad = list.find((a) => a.length > 200 || !EMAIL_RE.test(a));
  if (bad) throw new SettingsError(`Adresse mail invalide : « ${bad.slice(0, 60)} ».`);
  return list;
}

/**
 * Serveur d'envoi (SMTP) saisi dans l'interface ; chaque champ vide retombe sur la variable d'environnement correspondante
 * (SMTP_HOST, SMTP_PORT, SMTP_SECURE, SMTP_USER, SMTP_PASS, SMTP_FROM). Le mot de passe n'est JAMAIS renvoyé à l'interface.
 */
function getSmtpStored() {
  const st = data.smtp && typeof data.smtp === 'object' ? data.smtp : {};
  const str = (v) => (typeof v === 'string' ? v : '');
  return { host: str(st.host), port: Number.isInteger(st.port) ? st.port : 0, secure: ['true', 'false'].includes(st.secure) ? st.secure : '', user: str(st.user), pass: str(st.pass), from: str(st.from) };
}

/** Date du dernier résumé (ms) : mémorisée à part (état, pas un réglage). */
const getDigestLastSent = () => (Number.isFinite(data.digestLastSent) ? data.digestLastSent : 0);
function setDigestLastSent(ts) {
  const previous = data;
  data = { ...data, digestLastSent: ts };
  try { save(); } catch (err) { data = previous; }
}

/**
 * Import par lot : { concurrency } = nombre de lignes cherchées sur Soulseek en même temps (1 à 5, défaut 3). Sert aussi aux relances
 * des échecs. Au-delà de 5, rien n'est plus rapide (slskd fait attendre les recherches en trop) et le réseau Soulseek est plus sollicité.
 * Une ancienne valeur plus haute (6 à 10) est ramenée à 5.
 * { paused } = file mise en pause depuis la page (bouton Pause) : gardé après un redémarrage.
 */
const BATCH_MAX_CONCURRENCY = 5;
const BATCH_DEFAULTS = Object.freeze({ concurrency: 3 });
function getBatchSettings() {
  const st = data.batch && typeof data.batch === 'object' ? data.batch : {};
  return {
    concurrency: Number.isInteger(st.concurrency) && st.concurrency >= 1 ? Math.min(st.concurrency, BATCH_MAX_CONCURRENCY) : BATCH_DEFAULTS.concurrency,
    paused: st.paused === true
  };
}

/** Soulseek : { autoSleep } = déconnecter slskd du réseau Soulseek quand plus personne n'est sur le site (et le reconnecter au retour). Désactivé par défaut. */
const SOULSEEK_DEFAULTS = Object.freeze({ autoSleep: false });

function getSoulseekSettings() {
  const stored = data.soulseek && typeof data.soulseek === 'object' ? data.soulseek : {};
  return { autoSleep: typeof stored.autoSleep === 'boolean' ? stored.autoSleep : SOULSEEK_DEFAULTS.autoSleep };
}

/** Sources de recherche sans API (Bandcamp, Beatport) : { bandcamp, beatport } = interrogées ou non (site ET bot Telegram). Activées par défaut. */
const SEARCH_SOURCES_DEFAULTS = Object.freeze({ bandcamp: true, beatport: true });

function getSearchSources() {
  const stored = data.searchSources && typeof data.searchSources === 'object' ? data.searchSources : {};
  const pick = (name) => (typeof stored[name] === 'boolean' ? stored[name] : SEARCH_SOURCES_DEFAULTS[name]);
  return { bandcamp: pick('bandcamp'), beatport: pick('beatport') };
}

/**
 * Clé de l'API Brave Search (recherche web officielle) : sert à trouver les morceaux Bandcamp, dont la recherche du site refuse les
 * accès automatiques. Saisie dans l'interface (jamais renvoyée), sinon variable BRAVE_SEARCH_API_KEY.
 */
const getBraveSearchKey = () => (typeof data.braveSearchKey === 'string' && data.braveSearchKey) || String(process.env.BRAVE_SEARCH_API_KEY || '').trim();
const braveKeySource = () => (typeof data.braveSearchKey === 'string' && data.braveSearchKey ? 'interface' : (process.env.BRAVE_SEARCH_API_KEY ? 'environnement' : 'aucune'));

/** Couleur d'accentuation (Réglages > Apparence, « #rrggbb ») : celle choisie, sinon le violet par défaut (va avec le thème Nuit violette). */
const DEFAULT_ACCENT = '#e6b6ff';
function getAccent() {
  return typeof data.accent === 'string' && /^#[0-9a-f]{6}$/.test(data.accent) ? data.accent : DEFAULT_ACCENT;
}

/**
 * Style de l'interface (Réglages > Apparence) : « classic » (style d'origine) ou « apple » (voir public/css/apple.css).
 * Celui du profil « Par défaut » ; un profil créé peut avoir le sien (libraryProfiles.setLook), comme la couleur et le nom. Ajouter un style : une entrée ici + ses règles CSS (html[data-style="…"]).
 * Autre choix possible : « theme:<nom> », un thème installé dans le dossier themes/ (voir src/themes.js).
 */
const UI_STYLES = Object.freeze([
  { id: 'apple', label: 'Apple' },
  { id: 'classic', label: 'Classique' }
]);
const DEFAULT_UI_STYLE = 'theme:nuit-violette'; // thème installé fourni avec l'application (themes/nuit-violette) ; absent : style Apple
function getUiStyle() {
  // Thème installé (« theme:… », dossier themes/, voir src/themes.js) : gardé même si son fichier a disparu
  // (il revient tel quel si le fichier est remis ; en attendant, le style Apple s'applique et les Réglages le signalent)
  return UI_STYLES.some((s) => s.id === data.uiStyle) || require('./themes').slugOf(data.uiStyle) ? data.uiStyle : DEFAULT_UI_STYLE;
}

/** Style choisi valide : un style intégré, ou un thème installé présent dans themes/. Message d'erreur sinon. */
function checkUiStyle(value) {
  if (UI_STYLES.some((s) => s.id === value)) return null;
  const themes = require('./themes');
  const slug = themes.slugOf(value);
  if (slug && themes.find(slug)) return null;
  if (slug) return `Thème introuvable : themes/${slug}.css (ou themes/${slug}/theme.css) n'existe plus ou n'est pas lisible.`;
  return `Style inconnu : choisis ${UI_STYLES.map((s) => s.label).join(', ')} ou un thème installé.`;
}

/** Nom affiché dans l'en-tête et l'onglet du navigateur (Réglages > Apparence). */
const DEFAULT_APP_NAME = 'Music App';
const APP_NAME_MAX = 24;
function getAppName() {
  return typeof data.appName === 'string' && data.appName.trim() ? data.appName : DEFAULT_APP_NAME;
}

// =============================================================================
// VALIDATION DES SAISIES
// =============================================================================

const splitList = (value) => (Array.isArray(value) ? value : String(value ?? '').split(/[\s,;]+/)).map((v) => String(v).trim()).filter(Boolean);

function parseChatIds(value) {
  const ids = [...new Set(splitList(value))];
  if (ids.length > 50) throw new SettingsError('Trop d\'identifiants Telegram (50 maximum).');
  for (const id of ids) {
    // Identifiant numérique (négatif pour un groupe ou un canal)
    if (!/^-?\d{1,20}$/.test(id)) throw new SettingsError(`Identifiant Telegram invalide : « ${id} » (des chiffres uniquement, éventuellement précédés de « - »).`);
  }
  return ids;
}

/** Nettoie les infos d'affichage : uniquement pour les identifiants de la liste, textes courts sans caractères de contrôle. */
function parseChatInfo(value, ids) {
  const clean = (v) => String(v ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 100);
  const info = {};
  if (!value || typeof value !== 'object' || Array.isArray(value)) return info;
  for (const id of ids) {
    const item = value[id];
    if (!item || typeof item !== 'object') continue;
    const entry = { name: clean(item.name), username: clean(item.username).replace(/^@/, ''), groupTitle: clean(item.groupTitle) };
    if (entry.name || entry.username || entry.groupTitle) info[id] = entry;
  }
  return info;
}

function parseHosts(value) {
  const hosts = [];
  for (const raw of splitList(value)) {
    let host = raw.toLowerCase();
    if (host.includes('://')) {
      try { host = new URL(host).hostname; } catch (e) { throw new SettingsError(`Adresse invalide : « ${raw} ».`); }
    }
    host = host.replace(/^\*?\./, '').replace(/\.$/, '');
    if (net.isIP(host) || !/^(?=.{1,253}$)([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$/.test(host)) {
      throw new SettingsError(`Nom de site invalide : « ${raw} » (un nom de domaine comme exemple.com, pas une adresse IP).`);
    }
    if (!hosts.includes(host)) hosts.push(host);
  }
  if (hosts.length > 100) throw new SettingsError('Trop de sites autorisés (100 maximum).');
  return hosts;
}

function parseWholeNumber(value, label, min, max) {
  const text = String(value ?? '').trim();
  if (!/^\d+$/.test(text)) throw new SettingsError(`${label} : saisis un nombre entier.`);
  const number = Number(text);
  if (number < min || number > max) throw new SettingsError(`${label} : entre ${min} et ${max}.`);
  return number;
}

/** Vérifie une demande de changement d'authentification et renvoie la valeur à enregistrer. */
function parseAuthChange(change) {
  if (!change || typeof change !== 'object') throw new SettingsError('Demande invalide.');

  if (change.enabled === false) return { enabled: false };

  const user = String(change.user ?? '').trim();
  if (!user) throw new SettingsError('Saisis un identifiant.');
  if (user.length > 64) throw new SettingsError('Identifiant trop long (64 caractères maximum).');
  if (user.includes(':')) throw new SettingsError('L\'identifiant ne peut pas contenir « : ».');

  const password = change.password === undefined || change.password === null ? '' : String(change.password);
  if (password) {
    if (password.length < 8) throw new SettingsError('Mot de passe trop court (8 caractères minimum, 16 ou plus recommandé).');
    if (password.length > 200) throw new SettingsError('Mot de passe trop long (200 caractères maximum).');
    return { user, passwordHash: hashPassword(password) };
  }

  // Pas de nouveau mot de passe : on garde celui déjà enregistré dans l'interface (changement d'identifiant seul)
  if (data.auth && data.auth.passwordHash) return { user, passwordHash: data.auth.passwordHash };
  throw new SettingsError('Saisis un mot de passe.');
}

// =============================================================================
// MODIFICATION
// =============================================================================

/**
 * Applique un ensemble de changements. Une valeur `null` retire le réglage de l'interface (retour au docker-compose).
 * Tout est validé AVANT d'écrire : une saisie invalide ne modifie rien.
 * @param {{ auth?, telegramChatIds?, cspEnforce?, proxyHosts?, cache?, peers?, queueLimit?, queueLimitRetry?, albums?, blacklist?, retry?, youtube?, soulseek?, batch?, digest?, smtp?, braveSearchKey?, searchSources?, accent?, appName? }} patch
 * @returns {string[]} noms des réglages modifiés
 */
function update(patch) {
  const next = { ...data };
  const changed = [];

  if (patch.auth !== undefined) {
    if (patch.auth === null) delete next.auth;
    else next.auth = parseAuthChange(patch.auth);
    changed.push('connexion');
  }

  if (patch.telegramChatIds !== undefined) {
    if (patch.telegramChatIds === null) {
      delete next.telegramChatIds;
      delete next.telegramChatInfo;
    } else {
      next.telegramChatIds = parseChatIds(patch.telegramChatIds);
      // Les infos d'affichage suivent la liste : celles des identifiants retirés disparaissent
      next.telegramChatInfo = parseChatInfo(patch.telegramChatInfo ?? data.telegramChatInfo, next.telegramChatIds);
    }
    changed.push('Telegram');
  }

  if (patch.cspEnforce !== undefined) {
    if (patch.cspEnforce === null) delete next.cspEnforce;
    else if (typeof patch.cspEnforce === 'boolean') next.cspEnforce = patch.cspEnforce;
    else throw new SettingsError('Valeur CSP invalide.');
    changed.push('politique CSP');
  }

  if (patch.proxyHosts !== undefined) {
    if (patch.proxyHosts === null) delete next.proxyHosts;
    else next.proxyHosts = parseHosts(patch.proxyHosts);
    changed.push('sites autorisés');
  }

  if (patch.cache !== undefined) {
    if (patch.cache === null) delete next.cache;
    else {
      next.cache = {
        coverMaxAgeDays: parseWholeNumber(patch.cache.coverMaxAgeDays, 'Durée avant suppression', 0, 3650),
        cleanupIntervalHours: parseWholeNumber(patch.cache.cleanupIntervalHours, 'Fréquence de vérification', 1, 8760)
      };
    }
    changed.push('cache');
  }

  if (patch.peers !== undefined) {
    if (patch.peers === null) delete next.peers;
    else {
      if (!patch.peers || typeof patch.peers !== 'object') throw new SettingsError('Demande invalide.');
      next.peers = {
        queueBasePenalty: parseWholeNumber(patch.peers.queueBasePenalty, 'Pénalité dès qu\'il y a une file', 0, 100000),
        queuePerPlacePenalty: parseWholeNumber(patch.peers.queuePerPlacePenalty, 'Pénalité par place dans la file', 0, 20000),
        speedCapMBs: parseWholeNumber(patch.peers.speedCapMBs, 'Plafond de vitesse', 1, 1000)
      };
    }
    changed.push('choix des peers');
  }

  if (patch.retry !== undefined) {
    if (patch.retry === null) delete next.retry;
    else {
      if (!patch.retry || typeof patch.retry !== 'object') throw new SettingsError('Demande invalide.');
      if (typeof patch.retry.enabled !== 'boolean') throw new SettingsError('Demande invalide.');
      next.retry = {
        enabled: patch.retry.enabled,
        intervalMinutes: parseWholeNumber(patch.retry.intervalMinutes, 'Délai entre deux essais', 5, 43200),
        maxAttempts: parseWholeNumber(patch.retry.maxAttempts, 'Nombre d\'essais', 1, 50)
      };
    }
    changed.push('relance des échecs');
  }

  if (patch.albums !== undefined) {
    if (patch.albums === null) delete next.albums;
    else {
      if (!patch.albums || typeof patch.albums !== 'object' || !ALBUM_INCOMPLETE_MODES.includes(patch.albums.incomplete)) throw new SettingsError('Demande invalide.');
      next.albums = { maxSources: parseWholeNumber(patch.albums.maxSources, 'Sources par album', 1, 5), incomplete: patch.albums.incomplete };
    }
    changed.push('albums');
  }

  if (patch.blacklist !== undefined) {
    if (patch.blacklist === null) delete next.blacklist;
    else {
      if (!patch.blacklist || typeof patch.blacklist !== 'object') throw new SettingsError('Demande invalide.');
      next.blacklist = { seconds: parseWholeNumber(patch.blacklist.seconds, 'Durée de la liste noire', 0, BLACKLIST_MAX_SECONDS) };
    }
    changed.push('liste noire');
  }

  for (const field of Object.values(QUEUE_KINDS)) {
    const q = patch[field];
    if (q === undefined) continue;
    if (q === null) delete next[field];
    else {
      if (!q || typeof q !== 'object' || !QUEUE_LIMIT_MODES.includes(q.mode)) throw new SettingsError('Demande invalide.');
      next[field] = {
        mode: q.mode,
        max: parseWholeNumber(q.max, 'Taille maximale de la file', 0, QUEUE_LIMIT_MAX),
        maxWaitSeconds: q.maxWaitSeconds === undefined ? QUEUE_LIMIT_DEFAULTS.maxWaitSeconds : (() => {
          const value = parseWholeNumber(q.maxWaitSeconds, 'Patience dans la file d\'une source', 0, QUEUE_WAIT_MAX_SECONDS);
          if (value > 0 && value < QUEUE_WAIT_MIN_SECONDS) throw new SettingsError('Patience dans la file d\'une source : 0 (illimitée) ou au moins 10 secondes.');
          return value;
        })()
      };
    }
    changed.push(field === 'queueLimit' ? 'file d\'attente des sources (recherche)' : 'file d\'attente des sources (relances et import par lot)');
  }

  if (patch.youtube !== undefined) {
    if (patch.youtube === null) delete next.youtube;
    else {
      if (!patch.youtube || typeof patch.youtube !== 'object' || typeof patch.youtube.videos !== 'boolean') throw new SettingsError('Demande invalide.');
      next.youtube = { videos: patch.youtube.videos };
    }
    changed.push('YouTube Music');
  }

  if (patch.smtp !== undefined) {
    if (patch.smtp === null) delete next.smtp;
    else {
      const m = patch.smtp;
      if (!m || typeof m !== 'object') throw new SettingsError('Demande invalide.');
      const txt = (v, label, max) => {
        const t = String(v ?? '').trim();
        if (t.length > max || /[\r\n\0]/.test(t)) throw new SettingsError(`${label} : valeur invalide.`);
        return t;
      };
      const old = getSmtpStored();
      const host = txt(m.host, 'Serveur SMTP', 200);
      if (host && !/^[\w.-]+$/.test(host)) throw new SettingsError('Serveur SMTP : nom de domaine ou adresse IP uniquement (ex. smtp.gmail.com).');
      const portText = String(m.port ?? '').trim();
      const from = txt(m.from, 'Adresse d\'expédition', 200);
      if (from && !/^([^<>\r\n]*<)?[^\s@<>",;]+@[^\s@<>",;]+\.[^\s@<>",;]+>?$/.test(from)) throw new SettingsError('Adresse d\'expédition invalide (ex. moi@gmail.com ou Music App <moi@gmail.com>).');
      next.smtp = {
        host,
        port: portText ? parseWholeNumber(portText, 'Port', 1, 65535) : 0,
        secure: ['true', 'false'].includes(m.secure) ? m.secure : '',
        user: txt(m.user, 'Identifiant', 200),
        // mot de passe : vide = on garde l'actuel ; clearPass = on l'efface
        pass: m.clearPass === true ? '' : (String(m.pass ?? '') !== '' ? txt(m.pass, 'Mot de passe', 500) : old.pass),
        from
      };
    }
    changed.push('envoi de mails (SMTP)');
  }

  if (patch.digest !== undefined) {
    if (patch.digest === null) { delete next.digest; delete next.digestLastSent; }
    else {
      const d = patch.digest;
      if (!d || typeof d !== 'object' || typeof d.enabled !== 'boolean' || typeof d.onlyIfAny !== 'boolean') throw new SettingsError('Demande invalide.');
      if (!DIGEST_UNITS[d.unit]) throw new SettingsError('Unité inconnue (heures, jours ou semaines).');
      const u = DIGEST_UNITS[d.unit];
      const emails = String(d.email ?? '').trim() ? parseEmails(d.email) : [];
      if (d.enabled && !emails.length) throw new SettingsError('Adresse mail : saisis au moins une adresse pour activer le résumé.');
      // Telegram : destinataires pris parmi les comptes autorisés du bot
      const telegram = d.telegram === true;
      const allowed = getTelegramChatIds().map(String);
      const tgTo = [...new Set((Array.isArray(d.telegramTo) ? d.telegramTo : []).map((v) => String(v).trim()).filter(Boolean))];
      const unknownTg = tgTo.find((id) => !allowed.includes(id));
      if (unknownTg) throw new SettingsError(`Telegram : « ${unknownTg.slice(0, 30)} » ne fait pas partie des comptes autorisés du bot (Réglages › Sécurité).`);
      if (telegram && !tgTo.length) throw new SettingsError('Telegram : coche au moins un destinataire pour envoyer le résumé par Telegram.');
      next.digest = {
        enabled: d.enabled,
        email: emails.join(', '),
        telegram,
        telegramTo: tgTo,
        every: parseWholeNumber(d.every, 'Fréquence', u.min, u.max),
        unit: d.unit,
        onlyIfAny: d.onlyIfAny,
        format: d.format === 'text' ? 'text' : 'html'
      };
      // Activation (ou changement de fréquence) : le compte à rebours repart de maintenant
      const was = getDigestSettings();
      if (digestActive(next.digest) && (!digestActive(was) || was.every !== next.digest.every || was.unit !== d.unit)) next.digestLastSent = Date.now();
    }
    changed.push('résumé des échecs');
  }

  if (patch.batch !== undefined) {
    if (patch.batch === null) delete next.batch;
    else {
      if (!patch.batch || typeof patch.batch !== 'object') throw new SettingsError('Demande invalide.');
      // Chaque champ est facultatif : changer l'un garde l'autre
      const current = next.batch && typeof next.batch === 'object' ? next.batch : {};
      const batch = {};
      if (patch.batch.concurrency !== undefined) batch.concurrency = parseWholeNumber(patch.batch.concurrency, 'Recherches en parallèle', 1, BATCH_MAX_CONCURRENCY);
      else if (current.concurrency !== undefined) batch.concurrency = current.concurrency;
      if (patch.batch.paused !== undefined) {
        if (typeof patch.batch.paused !== 'boolean') throw new SettingsError('Demande invalide.');
        if (patch.batch.paused) batch.paused = true;
      } else if (current.paused === true) batch.paused = true;
      next.batch = batch;
    }
    changed.push('import par lot');
  }

  if (patch.soulseek !== undefined) {
    if (patch.soulseek === null) delete next.soulseek;
    else {
      if (!patch.soulseek || typeof patch.soulseek !== 'object' || typeof patch.soulseek.autoSleep !== 'boolean') throw new SettingsError('Demande invalide.');
      next.soulseek = { autoSleep: patch.soulseek.autoSleep };
    }
    changed.push('veille automatique de Slskd');
  }

  if (patch.braveSearchKey !== undefined) {
    if (patch.braveSearchKey === null) delete next.braveSearchKey;
    else {
      const key = String(patch.braveSearchKey).trim();
      if (!/^[\w-]{10,200}$/.test(key)) throw new SettingsError('Clé Brave Search invalide (lettres, chiffres, - et _ uniquement).');
      next.braveSearchKey = key;
    }
    changed.push('clé Brave Search');
  }

  if (patch.searchSources !== undefined) {
    if (patch.searchSources === null) delete next.searchSources;
    else {
      const given = patch.searchSources;
      if (!given || typeof given !== 'object' || typeof given.bandcamp !== 'boolean' || typeof given.beatport !== 'boolean') throw new SettingsError('Demande invalide.');
      next.searchSources = { bandcamp: given.bandcamp, beatport: given.beatport };
    }
    changed.push('sources de recherche');
  }

  if (patch.accent !== undefined) {
    if (patch.accent === null) delete next.accent;
    else {
      if (typeof patch.accent !== 'string') throw new SettingsError('Couleur invalide : saisis un code comme #FF6A1F (6 chiffres ou lettres de A à F).');
      let hex = patch.accent.trim().replace(/^#/, '').toLowerCase();
      if (/^[0-9a-f]{3}$/.test(hex)) hex = hex.split('').map((c) => c + c).join('');
      if (!/^[0-9a-f]{6}$/.test(hex)) throw new SettingsError('Couleur invalide : saisis un code comme #FF6A1F (6 chiffres ou lettres de A à F).');
      if (`#${hex}` === DEFAULT_ACCENT) delete next.accent; else next.accent = `#${hex}`;
    }
    changed.push('couleur d\'accentuation');
  }

  if (patch.appName !== undefined) {
    if (patch.appName === null) delete next.appName;
    else {
      if (typeof patch.appName !== 'string') throw new SettingsError(`Nom invalide : saisis entre 1 et ${APP_NAME_MAX} caractères.`);
      // Caractères de contrôle retirés, espaces multiples réduits ; le nom est affiché en texte simple (jamais interprété comme du HTML)
      const name = patch.appName.replace(/[\u0000-\u001f\u007f]/g, '').replace(/\s+/g, ' ').trim();
      const length = Array.from(name).length;
      if (length < 1 || length > APP_NAME_MAX) throw new SettingsError(`Nom invalide : saisis entre 1 et ${APP_NAME_MAX} caractères.`);
      if (name === DEFAULT_APP_NAME) delete next.appName; else next.appName = name;
    }
    changed.push('nom de l\'application');
  }

  if (patch.uiStyle !== undefined) {
    if (patch.uiStyle === null) delete next.uiStyle;
    else {
      const problem = checkUiStyle(patch.uiStyle);
      if (problem) throw new SettingsError(problem);
      if (patch.uiStyle === DEFAULT_UI_STYLE) delete next.uiStyle; else next.uiStyle = patch.uiStyle;
    }
    changed.push('style de l\'interface');
  }

  const previous = data;
  data = next;
  authCache = null;
  try {
    save();
  } catch (err) {
    data = previous; // écriture impossible (droits, disque plein…) : on garde l'état d'avant, en mémoire aussi
    authCache = null;
    throw new SettingsError(`Impossible d'enregistrer les réglages (${err.message}).`);
  }
  return changed;
}

/**
 * Retient le nom / @pseudo d'un identifiant autorisé quand il écrit au bot (pour l'afficher dans la page Réglages).
 * N'écrit sur le disque que si quelque chose change. Ne lève jamais d'exception.
 */
function rememberTelegramInfo(id, info) {
  try {
    id = String(id);
    if (!getTelegramChatIds().includes(id)) return;
    const [entry] = Object.values(parseChatInfo({ [id]: info }, [id]));
    if (!entry) return;
    const known = getTelegramChatInfo()[id];
    if (known && known.name === entry.name && known.username === entry.username && known.groupTitle === entry.groupTitle) return;
    // Liste venant du docker-compose : on mémorise quand même les infos, sans transformer la liste en réglage de l'interface
    const previous = data;
    data = { ...data, telegramChatInfo: { ...getTelegramChatInfo(), [id]: entry } };
    try { save(); } catch (err) { data = previous; }
  } catch (err) { /* purement informatif */ }
}

// =============================================================================
// DESCRIPTION POUR L'INTERFACE (jamais de mot de passe ni d'empreinte)
// =============================================================================

const sourceOf = (key) => (data[key] !== undefined ? 'interface' : 'environnement');

function describe() {
  const auth = getAuth();
  const envHasAuth = Boolean(config.AUTH_USER && config.AUTH_PASSWORD);
  return {
    auth: {
      enabled: auth.enabled,
      user: auth.user || (data.auth && data.auth.user) || config.AUTH_USER || '',
      source: auth.source,
      hasEnvCredentials: envHasAuth,
      hasStoredPassword: Boolean(data.auth && data.auth.passwordHash)
    },
    telegram: {
      chatIds: getTelegramChatIds(),
      chatInfo: getTelegramChatInfo(),
      source: sourceOf('telegramChatIds')
    },
    csp: {
      enforce: getCspEnforce(),
      source: sourceOf('cspEnforce')
    },
    proxyHosts: {
      custom: getProxyHosts(),
      source: sourceOf('proxyHosts')
    },
    trustProxy: config.TRUST_PROXY || '',
    cache: {
      ...getCacheSettings(),
      source: data.cache !== undefined ? 'interface' : 'environnement'
    },
    appearance: {
      accent: getAccent(),
      defaultAccent: DEFAULT_ACCENT,
      source: data.accent !== undefined ? 'interface' : 'défaut',
      appName: getAppName(),
      defaultAppName: DEFAULT_APP_NAME,
      appNameMax: APP_NAME_MAX,
      appNameSource: data.appName !== undefined ? 'interface' : 'défaut',
      uiStyle: getUiStyle(),
      uiStyleSource: data.uiStyle !== undefined ? 'interface' : 'défaut',
      uiStyles: UI_STYLES,
      defaultUiStyle: DEFAULT_UI_STYLE,
      // Thèmes installés (dossier themes/) : relus à chaque ouverture des Réglages
      installedThemes: require('./themes').scan()
    },
    retry: {
      ...getRetrySettings(),
      defaults: { ...RETRY_DEFAULTS },
      source: data.retry !== undefined ? 'interface' : 'défaut'
    },
    albums: {
      ...getAlbumSettings(),
      defaults: { ...ALBUM_DEFAULTS },
      source: data.albums !== undefined ? 'interface' : 'défaut'
    },
    blacklist: {
      ...getBlacklistSettings(),
      defaults: { ...BLACKLIST_DEFAULTS },
      limits: { maxSeconds: BLACKLIST_MAX_SECONDS },
      source: data.blacklist !== undefined ? 'interface' : 'défaut'
    },
    queueLimit: {
      ...getQueueLimitSettings('direct'),
      defaults: { ...QUEUE_LIMIT_DEFAULTS },
      limits: { max: QUEUE_LIMIT_MAX, minWaitSeconds: QUEUE_WAIT_MIN_SECONDS, maxWaitSeconds: QUEUE_WAIT_MAX_SECONDS },
      source: data.queueLimit !== undefined ? 'interface' : 'défaut'
    },
    queueLimitRetry: {
      ...getQueueLimitSettings('retry'),
      defaults: { ...QUEUE_LIMIT_DEFAULTS },
      limits: { max: QUEUE_LIMIT_MAX, minWaitSeconds: QUEUE_WAIT_MIN_SECONDS, maxWaitSeconds: QUEUE_WAIT_MAX_SECONDS },
      source: data.queueLimitRetry !== undefined ? 'interface' : 'défaut'
    },
    youtube: {
      ...getYoutubeSettings(),
      defaults: { ...YOUTUBE_DEFAULTS },
      source: data.youtube !== undefined ? 'interface' : 'défaut'
    },
    smtp: (() => {
      const st = getSmtpStored();
      return { host: st.host, port: st.port || '', secure: st.secure, user: st.user, from: st.from, hasPass: Boolean(st.pass), source: data.smtp !== undefined ? 'interface' : 'environnement' };
    })(),
    digest: {
      ...getDigestSettings(),
      lastSentAt: getDigestLastSent() || null,
      units: Object.fromEntries(Object.entries(DIGEST_UNITS).map(([k, v]) => [k, { label: v.label, min: v.min, max: v.max }])),
      defaults: { ...DIGEST_DEFAULTS },
      source: data.digest !== undefined ? 'interface' : 'défaut'
    },
    soulseek: {
      ...getSoulseekSettings(),
      defaults: { ...SOULSEEK_DEFAULTS },
      source: data.soulseek !== undefined ? 'interface' : 'défaut'
    },
    braveSearch: { configured: Boolean(getBraveSearchKey()), source: braveKeySource() },
    searchSources: {
      ...getSearchSources(),
      defaults: { ...SEARCH_SOURCES_DEFAULTS },
      source: data.searchSources !== undefined ? 'interface' : 'défaut'
    },
    peers: {
      ...getPeerSettings(),
      defaults: { ...PEER_DEFAULTS },
      source: data.peers !== undefined ? 'interface' : 'défaut'
    }
  };
}

// =============================================================================
// CLÉS D'API : accès d'autres applications (ex. fadarr) à l'API externe /api/ext/v1
// =============================================================================

/**
 * Une clé = { id, name, hash (SHA-256 de la clé : la clé elle-même n'est jamais gardée), hint (4 derniers caractères),
 * profileId (profil de bibliothèque où ranger ce qu'elle télécharge ; null = profil actif), createdAt, lastUsedAt }.
 * La clé complète n'est montrée qu'une fois, à sa création.
 */
const API_KEYS_MAX = 10;
const API_KEY_PREFIX = 'mak_';
const apiKeysStored = () => (Array.isArray(data.apiKeys) ? data.apiKeys.filter((k) => k && typeof k.id === 'string' && typeof k.hash === 'string') : []);
const apiKeyPublic = (k) => ({ id: k.id, name: k.name, hint: k.hint, profileId: k.profileId || null, createdAt: k.createdAt, lastUsedAt: k.lastUsedAt || null });

function listApiKeys() {
  return apiKeysStored().map(apiKeyPublic);
}

/** Crée une clé. @returns {{ key: string, entry: object }} key : la clé complète, à montrer une seule fois */
function createApiKey({ name, profileId } = {}) {
  const clean = String(name ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 40);
  if (!clean) throw new SettingsError('Donne un nom à la clé (ex. « fadarr »).');
  const keys = apiKeysStored();
  if (keys.length >= API_KEYS_MAX) throw new SettingsError(`${API_KEYS_MAX} clés au maximum : supprimes-en une.`);
  if (keys.some((k) => k.name.toLowerCase() === clean.toLowerCase())) throw new SettingsError('Une clé porte déjà ce nom.');
  const pid = profileId ? String(profileId) : null;
  if (pid && !require('./libraryProfiles').byId(pid)) throw new SettingsError('Profil de bibliothèque inconnu.');
  const key = API_KEY_PREFIX + crypto.randomBytes(24).toString('base64url');
  const entry = { id: crypto.randomBytes(6).toString('hex'), name: clean, hash: crypto.createHash('sha256').update(key).digest('hex'), hint: key.slice(-4), profileId: pid, createdAt: Date.now(), lastUsedAt: null };
  const previous = data;
  data = { ...data, apiKeys: [...keys, entry] };
  try { save(); } catch (err) { data = previous; throw new SettingsError(`Impossible d'enregistrer la clé (${err.message}).`); }
  return { key, entry: apiKeyPublic(entry) };
}

/** Change le profil d'une clé existante. */
function setApiKeyProfile(id, profileId) {
  const keys = apiKeysStored();
  const k = keys.find((x) => x.id === id);
  if (!k) throw new SettingsError('Clé introuvable.');
  const pid = profileId ? String(profileId) : null;
  if (pid && !require('./libraryProfiles').byId(pid)) throw new SettingsError('Profil de bibliothèque inconnu.');
  const previous = data;
  data = { ...data, apiKeys: keys.map((x) => (x.id === id ? { ...x, profileId: pid } : x)) };
  try { save(); } catch (err) { data = previous; throw new SettingsError(`Impossible d'enregistrer (${err.message}).`); }
}

function deleteApiKey(id) {
  const keys = apiKeysStored();
  if (!keys.some((k) => k.id === id)) throw new SettingsError('Clé introuvable.');
  const previous = data;
  data = { ...data, apiKeys: keys.filter((k) => k.id !== id) };
  try { save(); } catch (err) { data = previous; throw new SettingsError(`Impossible d'enregistrer (${err.message}).`); }
}

/** Retrouve la clé présentée (comparaison à temps constant), ou null. Note la date d'utilisation (au plus toutes les 5 min). */
function findApiKey(raw) {
  const value = String(raw || '');
  if (!value.startsWith(API_KEY_PREFIX) || value.length > 200) return null;
  const digest = crypto.createHash('sha256').update(value).digest();
  const match = apiKeysStored().find((k) => {
    const stored = Buffer.from(k.hash, 'hex');
    return stored.length === digest.length && crypto.timingSafeEqual(stored, digest);
  });
  if (!match) return null;
  if (!match.lastUsedAt || Date.now() - match.lastUsedAt > 5 * 60 * 1000) {
    const previous = data;
    data = { ...data, apiKeys: apiKeysStored().map((k) => (k.id === match.id ? { ...k, lastUsedAt: Date.now() } : k)) };
    try { save(); } catch (err) { data = previous; }
  }
  return apiKeyPublic(match);
}

module.exports = {
  SettingsError,
  listApiKeys,
  createApiKey,
  setApiKeyProfile,
  deleteApiKey,
  findApiKey,
  SETTINGS_FILE,
  getAuth,
  getSessionSecret,
  sessionSecretSource,
  getTelegramChatIds,
  getTelegramChatInfo,
  rememberTelegramInfo,
  getCspEnforce,
  getProxyHosts,
  getCacheSettings,
  getPeerSettings,
  getRetrySettings,
  getYoutubeSettings,
  getQueueLimitSettings,
  getAlbumSettings,
  getBlacklistSettings,
  getSoulseekSettings,
  getBatchSettings,
  getDigestSettings,
  getCoreView,
  setCore,
  isSetupDone,
  markSetupDone,
  getBraveSearchKey,
  getSmtpStored,
  digestIntervalMs,
  digestActive,
  parseEmails,
  getDigestLastSent,
  setDigestLastSent,
  getSearchSources,
  getAccent,
  getAppName,
  getUiStyle,
  checkUiStyle,
  UI_STYLES,
  DEFAULT_UI_STYLE,
  update,
  describe
};
