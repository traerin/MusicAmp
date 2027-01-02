/**
 * Réglages modifiables depuis l'interface (roue crantée) : sécurité et nettoyage du cache.
 *
 * Chaque réglage a deux sources possibles :
 *   1. l'interface    → enregistré dans data/settings.json (dossier du projet, conservé entre deux redémarrages)
 *   2. l'environnement → variables du docker-compose / .env (AUTH_USER, TELEGRAM_ALLOWED_CHAT_IDS…), lues par config.js
 * Un réglage enregistré dans l'interface PRIME sur le docker-compose ; « Revenir au docker-compose » le retire.
 *
 * Le mot de passe saisi dans l'interface n'est jamais stocké en clair : seule son empreinte (scrypt, salée) est écrite.
 * Le secret qui signe les défis anti-robot de la page de connexion (si AUTH_SECRET n'est pas défini) est créé automatiquement et gardé ici aussi.
 * En cas de blocage (mot de passe oublié) : supprimer data/settings.json puis redémarrer le conteneur.
 *
 * Les valeurs sont relues à chaque requête / message : aucun redémarrage n'est nécessaire après un changement.
 */
const i18n = require('./i18n');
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
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : { authLost: true };
  } catch (err) {
    if (err instanceof SyntaxError) {
      // Fichier corrompu : on en garde une copie avant qu'il soit réécrit (secret de session automatique, un réglage…)
      const backup = `${SETTINGS_FILE}.illisible-${Date.now()}`;
      try { fs.copyFileSync(SETTINGS_FILE, backup); fs.chmodSync(backup, 0o600); } catch (e) { /* copie impossible : sans importance */ }
      log(`${i18n.t('log.settings_ignored_x_is_corrupted_x', SETTINGS_FILE, err.message, backup)}`);
    } else if (err.code !== 'ENOENT') {
      log(`${i18n.t('log.settings_ignored_x_can_t_be', SETTINGS_FILE, err.message)}`);
    }
    // Réglages perdus, donc mot de passe perdu aussi : le site ne doit pas s'ouvrir à tous pour autant (voir getAuth). Gardé dans le fichier
    // s'il est réécrit, effacé dès que la connexion est réglée à nouveau.
    return err.code === 'ENOENT' ? {} : { authLost: true };
  }
}

let data = load();

// Première installation, ou réglages perdus ? Décidé à la fin de ce fichier (decideInstall), voir src/installState.js
const install = require('./installState');
const blank = Object.keys(data).length === 0; // settings.json absent, ou {}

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
  mediaServer: ['MEDIA_SERVER', 'config'],
  jellyfinUrl: ['JELLYFIN_URL', 'config'],
  jellyfinApiKey: ['JELLYFIN_API_KEY', 'config'],
  jellyfinLibraryId: ['JELLYFIN_LIBRARY_ID', 'config'],
  jellyfinUserId: ['JELLYFIN_USER_ID', 'config'],
  embyUrl: ['EMBY_URL', 'config'],
  embyApiKey: ['EMBY_API_KEY', 'config'],
  embyLibraryId: ['EMBY_LIBRARY_ID', 'config'],
  embyUserId: ['EMBY_USER_ID', 'config'],
  navidromeUrl: ['NAVIDROME_URL', 'config'],
  navidromeUser: ['NAVIDROME_USER', 'config'],
  navidromePassword: ['NAVIDROME_PASSWORD', 'config'],
  navidromeLibraryId: ['NAVIDROME_LIBRARY_ID', 'config'],
  telegramToken: ['TELEGRAM_TOKEN', 'env'],
  beatportUsername: ['BEATPORT_USERNAME', 'env'],
  beatportPassword: ['BEATPORT_PASSWORD', 'env']
};
const CORE_SECRETS = new Set(['slskdApiKey', 'plexToken', 'jellyfinApiKey', 'embyApiKey', 'navidromePassword', 'telegramToken', 'beatportPassword']);
// Valeurs d'origine (docker-compose / valeurs par défaut), avant tout réglage de l'interface
const ORIGINAL = Object.fromEntries(Object.entries(CORE_FIELDS).map(([field, [name, where]]) =>
  [field, where === 'config' ? String(config[name] ?? '') : String(process.env[name] || (name === 'TELEGRAM_TOKEN' ? process.env.TELEGRAM_BOT_TOKEN || '' : ''))]));
// Installation déjà en service avant l'assistant : clé slskd dans le docker-compose, ou un historique de téléchargements existe
// (sauf installation « gérée » par installer.sh : la clé slskd y est fournie dès le départ, l'assistant reste nécessaire)
const MANAGED_INSTALL = process.env.MUSICAMP_MANAGED === '1' || process.env.MUSIC_APP_MANAGED === '1'; // ancien nom : installations d'avant la 2.0
const LEGACY_HISTORY = fs.existsSync(process.env.DOWNLOAD_HISTORY_FILE || path.join(path.dirname(SETTINGS_FILE), 'download-history.json'));
const LEGACY_INSTALL = !MANAGED_INSTALL && (Boolean(String(process.env.SLSKD_API_KEY || '').trim())
  || LEGACY_HISTORY);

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
    if (text.length > 500 || /[\r\n\0]/.test(text)) throw new SettingsError(`${i18n.t('server.invalid_value_x', field)}`);
    if (text) next[field] = text; else delete next[field];
  }
  const previous = data;
  data = { ...data, core: next };
  try { save(); } catch (err) { data = previous; throw new SettingsError(`${i18n.t('server.unable_to_save_the_settings_x', err.message)}`); }
  applyCore();
}

/**
 * Installation terminée ? Oui si l'assistant a été mené à son terme, ou pour une installation existante configurée par le
 * docker-compose (clé d'API slskd présente) : l'assistant ne s'impose qu'aux nouvelles installations.
 */
const isSetupDone = () => (data.setup && typeof data.setup === 'object' ? data.setup.done === true : LEGACY_INSTALL && install.get() !== 'new');
/** Installation neuve déjà réglée par le docker-compose (slskd, dossiers…) : l'assistant ne demande que le compte. */
const setupAccountOnly = () => LEGACY_INSTALL && !isSetupDone();

function markSetupDone() {
  const previous = data;
  // Les tutoriels pas à pas s'ouvriront à la première visite de leur page (voir getTutorialState)
  data = { ...data, setup: { done: true, at: new Date().toISOString() }, tutorial: { pending: true, seen: [] } };
  try { save(); } catch (err) { data = previous; throw new SettingsError(`${i18n.t('server.unable_to_save_the_settings_x', err.message)}`); }
}

/**
 * Tutoriels pas à pas (public/js/tutorial.js) : un par page (home, downloads, import, tools), chacun montré à la première
 * visite de sa page après l'assistant d'installation. Une installation existante (mise à jour) ne les voit pas d'elle-même :
 * ils se lancent depuis Réglages › Apparence. seen : tours déjà vus (terminés ou fermés).
 */
const TUTORIAL_TOURS = ['home', 'downloads', 'import', 'tools'];
function getTutorialState() {
  const t = data.tutorial || {};
  const seen = Array.isArray(t.seen) ? t.seen.filter((x) => TUTORIAL_TOURS.includes(x)) : [];
  // Lecteur : montré une fois à sa première ouverture, même sur une installation existante (player: true = déjà vu)
  return { pending: t.pending === true, seen, player: t.player === true };
}

/** Un tour vu (terminé ou fermé) : il ne s'ouvre plus de lui-même. Tous vus : plus rien en attente. */
function markTutorialDone(tour) {
  if (tour === 'player') { // champ ajouté, rien d'autre ne change
    if ((data.tutorial || {}).player === true) return;
    const previous = data;
    data = { ...data, tutorial: { ...(data.tutorial || {}), player: true } };
    try { save(); } catch (err) { data = previous; throw new SettingsError(`${i18n.t('server.unable_to_save_the_settings_x', err.message)}`); }
    return;
  }
  const state = getTutorialState();
  if (!state.pending) return;
  const name = TUTORIAL_TOURS.includes(tour) ? tour : 'home';
  const seen = [...new Set([...state.seen, name])];
  const previous = data;
  const all = TUTORIAL_TOURS.every((x) => seen.includes(x));
  const player = (data.tutorial || {}).player === true ? { player: true } : {};
  data = { ...data, tutorial: all ? { pending: false, seen, at: new Date().toISOString(), ...player } : { pending: true, seen, ...player } };
  try { save(); } catch (err) { data = previous; throw new SettingsError(`${i18n.t('server.unable_to_save_the_settings_x', err.message)}`); }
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
    log(i18n.t('log.session_secret_created_automatically_saved_in'));
  } catch (err) {
    data = previous;
    authCache = null;
    temporarySecret = secret;
    log(`${i18n.t('log.session_secret_can_t_be_saved', err.message)}`);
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
 *             check?: (user: string, password: string) => boolean, locked?: 'lost'|'required'|'missing'|'setup' }}
 *   `locked` : une connexion est attendue mais aucun identifiant n'est utilisable ; personne n'entre (security.js explique quoi faire).
 *   `fingerprint` : empreinte propre aux identifiants enregistrés dans l'interface (vide pour ceux du docker-compose) ;
 *   elle entre dans la signature des cookies de session, donc changer de mot de passe déconnecte les anciennes sessions.
 */
function getAuth() {
  if (authCache) return authCache;
  const stored = data.auth;

  // AUTH_RESET : récupération d'accès, les identifiants de la page Réglages sont ignorés (voir config.js)
  if (stored && typeof stored === 'object' && !(config.AUTH_RESET && config.AUTH_USER && config.AUTH_PASSWORD)) {
    if (stored.enabled === false) {
      authCache = config.AUTH_REQUIRED ? lockedAuth('required') : { enabled: false, source: 'interface' };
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

  // Identifiants retirés du docker-compose alors qu'une connexion servait : verrouillé, sauf si AUTH_REQUIRED=false dit que c'est voulu
  const missing = data.twoFactor === true || (install.get() === 'on' && !config.AUTH_OPTIONAL);
  const why = data.authLost ? 'lost' : config.AUTH_REQUIRED ? 'required' : missing ? 'missing' : install.get() === 'new' ? 'setup' : '';
  authCache = why ? lockedAuth(why) : { enabled: false, source: 'aucun' };
  return authCache;
}
const lockedAuth = (why) => ({ enabled: true, locked: why, source: 'aucun', user: '', fingerprint: `locked:${why}`, check: () => false });

/** Second facteur attendu ? (repère à côté de two-factor.json, voir src/twoFactor.js) */
const twoFactorExpected = () => data.twoFactor === true;
function setTwoFactorExpected(on) {
  if (twoFactorExpected() === Boolean(on)) return;
  const previous = data; data = { ...data }; if (on) data.twoFactor = true; else delete data.twoFactor;
  try { save(); } catch (err) { data = previous; authCache = null; throw new SettingsError(`${i18n.t('server.unable_to_save_the_settings_x', err.message)}`); }
}

const withCredentials = () => Boolean((data.auth && data.auth.user && data.auth.passwordHash) || (config.AUTH_USER && config.AUTH_PASSWORD));
/** Le témoin suit ce qui est réglé : identifiants → on, « sans mot de passe » choisi → open. */
function syncInstall() { if (withCredentials()) install.set('on'); else if (data.auth && data.auth.enabled === false) install.set('open'); }
const hasList = (value) => Array.isArray(value);
/** Liste d'autorisés vide : le bot répond-il quand même à tout le monde ? Non par défaut. */
const isTelegramOpen = () => data.telegramOpen === true;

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
/**
 * Taille maximale d'un fichier (ou d'une archive) envoyé depuis l'ordinateur, en Mo. Choisie dans l'assistant d'installation
 * ou dans Réglages › Téléchargements, parmi UPLOAD_MAX_CHOICES ; la variable d'environnement UPLOAD_MAX_MB, si elle est
 * définie, l'emporte (installations qui la mettaient déjà dans leur docker-compose).
 */
const UPLOAD_MAX_CHOICES = [512, 1024, 2048, 4096, 8192];
const UPLOAD_MAX_DEFAULT = 2048;
function getUploadMaxMb() {
  const env = Number(process.env.UPLOAD_MAX_MB);
  if (Number.isFinite(env) && env > 0) return { mb: Math.round(env), source: 'environnement' };
  if (UPLOAD_MAX_CHOICES.includes(data.uploadMaxMb)) return { mb: data.uploadMaxMb, source: 'interface' };
  return { mb: UPLOAD_MAX_DEFAULT, source: 'défaut' };
}

function getCacheSettings() {
  const stored = data.cache && typeof data.cache === 'object' ? data.cache : {};
  return {
    coverMaxAgeDays: Number.isFinite(stored.coverMaxAgeDays) ? stored.coverMaxAgeDays : numberFromEnv('COVER_CACHE_MAX_AGE_DAYS', DEFAULT_COVER_MAX_AGE_DAYS),
    cleanupIntervalHours: Number.isFinite(stored.cleanupIntervalHours) && stored.cleanupIntervalHours > 0
      ? stored.cleanupIntervalHours
      : (numberFromEnv('COVER_CLEANUP_INTERVAL_HOURS', DEFAULT_CLEANUP_INTERVAL_HOURS) || DEFAULT_CLEANUP_INTERVAL_HOURS)
  };
}

/** Choix du peer Soulseek : pénalités de file d'attente et plafond de vitesse (voir scorePeer dans downloads/selection.js). */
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
// schedule : « progressive » = délais qui s'allongent (voir failedStore.retryDelayMinutes), « fixed » = intervalMinutes à chaque fois.
// unlimited : relancer sans limite d'essais (maxAttempts ignoré).
const RETRY_DEFAULTS = Object.freeze({ enabled: true, intervalMinutes: 360, maxAttempts: 5, schedule: 'progressive', unlimited: false });

function getRetrySettings() {
  const stored = data.retry && typeof data.retry === 'object' ? data.retry : {};
  return {
    enabled: typeof stored.enabled === 'boolean' ? stored.enabled : RETRY_DEFAULTS.enabled,
    intervalMinutes: Number.isFinite(stored.intervalMinutes) && stored.intervalMinutes >= 1 ? stored.intervalMinutes : RETRY_DEFAULTS.intervalMinutes,
    maxAttempts: Number.isFinite(stored.maxAttempts) && stored.maxAttempts >= 1 ? stored.maxAttempts : RETRY_DEFAULTS.maxAttempts,
    schedule: stored.schedule === 'fixed' ? 'fixed' : RETRY_DEFAULTS.schedule,
    unlimited: typeof stored.unlimited === 'boolean' ? stored.unlimited : RETRY_DEFAULTS.unlimited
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
  if (!list.length) throw new SettingsError(i18n.t('server.email_address_enter_at_least_one_2'));
  if (list.length > 5) throw new SettingsError(i18n.t('server.email_address_5_addresses_maximum'));
  const bad = list.find((a) => a.length > 200 || !EMAIL_RE.test(a));
  if (bad) throw new SettingsError(`${i18n.t('server.invalid_email_address_x', bad.slice(0, 60))}`);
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

/** Clé de l'API Last.fm (facultative ; réservée aux abonnés Last.fm Pro) : artistes et titres proches, pour « Recommandés pour toi ». Jamais renvoyée. Sinon LASTFM_API_KEY. */
const getLastfmKey = () => (typeof data.lastfmKey === 'string' && data.lastfmKey) || String(process.env.LASTFM_API_KEY || '').trim();
const lastfmKeySource = () => (typeof data.lastfmKey === 'string' && data.lastfmKey ? 'interface' : (process.env.LASTFM_API_KEY ? 'environnement' : 'aucune'));
/** D'où viennent les artistes proches : 'both' (par défaut), 'lastfm' ou 'deezer'. */
const DISCOVERY_SOURCES = ['both', 'lastfm', 'deezer'];
const getDiscoverySource = () => (DISCOVERY_SOURCES.includes(data.discoverySource) ? data.discoverySource : 'both');
/** Part de nouveautés dans les recommandations : 'auto' (elles passent devant, sans proportion fixe) ou un pourcentage ; âge d'une nouveauté, en mois. */
const DISCOVERY_FRESH = ['auto', 0, 25, 50, 75, 100]; const DISCOVERY_MONTHS = [0.25, 1, 3, 6, 12]; // 0.25 : une semaine
const getDiscoveryFresh = () => (DISCOVERY_FRESH.includes(data.discoveryFresh) ? data.discoveryFresh : 'auto');
const getDiscoveryMonths = () => (DISCOVERY_MONTHS.includes(data.discoveryMonths) ? data.discoveryMonths : 12);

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
/**
 * Langue de l'interface (fichiers du dossier lang/, voir src/i18n.js), pour toute l'installation. Sans réglage : anglais
 * pour une nouvelle installation, français pour une installation faite avant les langues (elle ne change pas).
 */
function getLanguage() {
  if (typeof data.language === 'string' && /^[a-z]{2,3}(?:-[A-Z]{2})?$/.test(data.language)) return data.language;
  return isSetupDone() ? 'fr' : 'en';
}
function parseLanguage(value) {
  const code = String(value || '');
  if (!require('./i18n').has(code)) throw new SettingsError(require('./i18n').t('settings.unknown_language', code));
  return code;
}

/** Format des dates de l'interface (public/js/date-format.js), pour toute l'installation. */
const DATE_FORMATS = require('../public/js/date-format').FORMATS;
const getDateFormat = () => (DATE_FORMATS.includes(data.dateFormat) ? data.dateFormat : 'auto');
function parseDateFormat(value) {
  if (!DATE_FORMATS.includes(value)) throw new SettingsError(require('./i18n').t('settings.unknown_date_format'));
  return value;
}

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
const DEFAULT_APP_NAME = 'MusicAmp';
const APP_NAME_MAX = 24;
/**
 * Apparence de l'interface, la même sur tous les appareils (enregistrée ici, recopiée sur chaque appareil à l'ouverture) :
 *   site   : mode clair / sombre du site { mode: light | dark, auto: { on, day: "HH:MM", night: "HH:MM" } }
 *   lock   : cadenas du lecteur (true : le lecteur suit le site ; false : il a son propre thème et son propre mode)
 *   player : thème et mode du lecteur quand le cadenas est ouvert { style: id de style ou de thème installé | null, mode, auto }
 * (Le style du site lui-même est uiStyle, par profil de bibliothèque.)
 */
const LOOK_TIME = /^([01]\d|2[0-3]):[0-5]\d$/;
const LOOK_MODE_DEFAULT = Object.freeze({ mode: 'light', auto: Object.freeze({ on: false, day: '07:00', night: '20:00' }) });
function lookMode(v) {
  const m = v && typeof v === 'object' ? v : {};
  const a = m.auto && typeof m.auto === 'object' ? m.auto : {};
  return { mode: m.mode === 'dark' ? 'dark' : 'light', auto: { on: a.on === true, day: LOOK_TIME.test(a.day) ? a.day : LOOK_MODE_DEFAULT.auto.day, night: LOOK_TIME.test(a.night) ? a.night : LOOK_MODE_DEFAULT.auto.night } };
}
function getLook() {
  const l = data.look && typeof data.look === 'object' ? data.look : {};
  const p = l.player && typeof l.player === 'object' ? l.player : {};
  return { saved: Boolean(data.look), site: lookMode(l.site), lock: l.lock !== false, player: { style: typeof p.style === 'string' && p.style ? p.style : null, ...lookMode(p) } };
}
/** Préférences du lecteur partagées entre appareils (mode gaucher, lecture automatique). Le volume, la file en cours et la
 *  musique hors ligne restent propres à chaque appareil. */
const PLAYER_PREFS_DEFAULT = Object.freeze({ lefty: false, autoplay: true, showMissing: true, downloadBadge: true, homeHidden: [], homeOrder: [] }); // showMissing : albums et morceaux qu'on n'a pas, grisés ; downloadBadge : nombre de téléchargements en cours, dans le menu
/** Rangées de l'accueil du lecteur qu'on peut masquer (homeHidden : celles masquées). */
const HOME_ROWS = ['played', 'playlists', 'recent', 'random', 'news', 'latest', 'reco', 'yearago', 'mixstyle', 'mixenergy'];
const homeHiddenOf = (v) => (Array.isArray(v) ? [...new Set(v.map(String).filter((x) => HOME_ROWS.includes(x)))] : null);
/** Ordre des rangées (homeOrder) : celles qu'on a placées ; le lecteur met les autres (nouvelles rangées) à leur place par défaut. */
const homeOrderOf = homeHiddenOf;
function parsePlayerPrefs(value) {
  if (!value || typeof value !== 'object') throw new SettingsError(i18n.t('server.invalid_player_preferences'));
  const cur = getPlayerPrefs();
  const pick = (k) => (typeof value[k] === 'boolean' ? value[k] : cur[k]);
  return { lefty: pick('lefty'), autoplay: pick('autoplay'), showMissing: pick('showMissing'), downloadBadge: pick('downloadBadge'), homeHidden: homeHiddenOf(value.homeHidden) || cur.homeHidden, homeOrder: homeOrderOf(value.homeOrder) || cur.homeOrder };
}
function getPlayerPrefs() {
  const p = data.playerPrefs && typeof data.playerPrefs === 'object' ? data.playerPrefs : {};
  const pick = (k) => (typeof p[k] === 'boolean' ? p[k] : PLAYER_PREFS_DEFAULT[k]);
  return { lefty: pick('lefty'), autoplay: pick('autoplay'), showMissing: pick('showMissing'), downloadBadge: pick('downloadBadge'), homeHidden: homeHiddenOf(p.homeHidden) || [], homeOrder: homeOrderOf(p.homeOrder) || [] };
}

function parseLook(value) {
  if (value === null) return null;
  if (!value || typeof value !== 'object') throw new SettingsError(i18n.t('server.invalid_appearance'));
  const p = value.player && typeof value.player === 'object' ? value.player : {};
  if (p.style != null && (typeof p.style !== 'string' || checkUiStyle(p.style))) throw new SettingsError(i18n.t('server.unknown_player_theme'));
  return { site: lookMode(value.site), lock: value.lock !== false, player: { style: p.style || null, ...lookMode(p) } };
}

function getAppName() {
  return typeof data.appName === 'string' && data.appName.trim() ? data.appName : DEFAULT_APP_NAME;
}

// =============================================================================
// VALIDATION DES SAISIES
// =============================================================================

const splitList = (value) => (Array.isArray(value) ? value : String(value ?? '').split(/[\s,;]+/)).map((v) => String(v).trim()).filter(Boolean);

function parseChatIds(value) {
  const ids = [...new Set(splitList(value))];
  if (ids.length > 50) throw new SettingsError(i18n.t('server.too_many_telegram_ids_50_maximum'));
  for (const id of ids) {
    // Identifiant numérique (négatif pour un groupe ou un canal)
    if (!/^-?\d{1,20}$/.test(id)) throw new SettingsError(`${i18n.t('server.invalid_telegram_id_x_digits_only', id)}`);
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
      try { host = new URL(host).hostname; } catch (e) { throw new SettingsError(`${i18n.t('server.invalid_address_x', raw)}`); }
    }
    host = host.replace(/^\*?\./, '').replace(/\.$/, '');
    if (net.isIP(host) || !/^(?=.{1,253}$)([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$/.test(host)) {
      throw new SettingsError(`${i18n.t('server.invalid_site_name_x_a_domain', raw)}`);
    }
    if (!hosts.includes(host)) hosts.push(host);
  }
  if (hosts.length > 100) throw new SettingsError(i18n.t('server.too_many_allowed_sites_100_maximum'));
  return hosts;
}

function parseWholeNumber(value, label, min, max) {
  const text = String(value ?? '').trim();
  if (!/^\d+$/.test(text)) throw new SettingsError(`${i18n.t('server.x_enter_a_whole_number', label)}`);
  const number = Number(text);
  if (number < min || number > max) throw new SettingsError(`${i18n.t('server.x_between_x_and_x', label, min, max)}`);
  return number;
}

/** Vérifie une demande de changement d'authentification et renvoie la valeur à enregistrer. */
function parseAuthChange(change) {
  if (!change || typeof change !== 'object') throw new SettingsError(i18n.t('server.invalid_request'));

  if (change.enabled === false) return { enabled: false };

  const user = String(change.user ?? '').trim();
  if (!user) throw new SettingsError(i18n.t('setup.enter_a_username'));
  if (user.length > 64) throw new SettingsError(i18n.t('server.id_too_long_64_characters_maximum'));
  if (user.includes(':')) throw new SettingsError(i18n.t('server.the_username_cannot_contain'));

  const password = change.password === undefined || change.password === null ? '' : String(change.password);
  if (password) {
    if (password.length < 8) throw new SettingsError(i18n.t('server.password_too_short_8_characters_minimum'));
    if (password.length > 200) throw new SettingsError(i18n.t('server.password_too_long_200_characters_maximum'));
    return { user, passwordHash: hashPassword(password) };
  }

  // Pas de nouveau mot de passe : on garde celui déjà enregistré dans l'interface (changement d'identifiant seul)
  if (data.auth && data.auth.passwordHash) return { user, passwordHash: data.auth.passwordHash };
  throw new SettingsError(i18n.t('server.enter_a_password'));
}

// =============================================================================
// MODIFICATION
// =============================================================================

/** Champ texte d'un réglage : sans retour à la ligne ni caractère nul, `max` caractères au plus. */
function cleanSettingText(value, label, max) {
  const text = String(value ?? '').trim();
  if (text.length > max || /[\r\n\0]/.test(text)) throw new SettingsError(`${i18n.t('server.x_invalid_value_2', label)}`);
  return text;
}

/** Objet attendu (ex. { enabled: true }) : sinon « Demande invalide. » */
function requireObject(value) {
  if (!value || typeof value !== 'object') throw new SettingsError(i18n.t('server.invalid_request'));
}

/** File d'attente des sources (recherche, ou relances et import par lot) : { mode, max, maxWaitSeconds }. */
function parseQueueLimit(value) {
  if (!value || typeof value !== 'object' || !QUEUE_LIMIT_MODES.includes(value.mode)) throw new SettingsError(i18n.t('server.invalid_request'));
  let maxWaitSeconds = QUEUE_LIMIT_DEFAULTS.maxWaitSeconds;
  if (value.maxWaitSeconds !== undefined) {
    maxWaitSeconds = parseWholeNumber(value.maxWaitSeconds, 'Patience dans la file d\'une source', 0, QUEUE_WAIT_MAX_SECONDS);
    if (maxWaitSeconds > 0 && maxWaitSeconds < QUEUE_WAIT_MIN_SECONDS) throw new SettingsError(i18n.t('server.patience_in_a_source_s_queue'));
  }
  return { mode: value.mode, max: parseWholeNumber(value.max, 'Taille maximale de la file', 0, QUEUE_LIMIT_MAX), maxWaitSeconds };
}

/** Envoi de mails : un mot de passe vide garde l'actuel, `clearPass` l'efface. */
function parseSmtp(value) {
  requireObject(value);
  const host = cleanSettingText(value.host, 'Serveur SMTP', 200);
  if (host && !/^[\w.-]+$/.test(host)) throw new SettingsError(i18n.t('server.smtp_server_domain_name_or_ip'));
  const portText = String(value.port ?? '').trim();
  const from = cleanSettingText(value.from, 'Adresse d\'expédition', 200);
  if (from && !/^([^<>\r\n]*<)?[^\s@<>",;]+@[^\s@<>",;]+\.[^\s@<>",;]+>?$/.test(from)) throw new SettingsError(`${i18n.t('server.invalid_sender_address_e_g_me')} <moi@gmail.com>).`);
  let pass = getSmtpStored().pass;
  if (value.clearPass === true) pass = '';
  else if (String(value.pass ?? '') !== '') pass = cleanSettingText(value.pass, 'Mot de passe', 500);
  return {
    host,
    port: portText ? parseWholeNumber(portText, 'Port', 1, 65535) : 0,
    secure: ['true', 'false'].includes(value.secure) ? value.secure : '',
    user: cleanSettingText(value.user, 'Identifiant', 200),
    pass,
    from
  };
}

/** Résumé des échecs (mail et / ou Telegram). Écrit aussi `digestLastSent` quand le compte à rebours doit repartir. */
function applyDigest(value, next) {
  if (!value || typeof value !== 'object' || typeof value.enabled !== 'boolean' || typeof value.onlyIfAny !== 'boolean') throw new SettingsError(i18n.t('server.invalid_request'));
  if (!DIGEST_UNITS[value.unit]) throw new SettingsError(i18n.t('server.unknown_unit_hours_days_or_weeks'));
  const unit = DIGEST_UNITS[value.unit];
  const emails = String(value.email ?? '').trim() ? parseEmails(value.email) : [];
  if (value.enabled && !emails.length) throw new SettingsError(i18n.t('server.email_address_enter_at_least_one'));
  // Telegram : destinataires pris parmi les comptes autorisés du bot
  const telegram = value.telegram === true;
  const allowedChats = getTelegramChatIds().map(String);
  const telegramTo = [...new Set((Array.isArray(value.telegramTo) ? value.telegramTo : []).map((id) => String(id).trim()).filter(Boolean))];
  const unknownChat = telegramTo.find((id) => !allowedChats.includes(id));
  if (unknownChat) throw new SettingsError(`${i18n.t('server.telegram_x_is_not_one_of', unknownChat.slice(0, 30))}`);
  if (telegram && !telegramTo.length) throw new SettingsError(i18n.t('server.telegram_check_at_least_one_recipient'));
  next.digest = {
    enabled: value.enabled,
    email: emails.join(', '),
    telegram,
    telegramTo,
    every: parseWholeNumber(value.every, 'Fréquence', unit.min, unit.max),
    unit: value.unit,
    onlyIfAny: value.onlyIfAny,
    format: value.format === 'text' ? 'text' : 'html'
  };
  // Activation (ou changement de fréquence) : le compte à rebours repart de maintenant
  const before = getDigestSettings();
  const scheduleChanged = !digestActive(before) || before.every !== next.digest.every || before.unit !== value.unit;
  if (digestActive(next.digest) && scheduleChanged) next.digestLastSent = Date.now();
}

/** Import par lot : chaque champ est facultatif, changer l'un garde l'autre. */
function parseBatch(value, current) {
  requireObject(value);
  const batch = {};
  if (value.concurrency !== undefined) batch.concurrency = parseWholeNumber(value.concurrency, 'Recherches en parallèle', 1, BATCH_MAX_CONCURRENCY);
  else if (current.concurrency !== undefined) batch.concurrency = current.concurrency;
  if (value.paused !== undefined) {
    if (typeof value.paused !== 'boolean') throw new SettingsError(i18n.t('server.invalid_request'));
    if (value.paused) batch.paused = true;
  } else if (current.paused === true) batch.paused = true;
  return batch;
}

/** Couleur d'accentuation « #rrggbb » (#abc accepté) ; null = couleur par défaut. */
function parseAccent(value) {
  const invalid = 'Couleur invalide : saisis un code comme #FF6A1F (6 chiffres ou lettres de A à F).';
  if (typeof value !== 'string') throw new SettingsError(invalid);
  let hex = value.trim().replace(/^#/, '').toLowerCase();
  if (/^[0-9a-f]{3}$/.test(hex)) hex = hex.split('').map((digit) => digit + digit).join('');
  if (!/^[0-9a-f]{6}$/.test(hex)) throw new SettingsError(invalid);
  return `#${hex}` === DEFAULT_ACCENT ? null : `#${hex}`;
}

/** Nom de l'application, affiché en texte simple (jamais interprété comme du HTML) ; null = nom par défaut. */
function parseAppName(value) {
  const invalid = `Nom invalide : saisis entre 1 et ${APP_NAME_MAX} caractères.`;
  if (typeof value !== 'string') throw new SettingsError(invalid);
  // Caractères de contrôle retirés, espaces multiples réduits
  const name = value.replace(/[\u0000-\u001f\u007f]/g, '').replace(/\s+/g, ' ').trim();
  const length = Array.from(name).length;
  if (length < 1 || length > APP_NAME_MAX) throw new SettingsError(invalid);
  return name === DEFAULT_APP_NAME ? null : name;
}

/**
 * Tous les réglages modifiables depuis l'interface, dans l'ordre où ils sont vérifiés :
 *   key     nom du réglage dans la demande (et, sauf exception, dans data/settings.json)
 *   label   ce qui apparaît dans le log « Réglages modifiés : … »
 *   clear   champs retirés quand la demande vaut null (retour au docker-compose) ; par défaut [key]
 *   apply   lit et vérifie la valeur envoyée, puis l'écrit dans `next` ; lève une SettingsError si elle est invalide
 * `set(key)` écrit la valeur lue, ou retire le champ si elle vaut null (valeur par défaut : rien à garder).
 */
const set = (key, parse) => (value, next) => {
  const parsed = parse(value, next);
  if (parsed === null) delete next[key]; else next[key] = parsed;
};
const SETTING_UPDATERS = [
  { key: 'auth', label: 'connexion', apply: set('auth', parseAuthChange) },
  {
    key: 'telegramChatIds', label: 'Telegram', clear: ['telegramChatIds', 'telegramChatInfo'],
    apply: (value, next, patch) => {
      next.telegramChatIds = parseChatIds(value);
      // Les infos d'affichage suivent la liste : celles des identifiants retirés disparaissent
      next.telegramChatInfo = parseChatInfo(patch.telegramChatInfo ?? data.telegramChatInfo, next.telegramChatIds);
    }
  },
  { key: 'telegramOpen', label: 'Telegram', apply: set('telegramOpen', (value) => { if (typeof value !== 'boolean') throw new SettingsError(i18n.t('server.invalid_request')); return value || null; }) },
  {
    key: 'cspEnforce', label: 'politique CSP',
    apply: set('cspEnforce', (value) => { if (typeof value !== 'boolean') throw new SettingsError(i18n.t('server.invalid_csp_value')); return value; })
  },
  { key: 'proxyHosts', label: 'sites autorisés', apply: set('proxyHosts', parseHosts) },
  {
    key: 'uploadMaxMb', label: 'taille maximale des envois',
    apply: set('uploadMaxMb', (value) => { const n = Number(value); if (!UPLOAD_MAX_CHOICES.includes(n)) throw new SettingsError(i18n.t('server.invalid_request')); return n; })
  },
  {
    key: 'cache', label: 'cache',
    apply: set('cache', (value) => ({
      coverMaxAgeDays: parseWholeNumber(value.coverMaxAgeDays, 'Durée avant suppression', 0, 3650),
      cleanupIntervalHours: parseWholeNumber(value.cleanupIntervalHours, 'Fréquence de vérification', 1, 8760)
    }))
  },
  {
    key: 'peers', label: 'choix des peers',
    apply: set('peers', (value) => {
      requireObject(value);
      return {
        queueBasePenalty: parseWholeNumber(value.queueBasePenalty, 'Pénalité dès qu\'il y a une file', 0, 100000),
        queuePerPlacePenalty: parseWholeNumber(value.queuePerPlacePenalty, 'Pénalité par place dans la file', 0, 20000),
        speedCapMBs: parseWholeNumber(value.speedCapMBs, 'Plafond de vitesse', 1, 1000)
      };
    })
  },
  {
    key: 'retry', label: 'relance des échecs',
    apply: set('retry', (value) => {
      requireObject(value);
      if (typeof value.enabled !== 'boolean') throw new SettingsError(i18n.t('server.invalid_request'));
      return {
        enabled: value.enabled,
        intervalMinutes: parseWholeNumber(value.intervalMinutes, 'Délai entre deux essais', 5, 43200),
        maxAttempts: parseWholeNumber(value.maxAttempts, 'Nombre d\'essais', 1, 50),
        schedule: value.schedule === 'fixed' ? 'fixed' : 'progressive',
        unlimited: value.unlimited === true
      };
    })
  },
  {
    key: 'albums', label: 'albums',
    apply: set('albums', (value) => {
      if (!value || typeof value !== 'object' || !ALBUM_INCOMPLETE_MODES.includes(value.incomplete)) throw new SettingsError(i18n.t('server.invalid_request'));
      return { maxSources: parseWholeNumber(value.maxSources, 'Sources par album', 1, 5), incomplete: value.incomplete };
    })
  },
  {
    key: 'blacklist', label: 'liste noire',
    apply: set('blacklist', (value) => {
      requireObject(value);
      return { seconds: parseWholeNumber(value.seconds, 'Durée de la liste noire', 0, BLACKLIST_MAX_SECONDS) };
    })
  },
  { key: QUEUE_KINDS.direct, label: 'file d\'attente des sources (recherche)', apply: set(QUEUE_KINDS.direct, parseQueueLimit) },
  { key: QUEUE_KINDS.retry, label: 'file d\'attente des sources (relances et import par lot)', apply: set(QUEUE_KINDS.retry, parseQueueLimit) },
  {
    key: 'youtube', label: 'YouTube Music',
    apply: set('youtube', (value) => {
      if (!value || typeof value !== 'object' || typeof value.videos !== 'boolean') throw new SettingsError(i18n.t('server.invalid_request'));
      return { videos: value.videos };
    })
  },
  { key: 'smtp', label: 'envoi de mails (SMTP)', apply: set('smtp', parseSmtp) },
  { key: 'digest', label: 'résumé des échecs', clear: ['digest', 'digestLastSent'], apply: applyDigest },
  {
    key: 'batch', label: 'import par lot',
    apply: set('batch', (value, next) => parseBatch(value, next.batch && typeof next.batch === 'object' ? next.batch : {}))
  },
  {
    key: 'soulseek', label: 'veille automatique de Slskd',
    apply: set('soulseek', (value) => {
      if (!value || typeof value !== 'object' || typeof value.autoSleep !== 'boolean') throw new SettingsError(i18n.t('server.invalid_request'));
      return { autoSleep: value.autoSleep };
    })
  },
  {
    key: 'braveSearchKey', label: 'clé Brave Search',
    apply: set('braveSearchKey', (value) => {
      const key = String(value).trim();
      if (!/^[\w-]{10,200}$/.test(key)) throw new SettingsError(i18n.t('server.invalid_brave_search_key_letters_digits'));
      return key;
    })
  },
  {
    key: 'lastfmKey', label: 'clé Last.fm',
    apply: set('lastfmKey', (value) => {
      const key = String(value).trim();
      if (!/^[a-f0-9]{32}$/i.test(key)) throw new SettingsError(i18n.t('server.invalid_lastfm_key'));
      return key;
    })
  },
  {
    key: 'discoverySource', label: 'sources des recommandations',
    apply: set('discoverySource', (value) => { if (!DISCOVERY_SOURCES.includes(value)) throw new SettingsError(i18n.t('server.invalid_request')); return value; })
  },
  {
    key: 'discoveryFresh', label: 'part de nouveautés des recommandations',
    apply: set('discoveryFresh', (value) => { const v = value === 'auto' ? value : Number(value); if (!DISCOVERY_FRESH.includes(v)) throw new SettingsError(i18n.t('server.invalid_request')); return v === 'auto' ? null : v; })
  },
  {
    key: 'discoveryMonths', label: 'âge des nouveautés des recommandations',
    apply: set('discoveryMonths', (value) => { const v = Number(value); if (!DISCOVERY_MONTHS.includes(v)) throw new SettingsError(i18n.t('server.invalid_request')); return v === 12 ? null : v; })
  },
  {
    key: 'searchSources', label: 'sources de recherche',
    apply: set('searchSources', (value) => {
      if (!value || typeof value !== 'object' || typeof value.bandcamp !== 'boolean' || typeof value.beatport !== 'boolean') throw new SettingsError(i18n.t('server.invalid_request'));
      return { bandcamp: value.bandcamp, beatport: value.beatport };
    })
  },
  { key: 'accent', label: 'couleur d\'accentuation', apply: set('accent', parseAccent) },
  { key: 'appName', label: 'nom de l\'application', apply: set('appName', parseAppName) },
  { key: 'language', label: 'langue', apply: set('language', parseLanguage) },
  { key: 'dateFormat', label: 'format des dates', apply: set('dateFormat', parseDateFormat) },
  { key: 'look', label: 'thème et mode clair / sombre', apply: set('look', parseLook) },
  { key: 'playerPrefs', label: 'préférences du lecteur', apply: set('playerPrefs', parsePlayerPrefs) },
  {
    key: 'uiStyle', label: 'style de l\'interface',
    apply: set('uiStyle', (value) => {
      const problem = checkUiStyle(value);
      if (problem) throw new SettingsError(problem);
      return value === DEFAULT_UI_STYLE ? null : value;
    })
  }
];

/**
 * Applique un ensemble de changements. Une valeur `null` retire le réglage de l'interface (retour au docker-compose).
 * Tout est validé AVANT d'écrire : une saisie invalide ne modifie rien.
 * @param {{ auth?, telegramChatIds?, cspEnforce?, proxyHosts?, cache?, peers?, queueLimit?, queueLimitRetry?, albums?, blacklist?, retry?, youtube?, soulseek?, batch?, digest?, smtp?, braveSearchKey?, searchSources?, accent?, appName?, uiStyle? }} patch
 * @returns {string[]} noms des réglages modifiés
 */
function update(patch) {
  const next = { ...data };
  const changed = [];
  for (const { key, label, clear = [key], apply } of SETTING_UPDATERS) {
    const value = patch[key];
    if (value === undefined) continue;
    if (value === null) for (const field of clear) delete next[field];
    else apply(value, next, patch);
    changed.push(label);
  }

  if (patch.auth) delete next.authLost; // connexion réglée à nouveau (ou retirée exprès)
  const previous = data;
  data = next;
  authCache = null;
  try {
    save();
  } catch (err) {
    data = previous; // écriture impossible (droits, disque plein…) : on garde l'état d'avant, en mémoire aussi
    authCache = null;
    throw new SettingsError(`${i18n.t('server.unable_to_save_the_settings_x', err.message)}`);
  }
  if (patch.auth === null && !withCredentials()) install.set('open'); // « Par défaut » sans identifiants dans le docker-compose : sans mot de passe, choisi depuis une session ouverte
  syncInstall();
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
      required: config.AUTH_REQUIRED,
      sessionDays: config.SESSION_DAYS,
      hasEnvCredentials: envHasAuth,
      hasStoredPassword: Boolean(data.auth && data.auth.passwordHash)
    },
    telegram: {
      chatIds: getTelegramChatIds(),
      open: isTelegramOpen(),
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
    uploads: { maxMb: getUploadMaxMb().mb, source: getUploadMaxMb().source, choices: UPLOAD_MAX_CHOICES, defaultMb: UPLOAD_MAX_DEFAULT },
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
    discovery: { source: getDiscoverySource(), fresh: getDiscoveryFresh(), months: getDiscoveryMonths(), key: { configured: Boolean(getLastfmKey()), source: lastfmKeySource() } },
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
// CLÉS D'API : accès d'autres applications (ex. l'extension Firefox) à l'API externe /api/ext/v1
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
  if (!clean) throw new SettingsError(i18n.t('server.give_the_key_a_name_e'));
  const keys = apiKeysStored();
  if (keys.length >= API_KEYS_MAX) throw new SettingsError(`${i18n.t('server.x_keys_maximum_delete_one', API_KEYS_MAX)}`);
  if (keys.some((k) => k.name.toLowerCase() === clean.toLowerCase())) throw new SettingsError(i18n.t('server.a_key_already_has_this_name'));
  const pid = profileId ? String(profileId) : null;
  if (pid && !require('./libraryProfiles').byId(pid)) throw new SettingsError(i18n.t('server.unknown_library_profile_2'));
  const key = API_KEY_PREFIX + crypto.randomBytes(24).toString('base64url');
  const entry = { id: crypto.randomBytes(6).toString('hex'), name: clean, hash: crypto.createHash('sha256').update(key).digest('hex'), hint: key.slice(-4), profileId: pid, createdAt: Date.now(), lastUsedAt: null };
  const previous = data;
  data = { ...data, apiKeys: [...keys, entry] };
  try { save(); } catch (err) { data = previous; throw new SettingsError(`${i18n.t('server.unable_to_save_the_key_x', err.message)}`); }
  return { key, entry: apiKeyPublic(entry) };
}

/** Change le profil d'une clé existante. */
function setApiKeyProfile(id, profileId) {
  const keys = apiKeysStored();
  const k = keys.find((x) => x.id === id);
  if (!k) throw new SettingsError(i18n.t('server.key_not_found'));
  const pid = profileId ? String(profileId) : null;
  if (pid && !require('./libraryProfiles').byId(pid)) throw new SettingsError(i18n.t('server.unknown_library_profile_2'));
  const previous = data;
  data = { ...data, apiKeys: keys.map((x) => (x.id === id ? { ...x, profileId: pid } : x)) };
  try { save(); } catch (err) { data = previous; throw new SettingsError(`${i18n.t('server.unable_to_save_x', err.message)}`); }
}

function deleteApiKey(id) {
  const keys = apiKeysStored();
  if (!keys.some((k) => k.id === id)) throw new SettingsError(i18n.t('server.key_not_found'));
  const previous = data;
  data = { ...data, apiKeys: keys.filter((k) => k.id !== id) };
  try { save(); } catch (err) { data = previous; throw new SettingsError(`${i18n.t('server.unable_to_save_x', err.message)}`); }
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

/**
 * Au démarrage : première installation, installation d'avant le témoin, ou réglages perdus ?
 *   - identifiants, ou « sans mot de passe » choisi : rien à décider ;
 *   - une connexion servait (témoin, sessions encore valables, second facteur) et settings.json est absent ou vide : réglages perdus, verrouillé ;
 *   - réglages présents, sans connexion, aucun témoin : ancienne installation sans mot de passe, inchangée ;
 *   - ni réglages ni témoin : installation neuve, l'assistant demande un compte (AUTH_REQUIRED=false : sans mot de passe, sans le demander).
 */
(function decideInstall() {
  const first = install.get() === null;
  if (withCredentials() || (data.auth && data.auth.enabled === false)) syncInstall();
  else if (data.authLost) install.set('on');
  else {
    if (first) install.set(!blank ? 'open' : install.hadLogin() ? 'on' : config.AUTH_OPTIONAL ? 'open' : 'new');
    if (blank && install.get() === 'on') data.authLost = true;
  }
  // Bot Telegram sans liste d'autorisés : réservé au propriétaire sur une installation neuve ; une ancienne garde son bot ouvert (averti dans Réglages et les logs)
  if (first && (!blank || LEGACY_HISTORY) && (process.env.TELEGRAM_TOKEN || process.env.TELEGRAM_BOT_TOKEN) && !getTelegramChatIds().length && !data.authLost) { data.telegramOpen = true; try { save(); } catch (e) { /* lecture seule : redécidé au prochain démarrage */ } }
}());

module.exports = {
  SettingsError,
  getUploadMaxMb,
  UPLOAD_MAX_CHOICES,
  getLanguage,
  getDateFormat,
  listApiKeys,
  createApiKey,
  setApiKeyProfile,
  deleteApiKey,
  findApiKey,
  SETTINGS_FILE,
  getAuth,
  twoFactorExpected,
  setTwoFactorExpected,
  getSessionSecret,
  sessionSecretSource,
  getTelegramChatIds,
  isTelegramOpen,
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
  setupAccountOnly,
  markSetupDone,
  getTutorialState,
  markTutorialDone,
  getBraveSearchKey,
  getLastfmKey,
  getDiscoverySource,
  getDiscoveryFresh,
  getDiscoveryMonths,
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
  getLook,
  getPlayerPrefs,
  checkUiStyle,
  UI_STYLES,
  DEFAULT_UI_STYLE,
  update,
  describe
};
