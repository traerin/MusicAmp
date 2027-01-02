'use strict';
/**
 * Second facteur (code à six chiffres d'une application comme Aegis, 2FAS, Google Authenticator…). Facultatif : rien ne change tant
 * qu'il n'est pas activé dans Réglages › Sécurité. Le calcul du code (RFC 6238) vient de la bibliothèque otpauth.
 *
 * data/two-factor.json (0600), à part de settings.json :
 *   { v, enabled, epoch, secret: { iv, tag, data, keyId }, lastStep, fails, round, until, codes: [{ hash, usedAt }], at }
 *   - secret    chiffré (AES-256-GCM). Clé : TWO_FACTOR_KEY (docker-compose), sinon un fichier à part, data/two-factor.key (ou TWO_FACTOR_KEY_FILE) :
 *               une sauvegarde de two-factor.json seule ne permet pas de fabriquer des codes ;
 *   - lastStep  dernier code accepté : il ne sert qu'une fois, même après un redémarrage. Ce numéro ne recule JAMAIS, même si l'horloge du serveur
 *               recule : sinon les codes de la période déjà vécue resserviraient. Horloge avancée par erreur puis remise à l'heure : les codes de
 *               l'application sont refusés jusqu'à la date atteinte ; un code de secours fait entrer, puis « Changer de téléphone » repart de zéro ;
 *   - epoch     change à chaque activation, remplacement, arrêt ou remise à zéro ; il entre dans l'empreinte des sessions (sessions.js),
 *               donc toutes les sessions d'avant se ferment d'elles-mêmes ;
 *   - codes     dix codes de secours à usage unique, seulement leur empreinte.
 * settings.json garde en plus « twoFactor: true » : si two-factor.json disparaît (restauration partielle), la connexion est refusée au lieu
 * de redevenir un simple mot de passe. Arrêt brutal entre les deux écritures : le second facteur actif et déchiffrable fait foi, le repère est remis.
 *
 * Tout échec ferme la porte : fichier illisible, clé absente, écriture impossible → connexion refusée (état « broken »), avec l'explication
 * dans les logs. Téléphone et codes de secours perdus : node scripts/two-factor-reset.js --yes, sur le serveur.
 *
 * Lecture, vérification et écriture se font sans attente (rien d'asynchrone) : deux connexions au même instant ne peuvent pas utiliser le même
 * code. Vrai pour un seul serveur par dossier data/, comme le reste de l'application.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const DIR = path.dirname(process.env.SETTINGS_FILE || path.join(__dirname, '..', 'data', 'settings.json'));
const FILE = process.env.TWO_FACTOR_FILE || path.join(DIR, 'two-factor.json');
const KEY_FILE = process.env.TWO_FACTOR_KEY_FILE || path.join(DIR, 'two-factor.key');
const PERIOD = 30;
const TRIES = 5;                      // codes faux à la suite avant une pause
const PAUSE_MS = 5 * 60 * 1000;       // pause : 5 min, doublée à chaque fois
const PAUSE_MAX_MS = 60 * 60 * 1000;  // une heure au plus
const PENDING_MS = 10 * 60 * 1000;    // temps pour confirmer le premier code
const CODES = 10;
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // sans 0/O ni 1/I

const settings = () => require('./settingsStore'); // chargé à la demande (dépendance circulaire)
const say = (key, ...a) => { try { require('./logger').log(require('./i18n').t(key, ...a)); } catch (e) { /* hors serveur */ } };
const sha256 = (v) => crypto.createHash('sha256').update(v).digest();

/** Écrit tout, ou échoue : writeSync peut n'écrire qu'une partie (disque presque plein) sans lever d'erreur. Sur le disque avant de rendre la main. */
function persist(fd, text) {
  if (fs.writeSync(fd, text) !== Buffer.byteLength(text)) throw new Error('écriture incomplète');
  fs.fsyncSync(fd);
}

// ---------- Clé de chiffrement ----------
const derive = (text) => Buffer.from(crypto.hkdfSync('sha256', Buffer.from(text), Buffer.alloc(0), 'musicamp-two-factor-v1', 32));
const keyId = (key) => sha256(key).toString('hex').slice(0, 12);
const envKey = () => { const v = String(process.env.TWO_FACTOR_KEY || '').trim(); if (!v) return null; if (v.length < 32) throw new Error('TWO_FACTOR_KEY : 32 caractères au moins'); return derive(v); };
const fileKey = () => { try { const v = fs.readFileSync(KEY_FILE, 'utf8').trim(); return v.length >= 32 ? derive(v) : null; } catch (e) { if (e.code === 'ENOENT') return null; throw e; } };
/**
 * Clé à utiliser pour écrire ; créée à la première activation si rien n'est fourni. Écrite à part puis mise en place d'un coup : un arrêt ou un disque
 * plein au mauvais moment ne laisse jamais une moitié de clé. Jamais par-dessus une clé utilisable ; un reste trop court est mis de côté.
 */
function writingKey() {
  const k = envKey() || fileKey(); if (k) return k;
  fs.mkdirSync(path.dirname(KEY_FILE), { recursive: true }); const tmp = `${KEY_FILE}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    const fd = fs.openSync(tmp, 'wx', 0o600); try { persist(fd, `${crypto.randomBytes(32).toString('hex')}\n`); } finally { fs.closeSync(fd); }
    if (fs.existsSync(KEY_FILE)) fs.renameSync(KEY_FILE, `${KEY_FILE}.incomplete-${Date.now()}`);
    fs.renameSync(tmp, KEY_FILE);
  } catch (e) { try { fs.unlinkSync(tmp); } catch (x) { /* pas créé */ } throw e; }
  return fileKey();
}
function seal(base32) {
  const key = writingKey(); const iv = crypto.randomBytes(12); const c = crypto.createCipheriv('aes-256-gcm', key, iv);
  const data = Buffer.concat([c.update(base32, 'utf8'), c.final()]);
  return { iv: iv.toString('base64'), tag: c.getAuthTag().toString('base64'), data: data.toString('base64'), keyId: keyId(key) };
}
/** Déchiffre avec la clé qui a servi (docker-compose ou fichier) : ajouter TWO_FACTOR_KEY plus tard ne casse rien, le secret est rechiffré à la connexion suivante. */
function unseal(box) {
  const key = [envKey(), fileKey()].find((k) => k && keyId(k) === box.keyId); if (!key) throw new Error('clé de chiffrement absente ou différente');
  const d = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(box.iv, 'base64'), { authTagLength: 16 }); d.setAuthTag(Buffer.from(box.tag, 'base64'));
  return Buffer.concat([d.update(Buffer.from(box.data, 'base64')), d.final()]).toString('utf8');
}

// ---------- Fichier ----------
let seen = { sig: null, state: null };  // relu seulement si le fichier a changé (remise à zéro depuis le serveur comprise)
const int = (n) => Number.isSafeInteger(n);
function parse(text) {
  const s = JSON.parse(text);
  if (!s || typeof s !== 'object' || typeof s.enabled !== 'boolean' || typeof s.epoch !== 'string' || !s.epoch) throw new Error('contenu inattendu');
  if (s.enabled && (!s.secret || ![s.lastStep, s.fails, s.round, s.until].every(int) || !Array.isArray(s.codes))) throw new Error('contenu incomplet');
  return s;
}
/** État enregistré, null si le second facteur n'a jamais servi. Lève une erreur si le fichier existe mais ne peut pas être lu. */
function read() {
  let st; try { st = fs.statSync(FILE); } catch (e) { if (e.code === 'ENOENT') { seen = { sig: null, state: null }; return null; } throw e; }
  const sig = `${st.ino}:${st.size}:${st.mtimeMs}`; if (seen.sig === sig) return seen.state;
  const state = parse(fs.readFileSync(FILE, 'utf8')); seen = { sig, state }; return state;
}
/** Écriture complète ou rien, vraiment sur le disque avant de rendre la main. */
function write(state) {
  const tmp = `${FILE}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`; fs.mkdirSync(path.dirname(FILE), { recursive: true });
  try {
    const fd = fs.openSync(tmp, 'wx', 0o600); try { persist(fd, JSON.stringify(state)); } finally { fs.closeSync(fd); }
    fs.renameSync(tmp, FILE);
  } catch (e) { try { fs.unlinkSync(tmp); } catch (x) { /* pas créé */ } throw e; }
  try { const d = fs.openSync(path.dirname(FILE), 'r'); try { fs.fsyncSync(d); } finally { fs.closeSync(d); } } catch (e) { /* dossier réseau : sans importance */ }
  seen = { sig: null, state: null };
}

let lastEpoch = ''; let told = 0;
function broken(e) { if (Date.now() - told > 60000) { told = Date.now(); say('log.two_factor_broken_x', e.message); } return { status: 'broken', error: e.message }; }
/** { status: 'off' | 'on' | 'broken', state?, otp? } ; otp : le calculateur de codes, déjà prêt. */
function current() {
  let s; try { s = read(); } catch (e) { return broken(e); }
  const expected = settings().twoFactorExpected();
  if (!s) return expected ? broken(new Error(`${path.basename(FILE)} absent`)) : { status: 'off' };
  lastEpoch = s.epoch;
  if (!s.enabled) {
    if (!expected) return { status: 'off' };
    if (!s.reset) return broken(new Error(`${path.basename(FILE)} ne correspond pas à settings.json`));
    try { settings().setTwoFactorExpected(false); } catch (e) { return broken(e); } // remise à zéro faite sur le serveur
    return { status: 'off' };
  }
  let otp; try { otp = totp(unseal(s.secret)); } catch (e) { return broken(e); }
  if (!expected) { // arrêt brutal pendant l'activation ou l'arrêt, ou settings.json restauré d'une vieille sauvegarde : le repère est remis
    try { settings().setTwoFactorExpected(true); say('log.two_factor_marker_restored'); } catch (e) { /* écriture impossible : le second facteur reste exigé, nouvel essai à la prochaine lecture */ }
  }
  return { status: 'on', state: s, otp };
}
/** Entre dans l'empreinte des sessions ; vide tant que le second facteur n'a jamais été activé (une mise à jour ne déconnecte personne). */
function epoch() {
  try { const s = read(); if (s) lastEpoch = s.epoch; else if (settings().twoFactorExpected()) return lastEpoch || 'absent'; else lastEpoch = ''; } catch (e) { return lastEpoch || 'illisible'; }
  return lastEpoch;
}

// ---------- Codes ----------
function totp(base32, label = '') {
  const { TOTP, Secret } = require('otpauth');
  return new TOTP({ issuer: settings().getAppName(), label: label || 'MusicAmp', algorithm: 'SHA1', digits: 6, period: PERIOD, secret: Secret.fromBase32(base32) });
}
/** Numéro de la période de 30 s du code, null s'il est faux. Une période d'écart dans chaque sens (horloge du téléphone). */
function stepOf(otp, code) {
  const token = String(code ?? '').replace(/\s/g, ''); if (!/^\d{6}$/.test(token)) return null;
  const now = Date.now(); const delta = otp.validate({ token, timestamp: now, window: 1 }); return delta === null ? null : Math.floor(now / 1000 / PERIOD) + delta;
}
const plain = (code) => String(code ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');
const hashCode = (code) => sha256(`musicamp-recovery:${plain(code)}`).toString('hex');
function newCodes() {
  const list = Array.from({ length: CODES }, () => Array.from({ length: 16 }, () => ALPHABET[crypto.randomInt(ALPHABET.length)]).join('').replace(/(.{4})(?=.)/g, '$1-'));
  return { list, stored: list.map((c) => ({ hash: hashCode(c), usedAt: 0 })) };
}

/** Dernier code accepté à une date que le serveur n'a pas encore atteinte : son horloge a avancé, puis reculé. */
const clockAhead = (s) => s.lastStep > Math.floor(Date.now() / 1000 / PERIOD) + 1;

/**
 * Vérifie ET consomme un code (application ou secours). Le résultat n'est « ok » qu'une fois la consommation écrite sur le disque.
 * @returns {{ ok: boolean, why?: 'wrong'|'used'|'clock'|'pause'|'broken', kind?: 'app'|'recovery', left?: number }}
 */
function consume(code) {
  const cur = current(); if (cur.status === 'off') return { ok: true }; if (cur.status === 'broken') return { ok: false, why: 'broken' };
  const s = JSON.parse(JSON.stringify(cur.state)); const now = Date.now(); let out;
  const text = plain(code); const k = text.length === 16 ? s.codes.findIndex((c) => crypto.timingSafeEqual(Buffer.from(c.hash, 'hex'), Buffer.from(hashCode(text), 'hex'))) : -1;
  if (k >= 0 && !s.codes[k].usedAt) { // trop long pour être deviné : accepté même pendant une pause
    s.codes[k].usedAt = now; out = { ok: true, kind: 'recovery', left: s.codes.filter((c) => !c.usedAt).length };
  } else if (s.until > now && s.until - now <= PAUSE_MAX_MS) return { ok: false, why: 'pause' };
  else {
    const step = k >= 0 ? null : stepOf(cur.otp, code);
    if (step !== null && step > s.lastStep) { s.lastStep = step; out = { ok: true, kind: 'app' }; } else out = { ok: false, why: k >= 0 ? 'used' : step === null ? 'wrong' : clockAhead(s) ? 'clock' : 'used' };
  }
  if (out.why === 'clock') say('log.two_factor_clock_x', new Date(s.lastStep * PERIOD * 1000).toISOString());
  if (out.ok) { s.fails = 0; s.round = 0; s.until = 0; } else if (++s.fails >= TRIES) {
    s.until = now + Math.min(PAUSE_MAX_MS, PAUSE_MS * 2 ** Math.min(10, s.round)); s.round++; s.fails = 0; say('log.two_factor_paused_x', Math.round((s.until - now) / 60000));
  }
  try { if (out.ok) { const k2 = envKey() || fileKey(); if (k2 && keyId(k2) !== s.secret.keyId) s.secret = seal(unseal(s.secret)); } write(s); } catch (e) { broken(e); return { ok: false, why: 'broken' }; }
  return out;
}

// ---------- Activation, remplacement, arrêt ----------
let pending = null; // { secret, owner, at, tries } : en mémoire seulement, rien ne change avant le premier code juste
/** Prépare un nouveau secret (activation ou changement de téléphone). `owner` : la session qui le demande. */
function begin(owner, user) {
  const { Secret } = require('otpauth'); const secret = new Secret({ size: 20 }).base32; const uri = totp(secret, user).toString();
  pending = { secret, owner, at: Date.now(), tries: 0 };
  return { secret: secret.replace(/(.{4})(?=.)/g, '$1 '), uri, svg: require('uqr').renderSVG(uri, { border: 2, pixelSize: 6 }) };
}
/** Confirme avec le premier code. @returns {{ ok: boolean, why?: string, codes?: string[] }} */
function confirm(owner, code) {
  if (!pending || pending.owner !== owner || Date.now() - pending.at > PENDING_MS || pending.tries >= 10) { if (pending && pending.owner === owner) pending = null; return { ok: false, why: 'expired' }; }
  pending.tries++; const step = stepOf(totp(pending.secret), code); if (step === null) return { ok: false, why: 'wrong' };
  const codes = newCodes(); let before = null; try { before = read(); } catch (e) { /* illisible : remplacé */ }
  write({ v: 1, enabled: true, epoch: crypto.randomBytes(16).toString('hex'), secret: seal(pending.secret), lastStep: step, fails: 0, round: 0, until: 0, codes: codes.stored, at: Date.now() });
  try { settings().setTwoFactorExpected(true); } catch (e) { if (before) write(before); else { fs.unlinkSync(FILE); seen = { sig: null, state: null }; } throw e; }
  pending = null; return { ok: true, codes: codes.list };
}
function disable() {
  settings().setTwoFactorExpected(false); // d'abord : un arrêt entre les deux écritures laisse le second facteur actif
  write({ v: 1, enabled: false, epoch: crypto.randomBytes(16).toString('hex'), at: Date.now() }); pending = null;
}
/** Nouveaux codes de secours : les anciens ne valent plus rien. */
function renewCodes() {
  const cur = current(); if (cur.status !== 'on') throw new Error('second facteur inactif'); const codes = newCodes(); write({ ...cur.state, codes: codes.stored }); return codes.list;
}
/** Pour l'interface : jamais le secret ni les codes. */
function describe() {
  const c = current(); return { status: c.status, recoveryLeft: c.state ? c.state.codes.filter((x) => !x.usedAt).length : 0, since: c.state ? c.state.at : 0, clockAhead: Boolean(c.state && clockAhead(c.state)), keySource: process.env.TWO_FACTOR_KEY ? 'env' : 'file' };
}
/** Remise à zéro depuis le serveur (scripts/two-factor-reset.js). Le serveur en marche la voit tout de suite et ferme toutes les sessions. */
function reset() { write({ v: 1, enabled: false, reset: true, epoch: crypto.randomBytes(16).toString('hex'), at: Date.now() }); return FILE; }

module.exports = { status: () => current().status, epoch, consume, begin, confirm, disable, renewCodes, describe, reset, FILE, KEY_FILE };
