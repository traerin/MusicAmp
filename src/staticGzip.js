/**
 * Fichiers statiques compressés (gzip), sans dépendance : les vues HTML, le CSS et le JavaScript partent 3 à 5 fois plus
 * légers (ex. batch.html 145 Ko → ~30 Ko, hls.min.js 620 Ko → ~190 Ko). Utile surtout à distance (VPN, mobile).
 *
 * Placé juste AVANT express.static, avec les mêmes options de cache : il ne sert que ce qu'il sait servir à l'identique
 * (fichier texte existant, navigateur qui accepte gzip, sans « Range ») et laisse express.static faire tout le reste.
 * Chaque fichier est compressé une seule fois puis gardé en mémoire tant qu'il ne change pas (taille + date).
 */
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const COMPRESSIBLE = /\.(html?|css|js|mjs|map|json|svg|txt|xml)$/i;
const MAX_BYTES = 4 * 1024 * 1024; // au-delà, servi tel quel
const cache = new Map();           // chemin -> { size, mtimeMs, gz }

const acceptsGzip = (req) => /\bgzip\b/i.test(String(req.headers['accept-encoding'] || ''));

/** Version compressée d'un fichier (depuis le cache si inchangé). */
function gzipOf(file, stat) {
  const known = cache.get(file);
  if (known && known.size === stat.size && known.mtimeMs === stat.mtimeMs) return known.gz;
  const gz = zlib.gzipSync(fs.readFileSync(file), { level: 9 });
  cache.set(file, { size: stat.size, mtimeMs: stat.mtimeMs, gz });
  return gz;
}

/**
 * Envoie `file` compressé si c'est possible ; sinon renvoie false (l'appelant sert le fichier normalement).
 * Mêmes en-têtes qu'express.static (Content-Type, Cache-Control, Last-Modified, ETag propre à la version compressée).
 */
function sendGzipped(req, res, file, { maxAge = 0, immutable = false } = {}) {
  if ((req.method !== 'GET' && req.method !== 'HEAD') || req.headers.range || !acceptsGzip(req) || !COMPRESSIBLE.test(file)) return false;
  let stat;
  try { stat = fs.statSync(file); } catch (e) { return false; }
  if (!stat.isFile() || stat.size > MAX_BYTES) return false;
  let gz;
  try { gz = gzipOf(file, stat); } catch (e) { return false; }

  res.setHeader('Vary', 'Accept-Encoding');
  res.setHeader('Cache-Control', `public, max-age=${Math.floor(maxAge / 1000)}${immutable ? ', immutable' : ''}`);
  res.setHeader('Last-Modified', stat.mtime.toUTCString());
  res.setHeader('ETag', `W/"${stat.size.toString(16)}-${Math.floor(stat.mtimeMs).toString(16)}-gz"`);
  res.type(path.extname(file));
  if (req.fresh) { res.status(304).end(); return true; }
  res.setHeader('Content-Encoding', 'gzip');
  res.setHeader('Content-Length', gz.length);
  res.status(200).end(req.method === 'HEAD' ? undefined : gz);
  return true;
}

const DAY = 24 * 3600 * 1000;
const toMs = (v) => (typeof v === 'string' ? (parseInt(v, 10) || 0) * DAY : Number(v) || 0); // « 30d » ou millisecondes

/**
 * Middleware pour un dossier (`root`) ou un fichier unique (`root` = fichier, monté sur son adresse).
 * @param {{ maxAge?: number|string, immutable?: boolean }} options mêmes valeurs que pour express.static
 */
function staticGzip(root, options = {}) {
  const opts = { maxAge: toMs(options.maxAge), immutable: Boolean(options.immutable) };
  const base = path.resolve(root);
  const single = fs.existsSync(base) && fs.statSync(base).isFile();
  return (req, res, next) => {
    let file = base;
    if (!single) {
      let rel;
      try { rel = decodeURIComponent(req.path); } catch (e) { return next(); }
      if (rel.includes('\0') || rel.split('/').some((part) => part.startsWith('.'))) return next(); // fichiers cachés, « .. »
      if (rel.endsWith('/')) rel += 'index.html';
      file = path.join(base, rel);
      if (!file.startsWith(base + path.sep)) return next();
    }
    if (!sendGzipped(req, res, file, opts)) return next();
    return undefined;
  };
}

module.exports = { staticGzip, sendGzipped, _test: { cache } };
