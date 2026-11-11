/**
 * Sécurité : tout ce qui protège l'application quand elle est joignable depuis Internet.
 *
 *   1. Authentification      identifiant + mot de passe (AUTH_USER / AUTH_PASSWORD), session par cookie.
 *   2. Anti-CSRF             refuse les requêtes qui modifient quelque chose si elles viennent d'un autre site.
 *   3. Limitation de débit   plafonne le nombre de requêtes par adresse IP.
 *   4. En-têtes HTTP         protections standard des navigateurs (+ politique CSP).
 *   5. Anti-SSRF             `safeGet` : le serveur ne va chercher que des adresses de sites musicaux connus,
 *                            jamais le réseau interne (Proxmox, slskd, Plex…).
 *
 * L'authentification n'est active que si des identifiants sont définis (sinon un avertissement s'affiche au
 * démarrage) : cela évite de se retrouver enfermé dehors lors de la mise à jour. Les identifiants viennent du
 * docker-compose (AUTH_USER / AUTH_PASSWORD) ou de la page Réglages (roue crantée, voir settingsStore.js) ;
 * ceux de la page Réglages priment. Tout est relu à chaque requête : aucun redémarrage après un changement.
 *
 * ⚠️ Le mot de passe circule en clair sur du HTTP simple. Sur Internet, l'application doit donc être
 * derrière HTTPS (reverse proxy) ou un VPN : voir le README de sécurité.
 */
const crypto = require('crypto');
const dnsCb = require('dns');
const dns = dnsCb.promises;
const net = require('net');
const axios = require('axios');
const config = require('./config');
const settings = require('./settingsStore');
const { log } = require('./logger');

// =============================================================================
// 1. AUTHENTIFICATION
// =============================================================================

const SESSION_COOKIE = 'ma_session';
const SESSION_MS = 30 * 24 * 3600 * 1000; // 30 jours
// Secret des cookies : AUTH_SECRET du docker-compose, sinon un secret créé automatiquement et gardé dans
// data/settings.json (voir settingsStore.js) : dans les deux cas les sessions sont conservées au redémarrage.
// Lu à la première utilisation seulement, pour ne rien écrire tant que personne n'utilise la connexion.
let secretCache = null;
const getSecret = () => (secretCache = secretCache || settings.getSessionSecret());

// Les identifiants enregistrés dans l'interface entrent dans la clé de signature : changer de mot de passe
// invalide toutes les sessions ouvertes avec l'ancien (celles des identifiants du docker-compose ne changent pas).
const sign = (payload) => {
  const { fingerprint } = settings.getAuth();
  const secret = getSecret();
  return crypto.createHmac('sha256', fingerprint ? `${secret}:${fingerprint}` : secret).update(payload).digest('hex');
};

function readCookie(req, name) {
  const header = req.headers.cookie || '';
  for (const part of header.split(';')) {
    const [key, ...rest] = part.trim().split('=');
    if (key !== name) continue;
    // Cookie mal formé (« %E0%A4%A ») : ignoré, comme s'il était absent (sinon erreur 500 avant même la connexion)
    try { return decodeURIComponent(rest.join('=')); } catch (e) { return null; }
  }
  return null;
}

function hasValidSession(req) {
  const token = readCookie(req, SESSION_COOKIE);
  if (!token) return false;

  const [expires, signature] = token.split('.');
  if (!expires || !signature || Number(expires) < Date.now()) return false;

  const expected = sign(expires);
  return signature.length === expected.length && crypto.timingSafeEqual(Buffer.from(signature), Buffer.from(expected));
}

function hasValidBasicAuth(req, auth = settings.getAuth()) {
  if (!auth.enabled) return false;
  const header = req.headers.authorization || '';
  if (!header.startsWith('Basic ')) return false;

  const decoded = Buffer.from(header.slice(6), 'base64').toString('utf8');
  const separator = decoded.indexOf(':');
  if (separator < 0) return false;

  return auth.check(decoded.slice(0, separator), decoded.slice(separator + 1));
}

// Échecs de connexion par IP : au-delà de 10 en 15 minutes, on bloque cette IP pendant le reste de la fenêtre
const FAIL_WINDOW_MS = 15 * 60 * 1000;
const FAIL_MAX = 10;
const failures = new Map(); // ip → { count, since }

function isBlocked(ip) {
  const entry = failures.get(ip);
  if (!entry) return false;
  if (Date.now() - entry.since > FAIL_WINDOW_MS) { failures.delete(ip); return false; }
  return entry.count >= FAIL_MAX;
}

function recordFailure(ip) {
  const entry = failures.get(ip);
  if (!entry || Date.now() - entry.since > FAIL_WINDOW_MS) failures.set(ip, { count: 1, since: Date.now() });
  else entry.count++;
}

// Les IP dont la fenêtre est passée sont oubliées régulièrement (la liste ne grossit pas indéfiniment)
setInterval(() => {
  const now = Date.now();
  for (const [ip, entry] of failures) if (now - entry.since > FAIL_WINDOW_MS) failures.delete(ip);
}, FAIL_WINDOW_MS).unref();

const isHttps = (req) => req.secure || req.headers['x-forwarded-proto'] === 'https';

/** Ouvre une session (cookie) pour la requête en cours. */
function issueSession(req, res) {
  const expires = String(Date.now() + SESSION_MS);
  // Le cookie sert aux connexions Socket.IO (navigateurs qui n'envoient pas l'identifiant sur le WebSocket)
  res.cookie(SESSION_COOKIE, `${expires}.${sign(expires)}`, {
    httpOnly: true, sameSite: 'strict', secure: isHttps(req), maxAge: SESSION_MS
  });
}

/**
 * Icônes de l'application, lisibles SANS connexion : certains navigateurs les téléchargent à part, sans l'identifiant ni le
 * cookie de la page (Firefox sur Android, Safari / iPhone pour l'écran d'accueil). Sans cela, ils affichent une lettre ou un
 * chiffre à la place du logo. Ce ne sont que des images du logo, rien de privé. Liste fermée, lecture seule.
 */
const PUBLIC_ICON = /^\/(?:assets\/(?:logo\.svg|favicon-32\.png|apple-touch-icon\.png|icon-192\.png)|api\/icons\/[0-9a-f]{6}\/(?:logo\.svg|favicon-32\.png|apple-touch-icon\.png|icon-192\.png))$/;
const isPublicIcon = (req) => (req.method === 'GET' || req.method === 'HEAD') && PUBLIC_ICON.test(req.path);

/** Middleware : exige une session valide ou un identifiant correct (fenêtre de connexion du navigateur). */
function authMiddleware(req, res, next) {
  const auth = settings.getAuth();
  if (!auth.enabled) return next();
  if (hasValidSession(req)) return next();

  if (isBlocked(req.ip)) {
    res.setHeader('Retry-After', String(Math.ceil(FAIL_WINDOW_MS / 1000)));
    return res.status(429).send('Trop de tentatives. Réessaie plus tard.');
  }

  if (hasValidBasicAuth(req, auth)) {
    failures.delete(req.ip);
    issueSession(req, res);
    return next();
  }

  // Icône demandée sans connexion : servie quand même (icônes déjà créées seulement, voir accentIcons.js)
  if (isPublicIcon(req) && !req.headers.authorization) { req.anonymousIcon = true; return next(); }

  if (req.headers.authorization) {
    recordFailure(req.ip);
    log(`🚫 Connexion refusée depuis ${req.ip} (identifiants incorrects)`);
  }
  res.setHeader('WWW-Authenticate', 'Basic realm="Music App", charset="UTF-8"');
  return res.status(401).send('Authentification requise.');
}

/**
 * Pour Socket.IO (allowRequest) : la connexion n'est acceptée qu'avec une session ou un identifiant valide.
 * Mêmes règles que la page : une IP bloquée (trop d'essais) est refusée, et un mauvais identifiant compte comme un essai raté
 * (sinon le temps réel servirait à deviner le mot de passe sans limite). `req.ip` n'existe pas ici (requête hors Express).
 */
function socketAllowRequest(req, callback) {
  const auth = settings.getAuth();
  if (!auth.enabled) return callback(null, true);
  if (hasValidSession(req)) return callback(null, true);
  // Derrière un proxy de confiance (TRUST_PROXY), l'adresse du visiteur est celle qu'il transmet, comme pour Express
  const forwarded = config.TRUST_PROXY ? String(req.headers['x-forwarded-for'] || '').split(',').pop().trim() : '';
  const ip = forwarded || req.socket?.remoteAddress || '';
  if (isBlocked(ip)) return callback(null, false);
  if (hasValidBasicAuth(req, auth)) { failures.delete(ip); return callback(null, true); }
  if (req.headers.authorization) {
    recordFailure(ip);
    log(`🚫 Connexion temps réel refusée depuis ${ip} (identifiants incorrects)`);
  }
  return callback(null, false);
}

// =============================================================================
// 2. ANTI-CSRF
// =============================================================================

/**
 * Les navigateurs renvoient automatiquement l'identifiant mémorisé, même quand c'est un AUTRE site qui déclenche
 * la requête. Pour tout ce qui modifie quelque chose (POST, DELETE…), on exige donc que la requête vienne de nous.
 */
function csrfGuard(req, res, next) {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();

  const site = req.headers['sec-fetch-site'];
  if (site) {
    if (site === 'same-origin' || site === 'none') return next();
    return res.status(403).json({ error: 'Requête interdite (origine externe)' });
  }

  // Anciens navigateurs : on compare l'en-tête Origin au nom du site
  const origin = req.headers.origin;
  if (origin) {
    try {
      const host = req.headers['x-forwarded-host'] || req.headers.host;
      if (new URL(origin).host !== host) return res.status(403).json({ error: 'Requête interdite (origine externe)' });
    } catch (e) {
      return res.status(403).json({ error: 'Requête interdite' });
    }
  }
  return next();
}

// =============================================================================
// 3. LIMITATION DE DÉBIT
// =============================================================================

/**
 * Plafonne le nombre de requêtes par IP sur une fenêtre de temps (en mémoire, suffisant pour un seul serveur).
 * @param {{ windowMs: number, max: number, skip?: (req) => boolean }} options
 */
function rateLimit({ windowMs, max, skip }) {
  const hits = new Map(); // ip → { count, resetAt }
  setInterval(() => {
    const now = Date.now();
    for (const [ip, entry] of hits) if (entry.resetAt < now) hits.delete(ip);
  }, windowMs).unref();

  return (req, res, next) => {
    if (skip && skip(req)) return next();

    const now = Date.now();
    let entry = hits.get(req.ip);
    if (!entry || entry.resetAt < now) {
      entry = { count: 0, resetAt: now + windowMs };
      hits.set(req.ip, entry);
    }

    entry.count++;
    if (entry.count > max) {
      res.setHeader('Retry-After', String(Math.ceil((entry.resetAt - now) / 1000)));
      return res.status(429).json({ error: 'Trop de requêtes, réessaie dans un instant.' });
    }
    return next();
  };
}

// =============================================================================
// 4. EN-TÊTES HTTP
// =============================================================================

// Politique de contenu : limite d'où la page peut charger scripts, images, connexions… Aucun script venu d'un autre
// site (Tailwind est compilé dans css/tailwind.css) ; 'unsafe-inline' reste nécessaire pour les scripts écrits dans les
// vues, blob: pour les travailleurs du lecteur HLS.
const CSP = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline' blob:",
  "style-src 'self' 'unsafe-inline'",           // polices et icônes sont hébergées sur le serveur (public/fonts, public/vendor)
  "font-src 'self' data:",
  "img-src 'self' data: blob:",
  "media-src 'self' blob:",
  "connect-src 'self' ws: wss:",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'"
].join('; ');

function securityHeaders(req, res, next) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=()');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  // Par défaut la politique CSP ne fait que SIGNALER (console du navigateur) ; CSP_ENFORCE=true la rend bloquante
  res.setHeader(settings.getCspEnforce() ? 'Content-Security-Policy' : 'Content-Security-Policy-Report-Only', CSP);
  if (isHttps(req)) res.setHeader('Strict-Transport-Security', 'max-age=15552000');
  next();
}

// =============================================================================
// 5. ANTI-SSRF : requêtes sortantes limitées à des sites connus
// =============================================================================

// Sites que le serveur a le droit d'interroger au nom d'un visiteur (pochettes, extraits, liens collés).
// Un nom couvre aussi ses sous-domaines. Ajouter d'autres sites : page Réglages (roue crantée) ou
// PROXY_ALLOWED_HOSTS="exemple.com,autre.org".
const BUILTIN_HOSTS = [
  // Deezer
  'deezer.com', 'deezer.page.link', 'dzcdn.net',
  // MusicBrainz / pochettes
  'musicbrainz.org', 'coverartarchive.org', 'archive.org',
  // SoundCloud
  'soundcloud.com', 'sndcdn.com', 'soundcloud.cloud',
  // Spotify, Apple Music, YouTube, Tidal, Qobuz
  'spotify.com', 'scdn.co', 'spotifycdn.com',
  'apple.com', 'mzstatic.com',
  'youtube.com', 'youtu.be', 'ytimg.com', 'googleusercontent.com',
  'tidal.com', 'qobuz.com',
  // Bandcamp (pages et pochettes), Shazam (pages et lien court shz.am)
  'bandcamp.com', 'bcbits.com', 'shazam.com', 'shz.am',
  // Beatport (recherche, pochettes et extraits audio)
  'beatport.com', 'beatportcdn.com'
];

const hostAllowed = (hostname) => [...BUILTIN_HOSTS, ...settings.getProxyHosts()].some((d) => hostname === d || hostname.endsWith(`.${d}`));

/** Adresse IP privée, locale ou réservée (réseau interne, localhost, métadonnées cloud…) ? */
function isPrivateIp(ip) {
  if (net.isIPv6(ip)) {
    const lower = ip.toLowerCase();
    if (lower === '::1' || lower === '::') return true;
    const mapped = lower.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    if (mapped) return isPrivateIp(mapped[1]);
    // Adresse IPv4 écrite en hexadécimal dans une adresse IPv6 (::ffff:7f00:1 = 127.0.0.1, 64:ff9b::7f00:1 en NAT64)
    const hexV4 = lower.match(/^(?:::ffff:|64:ff9b::)([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
    if (hexV4) {
      const hi = parseInt(hexV4[1], 16); const lo = parseInt(hexV4[2], 16);
      return isPrivateIp(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`);
    }
    const nat64 = lower.match(/^64:ff9b::(\d+\.\d+\.\d+\.\d+)$/);
    if (nat64) return isPrivateIp(nat64[1]);
    return /^f[cd]/.test(lower) || /^fe[89ab]/.test(lower) || /^::/.test(lower); // fc00::/7, fe80::/10, anciennes formes « ::a.b.c.d »
  }
  const [a, b, c] = ip.split('.').map(Number);
  return a === 0 || a === 10 || a === 127 || a >= 224 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 192 && b === 0) ||
    (a === 198 && (b === 18 || b === 19)) ||
    (a === 198 && b === 51 && c === 100) || (a === 203 && b === 0 && c === 113); // plages de documentation (jamais sur Internet)
}

/**
 * Résolution DNS utilisée au moment même de la connexion (requêtes de safeGet) : refuse une adresse interne. Ferme deux
 * trous de la seule vérification préalable : un nom qui change d'adresse entre la vérification et la connexion (« DNS
 * rebinding ») et une redirection vers un site autorisé dont le nom pointe vers le réseau interne.
 */
function safeLookup(hostname, options, callback) {
  if (typeof options === 'function') { callback = options; options = {}; }
  const opts = typeof options === 'number' ? { family: options } : (options || {});
  dnsCb.lookup(hostname, { ...opts, all: true }, (err, addresses) => {
    if (err) return callback(err);
    if (!addresses.length || addresses.some((a) => isPrivateIp(a.address))) {
      return callback(Object.assign(new Error(`Adresse interne refusée : ${hostname}`), { code: 'EPRIVATEADDR' }));
    }
    if (opts.all) return callback(null, addresses);
    return callback(null, addresses[0].address, addresses[0].family);
  });
}

/** Vérifie une adresse AVANT de la contacter. Lève une erreur si elle n'est pas autorisée. */
async function assertSafeUrl(rawUrl) {
  let url;
  try {
    url = new URL(rawUrl);
  } catch (e) {
    throw new Error('Adresse invalide');
  }

  if (url.protocol !== 'https:') throw new Error('Seul HTTPS est autorisé');
  if (url.port && url.port !== '443') throw new Error('Port non autorisé');
  if (url.username || url.password) throw new Error('Identifiants dans l\'adresse interdits');
  if (net.isIP(url.hostname) || !hostAllowed(url.hostname.toLowerCase())) throw new Error(`Site non autorisé : ${url.hostname}`);

  // Le nom doit pointer vers Internet, pas vers le réseau interne
  const addresses = await dns.lookup(url.hostname, { all: true });
  if (addresses.length === 0 || addresses.some((a) => isPrivateIp(a.address))) {
    throw new Error(`Adresse interne refusée : ${url.hostname}`);
  }
  return url;
}

/**
 * Équivalent de axios.get pour une adresse fournie par un visiteur : vérifie l'adresse de départ ET chaque
 * redirection (un site autorisé ne peut pas nous renvoyer vers le réseau interne).
 */
async function safeGet(rawUrl, options = {}) {
  await assertSafeUrl(rawUrl);
  return axios.get(rawUrl, {
    ...options,
    lookup: safeLookup,
    maxRedirects: 3,
    beforeRedirect: (redirectOptions) => {
      if (redirectOptions.protocol !== 'https:' || net.isIP(redirectOptions.hostname) || !hostAllowed(String(redirectOptions.hostname).toLowerCase())) {
        throw new Error(`Redirection refusée vers ${redirectOptions.hostname}`);
      }
    }
  });
}

// =============================================================================

/**
 * Réponse qui relaie un contenu venu d'un autre site (pochette, extrait, clé HLS) : si quelqu'un ouvre directement cette
 * adresse, le contenu s'affiche « en bac à sable » (aucun script, aucun formulaire), même si le site d'origine a renvoyé une
 * page HTML ou une image SVG piégée. Sans effet sur l'usage normal (<img>, <audio>, hls.js).
 */
function sandboxProxied(res) {
  res.setHeader('Content-Security-Policy', "sandbox; default-src 'none'; img-src 'self' data:; media-src 'self'; style-src 'unsafe-inline'");
}

/** Rappelle au démarrage ce qui est (ou n'est pas) protégé. */
function logSecurityStatus() {
  const auth = settings.getAuth();
  if (auth.enabled) log(`🔒 Authentification activée (utilisateur : ${auth.user}, réglée depuis ${auth.source === 'interface' ? 'la page Réglages' : 'le docker-compose'}).`);
  else if (auth.source === 'interface') log('⚠️ SÉCURITÉ : authentification désactivée depuis la page Réglages. Ne pas exposer sur Internet.');
  else log('⚠️ SÉCURITÉ : aucune authentification (AUTH_USER / AUTH_PASSWORD non définis, ni réglage dans la page Réglages). Ne pas exposer sur Internet.');
  if (!settings.getCspEnforce()) log('ℹ️ Politique CSP en mode « signalement » (page Réglages ou CSP_ENFORCE=true pour la rendre bloquante).');
}

/** Pour la page Réglages : vérifier un mot de passe avec la même protection contre les essais répétés que la connexion. */
function checkPasswordAttempt(req, password) {
  const auth = settings.getAuth();
  if (!auth.enabled) return { ok: true };
  if (isBlocked(req.ip)) return { ok: false, blocked: true };
  if (typeof password === 'string' && password && auth.check(auth.user, password)) {
    failures.delete(req.ip);
    return { ok: true };
  }
  recordFailure(req.ip);
  log(`🚫 Mot de passe actuel incorrect dans la page Réglages (depuis ${req.ip}).`);
  return { ok: false, blocked: false };
}

module.exports = {
  authMiddleware,
  socketAllowRequest,
  csrfGuard,
  rateLimit,
  securityHeaders,
  safeGet,
  assertSafeUrl,
  isPrivateIp,
  sandboxProxied,
  logSecurityStatus,
  issueSession,
  checkPasswordAttempt,
  BUILTIN_HOSTS,
  get AUTH_ENABLED() { return settings.getAuth().enabled; }
};
