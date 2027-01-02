/**
 * Sécurité : tout ce qui protège l'application quand elle est joignable depuis Internet.
 *
 *   1. Authentification      page /login, identifiant + mot de passe, second facteur facultatif (twoFactor.js), sessions enregistrées sur le
 *                            serveur (sessions.js).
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
const passkeys = require('./passkeys');
const twoFactor = require('./twoFactor');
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

// Connexions qui restent ouvertes (Socket.IO, flux des logs, morceau en cours d'envoi) : vérifiées à leur ouverture seulement, elles survivaient à une déconnexion ou à une
// session révoquée. Elles sont maintenant revues à chaque changement de session, et toutes les 5 s (session expirée, second facteur remis à zéro).
const live = new Map(); // requête d'ouverture → fermeture
function watchLive(req, close) { live.set(req, close); const gone = () => live.delete(req); req.on('close', gone); if (req.socket) req.socket.once('close', gone); }
function sweepLive() {
  if (!live.size || !settings.getAuth().enabled) return;
  for (const [req, close] of live) if (!sessions.isOpen(sessionToken(req))) { live.delete(req); try { close(); } catch (e) { /* déjà fermée */ } }
}
sessions.onChange(sweepLive);
setInterval(sweepLive, 5 * 1000).unref();
/** Écoute : le morceau en cours d'envoi s'arrête avec la session (l'appareil qui vient de changer de session le reprend seul). */
function watchStream(req, res, next) { if (/^\/api\/(?:playlists\/(?:stream|hls)|history\/stream|library\/stream)/.test(req.path)) { watchLive(req, () => res.destroy()); res.once('close', () => live.delete(req)); } next(); }

/**
 * Réponses privées, succès et erreurs comprises (placé avant la connexion, l'anti-CSRF et la limite de débit, pour que leurs refus l'aient aussi) :
 *   - connexion, sessions, réglages, installation, logs : jamais gardés, nulle part (no-store) ;
 *   - reste de l'API : jamais par un proxy ou un CDN (private), et revérifié par le navigateur (no-cache : ETag et 304 comme avant).
 * Les routes qui ont leur propre règle (pochettes, écoute…) la gardent. Une erreur (4xx, 5xx) n'est jamais gardée, sauf règle propre à la route.
 */
const PRIVATE_PATH = /^\/(?:login|setup|api\/(?:auth|settings|setup|logs|diagnostics))(?:\/|\.html$|$)/i;
const API_CACHE = 'private, no-cache';
function noStore(req, res, next) { if (PRIVATE_PATH.test(req.path)) res.setHeader('Cache-Control', 'no-store'); else if (/^\/api\//i.test(req.path)) {
  res.setHeader('Cache-Control', API_CACHE); const writeHead = res.writeHead;
  res.writeHead = function (status, ...rest) { if (status >= 400 && res.getHeader('Cache-Control') === API_CACHE) res.setHeader('Cache-Control', 'no-store'); return writeHead.call(this, status, ...rest); };
} next(); }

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

// Derrière un proxy non déclaré (TRUST_PROXY vide), tous les visiteurs ont l'adresse du proxy : dix mots de passe faux d'un inconnu bloquent la connexion de
// tout le monde un quart d'heure. Dit une fois dans les logs, et dans les Réglages.
let proxySeen = false;
function noticeProxy(req, res, next) { if (!proxySeen && req.headers['x-forwarded-for'] && !trustProxy()) { proxySeen = true; log(i18n.t('log.trust_proxy_missing')); } next(); }
/**
 * TRUST_PROXY : nombre de proxys devant MusicAmp, ou leurs adresses (« loopback, 10.0.0.0/8 »). « true » est lu comme 1 : croire toute la chaîne laisserait
 * n'importe qui choisir l'adresse vue par la limite d'essais. Valeur invalide : ignorée et signalée (elle empêchait le serveur de démarrer).
 */
let proxyInvalid = false;
function trustProxy() {
  const v = String(config.TRUST_PROXY || '').trim(); if (!v || /^(false|non|no)$/i.test(v)) return false; if (/^\d{1,2}$/.test(v)) return Number(v); if (/^(true|oui|yes|\*)$/i.test(v)) return 1;
  const list = v.split(',').map((x) => x.trim()).filter(Boolean); try { require('proxy-addr').compile(list); return list; } catch (e) { proxyInvalid = true; return false; }
}
const proxyNotice = () => (proxyInvalid ? 'invalid' : proxySeen ? 'missing' : '');

const isHttps = (req) => req.secure || req.headers['x-forwarded-proto'] === 'https';

/** Ouvre une session enregistrée pour la requête en cours (cookie HttpOnly, SameSite=Lax : il suit un lien venu d'ailleurs). */
function issueSession(req, res, { remember = true, passkey = '' } = {}) {
  const old = sessionToken(req);
  if (old) sessions.revokeToken(old); // nouvelle connexion : nouvel identifiant de session
  const { token, maxAge } = sessions.create(req, { remember, passkey });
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
const LOGIN_PUBLIC = /^\/(?:login|i18n\.js|api\/auth\/(?:login|challenge|appearance|passkey\/(?:options|login))|js\/(?:login|passkey|theme-mode|ui-style|accent|appname)\.js|css\/(?:tailwind|theme|fonts|style)\.css|fonts\/.+|vendor\/fontawesome\/.+|themes\/[\w-]+\/.+)$/;
const isLoginPublic = (req) => LOGIN_PUBLIC.test(req.path);

/**
 * Middleware : exige une session valide. Sans session, une page demandée par le navigateur renvoie vers /login (puis
 * revient à l'adresse demandée) ; un appel d'API reçoit 401. Aucun en-tête « WWW-Authenticate » : plus jamais la
 * fenêtre grise du navigateur. L'accès « Basic » (identifiant dans l'en-tête) n'est plus accepté : les autres
 * applications passent par les clés d'API (/api/ext/v1).
 */
function authMiddleware(req, res, next) {
  if (!settings.isSetupDone()) return next(); // installation en cours : setupWizard.gate, placé juste avant, n'a laissé passer que l'assistant
  const auth = settings.getAuth();
  if (!auth.enabled) return next();
  if (auth.locked) return refuseLocked(req, res, auth.locked);
  if (hasValidSession(req)) return next();
  if (isLoginPublic(req)) return next();
  // Icône demandée sans connexion : servie quand même (icônes déjà créées seulement, voir accentIcons.js)
  if (isPublicIcon(req)) { req.anonymousIcon = true; return next(); }

  const wantsPage = (req.method === 'GET' || req.method === 'HEAD') && !req.path.startsWith('/api/') && /text\/html/.test(String(req.headers.accept || ''));
  res.setHeader('Cache-Control', 'no-store'); // un refus ne doit pas être resservi après la connexion
  if (wantsPage) return res.redirect(302, `/login?next=${encodeURIComponent(safeNext(req.originalUrl))}`);
  return res.status(401).type('text').send('Connexion requise.');
}

/** Connexion attendue mais aucun identifiant utilisable (réglages perdus, AUTH_REQUIRED…) : personne n'entre, et la page dit quoi faire sur le serveur. */
function refuseLocked(req, res, why) {
  const text = { lost: () => i18n.t('server.locked_settings_lost'), required: () => i18n.t('server.locked_auth_required'), missing: () => i18n.t('server.locked_credentials_missing') }[why]();
  res.status(503).set('Cache-Control', 'no-store');
  return req.path.startsWith('/api/') ? res.json({ error: text, locked: true }) : res.type('text').send(text);
}

/** Socket.IO (allowRequest) : la connexion temps réel n'est acceptée qu'avec une session valide. */
function socketAllowRequest(req, callback) {
  const auth = settings.getAuth();
  if (auth.locked || !settings.isSetupDone()) return callback(null, false);
  if (!auth.enabled) return callback(null, true);
  return callback(null, hasValidSession(req));
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
/** Même message quel que soit ce qui est faux (identifiant, mot de passe, code, pause après trop de codes) : il ne dit pas à un inconnu qu'il a trouvé le mot de passe. */
const genericError = () => i18n.t('server.wrong_username_or_password');
const codeError = (why) => i18n.t({ used: 'server.two_factor_code_used', clock: 'server.two_factor_clock', pause: 'server.two_factor_pause', broken: 'server.two_factor_unavailable' }[why] || 'server.two_factor_wrong_code');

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
    res.json({ days: config.SESSION_DAYS, required: count >= POW_AFTER, blocked: count >= FAIL_MAX, passkey: passkeysOn() && passkeys.has(String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim()), ...(count >= POW_AFTER ? newChallenge() : {}) });
  });

  app.post('/api/auth/login', async (req, res) => {
    const auth = settings.getAuth(); const asked = Date.now();
    if (!auth.enabled) return res.json({ ok: true, next: '/' });
    const ip = req.ip;
    const count = failCount(ip);
    if (count >= FAIL_MAX) {
      res.setHeader('Retry-After', String(Math.ceil(FAIL_WINDOW_MS / 1000)));
      return res.status(429).json({ error: 'Trop de tentatives depuis cette adresse. Réessaie dans un quart d\'heure.' });
    }
    const { user, password, remember, pow, otp } = req.body || {};
    const second = twoFactor.status();
    if (second === 'broken') return res.status(503).json({ error: i18n.t('server.two_factor_unavailable') }); // avant le mot de passe : ne dit rien sur lui
    if (count >= POW_AFTER && !verifyChallenge(pow)) return res.status(400).json({ error: 'Vérification anti-robot à refaire.', pow: true });
    const ok = typeof user === 'string' && typeof password === 'string' && user.length < 200 && password.length < 500 && auth.check(user, password);
    // Second facteur : seulement si le mot de passe est juste (sinon un inconnu pourrait épuiser les essais du vrai utilisateur)
    // En deux temps : mot de passe juste et pas encore de code → « codeNeeded », sans session ni échec compté. Un inconnu ne sait donc pas si le second
    // facteur est actif ; il saurait, avec le bon mot de passe, qu'il est bon (choix assumé, comme la plupart des sites : il reste bloqué par le code).
    if (ok && second === 'on' && !(typeof otp === 'string' && otp.trim())) { log(i18n.t('log.password_ok_code_asked_x', ip)); return res.status(401).json({ codeNeeded: true, pow: count >= POW_AFTER }); }
    const code = ok && second === 'on' ? twoFactor.consume(otp.slice(0, 40)) : { ok: true };
    if (code.why === 'broken') return res.status(503).json({ error: i18n.t('server.two_factor_unavailable') });
    if (!ok || !code.ok) {
      recordFailure(ip);
      log(ok ? i18n.t('log.sign_in_refused_from_x_code', ip) : `${i18n.t('log.sign_in_refused_from_x_wrong', ip)}`);
      // Délai qui s'allonge à chaque échec, compté depuis l'arrivée de la demande : le temps de réponse ne dit pas ce qui était faux
      await wait(Math.max(0, Math.min(8000, 500 * 2 ** Math.max(0, failCount(ip) - 1)) - (Date.now() - asked)));
      return res.status(401).json({ error: ok ? codeError(code.why) : genericError(), ...(ok ? { codeNeeded: true } : {}), pow: failCount(ip) >= POW_AFTER });
    }
    failures.delete(ip);
    if (code.kind === 'recovery') log(i18n.t('log.recovery_code_used_x_left_x', ip, code.left));
    issueSession(req, res, { remember: remember !== false });
    log(`${i18n.t('log.sign_in_succeeded_from_x_x', ip, remember !== false ? i18n.t('log.remembered_x_days', config.SESSION_DAYS) : i18n.t('settings.browser_session'))}`);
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
  registerTwoFactorRoutes(app);
  registerPasskeyRoutes(app);
}

/** AUTH_RESET (mot de passe oublié, ou compte repris par quelqu'un d'autre) : seuls les identifiants du docker-compose comptent, pas les passkeys. */
const passkeysOn = () => settings.getAuth().enabled && !config.AUTH_RESET;
/**
 * Passkeys (src/passkeys.js).
 *   POST /api/auth/passkey/options  {}                          sans session : défi à faire signer par l'appareil
 *   POST /api/auth/passkey/login    { response, remember }      sans session : ouvre une session, sans mot de passe ni code
 *   POST /api/auth/passkey/begin    { password, code?, name }   mot de passe (et code) vérifiés : options de création
 *   POST /api/auth/passkey/finish   { response }                passkey enregistrée
 *   POST /api/auth/passkey/remove   { password, code?, ref }    retirée, et les sessions qu'elle a ouvertes sont fermées
 * Un mot de passe faux bloque l'adresse pour le mot de passe, pas pour les passkeys : une signature ne se devine pas, et le propriétaire garde une entrée.
 */
function registerPasskeyRoutes(app) {
  const open = rateLimit({ windowMs: 60 * 1000, max: 30 }); const change = rateLimit({ windowMs: 60 * 1000, max: 20 });
  const route = (name, limiter, work) => app.post(`/api/auth/passkey/${name}`, limiter, async (req, res) => {
    if (!passkeysOn()) return res.status(400).json({ error: i18n.t(config.AUTH_RESET ? 'server.passkey_auth_reset' : 'server.two_factor_needs_login') });
    try { await work(req, res, req.body || {}); } catch (e) { log(i18n.t('log.passkey_failed_x', e.message)); if (!res.headersSent) res.status(500).json({ error: i18n.t('server.passkey_not_saved') }); }
  });
  const proven = (req, res, body) => { const a = checkPasswordAttempt(req, body.password, body.code); if (a.ok) return true; res.status(a.blocked ? 429 : 403).json({ error: a.error }); return false; };
  const owner = (req) => crypto.createHash('sha256').update(String(sessionToken(req))).digest('hex');
  const WHY = { address: 'server.passkey_address', unavailable: 'server.passkey_unavailable', full: 'server.passkey_full', already: 'server.passkey_already', expired: 'server.passkey_expired', storage: 'server.passkey_not_saved' };
  const no = (res, r, status = 400) => res.status(status).json({ error: i18n.t(WHY[r.why] || 'server.passkey_refused') });

  route('options', open, async (req, res) => { const options = await passkeys.challenge(req.headers.origin); if (!options) return no(res, { why: 'address' }); return res.json({ ok: true, options }); });
  route('login', open, async (req, res, body) => {
    if (twoFactor.status() === 'broken') return res.status(503).json({ error: i18n.t('server.two_factor_unavailable') }); // comme le mot de passe : données de connexion abîmées, personne n'entre
    const r = await passkeys.login(body.response);
    if (!r.ok) { log(i18n.t('log.passkey_refused_from_x_x', req.ip, r.detail || r.why)); return no(res, r, r.why === 'storage' ? 503 : 401); }
    issueSession(req, res, { remember: body.remember !== false, passkey: passkeys.ref(r.id) }); log(i18n.t('log.passkey_sign_in_from_x_x', req.ip, r.name)); return res.json({ ok: true, next: safeNext(body.next) });
  });
  route('begin', change, async (req, res, body) => {
    if (!passkeys.siteOf(req.headers.origin)) return no(res, { why: 'address' }); const d = passkeys.describe(); if (!d.available || d.full) return no(res, { why: d.full ? 'full' : 'unavailable' });
    if (!proven(req, res, body)) return undefined; // en dernier : sinon un code serait usé pour rien
    const r = await passkeys.begin({ owner: owner(req), user: settings.getAuth().user, origin: req.headers.origin, name: body.name || sessions._deviceOf(String(req.headers['user-agent'] || '')), appName: settings.getAppName() });
    return r.ok ? res.json({ ok: true, options: r.options }) : no(res, r);
  });
  route('finish', change, async (req, res, body) => {
    const r = await passkeys.finish({ owner: owner(req), response: body.response }); if (!r.ok) { if (r.detail) log(i18n.t('log.passkey_failed_x', r.detail)); return no(res, r); }
    log(i18n.t('log.passkey_added_x_from_x', r.name, req.ip)); return res.json({ ok: true, passkeys: passkeys.describe() });
  });
  route('remove', change, async (req, res, body) => {
    if (!proven(req, res, body)) return undefined; const k = passkeys.remove(String(body.ref || '')); if (!k) return no(res, { why: 'expired' }, 404);
    const mine = sessions.list(sessionToken(req)).find((s) => s.current); const closed = sessions.revokePasskey(passkeys.ref(k.id), mine && mine.id); log(i18n.t('log.passkey_removed_x_from_x', k.name, req.ip)); return res.json({ ok: true, closed, passkeys: passkeys.describe() });
  });
}

/**
 * Second facteur (Réglages › Sécurité). Tout changement demande le mot de passe, et le code en cours s'il est déjà actif : une session trouvée ouverte
 * ne suffit pas. Chaque changement ferme toutes les sessions (empreinte, voir sessions.js) ; celle de l'appareil utilisé est rouverte aussitôt.
 *   POST /api/auth/two-factor/start    { password, code? }  nouveau secret et son QR code (rien n'est encore changé)
 *   POST /api/auth/two-factor/confirm  { code }             premier code juste : activé, renvoie les codes de secours (une seule fois)
 *   POST /api/auth/two-factor/codes    { password, code }   nouveaux codes de secours
 *   POST /api/auth/two-factor/disable  { password, code }   arrêt
 */
function registerTwoFactorRoutes(app) {
  const limiter = rateLimit({ windowMs: 60 * 1000, max: 20 });
  const route = (name, work) => app.post(`/api/auth/two-factor/${name}`, limiter, (req, res) => {
    const auth = settings.getAuth(); if (!auth.enabled) return res.status(400).json({ error: i18n.t('server.two_factor_needs_login') });
    try { return work(req, res, req.body || {}, auth); } catch (e) { log(i18n.t('log.two_factor_change_failed_x', e.message)); return res.status(500).json({ error: i18n.t('server.two_factor_not_saved') }); }
  });
  const proven = (req, res, body) => { const a = checkPasswordAttempt(req, body.password, body.code); if (a.ok) return true; res.status(a.blocked ? 429 : 403).json({ error: a.error }); return false; };
  const owner = (req) => crypto.createHash('sha256').update(String(sessionToken(req))).digest('hex');
  const renewSession = (req, res) => { const s = sessions.list(sessionToken(req)).find((x) => x.current); return () => issueSession(req, res, { remember: s ? s.remember : true }); };
  route('start', (req, res, body, auth) => { if (proven(req, res, body)) res.json({ ok: true, ...twoFactor.begin(owner(req), auth.user) }); });
  route('confirm', (req, res, body) => {
    const reopen = renewSession(req, res); const r = twoFactor.confirm(owner(req), body.code);
    if (!r.ok) return res.status(400).json({ error: i18n.t(r.why === 'expired' ? 'server.two_factor_start_again' : 'server.two_factor_wrong_code') });
    reopen(); log(i18n.t('log.two_factor_on_from_x', req.ip)); return res.json({ ok: true, codes: r.codes, twoFactor: twoFactor.describe() });
  });
  route('codes', (req, res, body) => { if (!proven(req, res, body)) return; const codes = twoFactor.renewCodes(); log(i18n.t('log.recovery_codes_renewed_from_x', req.ip)); res.json({ ok: true, codes, twoFactor: twoFactor.describe() }); });
  route('disable', (req, res, body) => { if (!proven(req, res, body)) return; const reopen = renewSession(req, res); twoFactor.disable(); reopen(); log(i18n.t('log.two_factor_off_from_x', req.ip)); res.json({ ok: true, twoFactor: twoFactor.describe() }); });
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
  if (auth.locked === 'required' && !settings.isSetupDone()) log(i18n.t('log.login_not_chosen_yet')); // première installation : le compte se crée dans l'assistant
  else if (auth.locked) log(i18n.t({ lost: 'server.locked_settings_lost', required: 'server.locked_auth_required', missing: 'server.locked_credentials_missing' }[auth.locked] || 'log.login_not_chosen_yet'));
  else if (auth.enabled) log(`${i18n.t('log.authentication_on_user_x_set_from', auth.user, auth.source === 'interface' ? i18n.t('server.the_settings_page') : 'docker-compose')}`);
  else if (auth.source === 'interface') log(i18n.t('log.security_authentication_turned_off_from_the'));
  else log(i18n.t('log.security_no_authentication_auth_user_auth'));
  if (proxyInvalid) log(i18n.t('log.trust_proxy_invalid_x', config.TRUST_PROXY));
  twoFactor.status(); // illisible : expliqué dans les logs dès le démarrage
  if (!settings.getCspEnforce()) log(i18n.t('log.csp_policy_in_report_mode_only'));
}

/**
 * Pour la page Réglages : vérifier le mot de passe, et le code si le second facteur est actif, avec la même protection contre les essais répétés que
 * la connexion. Ici la personne est déjà connectée : le message peut dire ce qui ne va pas.
 * @returns {{ ok: boolean, blocked?: boolean, error?: string }}
 */
function checkPasswordAttempt(req, password, code) {
  const auth = settings.getAuth();
  if (!auth.enabled) return { ok: true };
  if (isBlocked(req.ip)) return { ok: false, blocked: true, error: 'Trop de tentatives. Réessaie plus tard.' };
  if (!(typeof password === 'string' && password && password.length < 500 && auth.check(auth.user, password))) {
    recordFailure(req.ip);
    log(`${i18n.t('log.wrong_current_password_on_the_settings', req.ip)}`);
    return { ok: false, error: 'Mot de passe actuel incorrect.' };
  }
  const second = twoFactor.consume(typeof code === 'string' ? code.slice(0, 40) : '');
  if (!second.ok) {
    if (second.why === 'wrong') { recordFailure(req.ip); log(i18n.t('log.wrong_code_on_the_settings_x', req.ip)); }
    return { ok: false, error: codeError(second.why) };
  }
  failures.delete(req.ip);
  return { ok: true };
}

module.exports = {
  authMiddleware,
  socketAllowRequest,
  watchLive,
  watchStream,
  noStore,
  noticeProxy,
  trustProxy,
  proxyNotice,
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
