/**
 * Écriture des tags audio (titre, artiste, album, année, piste) directement dans
 * le fichier, pour tous les formats (MP3, FLAC, M4A, WAV…), via node-taglib-sharp.
 *
 * Utilisé par metadataEnricher.js (voir trackTags.js) et pour les sets SoundCloud.
 */
const i18n = require('./i18n');
const taglib = require('./taglibFix')();
const path = require('path');

/** Convertit en nombre si possible, sinon renvoie null. */
const toNumber = (value) => (value && !isNaN(Number(value)) ? Number(value) : null);

/**
 * Applique les métadonnées sur un fichier audio.
 * Les champs vides sont ignorés (on n'efface jamais un tag existant).
 *
 * @param {string} filePath chemin du fichier audio
 * @param {{title?: string, artist?: string, album?: string, year?: number|string, albumArtist?: string, track?: number|string}} metadata
 * @returns {boolean} true si l'écriture a réussi
 */
function applyAudioTags(filePath, { title, artist, album, year, albumArtist, track }) {
  let file = null;

  try {
    file = taglib.File.createFromPath(filePath);
    if (!file || !file.tag) throw new Error('Impossible de lire les tags du fichier');

    if (title) file.tag.title = title;

    if (artist) {
      file.tag.artist = artist;       // tag principal (ARTIST / TPE1)
      file.tag.performers = [artist]; // compatibilité avec la PropertyMap de TagLib
    }

    if (album) file.tag.album = album;

    // « Album artist » : nécessaire à Beets et Plex pour regrouper les albums
    const targetAlbumArtist = albumArtist || artist;
    if (targetAlbumArtist) {
      if ('albumArtists' in file.tag) file.tag.albumArtists = [targetAlbumArtist]; // node-taglib-sharp : liste
      else if ('albumArtist' in file.tag) file.tag.albumArtist = targetAlbumArtist;
    }

    if (toNumber(year)) file.tag.year = toNumber(year);
    if (toNumber(track)) file.tag.track = toNumber(track);

    file.save();
    console.log(`${i18n.t('log.tags_written_successfully_on_x_x', path.extname(filePath).toUpperCase(), path.basename(filePath))}`);
    return true;
  } catch (err) {
    console.error(`❌ Échec de l'écriture des tags sur ${path.basename(filePath)} :`, err.message);
    return false;
  } finally {
    // Libère le fichier (mémoire native) même en cas d'erreur
    if (file) {
      try { file.dispose(); } catch (e) { /* déjà libéré */ }
    }
  }
}

module.exports = { applyAudioTags };
