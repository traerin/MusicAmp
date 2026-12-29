/**
 * Écoute des morceaux de la bibliothèque dans le lecteur du site (outil Playlists, historique des téléchargements).
 *   - proxy(req, res, url, headers) : relaie un flux du serveur multimédia (Plex, Jellyfin, Navidrome) en gardant les
 *     sauts dans le morceau (en-tête Range) ; le jeton du serveur reste ici.
 *   - file(req, res, path) : sert un fichier de la bibliothèque (sauts compris).
 *   - mp3(req, res, input, headers) : convertit à la volée en MP3 320 kbps avec ffmpeg, pour les formats que le navigateur
 *     ne lit pas (ALAC, AIFF dans Chrome…). Pas de saut possible dans ce cas. Une conversion interrompue (source qui
 *     coupe) coupe aussi la réponse : sans cela le navigateur recevait un MP3 plus court, terminé « proprement », et le
 *     lecteur hors ligne le gardait comme complet (un morceau de 10 min réduit à 1 min).
 */
const i18n = require('./i18n');
const fs = require('fs');
const path = require('path');
const axios = require('axios');
const { spawn } = require('child_process');
const { log } = require('./logger');

const PASS_HEADERS = ['content-type', 'content-length', 'content-range', 'accept-ranges', 'last-modified', 'etag'];

/** Type audio d'après l'extension, quand le serveur n'en donne pas de précis. */
const AUDIO_TYPES = { flac: 'audio/flac', mp3: 'audio/mpeg', m4a: 'audio/mp4', mp4: 'audio/mp4', aac: 'audio/aac', ogg: 'audio/ogg', oga: 'audio/ogg', opus: 'audio/ogg', wav: 'audio/wav', aif: 'audio/aiff', aiff: 'audio/aiff', wma: 'audio/x-ms-wma' };
const typeOf = (name) => AUDIO_TYPES[String(name || '').split('.').pop().toLowerCase()] || null;

async function proxy(req, res, url, headers = {}, { name, guard = {} } = {}) { // guard : options axios qui limitent les adresses (podcasts)
  const ctrl = new AbortController();
  req.on('close', () => ctrl.abort());
  let up;
  try {
    up = await axios.get(url, {
      headers: { ...headers, ...(req.headers.range ? { Range: req.headers.range } : {}) },
      responseType: 'stream', timeout: 20000, signal: ctrl.signal, validateStatus: (s) => s < 500, maxRedirects: 3, ...guard
    });
  } catch (err) {
    if (!res.headersSent) res.status(502).end();
    return;
  }
  if (up.status >= 400) { up.data.destroy(); return res.status(up.status === 416 ? 416 : 404).end(); }
  // Les 20 s ci-dessus valent pour la réponse du serveur de musique, pas pour la suite : un lecteur en pause (ou qui a
  // assez d'avance) cesse de lire, et le relais coupait au bout de 20 s. Pendant l'écoute : 10 min sans rien recevoir.
  try { up.request.setTimeout(10 * 60 * 1000); } catch (e) { /* rien */ }
  res.status(up.status);
  for (const h of PASS_HEADERS) if (up.headers[h]) res.setHeader(h, up.headers[h]);
  // Certains serveurs répondent « application/octet-stream » : le navigateur lit mieux avec le vrai type
  // L'extension du fichier fait foi quand on la connaît : Plex annonce parfois un type que le navigateur ne reconnaît
  // pas (« audio/x-flac »…), et le lecteur hors ligne convertissait alors chaque morceau en MP3 (deux téléchargements)
  if (typeOf(name)) res.setHeader('Content-Type', typeOf(name));
  if (!up.headers['accept-ranges']) res.setHeader('Accept-Ranges', 'bytes');
  res.setHeader('Cache-Control', 'private, no-store');
  up.data.on('error', () => res.destroy());
  up.data.pipe(res);
}

function file(req, res, filePath) {
  const type = typeOf(filePath);
  res.sendFile(filePath, { acceptRanges: true, dotfiles: 'allow', headers: { 'Cache-Control': 'private, no-store', ...(type ? { 'Content-Type': type } : {}) } }, (err) => {
    if (err && !res.headersSent) res.status(err.statusCode === 404 ? 404 : 500).end();
  });
}

function mp3(req, res, input, headers = {}, { limits = [] } = {}) { // limits : options ffmpeg pour une source étrangère (podcasts)
  const args = ['-hide_banner', '-loglevel', 'error'];
  const hdr = Object.entries(headers).map(([k, v]) => `${k}: ${v}\r\n`).join('');
  if (hdr) args.push('-headers', hdr);
  // Source par le réseau (Plex) : ffmpeg se reconnecte et reprend où il en était si la connexion coupe un instant
  if (/^https?:/i.test(String(input))) args.push('-reconnect', '1', '-reconnect_streamed', '1', '-reconnect_on_network_error', '1', '-reconnect_delay_max', '5');
  args.push(...limits, '-i', input, '-vn', '-map', '0:a:0', '-c:a', 'libmp3lame', '-b:a', '320k', '-f', 'mp3', 'pipe:1');
  let ff;
  try { ff = spawn('ffmpeg', args, { stdio: ['ignore', 'pipe', 'pipe'] }); } catch (err) { return res.status(500).end(); }
  let errText = ''; let ioError = false; let clientGone = false;
  ff.stderr.on('data', (d) => {
    errText = (errText + d).slice(-400);
    // ffmpeg finit avec le code 0 même quand la source a coupé en route : on le repère à ses messages
    if (IO_ERROR.test(String(d))) ioError = true;
  });
  ff.on('error', () => { if (!res.headersSent) res.status(500).end(); });
  ff.on('close', (code) => {
    if (clientGone) return;
    if (code === 0 && !ioError) { res.end(); return; }
    const why = errText.trim().split('\n').pop() || `code ${code}`;
    log(ioError ? i18n.t('log.playback_mp3_conversion_interrupted', why) : i18n.t('log.playback_can_t_convert_to_mp3', why));
    res.destroy(); // le navigateur voit une erreur, pas un morceau complet
  });
  req.on('close', () => { if (!res.writableEnded) { clientGone = true; ff.kill('SIGKILL'); } });
  res.status(200).setHeader('Content-Type', 'audio/mpeg');
  res.setHeader('Cache-Control', 'private, no-store');
  ff.stdout.pipe(res, { end: false }); // la fin est décidée à la sortie de ffmpeg (voir « close »)
}
/** Messages de ffmpeg qui signalent une source coupée ou illisible en cours de route (et non un simple avertissement). */
const IO_ERROR = /Input\/output error|Connection (reset|refused|timed out)|Error retrieving a packet|Broken pipe|Server returned [45]\d\d/i;

// --- Pochette d'un fichier de la bibliothèque ----------------------------------------------
const COVER_NAME = /^(cover|folder|front|album|albumart|artwork)\.(jpe?g|png|webp)$/i;
const COVER_WORD = /cover|front|folder|album|artwork|pochette|art\b/i;
const IMAGE_EXT = /\.(jpe?g|png|webp)$/i;

/** Image du dossier de l'album : cover.jpg & co, sinon une image au nom parlant, sinon la seule image du dossier. */
async function folderCover(dir) {
  let names;
  try { names = (await fs.promises.readdir(dir)).filter((n) => IMAGE_EXT.test(n)); } catch (_) { return null; }
  const pick = names.find((n) => COVER_NAME.test(n)) || names.find((n) => COVER_WORD.test(n)) || (names.length === 1 ? names[0] : null);
  return pick ? path.join(dir, pick) : null;
}

/** Pochette intégrée au fichier audio, extraite par ffmpeg en JPEG (null si aucune). */
function embeddedCover(input) {
  return new Promise((resolve) => {
    let ff;
    try { ff = spawn('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-i', input, '-an', '-map', '0:v:0', '-frames:v', '1', '-c:v', 'mjpeg', '-f', 'image2', 'pipe:1'], { stdio: ['ignore', 'pipe', 'ignore'] }); } catch (_) { return resolve(null); }
    const chunks = []; let size = 0;
    const timer = setTimeout(() => ff.kill('SIGKILL'), 15000);
    ff.stdout.on('data', (d) => { size += d.length; if (size <= 10 * 1024 * 1024) chunks.push(d); });
    ff.on('error', () => { clearTimeout(timer); resolve(null); });
    ff.on('close', (code) => { clearTimeout(timer); resolve(code === 0 && size ? Buffer.concat(chunks) : null); });
  });
}

/** Envoie la pochette d'un fichier : image du dossier, sinon pochette intégrée, sinon 404. */
async function cover(req, res, input, { own = false } = {}) { // own : la pochette du fichier d'abord (dossier de titres seuls : une seule image pour tous)
  res.setHeader('Cache-Control', 'private, max-age=86400');
  const mine = own ? await embeddedCover(input) : null;
  if (mine) return res.type('image/jpeg').send(mine);
  const img = await folderCover(path.dirname(input));
  if (img) return res.sendFile(img);
  const buf = own ? null : await embeddedCover(input);
  if (buf) return res.type('image/jpeg').send(buf);
  return res.status(404).end();
}

module.exports = { proxy, file, mp3, cover, typeOf };
