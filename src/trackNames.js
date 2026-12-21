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
const NOISE_WORDS = /\b(official|officiel|video|vidéo|clip|lyrics?|paroles|audio|visuali[sz]er|free|download|dl|premiere|out\s*now|buy|exclusive|hd|hq|4k|preview|snippet|teaser|full\s*(?:track|song)|prod(?:uced)?\.?|link|stream|new|mv|m\/v|pv)\b/i;
// Mots qui indiquent un nom de SORTIE ou de LABEL (« Cool EP », « Some Records », « Vol. 3 »…)
const RELEASE_WORDS = /\b(ep|lp|album|compilation|compil|mixtape|vol(?:ume)?\.?\s*\d*|records?|recordings?|music|label|presents?|series|sampler|various|podcast|radio\s*show|episode|ep\.)\b/i;
// Numéro de catalogue de label : « ABC012 », « XYZ-003 »
const CATALOG_NUMBER = /^[A-Za-z]{2,8}[\s-]?\d{2,5}$/;

const DASHES = '-\\u2013\\u2014\\u2212\\u2012\\u2015\\uFF0D\\uFE63'; // - – — − ‒ ― － ﹣ (les trois derniers : titres japonais / pleine largeur)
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

/**
 * Crochets, parenthèses et guillemets « exotiques » des titres de vidéos (japonais, chinois, coréens, pleine largeur,
 * ornementaux, mathématiques…). Trois familles, selon l'usage qu'en font les titres :
 *   - parenthèses (（）﹙﹚❨❩❪❫⁽⁾₍₎⸨⸩⦅⦆⟮⟯) : ramenées à ( ), donc gardées sauf si ce n'est que de la promo ;
 *   - crochets (【】〔〕〖〗〘〙〚〛［］⟦⟧﹝﹞｛｝﹛﹜⦃⦄⦗⦘⦋⦌❲❳❴❵❬❭❮❯❰❱⟪⟫⟬⟭⦑⦒⧼⧽) : ramenés à [ ], donc retirés s'ils ne
 *     sont qu'un label / une chaîne (« Wildest Word【useless seconds】 » -> « Wildest Word »), gardés s'ils disent la
 *     version (remix, edit, extended, live…) ou un invité (feat) ;
 *   - guillemets (「」『』｢｣《》〈〉〈〉〝〞〝〟) : en japonais, chinois et coréen ils entourent le NOM du morceau
 *     (« 米津玄師 MV「Lemon」 ») : le contenu est gardé, sans les guillemets, sauf si ce n'est que de la promo (« 「MV」 ») ;
 *     un « MV » / « PV » collé devant part avec eux.
 * Les guillemets français « » et les crochets ASCII ne sont pas touchés ici (règles habituelles). Un groupe non refermé est
 * laissé tel quel. L'espace idéographique (U+3000) devient une espace.
 */
const ODD_ROUND = [['\uFF08', '\uFF09'], ['\uFE59', '\uFE5A'], ['\u2768', '\u2769'], ['\u276A', '\u276B'], ['\u207D', '\u207E'],
  ['\u208D', '\u208E'], ['\u2E28', '\u2E29'], ['\u2985', '\u2986'], ['\u27EE', '\u27EF']];
const ODD_SQUARE = [['\u3010', '\u3011'], ['\u3014', '\u3015'], ['\u3016', '\u3017'], ['\u3018', '\u3019'], ['\u301A', '\u301B'],
  ['\uFF3B', '\uFF3D'], ['\u27E6', '\u27E7'], ['\uFE5D', '\uFE5E'], ['\uFF5B', '\uFF5D'], ['\uFE5B', '\uFE5C'], ['\u2983', '\u2984'],
  ['\u2997', '\u2998'], ['\u298B', '\u298C'], ['\u2772', '\u2773'], ['\u2774', '\u2775'], ['\u276C', '\u276D'], ['\u276E', '\u276F'],
  ['\u2770', '\u2771'], ['\u27EA', '\u27EB'], ['\u27EC', '\u27ED'], ['\u2991', '\u2992'], ['\u29FC', '\u29FD']];
const ODD_QUOTES = [['\u300C', '\u300D'], ['\u300E', '\u300F'], ['\uFF62', '\uFF63'], ['\u300A', '\u300B'], ['\u3008', '\u3009'],
  ['\u2329', '\u232A'], ['\u301D', '\u301E'], ['\u301D', '\u301F']];
const QUOTE_TAG = /(?:^|\s)(?:official\s+)?(?:MV|M\/V|PV)\s*$/i; // « MV「Titre」 » : l'étiquette part avec les guillemets
function normalizeBrackets(title, context = {}) {
  const original = String(title || '');
  let out = original.replace(/\u3000/g, ' ');
  const swap = (pairs, open, close) => {
    for (const [o, c] of pairs) {
      const re = new RegExp(`${o}([^${o}${c}]*)${c}`, 'gu');
      out = out.replace(re, (m, inner) => ` ${open}${inner.trim()}${close} `);
    }
  };
  swap(ODD_ROUND, '(', ')');
  swap(ODD_SQUARE, '[', ']');
  for (const [o, c] of ODD_QUOTES) {
    const re = new RegExp(`${o}([^${o}${c}]*)${c}`, 'gu');
    out = out.replace(re, (m, inner, at, all) => {
      if (isNoiseGroup(inner, false, context)) return ' ';
      return ` \u0000${inner.trim()} `; // repère : l'étiquette « MV » juste avant est retirée ensuite
    });
    out = out.replace(/([^\u0000]*?)\u0000/g, (m, before) => before.replace(QUOTE_TAG, ' '));
  }
  return out === original ? out : collapse(out);
}
/** Le titre contient-il des crochets « exotiques » (voir normalizeBrackets) ? */
const hasOddBrackets = (title) => normalizeBrackets(title) !== String(title || '');
/** Titre sans groupe de bruit entre crochets « exotiques » ; un titre sans ces crochets est rendu tel quel. */
function cleanOddBrackets(title, context = {}) {
  if (!hasOddBrackets(title)) return String(title || '');
  const normalized = normalizeBrackets(title, context);
  let out = normalized.replace(/\(([^()]*)\)/g, (m, c) => (isNoiseGroup(c, false, context) ? ' ' : m));
  out = out.replace(/\[([^\[\]]*)\]/g, (m, c) => (isNoiseGroup(c, true, context) ? ' ' : m));
  return collapse(out) || normalized;
}

/** Retire de `title` les groupes (…) et […] qui ne sont que du bruit, et les « | Label », « // Label » de fin. */
function stripNoise(title, context = {}) {
  let out = normalizeBrackets(title, context);
  out = out.replace(/\(([^()]*)\)/g, (m, c) => (isNoiseGroup(c, false, context) ? ' ' : m));
  out = out.replace(/\[([^\[\]]*)\]/g, (m, c) => (isNoiseGroup(c, true, context) ? ' ' : m));
  out = out.replace(/\s+(?:\||\uFF5C|\/\/|•|·|~)\s+.*$/, ' ');           // « Titre | Label » -> « Titre »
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
/**
 * « Artiste「Titre」 », « Artiste MV『Titre』 (Remix) » (titres japonais, chinois, coréens, sans tiret) -> { artist, title }.
 * Les guillemets (voir ODD_QUOTES) entourent le nom du morceau ; après eux, seuls les groupes ( ) / [ ] gardés
 * (version, invité) suivent le titre. null si le titre n'a pas cette forme, ou si les guillemets ne contiennent que de la promo.
 */
function splitQuoted(rawTitle, context = {}) {
  const raw = String(rawTitle || '').replace(/\u3000/g, ' ');
  for (const [o, c] of ODD_QUOTES) {
    const m = new RegExp(`^(.*?)${o}([^${o}${c}]+)${c}(.*)$`, 'u').exec(raw);
    if (!m || isNoiseGroup(m[2], false, context)) continue;
    const artist = stripNoise(m[1].replace(QUOTE_TAG, ' '), context).replace(/[\s_|:\/~・·]+$/, '');
    if (!artist || /[\u300C\u300E\uFF62\u300A\u3008\u2329\u301D]/.test(m[1])) continue;
    const kept = (stripNoise(m[3], context).match(/\([^()]*\)|\[[^\[\]]*\]/g) || []).filter((g) => !isNoiseGroup(g.slice(1, -1), true, context)).join(' '); // version, invité
    const title = collapse(`${stripNoise(m[2], context)} ${kept}`);
    if (title) return { artist, title };
  }
  return null;
}

/**
 * « 周杰倫 Jay Chou【告白氣球】Official MV » : ici le crochet 【 】 entoure le NOM du morceau, pas un label. On ne le sait
 * que si le reste du titre (sans « Official MV », « Music Video »…) est le nom de la chaîne : alors { artist, title }.
 * Sinon null, et le crochet suit la règle habituelle (label retiré).
 */
const PROMO_OUTSIDE = /\b(?:official\s+)?(?:music\s+video|lyric(?:s)?\s+video|mv|m\/v|pv|video|audio|clip)\b/gi;
const channelName = (channel) => String(channel || '').replace(/\s-\s*Topic$/i, '').replace(/\s*(?:VEVO|Official|Music)$/i, '').trim();
function bracketTitle(rawTitle, channel) {
  const ch = norm(channelName(channel));
  if (!ch) return null;
  const raw = String(rawTitle || '').replace(/\u3000/g, ' ');
  for (const [o, c] of ODD_SQUARE) {
    const m = new RegExp(`^(.*?)${o}([^${o}${c}]+)${c}(.*)$`, 'u').exec(raw);
    if (!m || isNoiseGroup(m[2], false)) continue;
    const outside = collapse(`${m[1]} ${m[3]}`.replace(PROMO_OUTSIDE, ' ').replace(/[\s_|:\/~・·\-]+$/, ''));
    const n = norm(outside);
    if (n.length >= 2 && (n === ch || n.split(' ').every((w) => ch.includes(w)) || ch.split(' ').every((w) => n.includes(w)))) {
      const title = stripNoise(m[2]);
      if (title) return { artist: collapse(m[1].replace(PROMO_OUTSIDE, ' ')).replace(/[\s_|:\/~・·\-]+$/, '') || channelName(channel), title };
    }
  }
  return null;
}

function cleanVideoNames(rawTitle, channel = '') {
  const cleaned = stripNoise(rawTitle);
  const split = splitArtistTitle(cleaned);
  if (split.artist) return { artist: split.artist, title: split.title, searchText: flatSearchText(split.artist, split.title) };
  const quoted = splitQuoted(rawTitle) || bracketTitle(rawTitle, channel);
  if (quoted) return { ...quoted, searchText: flatSearchText(quoted.artist, quoted.title) };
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
  normalizeBrackets,
  hasOddBrackets,
  cleanOddBrackets,
  cleanSearchText,
  splitArtistTitle,
  cleanSoundCloudNames,
  stripCatalogLeftovers,
  cleanVideoNames,
  splitQuoted,
  soulseekVariants,
  catalogVariants,
  norm
};
