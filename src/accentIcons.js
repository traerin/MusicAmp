/**
 * Icônes de l'application (onglet du navigateur, écran d'accueil iOS / Android) dans la couleur d'accentuation choisie.
 *
 * Les icônes d'origine (public/assets : logo.svg, favicon-32.png, apple-touch-icon.png, icon-192.png) ont une étiquette de
 * vinyle orange. Pour une autre couleur, on repart de CES fichiers et on ne change que l'étiquette :
 *   - SVG : la couleur de remplissage de l'étiquette est remplacée ;
 *   - PNG : chaque pixel de l'étiquette est un mélange « orange + fond du disque » (bords lissés) ; on retrouve la part
 *     d'orange de chaque pixel et on la remplace par la même part de la nouvelle couleur. Le reste de l'image est inchangé.
 * Aucune bibliothèque d'image : lecture / écriture PNG avec zlib (fourni par Node).
 *
 * Chaque couleur est créée une seule fois puis GARDÉE dans data/icons/<version>/<couleur>/ : plusieurs profils avec des
 * couleurs différentes ne refont jamais le travail, et les couleurs déjà créées ne sont jamais remplacées.
 */
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const config = require('./config');

const DEFAULT_ACCENT = 'ff6a1f';
const ORANGE = [0xff, 0x6a, 0x1f];
const DISC = [0x26, 0x28, 0x2b]; // fond du disque autour de l'étiquette (logo.svg : #26282b)
const VERSION = 'v1'; // à changer si la méthode de création change (les anciennes icônes seraient alors ignorées)
const DATA_DIR = path.dirname(process.env.SETTINGS_FILE || path.join(__dirname, '..', 'data', 'settings.json'));
const CACHE_DIR = path.join(DATA_DIR, 'icons', VERSION);
const ASSETS_DIR = path.join(config.PUBLIC_DIR, 'assets');

/** Fichiers proposés : nom -> type. */
const FILES = {
  'logo.svg': 'image/svg+xml',
  'favicon-32.png': 'image/png',
  'apple-touch-icon.png': 'image/png',
  'icon-192.png': 'image/png'
};

/** « #FF6A1F », « ff6a1f » -> « ff6a1f » ; null sinon (3 chiffres refusés : l'URL doit être unique par couleur). */
function normalizeHex(value) {
  const text = String(value || '').trim().replace(/^#/, '').toLowerCase();
  return /^[0-9a-f]{6}$/.test(text) ? text : null;
}

const toRgb = (hex) => { const n = parseInt(hex, 16); return [(n >> 16) & 255, (n >> 8) & 255, n & 255]; };

// --- PNG : lecture et écriture (8 bits par canal, RGB ou RGBA, non entrelacé : le format des icônes d'origine) ---

const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c; }
  return t;
})();
function crc32(buf) {
  let c = -1;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 255] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

function decodePng(buf) {
  if (buf.readUInt32BE(0) !== 0x89504e47) throw new Error('pas un PNG');
  let pos = 8; let ihdr = null; const idat = [];
  while (pos < buf.length) {
    const len = buf.readUInt32BE(pos); const type = buf.toString('ascii', pos + 4, pos + 8);
    const data = buf.subarray(pos + 8, pos + 8 + len);
    if (type === 'IHDR') ihdr = { width: data.readUInt32BE(0), height: data.readUInt32BE(4), depth: data[8], color: data[9], interlace: data[12] };
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
    pos += 12 + len;
  }
  if (!ihdr || ihdr.depth !== 8 || ihdr.interlace !== 0 || (ihdr.color !== 2 && ihdr.color !== 6)) throw new Error('format PNG non pris en charge');
  const channels = ihdr.color === 6 ? 4 : 3;
  const stride = ihdr.width * channels;
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const px = Buffer.alloc(stride * ihdr.height);
  for (let y = 0; y < ihdr.height; y++) {
    const filter = raw[y * (stride + 1)];
    const line = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    const out = y * stride;
    for (let x = 0; x < stride; x++) {
      const a = x >= channels ? px[out + x - channels] : 0;
      const b = y > 0 ? px[out - stride + x] : 0;
      const c = x >= channels && y > 0 ? px[out - stride + x - channels] : 0;
      let v = line[x];
      if (filter === 1) v += a;
      else if (filter === 2) v += b;
      else if (filter === 3) v += (a + b) >> 1;
      else if (filter === 4) { const p = a + b - c; const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c); v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c; }
      else if (filter !== 0) throw new Error('filtre PNG inconnu');
      px[out + x] = v & 255;
    }
  }
  return { width: ihdr.width, height: ihdr.height, channels, px };
}

function chunk(type, data) {
  const head = Buffer.alloc(8); head.writeUInt32BE(data.length, 0); head.write(type, 4, 'ascii');
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])), 0);
  return Buffer.concat([head, data, crc]);
}

function encodePng({ width, height, channels, px }) {
  const stride = width * channels;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) { raw[y * (stride + 1)] = 0; px.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride); }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4); ihdr[8] = 8; ihdr[9] = channels === 4 ? 6 : 2;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0))
  ]);
}

// --- Recoloration de l'étiquette ---

/** Remplace l'orange de l'étiquette par `rgb` (image décodée modifiée sur place). */
function recolorLabel(img, rgb) {
  const { width, height, channels, px } = img;
  const at = (x, y) => (y * width + x) * channels;
  // 1. L'étiquette : centre et rayon d'après les pixels franchement orange
  let n = 0, sx = 0, sy = 0;
  const isOrange = (i) => (channels === 3 || px[i + 3] > 200) && Math.abs(px[i] - ORANGE[0]) < 24 && Math.abs(px[i + 1] - ORANGE[1]) < 24 && Math.abs(px[i + 2] - ORANGE[2]) < 24;
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) if (isOrange(at(x, y))) { n++; sx += x; sy += y; }
  if (n < 4) throw new Error('étiquette orange introuvable');
  const cx = sx / n, cy = sy / n;
  let r = 0;
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) if (isOrange(at(x, y))) r = Math.max(r, Math.hypot(x - cx, y - cy));
  r += 0.5;
  // 2. Zone traitée : l'étiquette et son bord lissé, sans atteindre les sillons (rayon 11,6 contre 8,2 pour l'étiquette dans logo.svg)
  const limit = Math.min(r + 0.9, r * 1.35);
  // 3. Chaque pixel = mélange « fond du disque + orange » : sa part d'orange `a` (projection sur le segment fond -> orange)
  //    est remplacée par la même part de la nouvelle couleur. Un pixel qui n'est pas sur ce segment (autre couleur) est laissé tel quel.
  const od = ORANGE.map((v, k) => v - DISC[k]);
  const od2 = od[0] * od[0] + od[1] * od[1] + od[2] * od[2];
  for (let y = Math.max(0, Math.floor(cy - limit)); y <= Math.min(height - 1, Math.ceil(cy + limit)); y++) {
    for (let x = Math.max(0, Math.floor(cx - limit)); x <= Math.min(width - 1, Math.ceil(cx + limit)); x++) {
      if (Math.hypot(x - cx, y - cy) > limit) continue;
      const i = at(x, y);
      const dv = [px[i] - DISC[0], px[i + 1] - DISC[1], px[i + 2] - DISC[2]];
      let a = (dv[0] * od[0] + dv[1] * od[1] + dv[2] * od[2]) / od2;
      if (!(a > 0.02)) continue; // fond du disque ou trou central : inchangé
      a = Math.min(1, a);
      const off = Math.hypot(dv[0] - a * od[0], dv[1] - a * od[1], dv[2] - a * od[2]);
      if (off > 14) continue; // pas un mélange orange / disque
      for (let k = 0; k < 3; k++) px[i + k] = Math.max(0, Math.min(255, Math.round(DISC[k] + a * (rgb[k] - DISC[k]) + (px[i + k] - DISC[k] - a * od[k]))));
    }
  }
  return img;
}

function build(file, hex) {
  const source = fs.readFileSync(path.join(ASSETS_DIR, file));
  if (file.endsWith('.svg')) {
    const svg = source.toString('utf8');
    if (!/#ff6a1f/i.test(svg)) throw new Error('couleur de l\'étiquette introuvable dans logo.svg');
    return Buffer.from(svg.replace(/#ff6a1f/gi, `#${hex}`), 'utf8');
  }
  return encodePng(recolorLabel(decodePng(source), toRgb(hex)));
}

/**
 * Icône `file` dans la couleur `hex` : { body, type }, ou null si la demande n'est pas valide.
 * Créée au premier appel puis lue dans data/icons ; la couleur d'origine renvoie le fichier d'origine.
 * `create: false` : null si elle n'a pas encore été créée.
 */
function getIcon(hexInput, file, { create = true } = {}) {
  const hex = normalizeHex(hexInput);
  if (!hex || !Object.prototype.hasOwnProperty.call(FILES, file)) return null;
  const type = FILES[file];
  if (hex === DEFAULT_ACCENT) return { body: fs.readFileSync(path.join(ASSETS_DIR, file)), type };
  const target = path.join(CACHE_DIR, hex, file);
  try { return { body: fs.readFileSync(target), type, cached: true }; } catch (e) { /* pas encore créée */ }
  if (!create) return null;
  // Nouvelle couleur : toutes les tailles sont créées d'un coup (onglet, écran d'accueil iOS, Android) et gardées
  let body = null;
  for (const name of Object.keys(FILES)) {
    const dest = path.join(CACHE_DIR, hex, name);
    if (name !== file && fs.existsSync(dest)) continue;
    let made;
    if (name === file) made = body = build(name, hex);
    else { try { made = build(name, hex); } catch (e) { continue; } } // autre taille absente de /assets : sans effet sur celle demandée
    try {
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      const tmp = `${dest}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, made);
      fs.renameSync(tmp, dest); // écriture atomique
    } catch (e) { /* dossier data en lecture seule : l'icône est quand même servie */ }
  }
  return { body, type, cached: false };
}

/** GET /api/icons/<couleur>/<fichier> (ex. /api/icons/2f9bff/favicon-32.png). */
function registerIconRoutes(app) {
  app.get('/api/icons/:hex/:file', (req, res) => {
    let icon;
    // Demande sans connexion (navigateur qui charge l'icône à part, voir security.js) : seulement une icône déjà créée,
    // pour qu'un inconnu ne puisse pas remplir le disque en demandant des milliers de couleurs
    try { icon = getIcon(req.params.hex, req.params.file, { create: !req.anonymousIcon }); } catch (err) {
      return res.status(500).type('text/plain').send(`Icône impossible à créer : ${err.message}`);
    }
    if (!icon) return res.status(404).type('text/plain').send('Icône inconnue.');
    res.set('Content-Type', icon.type);
    // Le contenu ne change jamais pour une même adresse (la couleur est dans l'adresse)
    res.set('Cache-Control', 'public, max-age=2592000, immutable');
    res.send(icon.body);
  });
}

module.exports = { registerIconRoutes, getIcon, normalizeHex, FILES, _test: { decodePng, encodePng, recolorLabel } };
