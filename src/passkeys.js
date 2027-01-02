'use strict';
/**
 * Passkeys : se connecter avec l'empreinte, le visage ou le code de l'appareil, sans mot de passe ni code à six chiffres. Facultatif, ajoutées une par une
 * dans Réglages › Sécurité. La vérification (WebAuthn) vient de la bibliothèque @simplewebauthn/server.
 *
 * Une passkey remplace le mot de passe ET le code : elle prouve à la fois l'appareil (clé privée qui n'en sort pas) et la personne (vérification exigée à
 * chaque fois, userVerification: required). Le mot de passe reste toujours possible.
 *
 * data/passkeys.json (0600) : { v, user, keys: [{ id, key, counter, transports, synced, rpId, name, at, usedAt }] }
 *   - key    clé PUBLIQUE : une copie du fichier ne permet pas de se connecter ;
 *   - rpId   nom de domaine où elle a été créée. Elle ne marche que là, c'est le navigateur qui l'impose : un faux site ne peut rien en faire ;
 *   - fichier absent ou illisible : plus de passkey, le mot de passe (et le code) restent demandés. Jamais d'ouverture.
 * Il faut https et un nom de domaine (règle des navigateurs) : rien n'est proposé par une adresse IP ou en http.
 *
 * Défis : au hasard, en mémoire, cinq minutes, une seule fois. Retirés AVANT la vérification : deux envois du même défi ne peuvent pas passer.
 */
const fs = require('fs');
const net = require('net');
const path = require('path');
const crypto = require('crypto');

const FILE = process.env.PASSKEYS_FILE || path.join(path.dirname(process.env.SETTINGS_FILE || path.join(__dirname, '..', 'data', 'settings.json')), 'passkeys.json');
const TTL_MS = 5 * 60 * 1000;
const MAX_KEYS = 20;
const MAX_PENDING = 2000;

const lib = () => { try { return require('@simplewebauthn/server'); } catch (e) { return null; } }; // dépendance pas encore installée : le reste du site marche
const b64 = (buf) => Buffer.from(buf).toString('base64url');

// ---------- Fichier ----------
const text = (v, max) => typeof v === 'string' && v.length > 0 && v.length <= max;
const valid = (k) => k && text(k.id, 2000) && text(k.key, 8000) && text(k.rpId, 255) && Number.isSafeInteger(k.counter) && k.counter >= 0;
/** Relu à chaque fois : il sert peu, et une remise à zéro depuis le serveur compte tout de suite. */
function read() {
  let raw; try { raw = fs.readFileSync(FILE, 'utf8'); } catch (e) { if (e.code === 'ENOENT') return { v: 1, user: '', keys: [] }; throw e; }
  const s = JSON.parse(raw); if (!s || !text(s.user, 200) || !Array.isArray(s.keys) || !s.keys.every(valid)) throw new Error('contenu inattendu'); return s;
}
const readOrEmpty = () => { try { return read(); } catch (e) { return { v: 1, user: '', keys: [], broken: true }; } };
/** Écriture complète ou rien, sur le disque avant de rendre la main. */
function write(state) {
  const tmp = `${FILE}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`; fs.mkdirSync(path.dirname(FILE), { recursive: true });
  try { const fd = fs.openSync(tmp, 'wx', 0o600); try { fs.writeFileSync(fd, JSON.stringify({ v: 1, user: state.user, keys: state.keys })); fs.fsyncSync(fd); } finally { fs.closeSync(fd); } fs.renameSync(tmp, FILE); } catch (e) { try { fs.unlinkSync(tmp); } catch (x) { /* pas créé */ } throw e; }
}

// ---------- Site ----------
/** Domaine et origine de la page qui appelle (en-tête Origin, posé par le navigateur). null : passkeys impossibles à cette adresse. */
function siteOf(origin) {
  let u; try { u = new URL(String(origin || '')); } catch (e) { return null; } const host = u.hostname; if (!host || net.isIP(host.replace(/^\[|\]$/g, ''))) return null;
  const local = host === 'localhost' || host.endsWith('.localhost'); return u.protocol === 'https:' || (u.protocol === 'http:' && local) ? { rpId: host, origin: u.origin } : null;
}

// ---------- Défis ----------
const waiting = { login: new Map(), add: new Map() }; // séparés : un inconnu qui demande des défis en boucle ne gêne pas un ajout en cours
function remember(kind, challenge, more) {
  const map = waiting[kind]; const now = Date.now(); for (const [c, x] of map) { if (x.until > now && map.size < MAX_PENDING) break; map.delete(c); } // du plus ancien au plus récent
  map.set(challenge, { ...more, until: now + TTL_MS });
}
/** Reprend le défi signé par l'appareil, et l'oublie aussitôt. */
function take(kind, response) {
  let challenge = ''; try { challenge = JSON.parse(Buffer.from(String(response.response.clientDataJSON), 'base64url').toString('utf8')).challenge; } catch (e) { return null; }
  const x = waiting[kind].get(challenge); waiting[kind].delete(challenge); return x && x.until > Date.now() ? { ...x, challenge } : null;
}
const shape = (r) => r && typeof r === 'object' && text(r.id, 2000) && r.response && typeof r.response === 'object';

// ---------- Ajout ----------
/** Options à donner au navigateur. `owner` : la session qui ajoute ; `user` : l'identifiant affiché par l'appareil. */
async function begin({ owner, user, origin, name, appName }) {
  const w = lib(); const site = siteOf(origin); if (!w) return { ok: false, why: 'unavailable' }; if (!site) return { ok: false, why: 'address' };
  const s = readOrEmpty(); if (s.keys.length >= MAX_KEYS) return { ok: false, why: 'full' };
  const handle = s.user || b64(crypto.randomBytes(32));
  const options = await w.generateRegistrationOptions({
    rpName: appName, rpID: site.rpId, userID: new Uint8Array(Buffer.from(handle, 'base64url')), userName: user, userDisplayName: user, timeout: TTL_MS, attestationType: 'none',
    excludeCredentials: s.keys.filter((k) => k.rpId === site.rpId).map((k) => ({ id: k.id, transports: k.transports })), // déjà ajoutée sur cet appareil : le navigateur le dit
    authenticatorSelection: { residentKey: 'required', userVerification: 'required' }
  });
  remember('add', options.challenge, { ...site, owner, handle, name: String(name || '').replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 40) }); return { ok: true, options };
}
async function finish({ owner, response }) {
  const w = lib(); const c = shape(response) && take('add', response); if (!w || !c || c.owner !== owner) return { ok: false, why: 'expired' };
  let r; try { r = await w.verifyRegistrationResponse({ response, expectedChallenge: c.challenge, expectedOrigin: c.origin, expectedRPID: c.rpId, requireUserVerification: true }); } catch (e) { return { ok: false, why: 'refused', detail: e.message }; }
  if (!r.verified) return { ok: false, why: 'refused' }; const { credential, credentialBackedUp } = r.registrationInfo;
  let s; try { s = read(); } catch (e) { fs.renameSync(FILE, `${FILE}.illisible-${Date.now()}`); s = { user: '', keys: [] }; } // illisible : mis de côté, jamais effacé
  if (s.user && s.user !== c.handle) return { ok: false, why: 'expired' }; if (s.keys.some((k) => k.id === credential.id)) return { ok: false, why: 'already' };
  const key = { id: credential.id, key: b64(credential.publicKey), counter: credential.counter, transports: (Array.isArray(credential.transports) ? credential.transports : []).filter((t) => text(t, 20)).slice(0, 8), synced: Boolean(credentialBackedUp), rpId: c.rpId, name: c.name, at: Date.now(), usedAt: 0 };
  write({ user: c.handle, keys: [...s.keys, key] }); return { ok: true, name: key.name };
}

// ---------- Connexion ----------
async function challenge(origin) {
  const w = lib(); const site = siteOf(origin); if (!w || !site) return null;
  const options = await w.generateAuthenticationOptions({ rpID: site.rpId, userVerification: 'required', timeout: TTL_MS }); // sans liste de clés : rien n'est dit à un inconnu
  remember('login', options.challenge, site); return options;
}
/** Vérifie la réponse de l'appareil. « ok » seulement une fois le compteur écrit sur le disque. @returns {{ ok: boolean, why?: string, id?: string, name?: string }} */
async function login(response) {
  const w = lib(); const c = shape(response) && take('login', response); if (!w || !c) return { ok: false, why: 'expired' };
  const find = () => readOrEmpty().keys.find((k) => k.id === response.id && k.rpId === c.rpId); const k = find(); if (!k) return { ok: false, why: 'unknown' };
  const handle = response.response.userHandle; if (handle && handle !== readOrEmpty().user) return { ok: false, why: 'refused' };
  let r; try { r = await w.verifyAuthenticationResponse({ response, expectedChallenge: c.challenge, expectedOrigin: c.origin, expectedRPID: c.rpId, requireUserVerification: true, credential: { id: k.id, publicKey: new Uint8Array(Buffer.from(k.key, 'base64url')), counter: k.counter, transports: k.transports } }); } catch (e) { return { ok: false, why: 'refused', detail: e.message }; }
  if (!r.verified) return { ok: false, why: 'refused' }; const { newCounter, credentialBackedUp } = r.authenticationInfo;
  // Relu après la vérification, qui attend : passkey retirée entre-temps, ou compteur déjà avancé par une autre connexion (clé copiée)
  const s = readOrEmpty(); const now = s.keys.find((x) => x.id === k.id && x.key === k.key); if (!now || ((newCounter || now.counter) && newCounter <= now.counter)) return { ok: false, why: 'refused' };
  now.counter = newCounter; now.synced = Boolean(credentialBackedUp); now.usedAt = Date.now();
  try { write(s); } catch (e) { return { ok: false, why: 'storage', detail: e.message }; } return { ok: true, id: now.id, name: now.name };
}

// ---------- Liste, retrait ----------
/** Court identifiant pour l'interface et les sessions : celui de la passkey n'a pas à sortir d'ici. */
const ref = (id) => crypto.createHash('sha256').update(id).digest('hex').slice(0, 16);
function remove(r) { const s = read(); const k = s.keys.find((x) => ref(x.id) === r); if (!k) return null; write({ ...s, keys: s.keys.filter((x) => x !== k) }); return k; }
/** Toutes retirées : connexion désactivée, ou remise à zéro depuis le serveur. */
function clear() { if (!fs.existsSync(FILE)) return 0; const n = readOrEmpty().keys.length; write({ user: b64(crypto.randomBytes(32)), keys: [] }); return n; }
/** Y a-t-il une passkey pour ce domaine ? (bouton de la page de connexion) */
const has = (host) => Boolean(lib()) && readOrEmpty().keys.some((k) => k.rpId === String(host || '').replace(/:\d+$/, '').toLowerCase());
function describe() { const s = readOrEmpty(); return { available: Boolean(lib()), broken: Boolean(s.broken), full: s.keys.length >= MAX_KEYS, keys: s.keys.map((k) => ({ ref: ref(k.id), name: k.name, host: k.rpId, at: k.at, usedAt: k.usedAt, synced: k.synced })) }; }

module.exports = { begin, finish, challenge, login, remove, clear, has, describe, ref, siteOf, FILE };
