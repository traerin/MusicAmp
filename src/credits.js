/**
 * Artistes invités (« featuring ») d'un titre, déduits des crédits fournis par MusicBrainz et Deezer.
 *
 * Résultat : un texte court (« feat. Eminem, Dr. Dre ») ou null quand il n'y a personne à afficher.
 * Un nom déjà écrit dans le titre (« Titre (feat. Eminem) ») n'est pas répété.
 */

const normalize = (name) => String(name || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').normalize('NFC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

/** « Various Artists » : compilation, dont les titres ont chacun leur propre artiste (pas des invités). */
const isCompilationArtist = (name) => ['various artists', 'artistes varies', 'divers', 'va'].includes(normalize(name));

/** Noms des artistes crédités par MusicBrainz sur un titre, un enregistrement ou une édition. */
const creditNames = (entity) => (entity?.['artist-credit'] || []).map((c) => c.name || c.artist?.name).filter(Boolean);

/**
 * @param {string[]} names    artistes à afficher
 * @param {object}  options   { exclude: noms déjà affichés ailleurs (artiste principal), title, plain: sans « feat. » }
 */
function formatCredits(names, { exclude = [], title = '', plain = false } = {}) {
  const excluded = new Set(exclude.map(normalize));
  const cleanTitle = normalize(title);
  const seen = new Set();

  const kept = names.filter((name) => {
    const key = normalize(name);
    if (!key || excluded.has(key) || seen.has(key)) return false;
    seen.add(key);
    return !(cleanTitle && ` ${cleanTitle} `.includes(` ${key} `)); // déjà dans le titre
  });
  if (kept.length === 0) return null;
  return `${plain ? '' : 'feat. '}${kept.join(', ')}`;
}

/** Résultat de recherche MusicBrainz (morceau ou album) : tous les crédits après le premier. */
const searchResultFeaturing = (entity, title) => formatCredits(creditNames(entity).slice(1), { title });

/** Piste d'une édition MusicBrainz : les artistes de la piste qui ne sont pas ceux de l'album. */
function releaseTrackFeaturing(track, albumArtistNames, title) {
  const names = creditNames(track).length ? creditNames(track) : creditNames(track?.recording);
  const compilation = albumArtistNames.some(isCompilationArtist);
  return formatCredits(names, { exclude: albumArtistNames, title, plain: compilation });
}

/** Titre Deezer : `contributors` (quand Deezer les donne) ou, à défaut, l'artiste du titre, hors artiste principal. */
function deezerTrackFeaturing(track, mainArtistName, title) {
  const names = (track.contributors || []).map((c) => c.name).filter(Boolean);
  if (track.artist?.name) names.unshift(track.artist.name);
  return formatCredits(names, { exclude: [mainArtistName], title, plain: isCompilationArtist(mainArtistName) });
}

module.exports = { creditNames, searchResultFeaturing, releaseTrackFeaturing, deezerTrackFeaturing, isCompilationArtist };
