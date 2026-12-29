/**
 * Sécurité : tout ce qui protège l'application quand elle est joignable depuis Internet.
 *
 *   1. Authentification      page /login, identifiant + mot de passe, sessions enregistrées sur le serveur (sessions.js).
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
const i18n = require('./i18n');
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

const sessions = require('./sessions');
const SESSION_COOKIE = 'ma_sid';
const LEGACY_COOKIE = 'ma_session'; // ancien cookie signé (avant les sessions enregistrées) : effacé, il faut se reconnecter une fois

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
const sessionToken = (req) => readCookie(req, SESSION_COOKIE);
const hasValidSession = (req) => Boolean(sessions.check(sessionToken(req), req));

// Échecs de connexion par IP : au-delà de 10 en 15 minutes, on bloque cette IP pendant le reste de la fenêtre.
// En plus : chaque échec allonge le délai de réponse (0,5 s, 1 s, 2 s… jusqu'à 8 s), et à partir du 3e échec une
// preuve de travail est demandée (voir plus bas).
const FAIL_WINDOW_MS = 15 * 60 * 1000;
const FAIL_MAX = 10;
const POW_AFTER = 3;
const failures = new Map(); // ip → { count, since }

function failCount(ip) {
  const entry = failures.get(ip);
  if (!entry) return 0;
  if (Date.now() - entry.since > FAIL_WINDOW_MS) { failures.delete(ip); return 0; }
  return entry.count;
}
const isBlocked = (ip) => failCount(ip) >= FAIL_MAX;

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

/** Ouvre une session enregistrée pour la requête en cours (cookie HttpOnly, SameSite=Lax : il suit un lien venu d'ailleurs). */
function issueSession(req, res, { remember = true } = {}) {
  const old = sessionToken(req);
  if (old) sessions.revokeToken(old); // nouvelle connexion : nouvel identifiant de session
  const { token, maxAge } = sessions.create(req, { remember });
  res.cookie(SESSION_COOKIE, token, { httpOnly: true, sameSite: 'lax', secure: isHttps(req), path: '/', ...(maxAge ? { maxAge } : {}) });
  res.clearCookie(LEGACY_COOKIE);
}

/**
 * Preuve de travail auto-hébergée (même principe qu'ALTCHA, sans service tiers ni traçage) : après plusieurs échecs, le
 * navigateur doit trouver un nombre n tel que SHA-256(sel + n) commence par POW_BITS bits à zéro (une à deux secondes
 * de calcul). Le défi est signé par le serveur, expire au bout de 5 minutes et ne sert qu'une fois.
 */
const POW_BITS = 18;
const POW_TTL_MS = 5 * 60 * 1000;
const usedChallenges = new Map(); // sel → expiration
const powKey = () => crypto.createHash('sha256').update(`pow:${settings.getSessionSecret()}`).digest();
function newChallenge() {
  const salt = `${crypto.randomBytes(12).toString('hex')}.${Date.now() + POW_TTL_MS}`;
  return { salt, bits: POW_BITS, signature: crypto.createHmac('sha256', powKey()).update(salt).digest('hex') };
}
function leadingZeroBits(buf) {
  let n = 0;
  for (const byte of buf) { if (byte === 0) { n += 8; continue; } n += Math.clz32(byte) - 24; break; }
  return n;
}
function verifyChallenge(pow) {
  if (!pow || typeof pow.salt !== 'string' || typeof pow.signature !== 'string' || pow.salt.length > 100) return false;
  const expected = crypto.createHmac('sha256', powKey()).update(pow.salt).digest('hex');
  if (pow.signature.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(pow.signature), Buffer.from(expected))) return false;
  const expires = Number(pow.salt.split('.')[1]);
  if (!(expires > Date.now()) || usedChallenges.has(pow.salt)) return false;
  const nonce = String(pow.nonce ?? '');
  if (!/^\d{1,12}$/.test(nonce)) return false;
  if (leadingZeroBits(crypto.createHash('sha256').update(pow.salt + nonce).digest()) < POW_BITS) return false;
  usedChallenges.set(pow.salt, expires);
  return true;
}
setInterval(() => { const t = Date.now(); for (const [s, e] of usedChallenges) if (e < t) usedChallenges.delete(s); }, POW_TTL_MS).unref();

/** Adresse de retour après connexion : chemin interne seulement (« /… », jamais « // », « \ » ni adresse complète). */
function safeNext(value) {
  const v = String(value || '');
  if (!v.startsWith('/') || v.startsWith('//') || v.includes('\\') || /^\/[^?#]*:/.test(v) || v.length > 500) return '/';
  if (v.startsWith('/login')) return '/';
  return v;
}

/**
 * Icônes de l'application, lisibles SANS connexion : certains navigateurs les téléchargent à part, sans le cookie de la
 * page (Firefox sur Android, Safari / iPhone pour l'écran d'accueil). Ce ne sont que des images du logo, rien de privé.
 * Même chose pour le manifeste et les icônes du lecteur installable (/player). Liste fermée, lecture seule.
 */
const PUBLIC_ICON = /^\/(?:player\/(?:manifest\.webmanifest|icons\/(?:icon-192|icon-512|maskable-512|apple-touch-icon)\.png)|assets\/(?:logo\.svg|favicon-32\.png|apple-touch-icon\.png|icon-192\.png)|api\/icons\/[0-9a-f]{6}\/(?:logo\.svg|favicon-32\.png|apple-touch-icon\.png|icon-192\.png))$/;
const isPublicIcon = (req) => (req.method === 'GET' || req.method === 'HEAD') && PUBLIC_ICON.test(req.path);
/** Page de connexion et ce qu'elle charge : accessibles sans session. */
// Même thème que le site : mêmes scripts d'apparence (theme-mode, ui-style, accent, appname), mêmes feuilles, thèmes installés
const LOGIN_PUBLIC = /^\/(?:login|i18n\.js|api\/auth\/(?:login|challenge|appearance)|js\/(?:login|theme-mode|ui-style|accent|appname)\.js|css\/(?:tailwind|theme|fonts|style)\.css|fonts\/.+|vendor\/fontawesome\/.+|themes\/[\w-]+\/.+)$/;
const isLoginPublic = (req) => LOGIN_PUBLIC.test(req.path);

/**
 * Middleware : exige une session valide. Sans session, une page demandée par le navigateur renvoie vers /login (puis
 * revient à l'adresse demandée) ; un appel d'API reçoit 401. Aucun en-tête « WWW-Authenticate » : plus jamais la
 * fenêtre grise du navigateur. L'accès « Basic » (identifiant dans l'en-tête) n'est plus accepté : les autres
 * applications passent par les clés d'API (/api/ext/v1).
 */
function authMiddleware(req, res, next) {
  const auth = settings.getAuth();
  if (!auth.enabled) return next();
  if (hasValidSession(req)) return next();
  if (isLoginPublic(req)) return next();
  // Icône demandée sans connexion : servie quand même (icônes déjà créées seulement, voir accentIcons.js)
  if (isPublicIcon(req)) { req.anonymousIcon = true; return next(); }

  const wantsPage = (req.method === 'GET' || req.method === 'HEAD') && !req.path.startsWith('/api/') && /text\/html/.test(String(req.headers.accept || ''));
  if (wantsPage) return res.redirect(302, `/login?next=${encodeURIComponent(safeNext(req.originalUrl))}`);
  return res.status(401).type('text').send('Connexion requise.');
}

/** Socket.IO (allowRequest) : la connexion temps réel n'est acceptée qu'avec une session valide. */
function socketAllowRequest(req, callback) {
  const auth = settings.getAuth();
  if (!auth.enabled) return callback(null, true);
  return callback(null, hasValidSession(req));
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const GENERIC_ERROR = 'Identifiant ou mot de passe incorrect.';

/** Routes de connexion : page /login, défi, connexion, déconnexion, liste et révocation des sessions. */
function registerAuthRoutes(app) {
  const page = require('path').join(config.PUBLIC_DIR, 'login.html');
  app.get('/login', (req, res) => {
    if (!settings.getAuth().enabled || hasValidSession(req)) return res.redirect(302, safeNext(req.query.next));
    res.set('Cache-Control', 'no-store');
    if (!require('./staticGzip').sendHtml(req, res, page)) res.sendFile(page); // dans la langue choisie
  });

  // Défi de preuve de travail : seulement après quelques échecs depuis cette adresse
  app.get('/api/auth/challenge', (req, res) => {
    res.set('Cache-Control', 'no-store');
    const count = failCount(req.ip);
    res.json({ required: count >= POW_AFTER, blocked: count >= FAIL_MAX, ...(count >= POW_AFTER ? newChallenge() : {}) });
  });

  app.post('/api/auth/login', async (req, res) => {
    const auth = settings.getAuth();
    if (!auth.enabled) return res.json({ ok: true, next: '/' });
    const ip = req.ip;
    const count = failCount(ip);
    if (count >= FAIL_MAX) {
      res.setHeader('Retry-After', String(Math.ceil(FAIL_WINDOW_MS / 1000)));
      return res.status(429).json({ error: 'Trop de tentatives depuis cette adresse. Réessaie dans un quart d\'heure.' });
    }
    const { user, password, remember, pow } = req.body || {};
    if (count >= POW_AFTER && !verifyChallenge(pow)) return res.status(400).json({ error: 'Vérification anti-robot à refaire.', pow: true });
    const ok = typeof user === 'string' && typeof password === 'string' && user.length < 200 && password.length < 500 && auth.check(user, password);
    if (!ok) {
      recordFailure(ip);
      log(`${i18n.t('log.sign_in_refused_from_x_wrong', ip)}`);
      await wait(Math.min(8000, 500 * 2 ** Math.max(0, failCount(ip) - 1))); // délai qui s'allonge à chaque échec
      return res.status(401).json({ error: GENERIC_ERROR, pow: failCount(ip) >= POW_AFTER });
    }
    failures.delete(ip);
    issueSession(req, res, { remember: remember !== false });
    log(`${i18n.t('log.sign_in_succeeded_from_x_x', ip, remember !== false ? 'se souvenir 90 jours' : i18n.t('settings.browser_session'))}`);
    res.json({ ok: true, next: safeNext(req.body && req.body.next) });
  });

  app.post('/api/auth/logout', (req, res) => {
    const token = sessionToken(req);
    if (token) sessions.revokeToken(token);
    res.clearCookie(SESSION_COOKIE, { path: '/' });
    res.clearCookie(LEGACY_COOKIE);
    res.json({ ok: true });
  });

  app.get('/api/auth/sessions', (req, res) => res.json({ sessions: sessions.list(sessionToken(req)) }));
  app.post('/api/auth/sessions/revoke', (req, res) => {
    const id = String((req.body && req.body.id) || '');
    const mine = sessions.list(sessionToken(req)).find((s) => s.current);
    if (mine && mine.id === id) return res.status(400).json({ error: 'C\'est la session de cet appareil : utilise « Se déconnecter ».' });
    res.json({ ok: sessions.revoke(id) });
  });
  app.post('/api/auth/sessions/revoke-others', (req, res) => res.json({ ok: true, closed: sessions.revokeOthers(sessionToken(req)) }));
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

// Lecteur : la dictée de « Playlist sur mesure » a besoin du micro (permis sur ce site, pages du lecteur seulement).
// Le moteur de reconnaissance tourne dans un worker servi avec sa propre politique (voir src/voiceModel.js).
const isPlayer = (req) => /^\/player(\/|$)/.test(req.path);

function securityHeaders(req, res, next) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Permissions-Policy', `camera=(), microphone=(${isPlayer(req) ? 'self' : ''}), geolocation=(), payment=()`);
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  // Par défaut la politique CSP BLOQUE ; en mode « signalement » (Réglages, ou CSP_ENFORCE=false) elle ne fait que signaler dans la console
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

/**
 * Options axios pour une adresse donnée par un site tiers (flux de podcast : tous les sites sont permis, contrairement à safeGet) :
 * http(s) seulement, et jamais le réseau interne, redirections comprises. `allowHost` : hôte tapé par la personne elle-même
 * (flux hébergé chez elle), seule exception. Lève une erreur si l'adresse de départ est refusée.
 */
function publicOnly(rawUrl, allowHost = '') {
  const refuse = (h) => Object.assign(new Error(`Adresse interne refusée : ${h}`), { code: 'EPRIVATEADDR' });
  const check = (protocol, hostname) => {
    const h = String(hostname || '').replace(/^\[|\]$/g, '').toLowerCase();
    if (!/^https?:$/.test(protocol)) throw refuse(protocol);
    if (h !== allowHost && net.isIP(h) && isPrivateIp(h)) throw refuse(h); // une adresse IP ne passe pas par la résolution de nom
  };
  const u = new URL(rawUrl); check(u.protocol, u.hostname);
  return {
    lookup: (hostname, options, callback) => (String(hostname).toLowerCase() === allowHost ? dnsCb.lookup : safeLookup)(hostname, options, callback),
    maxRedirects: 5,
    beforeRedirect: (o) => check(o.protocol, o.hostname)
  };
}
const hostOf = (rawUrl) => { try { return new URL(rawUrl).hostname.replace(/^\[|\]$/g, '').toLowerCase(); } catch (e) { return ''; } };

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
  if (config.AUTH_RESET) log(config.AUTH_USER && config.AUTH_PASSWORD
    ? i18n.t('server.auth_reset_active_credentials_from_the')
    : i18n.t('server.auth_reset_active_but_auth_user'));
  if (auth.enabled) log(`${i18n.t('log.authentication_on_user_x_set_from', auth.user, auth.source === 'interface' ? i18n.t('server.the_settings_page') : 'le docker-compose')}`);
  else if (auth.source === 'interface') log(i18n.t('log.security_authentication_turned_off_from_the'));
  else log(i18n.t('log.security_no_authentication_auth_user_auth'));
  if (!settings.getCspEnforce()) log(i18n.t('log.csp_policy_in_report_mode_only'));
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
  log(`${i18n.t('log.wrong_current_password_on_the_settings', req.ip)}`);
  return { ok: false, blocked: false };
}

module.exports = {
  authMiddleware,
  socketAllowRequest,
  csrfGuard,
  rateLimit,
  securityHeaders,
  safeGet,
  publicOnly,
  hostOf,
  assertSafeUrl,
  isPrivateIp,
  sandboxProxied,
  logSecurityStatus,
  issueSession,
  registerAuthRoutes,
  checkPasswordAttempt,
  BUILTIN_HOSTS,
  get AUTH_ENABLED() { return settings.getAuth().enabled; }
};
