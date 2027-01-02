'use strict';
/**
 * Sécurité, suite de H-112 : réglages perdus ou première installation, assistant, cache des erreurs, écoute, instance unique, limites d'essais.
 * Mêmes serveurs jetables que security.test.js (helpers/server.js) : npm run test:security
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs'); const os = require('os'); const path = require('path'); const http = require('http'); const { spawn, spawnSync } = require('child_process');
const { ROOT, MODULES, USER, PASS, sleep, code, wrong, Lab, noStore } = require('./helpers/server');

const session = { id: 'bbbbbbbbbbbbbbbb', hash: 'a'.repeat(64), fp: 'x', remember: true, createdAt: 1, lastSeenAt: 1, expiresAt: Date.now() + 1e10, device: 'x', ip: '' };
const installCode = (l) => (l.out.match(/\b([A-Z2-9]{4}-[A-Z2-9]{4})\b/g) || []).pop();
const setup = (l, url, body, token) => l.call('POST', `/api/setup/${url}`, { body, headers: token ? { 'X-Setup-Token': token } : {} });
const unlock = async (l) => { await sleep(200); const r = await setup(l, 'unlock', { code: installCode(l) }); assert.equal(r.status, 200, r.text); noStore(r, 'jeton d\'installation'); return r.json.token; };
const socket = (l, cookie) => new Promise((r) => { const ws = new (require(path.join(MODULES, 'ws')))(`ws://127.0.0.1:${l.port}/socket.io/?EIO=4&transport=websocket`, { headers: cookie ? { Cookie: cookie } : {} }); ws.on('open', () => { ws.close(); r('ouvert'); }); ws.on('error', () => r('refusé')); });

// =====================================================================================================================
// Première installation, ou réglages perdus ?
// =====================================================================================================================
const LOST = { absent: {}, 'objet vide': { 'data/settings.json': '{}' } };
for (const [what, files] of Object.entries(LOST)) {
  test(`H-112 settings.json ${what} : une connexion servait → verrouillé, récupérable, jamais ouvert`, async () => {
    const clues = { témoin: { 'data/install.json': { v: 1, login: 'on' } }, 'témoin illisible': { 'data/install.json': '{"v":1,' }, 'sessions d\'une ancienne version': { 'data/sessions.json': [session] }, 'second facteur d\'une ancienne version': { 'data/two-factor.json': { v: 1, enabled: true } } };
    for (const [clue, more] of Object.entries(clues)) {
      for (const AUTH_REQUIRED of ['', 'false', 'true']) {
        const l = await Lab.start({ login: false, settings: false, env: { AUTH_REQUIRED }, files: { ...files, ...more } });
        for (const u of ['/api/settings', '/api/player/home', '/', '/login', '/setup']) { const r = await l.call('GET', u, { headers: { Accept: 'text/html' } }); assert.ok(r.status === 503 || (u === '/setup' && r.status === 302), `${clue}, AUTH_REQUIRED=${AUTH_REQUIRED || 'vide'}, ${u} : HTTP ${r.status}`); noStore(r, u); }
        assert.equal(await socket(l), 'refusé'); assert.equal((await setup(l, 'unlock', { code: 'AAAA-AAAA' })).status, 410); assert.match(l.out, /settings\.json/); l.close();
      }
    }
    // Retour : identifiants dans le docker-compose, puis un nouveau compte dans Réglages
    const l = await Lab.start({ login: false, settings: false, files: { ...files, 'data/install.json': { v: 1, login: 'on' } } }); await l.restart(); assert.equal((await l.call('GET', '/api/settings')).status, 503, 'ouvert au deuxième démarrage');
    await l.restart({ AUTH_USER: USER, AUTH_PASSWORD: PASS }); const r = await l.login(); assert.equal(r.status, 200, 'verrouillage sans issue'); const s = await l.call('POST', '/api/settings/security', { cookie: r.cookie, body: { auth: { enabled: true, user: USER, password: 'nouveau-mot-de-passe-2' }, currentPassword: PASS } }); assert.equal(s.status, 200, s.text);
    await l.restart({ AUTH_USER: '', AUTH_PASSWORD: '' }); assert.equal((await l.login(undefined, { password: 'nouveau-mot-de-passe-2' })).status, 200); l.close();
  });
}

test('H-112 perte en cours de vie : réglages effacés entre deux démarrages, identifiants retirés du docker-compose', async () => {
  const l = await Lab.start({ login: false }); await l.call('POST', '/api/settings/security', { body: { auth: { enabled: true, user: USER, password: PASS } } }); const e = await l.enroll((await l.login()).cookie); await sleep(300); const saved = fs.readFileSync(l.file('settings.json')); assert.equal(JSON.parse(fs.readFileSync(l.file('install.json'))).login, 'on');
  await l.stop(); fs.unlinkSync(l.file('settings.json')); await l.up(); assert.equal((await l.call('GET', '/api/settings')).status, 503, 'fichier effacé : site ouvert'); await l.stop(); fs.writeFileSync(l.file('settings.json'), saved); await l.up(); l.next(); assert.equal((await l.login()).status, 401, 'mot de passe seul accepté'); assert.equal((await l.login(code(e.secret, l.now()))).status, 200, 'sauvegarde remise : connexion impossible'); l.close();
  const env = await Lab.start(); assert.equal((await env.login()).status, 200); await env.restart({ AUTH_USER: '', AUTH_PASSWORD: '' }); assert.equal((await env.call('GET', '/api/settings')).status, 503, 'identifiants retirés par erreur : site ouvert'); await env.restart({ AUTH_REQUIRED: 'false' }); assert.equal((await env.call('GET', '/api/settings')).status, 200, 'choix explicite AUTH_REQUIRED=false ignoré'); env.close();
});

test('H-112 compatibilité : une ancienne installation sans mot de passe reste ouverte, et le site le dit', async () => {
  const l = await Lab.start({ login: false }); assert.equal((await l.call('GET', '/api/settings')).status, 200); assert.equal(await socket(l), 'ouvert'); assert.equal(JSON.parse(fs.readFileSync(l.file('install.json'))).login, 'open'); await l.restart(); assert.equal((await l.call('GET', '/api/settings')).status, 200);
  for (const [host, want] of [['192.168.1.20:3000', 'private'], ['musique.exemple.com', 'public'], ['203.0.113.9', 'public'], ['nas', 'private'], ['nas.local:3000', 'private'], ['100.90.1.2', 'private'], ['172.32.0.1', 'public'], ['[fd00::1]:3000', 'private']]) assert.equal((await l.call('GET', '/api/appearance', { headers: { 'X-Forwarded-Host': host } })).json.openAccess, want, host);
  const c = await l.call('POST', '/api/settings/security', { body: { auth: { enabled: true, user: USER, password: PASS } } }); assert.equal((await l.call('GET', '/api/appearance', { cookie: c.cookie })).json.openAccess, '', 'avertissement alors qu\'une connexion protège'); assert.equal((await l.call('GET', '/api/settings')).status, 401);
  const off = await l.call('POST', '/api/settings/security', { cookie: c.cookie, body: { auth: null, currentPassword: PASS } }); assert.equal(off.status, 200, off.text); assert.equal((await l.call('GET', '/api/settings')).status, 200, '« Par défaut » enferme dehors'); await l.restart(); assert.equal((await l.call('GET', '/api/settings')).status, 200); l.close();
});

// =====================================================================================================================
// Assistant d'installation
// =====================================================================================================================
test('H-112 installation neuve par docker-compose : demande un compte avec le code des logs, ne s\'ouvre à personne avant', async () => {
  const l = await Lab.start({ login: false, settings: false });
  for (const u of ['/api/settings', '/api/player/home', '/api/appearance', '/api/logs']) { const r = await l.call('GET', u); assert.equal(r.status, 503, u); noStore(r, u); } const home = await l.call('GET', '/'); assert.equal(home.headers.get('location'), '/setup'); noStore(home, 'renvoi vers l\'assistant'); assert.equal(await socket(l), 'refusé', 'temps réel ouvert avant l\'installation');
  const st = await l.call('GET', '/api/setup/status'); noStore(st, 'état'); assert.deepEqual(Object.keys(st.json).sort(), ['accountOnly', 'done', 'loginRequired', 'managed'], 'adresses internes données avant le code'); assert.equal(st.json.accountOnly, true);
  for (const u of ['finish', 'test/slskd', 'test/dirs']) { const r = await setup(l, u, { admin: { skip: true } }); assert.equal(r.status, 401, u); noStore(r, u); }
  await l.restart(); assert.equal((await l.call('GET', '/api/settings')).status, 503, 'redémarrage avant la fin : site ouvert');
  const t = await unlock(l); assert.equal((await setup(l, 'finish', { admin: { user: USER, password: 'court' } }, t)).status, 400); const f = await setup(l, 'finish', { language: 'fr', admin: { user: USER, password: PASS } }, t); assert.equal(f.status, 200, f.text); assert.equal((await l.call('GET', '/api/settings')).status, 401); assert.equal((await setup(l, 'finish', { admin: { skip: true } }, t)).status, 410, 'assistant encore utilisable'); assert.equal((await l.login()).status, 200); await l.restart(); assert.equal((await l.login()).status, 200); l.close();
});

test('H-112 installation neuve : sans mot de passe si on le choisit, refusé avec AUTH_REQUIRED=true, direct avec false', async () => {
  const a = await Lab.start({ login: false, settings: false }); const f = await setup(a, 'finish', { admin: { skip: true } }, await unlock(a)); assert.equal(f.status, 200, f.text); assert.equal((await a.call('GET', '/api/settings')).status, 200); await a.restart(); assert.equal((await a.call('GET', '/api/settings')).status, 200); a.close();
  const b = await Lab.start({ login: false, settings: false, env: { AUTH_REQUIRED: 'true' } }); assert.equal((await b.call('GET', '/api/settings')).status, 503); assert.equal((await b.call('GET', '/api/setup/status')).json.loginRequired, true); const t = await unlock(b); assert.equal((await setup(b, 'finish', { admin: { skip: true } }, t)).status, 400); assert.equal((await b.call('GET', '/api/settings')).status, 503); assert.equal((await setup(b, 'finish', { admin: { user: USER, password: PASS } }, t)).status, 200); assert.equal((await b.login()).status, 200); b.close();
  const c = await Lab.start({ login: false, settings: false, env: { AUTH_REQUIRED: 'false' } }); assert.equal((await c.call('GET', '/api/settings')).status, 200, 'AUTH_REQUIRED=false : assistant imposé'); c.close();
  const d = await Lab.start({ settings: false }); assert.equal((await d.login()).status, 200, 'identifiants déjà dans le docker-compose'); d.close();
});

test('H-112 assistant complet, avec un slskd fictif : l\'installation va jusqu\'au bout', async () => {
  let dl = ''; const slskd = http.createServer((q, s) => { s.setHeader('Content-Type', 'application/json'); if (q.headers['x-api-key'] !== 'cle-fictive-0123456789') { s.statusCode = 401; return s.end('{}'); } return s.end(JSON.stringify(q.url.includes('/files/downloads') ? { files: fs.readdirSync(dl).map((name) => ({ name })) } : { soulseek: { username: 'fictif' }, directories: { downloads: '/x' } })); }); await new Promise((r) => slskd.listen(0, '127.0.0.1', r)); const url = `http://127.0.0.1:${slskd.address().port}`;
  const l = await Lab.start({ login: false, settings: false, env: { SLSKD_API_KEY: '', SLSKD_URL: '', MUSIC_DIR: '', DOWNLOADS_DIR: '' } }); l.env.BEETS_CONFIG = path.join(l.dir, 'data', 'beets-config.yaml'); await l.restart(); dl = path.join(l.dir, 'dl'); const t = await unlock(l); const st = await l.call('GET', '/api/setup/status', { headers: { 'X-Setup-Token': t } }); assert.ok(st.json.defaults.downloadsDir, 'valeurs proposées absentes après le code'); assert.equal(st.json.accountOnly, false);
  const slsk = { url, apiKey: 'cle-fictive-0123456789' }; assert.equal((await setup(l, 'test/slskd', slsk, t)).status, 200); const dirs = { downloadsDir: dl, musicDir: path.join(l.dir, 'music') }; const d = await setup(l, 'test/dirs', { ...dirs, slskd: slsk }, t); assert.equal(d.json.shared, true, d.text);
  const f = await setup(l, 'finish', { language: 'fr', admin: { user: USER, password: PASS }, slskd: slsk, dirs, options: {} }, t); assert.equal(f.status, 200, f.text); assert.equal(f.json.summary.length, 6); assert.equal((await l.login()).status, 200); assert.ok(fs.existsSync(l.env.BEETS_CONFIG)); await l.restart(); assert.equal((await l.login()).status, 200); slskd.close(); l.close();
});

test('H-112 assistant : dix codes faux bloquent cette adresse, pas le propriétaire', async () => {
  const l = await Lab.start({ login: false, settings: false }); await sleep(200); for (let k = 0; k < 10; k++) assert.equal((await l.call('POST', '/api/setup/unlock', { ip: '203.0.113.5', body: { code: 'AAAA-AAAA' } })).status, 403); assert.equal((await l.call('POST', '/api/setup/unlock', { ip: '203.0.113.5', body: { code: installCode(l) } })).status, 429); assert.equal((await l.call('POST', '/api/setup/unlock', { ip: '203.0.113.6', body: { code: installCode(l) } })).status, 200); l.close();
});

// =====================================================================================================================
// Cache et écoute
// =====================================================================================================================
test('H-112 cache : les erreurs de l\'API ne sont jamais gardées, les réponses restent revalidables (304)', async () => {
  const l = await Lab.start(); const { cookie } = await l.login(); for (const u of ['/api/inconnu', '/api/playlists/stream?id=', '/api/history/stream?id=x', '/api/plugins/x/y']) { const r = await l.call('GET', u, { cookie }); assert.ok(r.status >= 400, `${u} : HTTP ${r.status}`); noStore(r, u); }
  const a = await l.call('GET', '/api/appearance', { cookie }); assert.equal(a.cache, 'private, no-cache'); const b = await new Promise((r) => http.get(`http://127.0.0.1:${l.port}/api/appearance`, { headers: { Cookie: cookie, 'If-None-Match': a.headers.get('etag') } }, (x) => { x.resume(); r(x.statusCode); })); assert.equal(b, 304); // http et non fetch, qui demande toujours une réponse neuve l.close();
});

test('H-112 écoute : session exigée, lecture partielle exacte, et coupure du morceau en cours à la déconnexion', async () => {
  const song = Buffer.alloc(24 * 1024 * 1024, 'musique fictive '); // assez gros pour être encore en cours d'envoi
  const nav = http.createServer((q, s) => { // le strict nécessaire de Navidrome
    if (!q.url.startsWith('/rest/stream')) { s.setHeader('Content-Type', 'application/json'); return s.end(JSON.stringify({ 'subsonic-response': { status: 'ok', version: '1.16.1', song: { id: 's1', title: 'x', suffix: 'flac', contentType: 'audio/flac', path: '/music/x.flac' } } })); }
    const m = /bytes=(\d+)-(\d*)/.exec(q.headers.range || ''); const from = m ? Number(m[1]) : 0; const to = m && m[2] ? Number(m[2]) : song.length - 1; s.writeHead(m ? 206 : 200, { 'Content-Type': 'audio/flac', 'Accept-Ranges': 'bytes', 'Content-Length': to - from + 1, ...(m ? { 'Content-Range': `bytes ${from}-${to}/${song.length}` } : {}) }); return s.end(song.subarray(from, to + 1));
  }); await new Promise((r) => nav.listen(0, '127.0.0.1', r));
  const l = await Lab.start({ env: { MEDIA_SERVER: 'navidrome', NAVIDROME_URL: `http://127.0.0.1:${nav.address().port}`, NAVIDROME_USER: 'x', NAVIDROME_PASSWORD: 'canari-navidrome-0012' } }); const a = (await l.login()).cookie; const b = (await l.login()).cookie; const url = `http://127.0.0.1:${l.port}/api/playlists/stream?id=s1`;
  assert.equal((await fetch(url)).status, 401); const part = await fetch(url, { headers: { Cookie: a, Range: 'bytes=1000-5095' } }); assert.equal(part.status, 206); assert.match(part.headers.get('cache-control'), /no-store/); assert.ok(Buffer.from(await part.arrayBuffer()).equals(song.subarray(1000, 5096)));
  const slow = (cookie) => new Promise((r) => { http.get(url, { headers: { Cookie: cookie } }, (res) => { const s = { res, cut: false }; res.on('error', () => { s.cut = true; }); res.once('readable', () => { res.read(100); r(s); }); }); }); const one = await slow(a); const two = await slow(b);
  await l.call('POST', '/api/auth/logout', { cookie: a, body: {} }); await sleep(500); one.res.resume(); two.res.resume(); await sleep(1500); assert.ok(one.cut && !one.res.complete, 'morceau encore envoyé après la déconnexion'); assert.ok(two.res.complete, 'autre appareil coupé à tort'); nav.close(); nav.closeAllConnections(); l.close();
});

test('H-112 remise à zéro sur le serveur : les connexions ouvertes tombent en quelques secondes', async () => {
  const l = await Lab.start(); const e = await l.enroll((await l.login()).cookie); let ended = false; const f = await fetch(`http://127.0.0.1:${l.port}/api/logs/stream`, { headers: { Cookie: e.cookie } }); (async () => { try { for await (const _ of f.body); } catch (x) { /* coupé */ } ended = true; })();
  assert.equal(spawnSync(process.execPath, ['scripts/two-factor-reset.js', '--yes'], { cwd: l.dir, env: l.vars() }).status, 0); assert.ok(!(await l.open(e.cookie))); for (let k = 0; k < 80 && !ended; k++) await sleep(100); assert.ok(ended, 'flux encore ouvert après 8 s'); l.close();
});

// =====================================================================================================================
// Essais de connexion, proxy, sessions, Telegram
// =====================================================================================================================
test('H-112 essais : un inconnu ne bloque que son adresse, un quart d\'heure, jamais le propriétaire', async () => {
  const l = await Lab.start(); const cookie = (await l.login()).cookie; const bad = () => l.call('POST', '/api/auth/login', { ip: '203.0.113.7', body: { user: USER, password: 'faux' } });
  for (let k = 0; k < 3; k++) assert.equal((await bad()).status, 401); assert.equal((await bad()).status, 400, 'preuve de travail non demandée'); assert.equal((await l.login(undefined, { ip: '203.0.113.8' })).status, 200, 'propriétaire bloqué depuis une autre adresse'); assert.ok(await l.open(cookie)); l.clock(16 * 60e3); assert.equal((await l.login(undefined, { ip: '203.0.113.7' })).status, 200, 'blocage permanent'); l.close();
});

test('H-112 confidentialité : identifiant inconnu ou mot de passe faux, même réponse au même moment', async () => {
  // Le mot de passe juste, lui, mène à l'écran du code : choix fait avec la connexion en deux écrans (voir aussi security.test.js, « deux écrans »)
  const l = await Lab.start(); await l.enroll((await l.login()).cookie); l.next(); const time = async (user) => { const t = process.hrtime.bigint(); const r = await l.login('123456', { user, password: 'faux' }); return { ms: Number(process.hrtime.bigint() - t) / 1e6, all: `${r.status}${r.text}` }; }; const known = []; const other = []; for (let k = 0; k < 4; k++) { known.push(await time(USER)); other.push(await time('inconnu')); }
  assert.equal(new Set([...known, ...other].map((r) => r.all)).size, 1); const mid = (x) => x.map((r) => r.ms).sort((a, b) => a - b)[1]; assert.ok(Math.abs(mid(known) - mid(other)) < 40, `écart ${Math.round(mid(known) - mid(other))} ms`); l.close();
});

test('H-112 proxy : non déclaré ou invalide, signalé ; « true » compte pour un seul proxy et n\'arrête plus le serveur', async () => {
  const notice = async (TRUST_PROXY) => { const l = await Lab.start({ env: { TRUST_PROXY } }); const v = (await l.call('GET', '/api/settings', { cookie: (await l.login()).cookie })).json.security.proxyNotice; const said = /TRUST_PROXY/.test(l.out); l.close(); return [v, said]; };
  assert.deepEqual(await notice(''), ['missing', true]); assert.deepEqual(await notice('n\'importe quoi'), ['invalid', true]); for (const v of ['1', 'true', 'loopback', '127.0.0.1, 10.0.0.0/8']) assert.deepEqual(await notice(v), ['', false], v);
  const l = await Lab.start({ env: { TRUST_PROXY: 'true' } }); for (let k = 0; k < 12; k++) await l.call('POST', '/api/auth/login', { ip: `10.9.9.${k}, 203.0.113.9`, body: { user: USER, password: 'faux' } }); assert.equal((await l.call('GET', '/api/auth/challenge', { ip: '1.2.3.4, 203.0.113.9' })).json.required, true, 'limite contournée en inventant une adresse'); l.close();
});

test('H-112 « se souvenir de moi » : durée réglable, 90 jours par défaut', async () => {
  for (const [v, days] of [[undefined, 90], ['7', 7], ['0', 90], ['abc', 90], ['9999', 365]]) { const l = await Lab.start({ env: v === undefined ? {} : { SESSION_DAYS: v } }); const r = await l.login(); assert.match(r.raw, new RegExp(`Max-Age=${days * 86400}(;|$)`), String(v)); if (days === 7) { l.clock(8 * 86400e3); assert.ok(!(await l.open(r.cookie)), 'session encore valable après 8 jours'); } l.close(); }
});

test('H-112 Telegram sans liste : fermé sur une installation neuve, inchangé sur une ancienne', async () => {
  const tg = async (l) => (await l.call('GET', '/api/settings', { cookie: (await l.login()).cookie })).json.security.telegram.open;
  const fresh = await Lab.start({ settings: false }); assert.equal(await tg(fresh), false); await fresh.restart(); assert.equal(await tg(fresh), false); fresh.close(); const old = await Lab.start(); assert.equal(await tg(old), true); await old.restart(); assert.equal(await tg(old), true, 'bot fermé au deuxième démarrage'); const { cookie } = await old.login(); assert.equal((await old.call('POST', '/api/settings/security', { cookie, body: { telegramOpen: false } })).status, 200); assert.equal(await tg(old), false); old.close();
});

// =====================================================================================================================
// Un seul serveur par dossier data/
// =====================================================================================================================
test('H-112 instance unique : le deuxième serveur s\'arrête en l\'expliquant, le premier continue ; reprise immédiate après un arrêt brutal', async () => {
  const l = await Lab.start(); const cookie = (await l.login()).cookie; const before = fs.readFileSync(l.file('sessions.json'), 'utf8'); const two = spawn(process.execPath, ['src/index.js'], { cwd: l.dir, env: { ...l.vars(), PORT: '0' } }); let out = ''; two.stdout.on('data', (d) => { out += d; }); const exit = await Promise.race([new Promise((r) => two.once('exit', r)), sleep(15000)]); two.kill('SIGKILL'); assert.equal(exit, 1, out.slice(-300)); assert.match(out, /MusicAmp/); assert.ok(await l.open(cookie), 'premier serveur gêné'); assert.equal(fs.readFileSync(l.file('sessions.json'), 'utf8'), before);
  for (let k = 0; k < 2; k++) { const t = Date.now(); await l.restart(); assert.ok(Date.now() - t < 8000); assert.ok(await l.open(cookie)); } // restart = SIGKILL : le socket abandonné est repris
  await l.stop(); fs.unlinkSync(l.file('.musicamp.sock')); fs.mkdirSync(l.file('.musicamp.sock')); await l.up(); assert.ok(await l.open(cookie), 'socket impossible : le serveur doit démarrer quand même'); l.close();
});

test('H-112 logs : plus personne ne lit la sortie du serveur → il continue, sans boucle d\'erreurs', async () => {
  const l = await Lab.start(); const { cookie } = await l.login(); l.child.stdout.destroy(); l.child.stderr.destroy(); await l.login(); await l.login(); await sleep(1500);
  const r = await l.call('GET', '/api/logs', { cookie }); assert.equal(r.status, 200); assert.ok(!/EPIPE/.test(r.text), 'erreur d\'écriture répétée dans les logs'); l.close();
});
/** Ce test a besoin de changer d'utilisateur, et que cet utilisateur puisse lire le code. Sinon il est passé, et la raison s'affiche. */
function ordinaryUser() {
  if (!process.getuid || process.getuid() !== 0) return 'suite déjà lancée sans droits d\'administrateur'; if (spawnSync('setpriv', ['--version']).error) return 'setpriv absent';
  const r = spawnSync('setpriv', ['--reuid=65534', '--regid=65534', '--clear-groups', process.execPath, '-e', `require(${JSON.stringify(path.join(MODULES, 'express'))});require('fs').readdirSync(${JSON.stringify(path.join(ROOT, 'public'))})`], { cwd: '/' });
  return r.status === 0 ? false : 'dossier du projet illisible pour un autre utilisateur';
}
test('H-112 sans droits d\'administrateur : le serveur fonctionne avec un utilisateur ordinaire', { skip: ordinaryUser() }, async () => {
  const l = await Lab.start(); await l.stop(); spawnSync('chown', ['-R', '65534:65534', l.dir]);
  l.child = spawn('setpriv', ['--reuid=65534', '--regid=65534', '--clear-groups', process.execPath, 'src/index.js'], { cwd: l.dir, env: l.vars(), stdio: ['ignore', 'pipe', 'pipe'] }); l.child.stdout.on('data', (x) => { l.out += x; }); for (let k = 0; k < 100; k++) { try { await fetch(`http://127.0.0.1:${l.port}/login`); break; } catch (e) { await sleep(100); } } const r = await l.login(); assert.equal(r.status, 200, l.out.slice(-600)); assert.equal((await l.enroll(r.cookie)).codes.length, 10); l.close();
});
