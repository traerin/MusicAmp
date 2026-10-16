/**
 * Téléchargement direct d'un « set » SoundCloud (mix / DJ set), sans passer par Soulseek.
 *
 * Règle importante : on ne télécharge que si l'artiste a activé le bouton « Télécharger » sur SoundCloud
 * (champ `downloadable` du titre). On ne récupère JAMAIS le flux d'écoute pour en faire un fichier.
 *
 * Déroulement : vérification (côté serveur, on ne fait pas confiance au navigateur) -> demande de l'adresse du
 * fichier original à SoundCloud -> téléchargement dans DOWNLOADS_DIR -> tags (artiste, titre, album) ->
 * déplacement dans MUSIC_DIR/<Artiste>/<Titre>/ -> scan Plex.
 *
 * Le navigateur suit l'avancement avec GET /api/soundcloud/download/:id (voir routes.js).
 */
const path = require('path');
const fs = require('fs-extra');
const { pipeline } = require('stream/promises');
const axios = require('axios');
const config = require('./config');
const { log } = require('./logger');
const { HttpError, yearOf } = require('./helpers');
const { safeGet } = require('./security');
const catalog = require('./catalog');
const { triggerPlexScan } = require('./postProcess');

const MAX_BYTES = 2 * 1024 * 1024 * 1024; // un set de plusieurs heures en WAV reste en dessous
const STATUS_TTL_MS = 60 * 60 * 1000;

/** id SoundCloud -> { state: 'running'|'done'|'error', percent, message, updatedAt } */
const jobs = new Map();

function setJob(id, patch) {
  jobs.set(id, { ...(jobs.get(id) || {}), ...patch, updatedAt: Date.now() });
}

function getJobStatus(id) {
  const job = jobs.get(id);
  if (job && Date.now() - job.updatedAt > STATUS_TTL_MS) { jobs.delete(id); return null; }
  return job || null;
}

/** « sc_123 » ou « 123 » -> « 123 » (ou null si ce n'est pas un identifiant de titre). */
function parseTrackId(raw) {
  const match = /^(?:sc_)?(\d{1,15})$/.exec(String(raw || ''));
  return match ? match[1] : null;
}

/** Nom de dossier / fichier sûr (pas de / \ : * ? " < > | ni de caractères de contrôle, longueur limitée). */
function safeName(value, fallback) {
  const cleaned = String(value || '')
    .replace(/[\u0000-\u001f\\/:*?"<>|]/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^[.\s]+|[.\s]+$/g, '')
    .slice(0, 120)
    .trim();
  return cleaned || fallback;
}

const EXTENSIONS = {
  'audio/mpeg': '.mp3', 'audio/mp3': '.mp3', 'audio/flac': '.flac', 'audio/x-flac': '.flac',
  'audio/wav': '.wav', 'audio/x-wav': '.wav', 'audio/wave': '.wav', 'audio/aiff': '.aiff', 'audio/x-aiff': '.aiff',
  'audio/mp4': '.m4a', 'audio/x-m4a': '.m4a', 'audio/aac': '.aac', 'audio/ogg': '.ogg'
};

/** Extension du fichier reçu : nom proposé par SoundCloud (Content-Disposition), sinon type MIME, sinon .mp3. */
function extensionOf(headers) {
  const disposition = String(headers['content-disposition'] || '');
  const named = /filename\*?=(?:UTF-8'')?"?([^";]+)"?/i.exec(disposition);
  const fromName = named ? path.extname(decodeURIComponent(named[1])).toLowerCase() : '';
  if (/^\.(mp3|flac|wav|aiff?|m4a|aac|ogg)$/.test(fromName)) return fromName;
  const mime = String(headers['content-type'] || '').split(';')[0].trim().toLowerCase();
  return EXTENSIONS[mime] || '.mp3';
}

/** Informations du titre (SoundCloud) : sert aussi à vérifier que le téléchargement est autorisé. */
async function fetchTrackInfo(trackId) {
  const { data } = await catalog.withSoundCloudClientId((clientId) =>
    axios.get(`https://api-v2.soundcloud.com/tracks/${trackId}`, { params: { client_id: clientId }, timeout: 10000 }));
  return data;
}

/** Adresse temporaire du fichier original (réservée aux titres téléchargeables). */
async function fetchOriginalFileUrl(trackId) {
  const { data } = await catalog.withSoundCloudClientId((clientId) =>
    axios.get(`https://api-v2.soundcloud.com/tracks/${trackId}/download`, { params: { client_id: clientId }, timeout: 10000 }));
  if (!data?.redirectUri) throw new HttpError(502, 'SoundCloud n\'a pas fourni l\'adresse du fichier');
  return data.redirectUri;
}

async function runDownload(trackId, info) {
  const artist = safeName(info.user?.username, 'SoundCloud');
  const title = safeName(info.title, `Set ${trackId}`);

  await fs.ensureDir(config.DOWNLOADS_DIR);
  const partial = path.join(config.DOWNLOADS_DIR, `.soundcloud-${trackId}.part`);

  try {
    const fileUrl = await fetchOriginalFileUrl(trackId);
    const response = await safeGet(fileUrl, {
      responseType: 'stream',
      headers: { 'User-Agent': config.BROWSER_USER_AGENT },
      timeout: 30000,
      maxContentLength: MAX_BYTES,
      maxBodyLength: MAX_BYTES
    });

    const total = Number(response.headers['content-length']) || 0;
    let received = 0;
    let lastLogged = -1;
    response.data.on('data', (chunk) => {
      received += chunk.length;
      const percent = total ? Math.floor((received / total) * 100) : 0;
      setJob(trackId, { percent });
      if (percent >= lastLogged + 25) { lastLogged = percent - (percent % 25); log(`⬇️ Set SoundCloud « ${title} » : ${percent} %`); }
    });
    await pipeline(response.data, fs.createWriteStream(partial));

    const extension = extensionOf(response.headers);
    const tagged = path.join(config.DOWNLOADS_DIR, `.soundcloud-${trackId}${extension}`);
    await fs.move(partial, tagged, { overwrite: true });

    // Chaque set est son propre album (un seul morceau) : Plex le range proprement sous l'artiste
    try {
      const { applyAudioTags } = require('./tagger'); // chargé ici : la bibliothèque de tags n'est utile que pour cette étape
      applyAudioTags(tagged, { title, artist, album: title, albumArtist: artist, year: yearOf(info.created_at) });
    } catch (err) {
      log(`⚠️ Tags non écrits pour « ${title} » : ${err.message}`);
    }

    const profile = require('./libraryProfiles').current(); // bibliothèque (dossier + Plex) du profil actif
    let folder = path.join(profile.musicDir, artist, title);
    if (await fs.pathExists(path.join(folder, `${title}${extension}`))) folder = `${folder} (${trackId})`;
    await fs.ensureDir(folder);
    const destination = path.join(folder, `${title}${extension}`);
    await fs.move(tagged, destination);

    log(`✅ Set SoundCloud téléchargé : ${destination}`);
    await triggerPlexScan(profile);
    setJob(trackId, { state: 'done', percent: 100, message: `${artist} / ${title}` });
  } catch (err) {
    await fs.remove(partial).catch(() => {});
    const detail = err.response?.status ? `HTTP ${err.response.status}` : err.message;
    log(`❌ Échec du téléchargement du set SoundCloud « ${title} » : ${detail}`);
    setJob(trackId, { state: 'error', message: err instanceof HttpError ? err.message : `Échec du téléchargement (${detail})` });
  }
}

/**
 * Vérifie que le titre est téléchargeable puis lance le téléchargement en arrière-plan.
 * @returns {Promise<{status: string}>} 'started' (ou 'running' si déjà en cours)
 * @throws {HttpError} 400 identifiant invalide, 403 téléchargement non autorisé par l'artiste, 404 titre introuvable
 */
async function startSoundCloudDownload(rawId) {
  const trackId = parseTrackId(rawId);
  if (!trackId) throw new HttpError(400, 'Identifiant SoundCloud invalide');
  if (getJobStatus(trackId)?.state === 'running') return { status: 'running' };

  let info;
  try {
    info = await fetchTrackInfo(trackId);
  } catch (err) {
    throw new HttpError(err.response?.status === 404 ? 404 : 502, 'Titre SoundCloud introuvable');
  }

  if (!info.downloadable || info.has_downloads_left === false) {
    throw new HttpError(403, 'Téléchargement non autorisé par l\'artiste sur SoundCloud');
  }

  setJob(trackId, { state: 'running', percent: 0, message: '' });
  runDownload(trackId, info); // en arrière-plan : le navigateur suit l'avancement par GET /api/soundcloud/download/:id
  return { status: 'started' };
}

module.exports = { startSoundCloudDownload, getJobStatus, parseTrackId, safeName };
