'use strict';
/**
 * Sécurité : connexion, second facteur, sessions, cache, secrets. Lance de vrais serveurs jetables (dossier temporaire, compte et jetons fictifs,
 * aucun accès à l'extérieur) : npm run test:security
 *   MUSICAMP_ROOT          dossier du code à tester (par défaut : ce dépôt) ; permet de rejouer les mêmes tests sur une ancienne version
 *   MUSICAMP_NODE_MODULES  dépendances, si elles ne sont pas dans ce dossier
 * Les codes sont calculés ici sans la bibliothèque du serveur (RFC 6238), pour ne pas la vérifier avec elle-même.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs'); const path = require('path'); const http = require('http'); const crypto = require('crypto');
const { spawnSync } = require('child_process');

const { MODULES, USER, PASS, CANARY, sleep, base32, code, wrong, Lab, noStore } = require('./helpers/server');

// =====================================================================================================================
// H-101 / H-107 : rien de privé en cache
// =====================================================================================================================
test('H-101 cache : connexion, sessions, réglages et logs en no-store, succès comme erreurs', async () => {
  const l = await Lab.start(); const ok = await l.login(); assert.equal(ok.status, 200); const cookie = ok.cookie;
  noStore(ok, 'connexion réussie'); noStore(await l.login(undefined, { password: 'faux' }), 'mot de passe faux'); noStore(await l.call('POST', '/api/auth/login', { body: '{' }), 'JSON invalide');
  noStore(await l.call('GET', '/login'), 'page de connexion'); noStore(await l.call('GET', '/api/auth/challenge'), 'défi'); noStore(await l.call('GET', '/api/auth/appearance'), 'apparence');
  for (const u of ['/api/auth/sessions', '/api/settings', '/api/logs', '/api/settings/appearance']) { const a = await l.call('GET', u, { cookie }); assert.equal(a.status, 200, u); noStore(a, `${u} connecté`); const b = await l.call('GET', u); assert.equal(b.status, 401, u); noStore(b, `${u} sans session`); }
  const other = await l.call('GET', '/api/player/home'); assert.equal(other.status, 401); noStore(other, 'refus d\'une autre route'); noStore(await l.call('GET', '/', { headers: { Accept: 'text/html' } }), 'renvoi vers /login');
  const csrf = await l.call('POST', '/api/auth/logout', { cookie, body: {}, headers: { 'Sec-Fetch-Site': 'cross-site' } }); assert.equal(csrf.status, 403); noStore(csrf, 'refus anti-CSRF');
  noStore(await l.call('POST', '/api/auth/logout', { cookie, body: {} }), 'déconnexion'); l.close();
});

test('H-101 cache : un proxy qui garde les réponses ne donne pas celles d\'une session à un autre visiteur', async () => {
  const l = await Lab.start(); const cookie = (await l.login()).cookie; const kept = new Map(); let hits = 0;
  // Proxy volontairement trop zélé : garde toute réponse 200 ou 401 à un GET, sans regarder le cookie, sauf no-store ou private
  const proxy = http.createServer(async (q, s) => {
    const k = q.url; if (q.method === 'GET' && kept.has(k)) { hits++; const c = kept.get(k); s.writeHead(c.status, { 'Content-Type': 'application/json', 'X-Cache': 'HIT' }); return s.end(c.body); }
    const r = await fetch(`http://127.0.0.1:${l.port}${q.url}`, { redirect: 'manual', headers: { Cookie: q.headers.cookie || '', 'X-Forwarded-For': '198.18.1.1' } }); const body = await r.text();
    if (!/no-store|private/.test(r.headers.get('cache-control') || '')) kept.set(k, { status: r.status, body }); s.writeHead(r.status, { 'Cache-Control': r.headers.get('cache-control') || '' }); return s.end(body);
  }); await new Promise((r) => proxy.listen(0, '127.0.0.1', r)); const at = `http://127.0.0.1:${proxy.address().port}`;
  for (const u of ['/api/auth/sessions', '/api/settings', '/api/logs', '/api/appearance', '/api/tutorial', '/api/downloads/history']) {
    const first = await fetch(at + u, { headers: { Cookie: cookie } }); assert.equal(first.status, 200); const spy = await fetch(at + u); assert.equal(spy.status, 401, `${u} : réponse privée servie à un inconnu`); kept.clear();
    const refused = await fetch(at + u); assert.equal(refused.status, 401); const mine = await fetch(at + u, { headers: { Cookie: cookie } }); assert.equal(mine.status, 200, `${u} : le refus gardé a été resservi à la personne connectée`);
  }
  assert.equal(hits, 0); proxy.close(); proxy.closeAllConnections(); l.close();
});

// =====================================================================================================================
// H-107 : second facteur
// =====================================================================================================================
test('Mise à jour : sans second facteur, rien ne change et personne n\'est déconnecté', async () => {
  const token = 'jeton-de-session-d-avant'; const sha = (v) => crypto.createHash('sha256').update(v).digest('hex'); const t = Date.now();
  const old = [{ id: 'aaaaaaaaaaaaaaaa', hash: sha(token), fp: sha(`env:${USER}:${PASS}`), remember: true, createdAt: t, lastSeenAt: t, expiresAt: t + 1e9, device: 'Firefox · Linux', ip: '127.0.0.1' }]; // fichier écrit par la v247
  const l = await Lab.start({ files: { 'data/sessions.json': old } }); assert.ok(await l.open(`ma_sid=${token}`), 'session d\'avant la mise à jour perdue');
  const r = await l.login(); assert.equal(r.status, 200); assert.ok(!fs.existsSync(l.file('two-factor.json')) && !fs.existsSync(l.file('two-factor.key')), 'aucun secret créé sans demande');
  assert.equal((await l.call('GET', '/api/auth/challenge')).json.twoFactor, undefined); l.close();
});

test('H-107 inscription : mot de passe exigé, rien ne change avant le premier code, autres sessions fermées', async () => {
  const l = await Lab.start(); const a = (await l.login()).cookie; const b = (await l.login()).cookie;
  assert.equal((await l.call('POST', '/api/auth/two-factor/start', { body: { password: PASS } })).status, 401, 'sans session');
  for (const body of [{}, { password: 'faux' }, { password: { $gt: '' } }]) assert.equal((await l.call('POST', '/api/auth/two-factor/start', { cookie: a, body })).status, 403);
  const s = await l.call('POST', '/api/auth/two-factor/start', { cookie: a, body: { password: PASS } }); noStore(s, 'secret'); assert.match(s.json.uri, /^otpauth:\/\/totp\//); assert.match(s.json.svg, /^<svg/); assert.equal(base32(s.json.secret).length, 20);
  assert.ok(!fs.existsSync(l.file('two-factor.json')), 'enregistré avant confirmation'); assert.equal((await l.login()).status, 200, 'verrouillé avant confirmation');
  assert.equal((await l.call('POST', '/api/auth/two-factor/confirm', { cookie: a, body: { code: wrong(s.json.secret, l.now()) } })).status, 400);
  assert.equal((await l.call('POST', '/api/auth/two-factor/confirm', { cookie: b, body: { code: code(s.json.secret, l.now()) } })).status, 400, 'confirmé depuis une autre session');
  const c = await l.call('POST', '/api/auth/two-factor/confirm', { cookie: a, body: { code: code(s.json.secret, l.now()) } }); assert.equal(c.status, 200); noStore(c, 'codes de secours'); assert.equal(new Set(c.json.codes).size, 10);
  assert.ok(!(await l.open(a)) && !(await l.open(b)), 'session d\'avant encore valable'); assert.ok(await l.open(c.cookie), 'appareil utilisé déconnecté');
  assert.equal((await l.login(code(s.json.secret, l.now()))).status, 401, 'le code de l\'inscription a resservi');
  // Secret et codes : jamais en clair sur le disque
  assert.equal(l.mode('two-factor.json'), '600'); assert.equal(l.mode('two-factor.key'), '600'); const raw = s.json.secret.replace(/\s/g, ''); const bin = base32(raw);
  for (const f of fs.readdirSync(path.join(l.dir, 'data'))) { const p = l.file(f); if (!fs.statSync(p).isFile()) continue; const t = fs.readFileSync(p); for (const v of [raw, bin, bin.toString('hex'), bin.toString('base64'), PASS, c.json.codes[0], c.json.codes[0].replace(/-/g, '')]) assert.ok(!t.includes(v), `secret en clair dans ${f}`); }
  const view = await l.call('GET', '/api/settings', { cookie: c.cookie }); assert.ok(!view.text.includes(raw) && !view.text.includes(c.json.codes[0])); assert.equal(view.json.security.twoFactor.recoveryLeft, 10); l.close();
});

test('H-107 connexion : code absent, faux, expiré, valide, réutilisé, réutilisé après redémarrage', async () => {
  const l = await Lab.start(); const { secret } = await l.enroll((await l.login()).cookie); l.next();
  for (const [what, otp] of [['absent', undefined], ['vide', ''], ['faux', wrong(secret, l.now())], ['expiré', code(secret, l.now() - 150000)]]) { const r = await l.login(otp); assert.equal(r.status, 401, what); assert.equal(r.raw, '', `${what} : cookie donné`); noStore(r, what); }
  for (const otp of [123456, ['x'], { a: 1 }, 'x'.repeat(5000), '１２３４５６']) assert.equal((await l.login(otp)).status === 200, false);
  l.clock((l.shift || 0) + 3600e3); const now = code(secret, l.now()); const ok = await l.login(now); assert.equal(ok.status, 200); assert.match(ok.raw, /HttpOnly/i); assert.ok(await l.open(ok.cookie));
  assert.equal((await l.login(now)).status, 401, 'réutilisé'); await l.restart(); assert.equal((await l.login(now)).status, 401, 'réutilisé après redémarrage'); assert.ok(await l.open(ok.cookie), 'session perdue au redémarrage');
  const https = await l.login(code(secret, l.next()), { }); assert.equal(https.status, 200);
  const sec = await l.call('POST', '/api/auth/login', { headers: { 'X-Forwarded-Proto': 'https' }, body: { user: USER, password: PASS, otp: code(secret, l.next()) } }); assert.match(sec.raw, /;\s*Secure/i, 'cookie Secure derrière HTTPS'); l.close();
});

test('H-107 concurrence : 30 connexions simultanées avec le même code, une seule passe', async () => {
  const l = await Lab.start(); const { secret, codes } = await l.enroll((await l.login()).cookie); const otp = code(secret, l.next());
  const all = await Promise.all(Array.from({ length: 30 }, () => l.login(otp))); assert.equal(all.filter((r) => r.status === 200).length, 1, 'code accepté plusieurs fois');
  l.clock((l.shift || 0) + 2 * 3600e3); const rec = await Promise.all(Array.from({ length: 20 }, () => l.login(codes[0]))); assert.equal(rec.filter((r) => r.status === 200).length, 1, 'code de secours accepté plusieurs fois'); l.close();
});

test('H-107 deux écrans : le code n\'est demandé qu\'après le bon mot de passe ; un inconnu n\'apprend pas que la double authentification est active', async () => {
  const l = await Lab.start(); const ask = (body) => l.call('POST', '/api/auth/login', { body }); const seen = async () => { const out = []; for (const otp of [undefined, '', '123456']) { const r = await ask({ user: USER, password: 'faux', otp }); out.push([r.status, r.json]); } const c = (await l.call('GET', '/api/auth/challenge')).json; out.push(Object.keys(c).sort()); return out; };
  const off = await seen(); const e = await l.enroll((await l.login()).cookie); l.next(); assert.deepEqual(await seen(), off, 'réponses différentes selon que le second facteur est actif ou non');
  const ip = '198.18.77.1'; for (let k = 0; k < 15; k++) { const r = await l.login(undefined, { ip }); assert.equal(r.status, 401); assert.deepEqual(r.json, { codeNeeded: true, pow: false }, `essai ${k}`); assert.equal(r.raw, '', 'cookie donné avant le code'); noStore(r, 'premier écran'); }
  const no = await l.login(wrong(e.secret, l.now()), { ip }); assert.equal(no.status, 401); assert.equal(no.json.codeNeeded, true); assert.match(no.json.error, /code/i); assert.equal((await l.login(code(e.secret, l.now()), { ip })).status, 200, 'premier écran compté comme un échec');
  assert.match(l.out, /198\.18\.77\.1.*code/, 'mot de passe juste sans code : rien dans les logs'); l.close();
});

test('H-107 essais répétés : pause après 5 codes faux, même depuis des adresses différentes et après un redémarrage', async () => {
  const l = await Lab.start(); const { secret, codes } = await l.enroll((await l.login()).cookie); l.next();
  for (let k = 0; k < 8; k++) await l.login(wrong(secret, l.now()), { password: 'faux' }); // mot de passe faux : ne doit pas user les essais du vrai utilisateur
  assert.equal((await l.login(code(secret, l.now()))).status, 200, 'un inconnu sans le mot de passe a bloqué le compte'); l.next();
  const bad = []; for (let k = 0; k < 5; k++) bad.push(await l.login(wrong(secret, l.now()))); const guess = await l.login('000000', { password: 'faux' });
  const paused = await l.login(code(secret, l.now())); assert.equal(paused.status, 401, 'bon code accepté pendant la pause');
  assert.ok([...bad, paused].every((r) => r.json.codeNeeded && r.json.error)); assert.notEqual(paused.json.error, bad[0].json.error, 'la pause n\'est pas annoncée au propriétaire'); assert.equal(guess.json.codeNeeded, undefined); assert.ok(!/code/i.test(guess.json.error), 'un inconnu apprend que le second facteur est actif');
  await l.restart(); assert.equal((await l.login(code(secret, l.now()))).status, 401, 'pause oubliée au redémarrage');
  assert.equal((await l.login(codes[1])).status, 200, 'code de secours refusé pendant la pause');
  for (let k = 0; k < 5; k++) await l.login(wrong(secret, l.now())); l.clock(l.shift + 4 * 60e3); assert.equal((await l.login(code(secret, l.now()))).status, 401, 'pause trop courte');
  l.clock(l.shift + 70e3); assert.equal((await l.login(code(secret, l.now()))).status, 200, 'pause trop longue');
  for (let k = 0; k < 5; k++) await l.login(wrong(secret, l.now())); l.clock(l.shift + 5.5 * 60e3); for (let k = 0; k < 5; k++) await l.login(wrong(secret, l.now()));
  l.clock(l.shift + 6 * 60e3); assert.equal((await l.login(code(secret, l.now()))).status, 401, 'la deuxième pause n\'est pas plus longue'); l.clock(l.shift + 5 * 60e3); assert.equal((await l.login(code(secret, l.now()))).status, 200); l.close();
});

test('H-107 codes de secours : une fois chacun, renouvelables, l\'ancienne liste ne vaut plus rien', async () => {
  const l = await Lab.start(); const { secret, codes } = await l.enroll((await l.login()).cookie);
  const a = await l.login(codes[0].toLowerCase().replace(/-/g, ' ')); assert.equal(a.status, 200, 'écrit en minuscules avec des espaces'); assert.equal((await l.login(codes[0])).status, 401, 'réutilisé'); await l.restart(); assert.equal((await l.login(codes[0])).status, 401);
  assert.equal((await l.call('POST', '/api/auth/two-factor/codes', { cookie: a.cookie, body: { password: PASS } })).status, 403, 'sans code');
  const n = await l.call('POST', '/api/auth/two-factor/codes', { cookie: a.cookie, body: { password: PASS, code: code(secret, l.next()) } }); assert.equal(n.status, 200); assert.equal((await l.login(codes[1])).status, 401, 'ancienne liste'); assert.equal((await l.login(n.json.codes[1])).status, 200); l.close();
});

test('H-107 changements sensibles : mot de passe ET code exigés, sessions fermées, aucune ne revient', async () => {
  const l = await Lab.start(); const before = (await l.login()).cookie; const e = await l.enroll((await l.login()).cookie); const auth = { enabled: true, user: USER, password: 'nouveau-mot-de-passe-2' };
  const change = (body) => l.call('POST', '/api/settings/security', { cookie: e.cookie, body });
  assert.equal((await change({ auth, currentPassword: PASS })).status, 403, 'mot de passe changé sans code'); assert.equal((await change({ auth: { enabled: false }, currentPassword: PASS })).status, 403, 'connexion retirée sans code');
  assert.equal((await l.call('POST', '/api/auth/two-factor/disable', { cookie: e.cookie, body: { password: PASS } })).status, 403, 'arrêté sans code'); assert.equal((await l.call('POST', '/api/auth/two-factor/start', { cookie: e.cookie, body: { password: PASS } })).status, 403, 'téléphone remplacé sans code');
  const r = await l.enroll(e.cookie, { code: code(e.secret, l.next()) }); assert.ok(!(await l.open(e.cookie)), 'session d\'avant le changement de téléphone'); l.next(); assert.equal((await l.login(code(e.secret, l.now()))).status, 401, 'ancien téléphone'); assert.equal((await l.login(e.codes[3])).status, 401, 'anciens codes de secours');
  const fresh = await l.login(code(r.secret, l.now())); assert.equal(fresh.status, 200); const off = await l.call('POST', '/api/auth/two-factor/disable', { cookie: fresh.cookie, body: { password: PASS, code: code(r.secret, l.next()) } }); assert.equal(off.status, 200, off.text);
  for (const c of [before, e.cookie, r.cookie, fresh.cookie]) assert.ok(!(await l.open(c)), 'ancienne session de nouveau valable après l\'arrêt'); assert.ok(await l.open(off.cookie)); assert.equal((await l.login()).status, 200); await l.restart(); assert.equal((await l.login()).status, 200); l.close();
});

test('H-107 retirer la connexion arrête aussi le second facteur ; la remettre ne redemande pas l\'ancien code', async () => {
  const l = await Lab.start({ login: false }); await l.call('POST', '/api/settings/security', { body: { auth: { enabled: true, user: USER, password: PASS } } }); const e = await l.enroll((await l.login()).cookie);
  const r = await l.call('POST', '/api/settings/security', { cookie: e.cookie, body: { auth: { enabled: false }, currentPassword: PASS, currentCode: code(e.secret, l.next()) } }); assert.equal(r.status, 200, r.text); assert.equal((await l.call('GET', '/api/settings')).status, 200, 'choix « sans mot de passe » non respecté');
  await l.call('POST', '/api/settings/security', { body: { auth: { enabled: true, user: USER, password: PASS } } }); assert.equal((await l.login()).status, 200); l.close();
});

test('H-107 panne du stockage : refus, jamais d\'entrée sans vérification', async () => {
  const l = await Lab.start(); const e = await l.enroll((await l.login()).cookie); const otp = code(e.secret, l.next());
  fs.writeFileSync(path.join(l.dir, 'full'), ''); const full = await l.login(otp); assert.equal(full.status, 503); assert.equal(full.raw, ''); noStore(full, 'disque plein'); assert.equal((await l.login(wrong(e.secret, l.now()))).status, 503, 'essai faux non compté mais accepté comme tel');
  fs.unlinkSync(path.join(l.dir, 'full')); assert.equal((await l.login(otp)).status, 200, 'le code refusé par la panne doit rester utilisable'); assert.ok(!fs.readdirSync(path.join(l.dir, 'data')).some((f) => /two-factor.*tmp/.test(f)), 'fichier temporaire oublié');
  const good = fs.readFileSync(l.file('two-factor.json')); const key = fs.readFileSync(l.file('two-factor.key')); const live = (await l.login(code(e.secret, l.next()))).cookie;
  for (const [what, breakIt] of [['tronqué', () => fs.writeFileSync(l.file('two-factor.json'), good.subarray(0, 40))], ['vidé', () => fs.writeFileSync(l.file('two-factor.json'), '{}')], ['absent', () => fs.unlinkSync(l.file('two-factor.json'))], ['clé absente', () => fs.unlinkSync(l.file('two-factor.key'))], ['clé remplacée', () => fs.writeFileSync(l.file('two-factor.key'), 'f'.repeat(64))], ['secret modifié', () => { const s = JSON.parse(good); s.secret.data = `A${s.secret.data.slice(1)}` === s.secret.data ? `B${s.secret.data.slice(1)}` : `A${s.secret.data.slice(1)}`; fs.writeFileSync(l.file('two-factor.json'), JSON.stringify(s)); }]]) {
    breakIt(); for (const p of [PASS, 'faux']) { const r = await l.login(code(e.secret, l.next()), { password: p }); assert.equal(r.status, 503, `${what} : HTTP ${r.status}`); assert.equal(r.raw, ''); } await l.restart(); assert.equal((await l.login(code(e.secret, l.next()))).status, 503, `${what}, après redémarrage`);
    fs.writeFileSync(l.file('two-factor.json'), good); fs.writeFileSync(l.file('two-factor.key'), key);
  }
  l.next(); assert.equal((await l.login(code(e.secret, l.now()))).status, 200, 'remis en état'); assert.ok(live); l.close();
});

test('H-107 clé fournie par le docker-compose : le secret est rechiffré, le fichier de clé devient inutile', async () => {
  const l = await Lab.start(); const e = await l.enroll((await l.login()).cookie); await l.restart({ TWO_FACTOR_KEY: 'cle-fictive-du-docker-compose-0123456789' }); assert.equal((await l.login(code(e.secret, l.next()))).status, 200);
  fs.unlinkSync(l.file('two-factor.key')); await l.restart(); assert.equal((await l.login(code(e.secret, l.next()))).status, 200); await l.restart({ TWO_FACTOR_KEY: 'une-autre-cle-fictive-9876543210-abcdef' }); assert.equal((await l.login(code(e.secret, l.next()))).status, 503); l.close();
});

test('H-107 autres clients : la clé d\'API continue de marcher, et ne donne pas accès au reste', async () => {
  const l = await Lab.start(); const a = (await l.login()).cookie; const k = await l.call('POST', '/api/settings/api-keys/create', { cookie: a, body: { name: 'Extension' } }); assert.equal(k.status, 200, k.text); const headers = { Authorization: `Bearer ${k.json.key}` };
  await l.enroll(a); assert.equal((await l.call('GET', '/api/ext/v1/info', { headers })).status, 200, 'extension coupée par le second facteur'); for (const u of ['/api/settings', '/api/auth/sessions', '/api/player/home']) assert.equal((await l.call('GET', u, { headers })).status, 401); l.close();
});

test('Sessions : une session fermée coupe aussi le temps réel et le flux des logs', async () => {
  const WebSocket = require(path.join(MODULES, 'ws')); const l = await Lab.start(); const a = (await l.login()).cookie; const keep = (await l.login()).cookie;
  const listen = async (cookie) => { const ws = new WebSocket(`ws://127.0.0.1:${l.port}/socket.io/?EIO=4&transport=websocket`, { headers: { Cookie: cookie } }); const s = { ws, cut: false, ended: false }; ws.on('close', () => { s.cut = true; }); ws.on('error', () => {}); ws.on('message', (m) => { if (String(m) === '2') ws.send('3'); }); await new Promise((r, j) => { ws.on('open', r); ws.on('close', j); }); ws.send('40'); const f = await fetch(`http://127.0.0.1:${l.port}/api/logs/stream`, { headers: { Cookie: cookie } }); (async () => { try { for await (const _ of f.body); } catch (e) { /* coupé */ } s.ended = true; })(); return s; };
  const one = await listen(a); const two = await listen(keep); await l.call('POST', '/api/auth/logout', { cookie: a, body: {} }); await sleep(1200); assert.ok(one.cut, 'temps réel encore ouvert'); assert.ok(one.ended, 'flux des logs encore ouvert'); assert.ok(!two.cut && !two.ended, 'autre appareil coupé à tort');
  const id = (await l.call('GET', '/api/auth/sessions', { cookie: keep })).json.sessions[0].id; const c = (await l.login()).cookie; await l.call('POST', '/api/auth/sessions/revoke', { cookie: c, body: { id } }); await sleep(1200); assert.ok(two.cut && two.ended, 'session révoquée encore branchée'); l.close();
});

// =====================================================================================================================
// Connexion attendue mais impossible à vérifier : fermé, pas ouvert
// =====================================================================================================================
test('Réglages abîmés : le site se verrouille au lieu de s\'ouvrir à tous, même après d\'autres écritures', async () => {
  for (const broken of ['{"auth":{"user":"labo","passwordHa', '', '[]', 'null']) {
    const l = await Lab.start({ login: false, files: { 'data/settings.json': broken } });
    for (const u of ['/api/settings', '/api/player/home', '/', '/login', '/api/logs']) { const r = await l.call('GET', u, { headers: { Accept: 'text/html' } }); assert.equal(r.status, 503, `« ${broken.slice(0, 12)} » ${u} : HTTP ${r.status}`); noStore(r, u); }
    assert.equal((await l.login()).status, 503); await l.restart(); assert.equal((await l.call('GET', '/api/settings')).status, 503, 'ouvert après redémarrage');
    await l.restart({ AUTH_USER: USER, AUTH_PASSWORD: PASS }); const r = await l.login(); assert.equal(r.status, 200, 'impossible de revenir avec AUTH_USER / AUTH_PASSWORD');
    const s = await l.call('POST', '/api/settings/security', { cookie: r.cookie, body: { auth: { enabled: true, user: USER, password: 'nouveau-mot-de-passe-2' }, currentPassword: PASS } }); assert.equal(s.status, 200, s.text); await l.restart({ AUTH_USER: '', AUTH_PASSWORD: '' }); assert.equal((await l.login(undefined, { password: 'nouveau-mot-de-passe-2' })).status, 200); l.close();
  }
});

test('Politique sans connexion : inchangée par défaut, refusée avec AUTH_REQUIRED', async () => {
  const open = await Lab.start({ login: false }); assert.equal((await open.call('GET', '/api/settings')).status, 200, 'usage à la maison sans mot de passe cassé'); open.close();
  const l = await Lab.start({ login: false, env: { AUTH_REQUIRED: 'true' } }); assert.equal((await l.call('GET', '/api/settings')).status, 503); await l.restart({ AUTH_USER: USER, AUTH_PASSWORD: PASS }); const c = (await l.login()).cookie; assert.ok(c);
  assert.equal((await l.call('POST', '/api/settings/security', { cookie: c, body: { auth: { enabled: false }, currentPassword: PASS } })).status, 400); assert.ok(await l.open(c)); l.close();
  const t = await Lab.start(); const e = await t.enroll((await t.login()).cookie); assert.ok(e.cookie); await t.restart({ AUTH_USER: '', AUTH_PASSWORD: '' }); assert.equal((await t.call('GET', '/api/settings')).status, 503, 'identifiants retirés du docker-compose : site ouvert'); t.close();
});

// =====================================================================================================================
// H-108 : données
// =====================================================================================================================
test('H-108 fichiers : tout ce qui contient un secret est en 0600, y compris les fichiers d\'une ancienne version', async () => {
  const files = { 'data/settings.json': { language: 'fr', setup: { done: true }, core: { telegramToken: CANARY.TELEGRAM_TOKEN, beatportPassword: 'canari-beatport-0007' } }, 'data/beatport-token.json': { refresh_token: 'canari-beatport-0008' }, 'data/plugins/essai.settings.json': { cle: 'canari-plugin-0009' }, 'data/podcasts.json': { podcasts: [{ id: 'p1', title: 'x', feed: 'https://exemple.invalid/flux?cle=canari-podcast-0010', episodes: [] }] }, 'data/listens.jsonl': '', 'src/telegram_sessions.json': '[]', 'data/settings.json.illisible-1': '{"x":"canari-ancien-0011"' };
  const l = await Lab.start({ files }); await l.call('POST', '/api/settings/api-keys/create', { cookie: (await l.login()).cookie, body: { name: 'x' } }); await sleep(2500);
  const look = (dir) => { for (const f of fs.readdirSync(dir, { withFileTypes: true })) { const p = path.join(dir, f.name); if (f.isDirectory()) look(p); else if (f.isFile() && (/canari-|passwordHash|"hash"|sessionSecret/.test(fs.readFileSync(p, 'latin1')) || /two-factor|telegram_sessions/.test(f.name))) assert.equal((fs.statSync(p).mode & 0o777).toString(8), '600', `${path.relative(l.dir, p)} lisible par d'autres comptes`); } };
  look(path.join(l.dir, 'data')); assert.equal((fs.statSync(path.join(l.dir, 'src', 'telegram_sessions.json')).mode & 0o777).toString(8), '600'); assert.equal(l.mode('listens.jsonl'), '644', 'un fichier sans secret a été touché'); l.close();
});

test('H-108 logs : aucun secret, ni dans la console ni sur la page Logs', async () => {
  const l = await Lab.start(); const { cookie } = await l.login(); await l.login(undefined, { password: 'mauvais-mot-de-passe-saisi' }); await l.call('GET', '/api/player/home', { cookie }); await sleep(1500);
  clean(l, (await l.call('GET', '/api/logs?last=1000', { cookie })).text, [PASS, 'mauvais-mot-de-passe-saisi', cookie.split('=')[1]]); l.close();
});
test('H-108 logs : ni secret du second facteur, ni code, ni code de secours', async () => {
  const l = await Lab.start(); const e = await l.enroll((await l.login()).cookie); const otp = code(e.secret, l.next()); await l.login(otp); await l.login(e.codes[2]); await l.login('999999'); await sleep(300);
  clean(l, (await l.call('GET', '/api/logs?last=1000', { cookie: e.cookie })).text, [PASS, e.secret.replace(/\s/g, ''), otp, ...e.codes, e.cookie.split('=')[1]]); l.close();
});
function clean(l, page, more) { for (const where of [l.out, page]) for (const v of [...Object.values(CANARY), ...more]) assert.ok(!where.includes(v), `secret dans les logs : ${v.slice(0, 12)}…`); }

test('H-108 logs : une erreur qui contient un jeton est masquée, même écrite par un plugin ou une bibliothèque', async () => {
  const lines = [`échec http://plex/photo?X-Plex-Token=${'z'.repeat(20)}&w=1`, 'https://api.telegram.org/bot42:abcdefghijklmnop/getMe', `clé ${CANARY.SLSKD_API_KEY} refusée`, 'Authorization: Bearer abcdefghijkl.mnop', '{"password":"tres-secret"}', 'Mot de passe actuel incorrect', 'Téléchargé : Token - Key Secret (2019).flac'];
  const l = await Lab.start(); const r = spawnSync(process.execPath, ['-e', "require('./src/logger');for(const x of process.argv.slice(1))console.log(x);process.exit()", ...lines], { cwd: l.dir, env: l.vars(), encoding: 'utf8' });
  assert.deepEqual(r.stdout.trim().split('\n').slice(-lines.length).map((x) => x.replace(/^\[[^\]]*\] /, '')), ['échec http://plex/photo?X-Plex-Token=***&w=1', 'https://api.telegram.org/bot42:***/getMe', 'clé *** refusée', 'Authorization: Bearer ***', '{"password":"***"}', 'Mot de passe actuel incorrect', 'Téléchargé : Token - Key Secret (2019).flac']); l.close();
});

test('H-108 restauration : sauvegarde sans la clé, remise à zéro sur le serveur, nouveau second facteur', async () => {
  const a = await Lab.start(); const old = await a.enroll((await a.login()).cookie); const saved = Object.fromEntries(['settings.json', 'sessions.json', 'two-factor.json'].map((f) => [`data/${f}`, fs.readFileSync(a.file(f), 'utf8')])); a.close();
  const l = await Lab.start({ files: saved }); assert.equal((await l.login(code(old.secret, l.next()))).status, 503, 'sauvegarde seule suffisante'); assert.equal((await l.login(old.codes[0])).status, 503);
  const cli = (...x) => spawnSync(process.execPath, ['scripts/two-factor-reset.js', ...x], { cwd: l.dir, env: l.vars(), encoding: 'utf8' });
  assert.equal(cli().status, 1, 'remise à zéro sans confirmation'); assert.equal((await l.login()).status, 503); const done = cli('--yes'); assert.equal(done.status, 0, done.stderr); assert.ok(!done.stdout.includes(PASS));
  assert.equal((await l.login(undefined, { password: 'faux' })).status, 401, 'la remise à zéro ne dispense pas du mot de passe'); const r = await l.login(); assert.equal(r.status, 200, 'sans redémarrage'); assert.ok(!(await l.open(old.cookie)), 'session de l\'ancienne installation encore valable');
  const fresh = await l.enroll(r.cookie); l.next(); assert.equal((await l.login(code(old.secret, l.now()))).status, 401, 'ancien téléphone'); assert.equal((await l.login(old.codes[1])).status, 401, 'anciens codes'); assert.equal((await l.login(code(fresh.secret, l.now()))).status, 200); await l.restart(); assert.equal((await l.login()).status, 401); l.close();
});

test('Codes : valeurs de la RFC 6238', () => { const k = Buffer.from('12345678901234567890'); for (const [t, v] of [[59, '287082'], [1111111109, '081804'], [1111111111, '050471'], [1234567890, '005924'], [2000000000, '279037'], [20000000000, '353130']]) assert.equal(code(k, t * 1000), v); });
