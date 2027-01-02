'use strict';
/**
 * Serveur MusicAmp jetable pour les tests de sécurité : vrai code, dossier temporaire, compte et jetons fictifs, aucun accès à l'extérieur.
 * Partagé par security.test.js et security-h112.test.js. Codes à six chiffres calculés ici, sans la bibliothèque du serveur (RFC 6238).
 *   MUSICAMP_ROOT          dossier du code à tester (par défaut : ce dépôt)
 *   MUSICAMP_NODE_MODULES  dépendances, si elles ne sont pas dans ce dossier
 */
const { after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs'); const os = require('os'); const path = require('path'); const net = require('net'); const crypto = require('crypto');
const { spawn } = require('child_process');

const ROOT = path.resolve(process.env.MUSICAMP_ROOT || path.join(__dirname, '..', '..', '..'));
const MODULES = path.resolve(process.env.MUSICAMP_NODE_MODULES || path.join(ROOT, 'node_modules'));
const USER = 'labo'; const PASS = 'mot-de-passe-fictif-1';
const CANARY = { SLSKD_API_KEY: 'canari-cle-slskd-0001', PLEX_TOKEN: 'canari-jeton-plex-0002', TELEGRAM_TOKEN: '123456789:canari-jeton-telegram-0003', LASTFM_API_KEY: 'canari-cle-lastfm-0004', SMTP_PASS: 'canari-smtp-0005', AUTH_SECRET: 'canari-secret-auth-0006' };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- Codes, calculés à part ----------
function base32(text) { let bits = ''; for (const c of text.replace(/[\s=]/g, '')) bits += 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'.indexOf(c).toString(2).padStart(5, '0'); return Buffer.from(bits.match(/.{8}/g).map((b) => parseInt(b, 2))); }
function code(secret, at = Date.now()) {
  const b = Buffer.alloc(8); b.writeBigUInt64BE(BigInt(Math.floor(at / 30000))); const h = crypto.createHmac('sha1', Buffer.isBuffer(secret) ? secret : base32(secret)).update(b).digest(); const o = h[19] & 15;
  return String((h.readUInt32BE(o) & 0x7fffffff) % 1e6).padStart(6, '0');
}
function wrong(secret, at) { const near = [-2, -1, 0, 1, 2].map((k) => code(secret, at + k * 30000)); return ['000000', '111111', '222222', '333333', '444444', '555555'].find((c) => !near.includes(c)); }

// ---------- Serveur jetable ----------
const labs = new Set(); after(() => { for (const l of labs) l.close(); });
const freePort = () => new Promise((r) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => r(port)); }); });
class Lab {
  /** files : { 'data/…': texte ou objet } écrits avant le premier démarrage. */
  static async start({ env = {}, files = {}, login = true, settings = true } = {}) {
    const l = new Lab(); l.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'musicamp-sec-')); l.env = { ...CANARY, ...(login ? { AUTH_USER: USER, AUTH_PASSWORD: PASS } : {}), ...env }; l.ip = 1; labs.add(l);
    for (const d of ['src', 'scripts', 'lang']) fs.cpSync(path.join(ROOT, d), path.join(l.dir, d), { recursive: true });
    fs.copyFileSync(path.join(ROOT, 'package.json'), path.join(l.dir, 'package.json'));
    for (const d of ['public', 'themes']) fs.symlinkSync(path.join(ROOT, d), path.join(l.dir, d)); fs.symlinkSync(MODULES, path.join(l.dir, 'node_modules'));
    for (const d of ['data', 'music', 'dl']) fs.mkdirSync(path.join(l.dir, d));
    const all = { ...(settings ? { 'data/settings.json': { language: 'fr', setup: { done: true } } } : {}), ...files }; // settings: false → aucun réglage
    for (const [f, v] of Object.entries(all)) { fs.mkdirSync(path.dirname(path.join(l.dir, f)), { recursive: true }); fs.writeFileSync(path.join(l.dir, f), typeof v === 'string' ? v : JSON.stringify(v), { mode: 0o644 }); }
    l.out = ''; await l.up(); return l;
  }
  vars() { return { PATH: process.env.PATH, HOME: os.tmpdir(), PORT: String(this.port), TRUST_PROXY: '1', SLSKD_URL: 'http://127.0.0.1:1', PLEX_URL: 'http://127.0.0.1:1', MUSIC_DIR: path.join(this.dir, 'music'), DOWNLOADS_DIR: path.join(this.dir, 'dl'), LAB_CLOCK: path.join(this.dir, 'clock'), LAB_FULL: path.join(this.dir, 'full'), ...this.env }; }
  async up() {
    this.port = await freePort(); this.child = spawn(process.execPath, ['-r', path.join(__dirname, 'lab.js'), 'src/index.js'], { cwd: this.dir, env: this.vars(), stdio: ['ignore', 'pipe', 'pipe'] });
    for (const s of [this.child.stdout, this.child.stderr]) s.on('data', (d) => { this.out += d; });
    for (let k = 0; k < 150; k++) { if (this.child.exitCode !== null) break; try { await fetch(`http://127.0.0.1:${this.port}/login`, { redirect: 'manual' }); return; } catch (e) { await sleep(100); } }
    throw new Error(`serveur muet :\n${this.out.slice(-1500)}`);
  }
  stop() { return new Promise((r) => { if (this.child.exitCode !== null || this.child.signalCode) return r(); this.child.once('exit', r); this.child.kill('SIGKILL'); }); }
  async restart(env) { await this.stop(); if (env) this.env = { ...this.env, ...env }; await this.up(); }
  close() { try { this.child.kill('SIGKILL'); } catch (e) { /* arrêté */ } fs.rmSync(this.dir, { recursive: true, force: true }); labs.delete(this); }
  clock(ms) { this.shift = ms; fs.writeFileSync(path.join(this.dir, 'clock'), String(ms)); }
  now() { return Date.now() + (this.shift || 0); }
  file(f) { return path.join(this.dir, 'data', f); }
  mode(f) { return (fs.statSync(this.file(f)).mode & 0o777).toString(8); }
  /** ip : adresse vue par le serveur (X-Forwarded-For, comme derrière un proxy) ; une nouvelle par défaut, pour tester le compte et non l'adresse. */
  async call(method, url, { body, cookie, ip, headers = {} } = {}) {
    const r = await fetch(`http://127.0.0.1:${this.port}${url}`, { method, redirect: 'manual', headers: { 'X-Forwarded-For': ip || `198.18.0.${this.ip++ % 250 + 1}`, ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...(cookie ? { Cookie: cookie } : {}), ...headers }, body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body) });
    const text = await r.text(); let json = null; try { json = JSON.parse(text); } catch (e) { /* texte */ }
    const set = r.headers.getSetCookie().find((c) => /^ma_sid=[^;]/.test(c)); return { status: r.status, json, text, cache: r.headers.get('cache-control') || '', cookie: set ? set.split(';')[0] : '', raw: set || '', headers: r.headers };
  }
  login(otp, more = {}) { const { ip, ...rest } = more; return this.call('POST', '/api/auth/login', { ip, body: { user: USER, password: PASS, remember: true, ...(otp === undefined ? {} : { otp }), ...rest } }); }
  async open(cookie) { return (await this.call('GET', '/api/auth/sessions', { cookie })).status === 200; }
  /** Attend une nouvelle période : un code ne sert qu'une fois. */
  next() { this.clock((this.shift || 0) + 30000); return this.now(); }
  async enroll(cookie, extra = {}) {
    const s = await this.call('POST', '/api/auth/two-factor/start', { cookie, body: { password: PASS, ...extra } }); assert.equal(s.status, 200, s.text);
    const c = await this.call('POST', '/api/auth/two-factor/confirm', { cookie, body: { code: code(s.json.secret, this.now()) } }); assert.equal(c.status, 200, c.text);
    return { secret: s.json.secret, codes: c.json.codes, cookie: c.cookie, start: s.json };
  }
}
const noStore = (r, what) => assert.match(r.cache, /no-store/, `${what} (HTTP ${r.status}) sans no-store : « ${r.cache} »`);

module.exports = { ROOT, MODULES, USER, PASS, CANARY, sleep, base32, code, wrong, freePort, Lab, noStore };
