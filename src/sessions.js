/**
 * Sessions de connexion enregistrées sur le serveur (data/sessions.json, autre emplacement possible avec SESSIONS_FILE).
 *
 * Le navigateur reçoit un jeton aléatoire (cookie ma_sid) ; le serveur n'en garde que l'empreinte (SHA-256) : une copie
 * du fichier ne permet pas de se connecter. Chaque session note l'appareil (navigateur), l'adresse et la dernière activité,
 * ce qui permet de les lister et de les révoquer une par une (Réglages › Sécurité).
 *
 * Une session est liée aux identifiants du moment (fingerprint) : changer de mot de passe ferme toutes les sessions. Activer, remplacer ou
 * arrêter le second facteur aussi (twoFactor.epoch).
 *
 *   create(req, { remember })   ouvre une session, renvoie { token, maxAge }
 *   check(token)                session valide (et met à jour la dernière activité), sinon null
 *   list(currentToken)          sessions ouvertes, pour la page Réglages
 *   revoke(id) / revokeOthers(currentToken) / revokeToken(token)
 *   isOpen(token)               session valide, sans toucher à sa dernière activité (connexions en direct, voir security.js)
 *   onChange(fn)                appelé après chaque ouverture ou fermeture de session
 */
const i18n = require('./i18n');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const settings = require('./settingsStore');
const { log } = require('./logger');

const FILE = process.env.SESSIONS_FILE || path.join(__dirname, '..', 'data', 'sessions.json');
const REMEMBER_MS = require('./config').SESSION_DAYS * 24 * 3600 * 1000; // « Se souvenir de moi » : 90 jours, ou SESSION_DAYS
const SHORT_IDLE_MS = 12 * 3600 * 1000;    // sinon : session du navigateur, fermée aussi après 12 h sans activité
const TOUCH_EVERY_MS = 5 * 60 * 1000;      // la dernière activité n'est écrite sur le disque que toutes les 5 min
const MAX_SESSIONS = 200;

const hash = (token) => crypto.createHash('sha256').update(String(token)).digest('hex');
const config = require('./config');
// Identifiants du moment : ceux de la page Réglages, sinon ceux du docker-compose (changer l'un ou l'autre ferme les sessions)
const fingerprint = () => {
  const base = settings.getAuth().fingerprint || crypto.createHash('sha256').update(`env:${config.AUTH_USER}:${config.AUTH_PASSWORD}`).digest('hex');
  const epoch = require('./twoFactor').epoch(); // vide s'il n'a jamais servi : empreinte inchangée, une mise à jour ne déconnecte personne
  return epoch ? crypto.createHash('sha256').update(`${base}:2fa:${epoch}`).digest('hex') : base;
};
const listeners = [];
const changed = () => setImmediate(() => { for (const fn of listeners) { try { fn(); } catch (e) { /* un abonné ne bloque pas les autres */ } } });

let sessions = load();
function load() {
  try {
    const parsed = JSON.parse(fs.readFileSync(FILE, 'utf8'));
    return Array.isArray(parsed) ? parsed.filter((s) => s && typeof s.hash === 'string') : [];
  } catch (e) {
    if (e.code !== 'ENOENT') log(`${i18n.t('log.sessions_can_t_be_read_x', FILE, e.message)}`);
    return [];
  }
}
let saveTimer = null;
function saveSoon(now = false) {
  clearTimeout(saveTimer);
  const write = () => {
    try {
      fs.mkdirSync(path.dirname(FILE), { recursive: true });
      const tmp = `${FILE}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(sessions, null, 2), { mode: 0o600 });
      fs.renameSync(tmp, FILE);
    } catch (err) { log(`${i18n.t('log.sessions_can_t_save_x', err.message)}`); }
  };
  if (now) write(); else saveTimer = setTimeout(write, 2000);
}

const alive = (s, t = Date.now()) => s.expiresAt > t && s.fp === fingerprint();
function prune() {
  const t = Date.now();
  const before = sessions.length;
  sessions = sessions.filter((s) => alive(s, t));
  if (sessions.length > MAX_SESSIONS) sessions = sessions.sort((a, b) => b.lastSeenAt - a.lastSeenAt).slice(0, MAX_SESSIONS);
  if (sessions.length !== before) saveSoon();
}
setInterval(prune, 3600 * 1000).unref();

/** Nom lisible de l'appareil, d'après le navigateur (indicatif). */
function deviceOf(ua = '') {
  const os = /iPhone/.test(ua) ? 'iPhone' : /iPad/.test(ua) ? 'iPad' : /Android/.test(ua) ? 'Android' : /Mac OS X/.test(ua) ? 'Mac' : /Windows/.test(ua) ? 'Windows' : /Linux/.test(ua) ? 'Linux' : 'Appareil';
  const br = /Edg\//.test(ua) ? 'Edge' : /Firefox\//.test(ua) ? 'Firefox' : /Chrome\//.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : 'navigateur';
  return `${br} · ${os}`;
}

function create(req, { remember = true, passkey = '' } = {}) {
  prune();
  const token = crypto.randomBytes(32).toString('base64url');
  const t = Date.now();
  sessions.push({
    id: crypto.randomBytes(8).toString('hex'),
    hash: hash(token),
    fp: fingerprint(),
    remember: !!remember,
    ...(passkey ? { passkey } : {}), // ouverte par cette passkey : fermée si on la retire
    createdAt: t,
    lastSeenAt: t,
    expiresAt: t + (remember ? REMEMBER_MS : SHORT_IDLE_MS),
    device: deviceOf(String(req.headers['user-agent'] || '')),
    ip: String(req.ip || '')
  });
  saveSoon(true); changed();
  return { token, maxAge: remember ? REMEMBER_MS : null };
}

function find(token) {
  if (!token || typeof token !== 'string' || token.length > 200) return null;
  const h = hash(token);
  return sessions.find((s) => s.hash.length === h.length && crypto.timingSafeEqual(Buffer.from(s.hash), Buffer.from(h))) || null;
}

/** Session valide pour ce jeton, sinon null. Met à jour la dernière activité (et prolonge une session courte). */
function check(token, req) {
  const s = find(token);
  if (!s || !alive(s)) return null;
  const t = Date.now();
  if (t - s.lastSeenAt > TOUCH_EVERY_MS) {
    s.lastSeenAt = t;
    if (req && req.ip) s.ip = String(req.ip);
    if (!s.remember) s.expiresAt = t + SHORT_IDLE_MS;
    saveSoon();
  }
  return s;
}

function list(currentToken) {
  prune();
  const cur = find(currentToken);
  return sessions
    .slice().sort((a, b) => b.lastSeenAt - a.lastSeenAt)
    .map((s) => ({ id: s.id, device: s.device, ip: s.ip, createdAt: s.createdAt, lastSeenAt: s.lastSeenAt, expiresAt: s.expiresAt, remember: s.remember, current: s === cur }));
}

function revoke(id) {
  const before = sessions.length;
  sessions = sessions.filter((s) => s.id !== id);
  if (sessions.length !== before) { saveSoon(true); changed(); return true; }
  return false;
}
/** Passkey retirée : ferme les sessions qu'elle a ouvertes, sauf celle qui fait la demande (mot de passe vérifié). */
function revokePasskey(ref, keepId) { const n = sessions.length; sessions = sessions.filter((s) => s.passkey !== ref || s.id === keepId); if (sessions.length !== n) { saveSoon(true); changed(); } return n - sessions.length; }
function revokeToken(token) { const s = find(token); return s ? revoke(s.id) : false; }
function revokeOthers(currentToken) {
  const cur = find(currentToken);
  const n = sessions.length;
  sessions = sessions.filter((s) => s === cur);
  saveSoon(true); changed();
  return n - sessions.length;
}

const isOpen = (token) => { const s = find(token); return Boolean(s && alive(s)); };

module.exports = { create, check, isOpen, onChange: (fn) => listeners.push(fn), list, revoke, revokeToken, revokePasskey, revokeOthers, REMEMBER_MS, _deviceOf: deviceOf };
