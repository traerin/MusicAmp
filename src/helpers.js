/**
 * Petites fonctions utilitaires pures (pas d'appel réseau, pas de fichier).
 */

// --- Identifiants -----------------------------------------------------------

const path = require('path');
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Vrai si la valeur est un UUID (= un MBID MusicBrainz, par opposition à un id Deezer numérique). */
const isUuid = (value) => typeof value === 'string' && UUID_REGEX.test(value);

// --- Divers ------------------------------------------------------------------

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Erreur portant un code HTTP, pour que les routes répondent avec le bon statut. */
class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

/**
 * Texte envoyé à Soulseek : plus de virgule ni d'autre ponctuation (« Artiste, Titre ! (Remix) » -> « Artiste Titre Remix »).
 * Tout ce qui n'est ni lettre (accents compris) ni chiffre devient un espace, comme le fait déjà la comparaison des noms de fichiers.
 * Si rien ne reste (texte fait uniquement de symboles), le texte d'origine est gardé tel quel.
 */
const plainSearchText = (text) => {
  const original = String(text == null ? '' : text).replace(/\s+/g, ' ').trim();
  const plain = original.normalize('NFC').replace(/[^\p{L}\p{N}\p{M}]+/gu, ' ').trim();
  return plain || original;
};

/** Convertit les `\` Windows (chemins Soulseek) en `/`. */
const normalizePath = (p) => p.replace(/\\/g, '/');

/** Échappe les caractères spéciaux d'une chaîne avant de l'utiliser dans une RegExp. */
const escapeRegExp = (str) => str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Retire les accents : « Beyoncé » -> « Beyonce ». */
const stripAccents = (str) => str.normalize('NFD').replace(/[\u0300-\u036f]/g, '').normalize('NFC'); // NFC : garde les kana / hangul composés

/** Garde l'année d'une date « 2019-05-17 » -> « 2019 » (ou null). */
const yearOf = (date) => (date ? date.split('-')[0] : null);

/** Décode les quelques entités HTML qu'on rencontre dans les balises og:title. */
const decodeHtmlEntities = (str) =>
  str.replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'");

// --- Normalisation de titres (3 usages différents, volontairement distincts) --

/**
 * Normalisation pour REGROUPER les résultats de recherche d'un même morceau
 * venant de plusieurs sources : minuscules, sans accents ni ponctuation.
 */
function safeCleanTitle(title) {
  if (!title || typeof title !== 'string') return '';
  return stripAccents(title)
    .replace(/[^\p{L}\p{N}\p{M}_\s-]/gu, '') // lettres de toutes les écritures (japonais, cyrillique…)
    .trim()
    .toLowerCase();
}

/**
 * Normalisation pour COMPARER le titre attendu à un nom de fichier Soulseek
 * (mode « morceau ») : on retire aussi le numéro de piste en début de nom.
 * Résultat sans aucun espace ni ponctuation : « 01 - Don't Stop » -> « dontstop ».
 */
function sanitizeTitleForMatching(str) {
  if (!str) return '';
  return stripAccents(str.toLowerCase())
    .replace(/^\d+[\s.\-_]+/, '')
    .replace(/[^\p{L}\p{N}]/gu, '');
}

/**
 * Mentions de version qui ne disent rien du morceau : « (Original Mix) », « (Extended Mix) », « (Radio Edit) », « [Original] »…
 * Retirées des DEUX côtés avant de comparer, sinon elles suffisent à faire passer un autre morceau pour le bon :
 * « 504 Open Space (Original Mix) » ressemblait assez à « 04-rudolf_c-mind_user_(original_mix) » (même « originalmix »).
 * Un remix nommé (« (Roman Flügel Remix) ») n'est PAS retiré.
 */
const GENERIC_VERSION_GROUP = /[(\[]\s*(?:(?:original|extended|radio|club|album|single|main)(?:\s+(?:mix|edit|version))?|mix|edit|version)\s*[)\]]/gi;
const stripGenericVersion = (str) => String(str || '').replace(/_/g, ' ').replace(GENERIC_VERSION_GROUP, ' ');

/**
 * Clé du TITRE VOULU (mode « morceau ») : sans mention de version générique, sans espace ni ponctuation.
 * Les chiffres du début sont gardés : c'est le titre, pas un numéro de piste (« 9000 Tears » -> « 9000tears », plus « tears »).
 */
function titleMatchKey(str) {
  if (!str) return '';
  const key = (s) => stripAccents(String(s).toLowerCase()).replace(/[^\p{L}\p{N}]/gu, '');
  return key(stripGenericVersion(str)) || key(str);
}

/** Clé d'un NOM DE FICHIER (mode « morceau ») : numéro de piste et mention de version générique retirés. */
function fileMatchKey(name) {
  if (!name) return '';
  return sanitizeTitleForMatching(stripGenericVersion(name).trim()) || sanitizeTitleForMatching(name);
}

/**
 * Normalisation pour l'association piste officielle <-> fichier (mode « album ») :
 * enlève numéro de piste, extension et ponctuation mais garde les espaces
 * (pour que la comparaison floue par mots fonctionne).
 */
function cleanTrackTitle(str) {
  if (!str) return '';
  return stripAccents(str.toLowerCase())
    .replace(/^[0-9]{1,3}\s*[-._]?\s*/, '')
    .replace(/\.(flac|mp3|m4a|wav|aiff?|aac|ogg)$/i, '')
    .replace(/[^\p{L}\p{N}\s]/gu, '')
    .trim();
}

// --- URLs renvoyées au navigateur --------------------------------------------

const PLACEHOLDER_URL = '/assets/placeholder.svg';

/** URL d'une pochette passant par notre cache (/api/cover), ou le placeholder. */
function getCachedCoverUrl(originalUrl) {
  if (!originalUrl) return PLACEHOLDER_URL;
  return `/api/cover?url=${encodeURIComponent(originalUrl)}`;
}

/** URL d'un extrait audio passant par notre proxy (évite les blocages CORS/Range). */
function proxyPreviewUrl(url) {
  return url ? `/api/proxy/preview?url=${encodeURIComponent(url)}` : null;
}

/** Première pochette disponible parmi les tailles proposées par Deezer (de la plus grande à la plus petite). */
function pickCover(obj, keys = ['cover_xl', 'cover_big', 'cover_medium']) {
  for (const key of keys) {
    if (obj?.[key]) return obj[key];
  }
  return undefined;
}

/**
 * Version « épurée » d'un artiste / titre pour retenter une recherche Soulseek qui n'a rien donné :
 * retire (…) et […], les suffixes « - Remastered / Radio Edit / Live… », « feat. … », la ponctuation,
 * et ne garde que le premier artiste d'une liste (« A, B feat. C » -> « A » ; « Simon & Garfunkel » reste intact).
 */
function simplifyArtist(str) {
  return (str || '')
    .split(/\s*(?:,|;|\bfeat\b\.?|\bft\b\.?|\bfeaturing\b)\s*/i)[0]
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function simplifyTitle(str) {
  return (str || '')
    .replace(/\([^)]*\)|\[[^\]]*\]/g, ' ')
    .replace(/\s+-\s+.*(remaster|version|edit|mix|live|remix|mono|stereo|deluxe|anniversary|bonus|single).*$/i, ' ')
    .replace(/\b(feat|ft|featuring)\b\.?.*$/i, ' ')
    .replace(/['’]/g, '')
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Chemin annoncé par une source Soulseek qui remonte dans les dossiers (« .. ») : jamais accepté, le nom vient d'un inconnu. */
const isUnsafeRemotePath = (p) => /\0/.test(String(p)) || normalizePath(String(p || '')).split('/').some((x) => /^\.{1,2}\s*$/.test(x.trim()));
const RESERVED_DOWNLOAD_DIRS = ['_import', '_uploads']; // dossiers de travail de MusicAmp, partagés par plusieurs imports
/**
 * Dossier `sub` du dossier de téléchargement, ou null s'il n'est pas strictement dedans (« .. », lien, dossier de travail
 * lui-même). À utiliser avant tout import ou toute suppression.
 */
function insideDownloads(root, sub) {
  if (!sub) return null;
  const r = path.resolve(root); const t = path.resolve(path.join(r, String(sub)));
  return t.startsWith(r + path.sep) && !RESERVED_DOWNLOAD_DIRS.includes(path.relative(r, t)) ? t : null;
}

module.exports = {
  isUnsafeRemotePath,
  insideDownloads,
  titleMatchKey,
  fileMatchKey,
  plainSearchText,
  simplifyArtist,
  simplifyTitle,
  isUuid,
  sleep,
  HttpError,
  normalizePath,
  escapeRegExp,
  stripAccents,
  yearOf,
  decodeHtmlEntities,
  safeCleanTitle,
  sanitizeTitleForMatching,
  cleanTrackTitle,
  PLACEHOLDER_URL,
  getCachedCoverUrl,
  proxyPreviewUrl,
  pickCover
};
