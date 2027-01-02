'use strict';
/**
 * Passkeys, contre de vrais serveurs jetables. L'appareil est simulé ici (clé P-256, CBOR, signature) sans la bibliothèque du serveur : npm run test:security
 */
const { test } = require('node:test'); const assert = require('node:assert/strict'); const fs = require('fs'); const http = require('http'); const path = require('path'); const crypto = require('crypto'); const { spawnSync } = require('child_process');
const { MODULES, PASS, code, Lab, noStore } = require('./helpers/server');
const HOST = 'musique.exemple.test'; const ORIGIN = `https://${HOST}`;

// ---------- Appareil simulé ----------
const head = (type, n) => (n < 24 ? Buffer.from([type << 5 | n]) : n < 256 ? Buffer.from([type << 5 | 24, n]) : Buffer.from([type << 5 | 25, n >> 8, n & 255]));
function cbor(v) {
  if (typeof v === 'number') return v >= 0 ? head(0, v) : head(1, -1 - v); if (Buffer.isBuffer(v)) return Buffer.concat([head(2, v.length), v]); if (typeof v === 'string') return Buffer.concat([head(3, Buffer.byteLength(v)), Buffer.from(v)]);
  return Buffer.concat([head(5, v.size), ...[...v].flatMap(([k, x]) => [cbor(k), cbor(x)])]);
}
const sha = (v) => crypto.createHash('sha256').update(v).digest(); const u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32BE(n); return b; };
class Device {
  /** synced : iCloud, Google… Le compteur reste à zéro, seul le défi empêche de rejouer une réponse. */
  constructor({ synced = false } = {}) { this.synced = synced; this.id = crypto.randomBytes(32); const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' }); this.jwk = publicKey.export({ format: 'jwk' }); this.key = privateKey; this.count = 0; }
  /** flags : 1 présence, 4 personne vérifiée, 64 clé jointe */
  data(rpId, flags, extra = Buffer.alloc(0)) { return Buffer.concat([sha(rpId), Buffer.from([flags]), u32(this.count), extra]); }
  client(type, challenge, origin) { return Buffer.from(JSON.stringify({ type, challenge, origin, crossOrigin: false })); }
  create(o, { origin = ORIGIN, flags = 69 } = {}) {
    this.user = o.user.id; const raw = (k) => Buffer.from(this.jwk[k], 'base64url'); const cose = cbor(new Map([[1, 2], [3, -7], [-1, 1], [-2, raw('x')], [-3, raw('y')]]));
    const auth = this.data(o.rp.id, flags, Buffer.concat([Buffer.alloc(16), Buffer.from([0, this.id.length]), this.id, cose])); const client = this.client('webauthn.create', o.challenge, origin);
    return this.wrap({ clientDataJSON: client.toString('base64url'), attestationObject: cbor(new Map([['fmt', 'none'], ['attStmt', new Map()], ['authData', auth]])).toString('base64url'), transports: ['internal'] });
  }
  get(o, { origin = ORIGIN, flags = 5, rpId = o.rpId, step = 1, key = this.key } = {}) {
    if (!this.synced) this.count += step; const auth = this.data(rpId, flags); const client = this.client('webauthn.get', o.challenge, origin); const signature = crypto.sign('sha256', Buffer.concat([auth, sha(client)]), key);
    return this.wrap({ clientDataJSON: client.toString('base64url'), authenticatorData: auth.toString('base64url'), signature: signature.toString('base64url'), userHandle: this.user });
  }
  wrap(response) { const id = this.id.toString('base64url'); return { id, rawId: id, type: 'public-key', clientExtensionResults: {}, response }; }
}

// ---------- Appels, comme depuis https://musique.exemple.test derrière un proxy ----------
/** http et non fetch : lui seul laisse choisir Host. */
function ask(l, name, body = {}, { cookie, origin = ORIGIN, method = 'POST', url = `/api/auth/passkey/${name}` } = {}) {
  return new Promise((resolve, reject) => {
    const q = http.request(`http://127.0.0.1:${l.port}${url}`, { method, headers: { 'Content-Type': 'application/json', Host: new URL(origin || ORIGIN).host, 'X-Forwarded-For': `198.19.0.${l.ip++ % 250 + 1}`, 'X-Forwarded-Proto': 'https', ...(origin ? { Origin: origin } : {}), ...(cookie ? { Cookie: cookie } : {}) } }, (r) => {
      let t = ''; r.on('data', (d) => { t += d; }); r.on('end', () => { let json = null; try { json = JSON.parse(t); } catch (e) { /* texte */ } const set = (r.headers['set-cookie'] || []).find((c) => /^ma_sid=[^;]/.test(c)) || ''; resolve({ status: r.statusCode, json, text: t, raw: set, cookie: set.split(';')[0], cache: r.headers['cache-control'] || '' }); });
    }); q.on('error', reject); q.end(method === 'GET' ? undefined : JSON.stringify(body));
  });
}
const challenge = async (l, more) => (await ask(l, 'options', {}, more)).json.options;
async function add(l, cookie, { device = new Device(), name = 'Mon téléphone', proof = {}, ...how } = {}) {
  const b = await ask(l, 'begin', { password: PASS, name, ...proof }, { cookie }); assert.equal(b.status, 200, b.text); const f = await ask(l, 'finish', { response: device.create(b.json.options, how) }, { cookie }); return { device, begin: b.json.options, finish: f };
}
const enter = async (l, device, how, more) => ask(l, 'login', { response: device.get(await challenge(l), how), ...more });
const shown = async (l) => (await ask(l, '', null, { method: 'GET', url: '/api/auth/challenge' })).json.passkey;

test('Passkeys : ajout avec mot de passe, connexion sans, session normale, rien de secret', async () => {
  const l = await Lab.start(); const { cookie } = await l.login(); assert.equal(await shown(l), false);
  for (const password of [undefined, 'faux']) assert.equal((await ask(l, 'begin', { password }, { cookie })).status, 403); assert.equal((await ask(l, 'begin', { password: PASS })).status, 401, 'ajout sans session'); assert.ok(!fs.existsSync(l.file('passkeys.json')));
  const { device, begin, finish } = await add(l, cookie); assert.equal(finish.status, 200, finish.text); assert.equal(begin.authenticatorSelection.userVerification, 'required'); assert.equal(begin.rp.id, HOST); noStore(finish, 'finish'); assert.equal(await shown(l), true);
  assert.equal(l.mode('passkeys.json'), '600'); assert.ok(!finish.text.includes(device.id.toString('base64url')), 'identifiant de la passkey renvoyé');
  const o = await ask(l, 'options'); assert.equal(o.json.options.allowCredentials, undefined, 'liste des clés donnée à un inconnu'); assert.equal(o.json.options.userVerification, 'required'); noStore(o, 'options');
  const r = await enter(l, device, {}, { next: '/player' }); assert.equal(r.status, 200, r.text); assert.equal(r.json.next, '/player'); assert.match(r.raw, /HttpOnly/i); assert.match(r.raw, /Secure/); noStore(r, 'login'); assert.ok(await l.open(r.cookie));
  await l.restart(); assert.ok(await l.open(r.cookie)); assert.equal((await enter(l, device)).status, 200, 'perdue au redémarrage'); assert.equal((await enter(l, device, {}, { next: 'https://autre.test/' })).json.next, '/');
  assert.equal((await ask(l, 'begin', { password: PASS }, { cookie })).json.options.excludeCredentials.length, 1); l.close();
});

test('Passkeys : rejeu, personne non vérifiée, autre site, mauvaise clé, compteur, clé inconnue → refus', async () => {
  const l = await Lab.start(); const { cookie } = await l.login(); const { device } = await add(l, cookie);
  const once = device.get(await challenge(l)); assert.equal((await ask(l, 'login', { response: once })).status, 200); assert.equal((await ask(l, 'login', { response: once })).status, 401, 'réponse rejouée');
  const cloud = (await add(l, cookie, { device: new Device({ synced: true }) })).device; const twice = cloud.get(await challenge(l)); assert.equal((await ask(l, 'login', { response: twice })).status, 200); assert.equal((await ask(l, 'login', { response: twice })).status, 401, 'passkey synchronisée rejouée');
  const copy = cloud.get(await challenge(l)); assert.equal((await Promise.all([1, 2, 3, 4].map(() => ask(l, 'login', { response: copy })))).filter((r) => r.status === 200).length, 1);
  const elsewhere = { origin: `https://autre.${HOST}` }; assert.equal((await ask(l, 'login', { response: cloud.get(await challenge(l, elsewhere), elsewhere) }, elsewhere)).status, 401, 'passkey acceptée par un autre domaine que le sien');
  const same = device.get(await challenge(l)); const both = await Promise.all([1, 2, 3, 4].map(() => ask(l, 'login', { response: same }))); assert.equal(both.filter((r) => r.status === 200).length, 1, 'même réponse acceptée plusieurs fois');
  const bad = { 'sans vérification de la personne': { flags: 1 }, 'origine d\'un faux site': { origin: 'https://musique-exemple.test' }, 'sous-domaine': { origin: `https://autre.${HOST}` }, 'autre domaine signé': { rpId: 'autre.test' }, 'autre clé': { key: crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey }, 'compteur qui n\'avance pas': { step: 0 }, 'compteur qui recule': { step: -3 } };
  for (const [name, how] of Object.entries(bad)) { assert.equal((await enter(l, device)).status, 200, `avant : ${name}`); const r = await enter(l, device, how); assert.equal(r.status, 401, name); assert.equal(r.cookie, '', name); if (how.step < 0) device.count += 3; }
  assert.equal((await ask(l, 'login', { response: device.get({ challenge: crypto.randomBytes(32).toString('base64url'), rpId: HOST }) })).status, 401, 'défi inventé'); assert.equal((await enter(l, new Device())).status, 401, 'clé inconnue');
  for (const response of [undefined, null, 'x', {}, { id: 'a', response: {} }, { id: 'a', response: { clientDataJSON: '!!' } }]) assert.equal((await ask(l, 'login', { response })).status, 401);
  assert.equal((await enter(l, device)).status, 200, 'propriétaire bloqué'); l.close();
});

test('Passkeys : défi valable cinq minutes ; adresse IP ou http : rien n\'est proposé', async () => {
  const l = await Lab.start(); const { cookie } = await l.login(); const { device } = await add(l, cookie); const o = await challenge(l); l.clock(5 * 60e3 + 1000); assert.equal((await ask(l, 'login', { response: device.get(o) })).status, 401, 'défi expiré accepté');
  const p = require(path.join(l.dir, 'src', 'passkeys.js')); for (const x of ['http://musique.test', 'https://192.168.1.5', 'https://[::1]:3000', 'http://10.0.0.2:3000', 'null', '', undefined]) assert.equal(p.siteOf(x), null, String(x));
  assert.deepEqual(p.siteOf('https://Musique.test:8443'), { rpId: 'musique.test', origin: 'https://musique.test:8443' }); assert.equal(p.siteOf('http://localhost:3000').rpId, 'localhost'); l.close();
});

test('Passkeys : avec la double authentification, le code est exigé pour ajouter ou retirer, pas pour entrer', async () => {
  const l = await Lab.start(); const e = await l.enroll((await l.login()).cookie); l.next(); assert.equal((await ask(l, 'begin', { password: PASS }, { cookie: e.cookie })).status, 403, 'ajout sans code');
  const { device, finish } = await add(l, e.cookie, { proof: { code: code(e.secret, l.now()) } }); assert.equal(finish.status, 200); const r = await enter(l, device); assert.equal(r.status, 200); l.next();
  assert.equal((await l.login()).status, 401, 'mot de passe seul accepté'); const { ref } = finish.json.passkeys.keys[0]; assert.equal((await ask(l, 'remove', { password: PASS, ref }, { cookie: e.cookie })).status, 403, 'retrait sans code');
  assert.equal((await ask(l, 'remove', { password: PASS, code: code(e.secret, l.now()), ref }, { cookie: e.cookie })).status, 200); assert.equal(await l.open(r.cookie), false, 'session ouverte par la passkey retirée'); assert.ok(await l.open(e.cookie), 'session de celui qui retire'); assert.equal((await enter(l, device)).status, 401);
  fs.writeFileSync(l.file('two-factor.json'), '{'); const d = new Device(); d.user = device.user; assert.equal((await enter(l, d)).status, 503, 'entrée alors que les données de connexion sont abîmées'); l.close();
});

test('Passkeys : connexion retirée, AUTH_RESET, remise à zéro sur le serveur → elles n\'ouvrent plus rien', async () => {
  const l = await Lab.start(); let { cookie } = await l.login(); let { device } = await add(l, cookie);
  await l.restart({ AUTH_RESET: 'true' }); assert.equal(await shown(l), false); assert.equal((await ask(l, 'options')).status, 400); assert.equal((await ask(l, 'login', { response: device.get({ challenge: 'x', rpId: HOST }) })).status, 400); await l.restart({ AUTH_RESET: '' }); assert.equal((await enter(l, device)).status, 200);
  ({ cookie } = await l.login()); const off = await l.call('POST', '/api/settings/security', { cookie, body: { auth: { enabled: false }, currentPassword: PASS } }); assert.equal(off.status, 200, off.text); assert.deepEqual(JSON.parse(fs.readFileSync(l.file('passkeys.json'))).keys, []);
  const on = await l.call('POST', '/api/settings/security', { body: { auth: null } }); assert.equal(on.status, 200, on.text); ({ cookie } = await l.login()); assert.equal((await enter(l, device)).status, 401, 'ancienne passkey revenue avec la connexion');
  ({ device } = await add(l, cookie)); const s = (await enter(l, device)).cookie; assert.ok(await l.open(s)); const r = spawnSync(process.execPath, ['scripts/two-factor-reset.js', '--yes'], { cwd: l.dir, env: l.vars(), encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); assert.match(r.stdout, /Passkeys removed: 1/);
  assert.equal(await l.open(s), false); assert.equal((await enter(l, device)).status, 401); assert.equal((await l.login()).status, 200); l.close();
});

test('Passkeys : fichier perdu ou illisible → mot de passe demandé, jamais d\'ouverture ; disque plein → refus', async () => {
  const l = await Lab.start(); const { cookie } = await l.login(); const { device } = await add(l, cookie); const good = fs.readFileSync(l.file('passkeys.json'), 'utf8');
  for (const t of ['', '{', '{}', '[]', good.replace(/"counter":\d+/, '"counter":-1'), good.replace(/"rpId":"[^"]+"/, '"rpId":""')]) { fs.writeFileSync(l.file('passkeys.json'), t); assert.equal((await enter(l, device)).status, 401, t.slice(0, 20)); assert.equal((await l.call('GET', '/api/settings')).status, 401); assert.equal((await l.login()).status, 200); }
  assert.equal((await l.call('GET', '/api/settings', { cookie })).json.security.passkeys.broken, true); const again = await add(l, cookie); assert.equal(again.finish.status, 200);
  const full = path.join(l.dir, 'full'); fs.writeFileSync(full, ''); const stuck = await enter(l, again.device); assert.equal(stuck.status, 503); assert.equal(stuck.cookie, '', 'entrée sans compteur enregistré'); const b = await ask(l, 'begin', { password: PASS }, { cookie }); assert.equal((await ask(l, 'finish', { response: new Device().create(b.json.options) }, { cookie })).status, 500); fs.unlinkSync(full);
  assert.ok(fs.readdirSync(l.file('')).some((f) => /^passkeys\.json\.illisible-/.test(f)), 'fichier abîmé effacé'); assert.equal((await enter(l, again.device)).status, 200);
  fs.unlinkSync(l.file('passkeys.json')); assert.equal(await shown(l), false); assert.equal((await enter(l, again.device)).status, 401); assert.equal((await l.login()).status, 200); l.close();
});

test('Passkeys : bibliothèque absente (mise à jour sans Internet) → le site marche, rien n\'est proposé', async () => {
  const l = await Lab.start({ env: { PASSKEYS_FILE: '' } }); const f = path.join(l.dir, 'src', 'passkeys.js'); fs.writeFileSync(f, fs.readFileSync(f, 'utf8').replace("require('@simplewebauthn/server')", "require('absente')")); await l.restart();
  const { cookie, status } = await l.login(); assert.equal(status, 200); assert.equal((await l.call('GET', '/api/settings', { cookie })).json.security.passkeys.available, false); assert.equal((await ask(l, 'begin', { password: PASS }, { cookie })).status, 400); assert.equal((await ask(l, 'options')).status, 400); l.close();
});
