/**
 * Noms propres pour les morceaux : artiste + titre « nettoyés », et variantes de recherche.
 *
 * Fonctions pures (pas de réseau, pas de fichier), donc faciles à tester. Utilisé par :
 *   - catalog.js     : cartes SoundCloud (artiste = pas le nom du compte qui a posté, ni le label / la sortie dans le titre)
 *   - metadata.js    : liens YouTube & co (titre de vidéo « Artiste - Titre (Official Video) » -> artiste + titre)
 *   - downloads/retries.js : variantes de recherche Soulseek quand la première chaîne ne donne rien
 *   - catalog.js     : variantes de recherche Deezer / MusicBrainz quand la saisie est « sale »
 */
const i18n = require('./i18n');
const { simplifyArtist, simplifyTitle, stripAccents } = require('./helpers');

// Mots qui indiquent une VERSION du morceau (à garder : « (Club Remix) », « [Live] »…)
const VERSION_WORDS = /\b(remix|mix|edit|dub|vip|bootleg|rework|re-?fix|flip|version|live|acoustic|instrumental|remaster(?:ed)?|radio|extended|session|cover)\b/i;
// Mots de bruit (promo, vidéo…) : sans intérêt pour la recherche
const NOISE_WORDS = /\b(official|officiel|video|vidéo|clip|lyrics?|paroles|audio|visuali[sz]er|free|download|dl|premiere|out\s*now|buy|exclusive|hd|hq|4k|preview|snippet|teaser|full\s*(?:track|song)|prod(?:uced)?\.?|link|stream|new)\b/i;
// Mots qui indiquent un nom de SORTIE ou de LABEL (« Cool EP », « Some Records », « Vol. 3 »…)
const RELEASE_WORDS = /\b(ep|lp|album|compilation|compil|mixtape|vol(?:ume)?\.?\s*\d*|records?|recordings?|music|label|presents?|series|sampler|various|podcast|radio\s*show|episode|ep\.)\b/i;
// Numéro de catalogue de label : « ABC012 », « XYZ-003 »
const CATALOG_NUMBER = /^[A-Za-z]{2,8}[\s-]?\d{2,5}$/;

const DASHES = '-\\u2013\\u2014\\u2212\\u2012'; // - – — − ‒
const DASH_SEPARATOR = new RegExp(`\\s+[${DASHES}]\\s+`);

const norm = (value) => String(value || '')
  .normalize('NFD').replace(/[\u0300-\u036f]/g, '').normalize('NFC')
  .toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

const collapse = (str) => str.replace(/\s{2,}/g, ' ').trim();

/** Le contenu d'une parenthèse / d'un crochet est-il du bruit à retirer ? */
function isNoiseGroup(content, square, { label, release } = {}) {
  const text = content.trim();
  if (!text) return true;
  const n = norm(text);
  if (label && n === norm(label)) return true;
  if (release && n === norm(release)) return true;
  if (/^original\s*(?:mix|version)$/i.test(text)) return true;
  if (/\b(?:feat|ft|featuring)\b/i.test(text)) return false; // invités : gardés
  if (VERSION_WORDS.test(text)) return false;                // version / remix : gardée
  if (NOISE_WORDS.test(text) || RELEASE_WORDS.test(text) || CATALOG_NUMBER.test(text)) return true;
  return square; // crochets sans rien d'utile (« [Label Name] », « [UK] »…) : retirés ; parenthèses : gardées
}

/** Retire de `title` les groupes (…) et […] qui ne sont que du bruit, et les « | Label », « // Label » de fin. */
function stripNoise(title, context = {}) {
  let out = String(title || '');
  out = out.replace(/\(([^()]*)\)/g, (m, c) => (isNoiseGroup(c, false, context) ? ' ' : m));
  out = out.replace(/\[([^\[\]]*)\]/g, (m, c) => (isNoiseGroup(c, true, context) ? ' ' : m));
  out = out.replace(/\s+(?:\||\/\/|•|·|~)\s+.*$/, ' ');           // « Titre | Label » -> « Titre »
  out = out.replace(/#[\p{L}\p{N}_]+/gu, ' ');                    // #hashtags
  out = out.replace(/\.(?:mp3|wav|flac|m4a|aiff?|ogg|aac)\s*$/i, ' ');   // « Titre.mp3 » (nom de fichier mis en ligne tel quel)
  out = out.replace(/\b(?:free\s*(?:download|dl)|out\s*now)\b/gi, ' ');
  out = out.replace(/^\s*\d{1,3}\s*[.\-)]\s+(?=\D)/, '');         // numéro de piste en tête : « 01 - Titre »
  out = collapse(out).replace(new RegExp(`^[${DASHES}\\s]+|[${DASHES}\\s]+$`, 'g'), '');
  return collapse(out);
}

/** Texte de recherche épuré : pas de crochets promo, pas de « (Official Video) », pas de nom de site. */
function cleanSearchText(text) {
  let out = stripNoise(text);
  out = out.replace(/\b(?:youtube(?:\s*music)?|spotify|deezer|soundcloud|apple\s*music)\b\s*$/i, ' ');
  return collapse(out);
}

/**
 * « Artiste - Titre » -> { artist, title }. Sans tiret (avec espaces), tout est considéré comme le titre.
 * Au-delà de 2 morceaux (« Artiste - Titre - Label »), le reste est écarté, sauf une version (« - Club Remix »).
 */
function splitArtistTitle(text, { label, release } = {}) {
  let parts = String(text || '').split(DASH_SEPARATOR).map((p) => p.trim()).filter(Boolean);
  // Un morceau qui n'est que le label / la sortie n'est ni l'artiste ni le titre
  parts = parts.filter((p, i) => i < 2 || !(label && norm(p) === norm(label)) && !(release && norm(p) === norm(release)));
  if (parts.length < 2) return { artist: '', title: parts[0] || '' };

  const [artist, title, ...rest] = parts;
  const versions = rest.filter((p) => VERSION_WORDS.test(p));
  return { artist, title: versions.length ? `${title} (${versions.join(' ')})` : title };
}

/**
 * Retire d'un titre SoundCloud les restes de pochette de disque : numéro de catalogue (« CAB043 »), face / position
 * (« B1. »). Si deux positions sont présentes (« B1. London & Tina B2. Hydricus »), on garde seulement ce qui suit la première.
 */
function stripCatalogLeftovers(title) {
  let out = String(title || '');
  out = out.replace(/\b[A-Za-z]{3,10}\d{2,4}\b/g, ' ');
  const markers = [...out.matchAll(/\b[A-D][1-9]\b[.):]?/g)];
  if (markers.length >= 2) {
    out = out.slice(0, markers[1].index) ;
    out = out.replace(markers[0][0], ' ');
  } else if (markers.length === 1 && /[.):]$/.test(markers[0][0])) {
    out = out.replace(markers[0][0], ' ');
  }
  return collapse(out).replace(new RegExp(`^[${DASHES}\\s]+|[${DASHES}\\s]+$`, 'g'), '');
}

/** Texte de recherche d'un « Artiste - Titre » : les tirets de séparation deviennent des espaces (Soulseek ne tient pas compte de l'ordre). */
const flatSearchText = (artist, title) => collapse(`${artist || ''} ${title || ''}`.replace(new RegExp(`\\s[${DASHES}]\\s`, 'g'), ' '));

/**
 * Artiste + titre propres d'un morceau SoundCloud (objet de l'API v2).
 *   1. « Artiste - Titre » dans le titre de la piste (le cas courant)
 *   2. sinon l'artiste renseigné par l'auteur (publisher_metadata.artist)
 *   3. sinon artiste inconnu (artist = '', `artistIsAccount` = true) : le nom du compte est ignoré
 * Les noms de label / de sortie présents dans le titre sont retirés.
 * @returns {{artist: string, title: string, artistIsAccount: boolean}}
 */
function cleanSoundCloudNames(item = {}) {
  const publisher = item.publisher_metadata || {};
  const context = {
    label: item.label_name || publisher.label_name || '',
    release: publisher.release_title || publisher.album_title || ''
  };
  const cleaned = stripCatalogLeftovers(stripNoise(item.title || '', context));
  const split = splitArtistTitle(cleaned, context);

  const publisherArtist = String(publisher.artist || '').trim();
  const isLabelOrRelease = (name) => (context.label && norm(name) === norm(context.label)) || (context.release && norm(name) === norm(context.release));

  if (split.artist && !isLabelOrRelease(split.artist)) {
    const title = split.title || cleaned;
    return { artist: split.artist, title, artistIsAccount: false, searchText: flatSearchText(split.artist, title) };
  }
  if (publisherArtist) {
    const title = split.title || cleaned;
    return { artist: publisherArtist, title, artistIsAccount: false, searchText: flatSearchText(publisherArtist, title) };
  }
  // Le nom du compte n'est JAMAIS utilisé comme artiste (pseudo quelconque dans l'immense majorité des cas) : artiste inconnu
  const title = split.title || cleaned || (item.title || '').trim();
  return { artist: '', title, artistIsAccount: true, searchText: flatSearchText(split.artist, title) };
}

/**
 * Artiste + titre d'un titre de vidéo / de page (YouTube, Open Graph…) : « Artiste - Titre (Official Video) ».
 * `channel` (nom de la chaîne) ne sert que si le titre ne contient pas l'artiste et que ce n'est pas une chaîne « Topic ».
 */
function cleanVideoNames(rawTitle, channel = '') {
  const cleaned = stripNoise(rawTitle);
  const split = splitArtistTitle(cleaned);
  if (split.artist) return { artist: split.artist, title: split.title, searchText: flatSearchText(split.artist, split.title) };
  const topic = /\s-\s*Topic$/i.test(channel || '');
  const channelName = (channel || '').replace(/\s-\s*Topic$/i, '').replace(/\s*(?:VEVO|Official|Music)$/i, '').trim();
  const artist = topic ? channelName : '';
  return { artist, title: cleaned, searchText: flatSearchText(artist, cleaned) };
}

// =============================================================================
// VARIANTES DE RECHERCHE
// =============================================================================

// Doublons : comparaison à la lettre près (casse et espaces mis à part). On ne normalise PAS la ponctuation : pour Soulseek,
// « London & Tina » et « London Tina » sont deux recherches différentes (le « & » est un mot que les fichiers n'ont pas toujours).
const sameText = (value) => String(value || '').toLowerCase().replace(/\s+/g, ' ').trim();
const unique = (list, original, keyOf = (item) => sameText(item.text)) => {
  const seen = new Set([keyOf({ text: original, deezer: original, musicbrainz: original })]);
  return list.filter((item) => {
    const key = keyOf(item);
    if (!key || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
};

/**
 * Textes à essayer sur Soulseek quand « Artiste Titre » n'a rien donné, du plus proche au plus large :
 *   1. artiste / titre épurés (sans feat., parenthèses, ponctuation : « London & Tina » -> « London Tina »)
 *   2. le texte d'origine nettoyé (crochets promo, « Official Video »…)
 *   3. le titre seul, s'il est assez long pour être spécifique (utile quand l'artiste connu est faux)
 * @returns {{text: string, why: string}[]} (sans doublon, sans le texte d'origine)
 */
function soulseekVariants({ artist = '', title = '', album = '', mode = 'track', query = '' } = {}) {
  const mainTitle = mode === 'album' ? (album || title) : title;
  const simpleArtist = simplifyArtist(artist) || artist;
  const simpleTitle = simplifyTitle(mainTitle) || mainTitle;
  const original = query || `${artist} ${mainTitle}`;

  const list = [];
  if (simpleArtist || simpleTitle) list.push({ text: `${simpleArtist} ${simpleTitle}`.trim(), why: i18n.t('activity.why_simplified') });
  const cleanedQuery = cleanSearchText(query);
  if (cleanedQuery) list.push({ text: cleanedQuery, why: i18n.t('activity.why_cleaned') });
  if (simpleArtist && simpleTitle && simpleTitle.split(/\s+/).length >= 2 && simpleTitle.length >= 8) {
    list.push({ text: simpleTitle, why: i18n.t('activity.why_title_only') });
  }
  // Soulseek compare les accents tels quels : « Flügel » ne trouve pas un fichier nommé « Flugel ».
  // Si le texte cherché contient des accents, on essaie aussi la même chose sans accents (en premier : c'est la variante la plus proche).
  const unaccented = collapse(stripAccents(original));
  if (unaccented && unaccented !== collapse(original)) list.unshift({ text: unaccented, why: i18n.t('activity.why_no_accents') });
  return unique(list, original);
}

/**
 * Textes à essayer sur Deezer / MusicBrainz quand la saisie ne donne aucun résultat « officiel ».
 * Chaque variante : { text, deezer, musicbrainz, why } (deezer / musicbrainz = syntaxe de champs de chaque service).
 * Sources : le texte tapé (« A - B » ou « A B »), et `hint` { artist, title } quand on le connaît (lien, bot).
 */
function catalogVariants(query, hint = {}) {
  const q = String(query || '');
  const cleaned = cleanSearchText(q);
  const plain = (text, why) => ({ text, deezer: text, musicbrainz: text, why });
  const fielded = (artist, title, why) => ({
    text: `${artist} ${title}`,
    deezer: `artist:"${artist.replace(/"/g, '')}" track:"${title.replace(/"/g, '')}"`,
    musicbrainz: `artist:"${artist.replace(/"/g, '')}" AND recording:"${title.replace(/"/g, '')}"`,
    why
  });

  const list = [];
  if (hint.artist && hint.title) list.push(fielded(hint.artist, hint.title, 'artiste et titre identifiés'));

  const split = splitArtistTitle(cleaned);
  if (split.artist && split.title) {
    list.push(fielded(split.artist, split.title, 'artiste - titre'));
    list.push(fielded(split.title, split.artist, 'titre - artiste'));
  }

  const flat = collapse(cleaned.replace(new RegExp(`\\s[${DASHES}]\\s`, 'g'), ' ').replace(/[&+,;:/\\|"“”]/g, ' ').replace(/\b(?:feat|ft|featuring)\b\.?/gi, ' '));
  if (flat) list.push(plain(flat, 'texte simplifié'));

  // Ici deux variantes de même texte mais de syntaxe différente (champs artist:"…" track:"…") ne sont PAS des doublons
  return unique(list, q, (item) => `${sameText(item.deezer)}|${sameText(item.musicbrainz)}`).slice(0, 4);
}

module.exports = {
  stripNoise,
  cleanSearchText,
  splitArtistTitle,
  cleanSoundCloudNames,
  stripCatalogLeftovers,
  cleanVideoNames,
  soulseekVariants,
  catalogVariants,
  norm
};
