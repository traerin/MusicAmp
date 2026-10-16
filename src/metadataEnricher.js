/**
 * Enrichissement de métadonnées via MusicBrainz, puis écriture des tags dans le fichier.
 *
 * NOTE : ce module n'est actuellement appelé nulle part (le tagging est confié à
 * Beets, voir postProcess.js). Il est conservé tel quel au cas où l'on voudrait
 * taguer directement les fichiers téléchargés.
 */
const { MusicBrainzApi } = require('musicbrainz-api');
const path = require('path');
const { applyAudioTags } = require('./tagger');
const { sleep } = require('./helpers');

// MusicBrainz exige un User-Agent identifiable
const mbApi = new MusicBrainzApi({
  appName: 'MusicAutomationBot',
  appVersion: '1.0.0',
  appContactInfo: 'admin@local.domain'
});

const LEADING_TRACK_NUMBER = /^[0-9\s.\-_]+/; // « 01 - », « 3. »…

/** Valeur utilisable (les appelants passent parfois la chaîne « undefined »). */
const usable = (value) => (value && value !== 'undefined' ? value : '');

/** Un critère de requête Lucene : champ:"valeur" (guillemets échappés). */
const luceneTerm = (field, value) => `${field}:"${value.replace(/"/g, '\\"')}"`;

/**
 * Déduit artiste/titre quand ils manquent, à partir du nom du fichier
 * (« Artiste - Titre.mp3 » ou « 01 - Artiste - Titre.mp3 »).
 */
function guessFromFileName(fileName, artist, title) {
  if (!artist && fileName.includes(' - ')) {
    const parts = fileName.split(' - ');
    artist = parts[parts.length - 2].replace(LEADING_TRACK_NUMBER, '').trim();
    if (!title) title = parts[parts.length - 1].trim();
  }
  if (!title) title = fileName.replace(LEADING_TRACK_NUMBER, '').trim();
  return { artist, title };
}

/**
 * Cherche le morceau sur MusicBrainz et applique les tags au fichier.
 * En cas d'erreur réseau, écrit quand même les infos connues (« repli »).
 *
 * @param {string} filePath chemin absolu du fichier téléchargé
 * @param {string} artist artiste connu (issu du lien Telegram/Deezer)
 * @param {string} title titre connu
 * @param {string} album album connu
 * @returns {Promise<boolean>} true si tout s'est bien passé
 */
async function enrichAndTagFile(filePath, artist = '', title = '', album = '') {
  if (!filePath) return false;

  const fileName = path.basename(filePath, path.extname(filePath));

  // « Chanson (1) » / « Chanson (2) » : suffixes ajoutés aux doublons, à retirer
  const guessed = guessFromFileName(
    fileName,
    (artist || '').trim(),
    title ? title.replace(/\s*\(\d+\)$/, '').trim() : ''
  );

  console.log(`🔍 [METADATA] Recherche MusicBrainz pour : "${guessed.artist || 'Inconnu'}" - "${guessed.title}"`);

  // Valeurs de repli, remplacées par celles de MusicBrainz si on les trouve
  let tags = {
    title: guessed.title,
    artist: guessed.artist || 'Artiste inconnu',
    album: (album || '').trim(),
    year: null
  };

  try {
    await sleep(1000); // MusicBrainz limite à 1 requête par seconde

    const terms = [
      ['recording', usable(guessed.title)],
      ['artist', usable(guessed.artist)],
      ['release', usable(tags.album)]
    ].filter(([, value]) => value).map(([field, value]) => luceneTerm(field, value));

    if (terms.length === 0) {
      console.log('⚠️ [METADATA] Titre/Artiste introuvables. Pas de recherche MusicBrainz.');
    } else {
      const query = terms.join(' AND ');
      console.log(`🔍 [METADATA] Requête MusicBrainz : ${query}`);

      const { recordings } = await mbApi.search('recording', { query, limit: 1 });

      if (recordings && recordings.length > 0) {
        const recording = recordings[0];
        const release = recording.releases?.[0];

        tags = {
          title: recording.title || tags.title,
          artist: recording['artist-credit']?.[0]?.name || tags.artist,
          album: release?.title || tags.album,
          year: release?.date ? parseInt(release.date.split('-')[0], 10) : null
        };
        console.log(`✨ [METADATA] Trouvé : "${tags.artist}" - "${tags.title}" (Album: ${tags.album}, Année: ${tags.year || 'N/A'})`);
      } else {
        console.log('⚠️ [METADATA] Aucun résultat exact MusicBrainz. Utilisation des infos brutes.');
      }
    }

    return await applyAudioTags(filePath, tags);
  } catch (err) {
    console.error(`❌ [METADATA] Erreur lors de l'enrichissement : ${err.message}`);

    // Repli : on écrit les infos brutes, sans l'année
    await applyAudioTags(filePath, { title: tags.title, artist: tags.artist, album: tags.album });
    return false;
  }
}

module.exports = { enrichAndTagFile };
