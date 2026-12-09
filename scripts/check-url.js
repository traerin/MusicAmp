/**
 * Vérifie le mode « URL » de l'accueil sur de vrais liens, depuis TON serveur (celui qui a accès à internet).
 *
 *   node scripts/check-urls.js                      → teste la liste d'exemples ci-dessous
 *   node scripts/check-urls.js <lien> [<lien> …]    → teste tes propres liens
 *
 * Pour chaque lien, affiche ce que l'accueil en tire : la plateforme reconnue, l'artiste, le titre,
 * et la recherche qui serait lancée (la même règle que public/views/home.html). « ÉCHEC » = lien non géré.
 * Les liens d'exemple sont indicatifs : si l'un d'eux est « ÉCHEC », essaie-en un autre de la même plateforme
 * avant de conclure à un bug.
 */
const i18n = require('../src/i18n');
const { resolveMetadata } = require('../src/metadata');

const EXAMPLES = [
  ['Deezer morceau', 'https://www.deezer.com/fr/track/3135556'],
  ['Deezer album', 'https://www.deezer.com/fr/album/302127'],
  ['Deezer artiste', 'https://www.deezer.com/fr/artist/27'],
  ['Spotify morceau', 'https://open.spotify.com/track/0DiWol3AO6WpXZgp0goxAV'],
  ['Spotify album', 'https://open.spotify.com/album/2noRn2Aes5aoNVsU6iWThc'],
  ['Spotify artiste', 'https://open.spotify.com/artist/4tZwfgrHOc3mvqYlEYSvVi'],
  ['YouTube', 'https://www.youtube.com/watch?v=dQw4w9WgXcQ'],
  ['YouTube (youtu.be)', 'https://youtu.be/dQw4w9WgXcQ'],
  ['YouTube Music morceau', 'https://music.youtube.com/watch?v=dQw4w9WgXcQ'],
  ['Apple Music album', 'https://music.apple.com/fr/album/discovery/697194953'],
  ['Apple Music artiste', 'https://music.apple.com/fr/artist/daft-punk/5468295']
  // À compléter avec tes liens Tidal / Qobuz / YouTube Music (album, artiste) :
  //   node scripts/check-urls.js "https://tidal.com/browse/album/…" "https://www.qobuz.com/fr-fr/album/…"
];

/** Même règle que l'accueil pour fabriquer la recherche. */
const searchQueryOf = (meta) => (meta.artist && meta.title
  ? (meta.title.toLowerCase().includes(meta.artist.toLowerCase()) ? meta.title : `${meta.artist} ${meta.title}`)
  : meta.title || meta.query);

(async () => {
  const args = process.argv.slice(2);
  const list = args.length ? args.map((url) => [url.slice(0, 40), url]) : EXAMPLES;
  let failures = 0;

  for (const [label, url] of list) {
    try {
      const meta = await resolveMetadata({ url });
      console.log(`${i18n.t('tools.ok_x_platform_x_artist_x', label, meta.platform, meta.artist, meta.title, searchQueryOf(meta))}`);
    } catch (err) {
      failures++;
      console.log(`${i18n.t('tools.failure_x_x_2', label, err.message)}`);
    }
  }
  console.log(`
${i18n.t('tools.x_x_links_understood', list.length - failures, list.length)}`);
  process.exit(failures ? 1 : 0);
})();