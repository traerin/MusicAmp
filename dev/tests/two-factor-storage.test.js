'use strict';
/**
 * Second facteur au plus près du disque et de l'horloge : écritures partielles, arrêts brutaux entre deux écritures, horloge qui recule, clé à moitié écrite.
 * Issu du banc indépendant de Codex (H-111), complété. Chaque cas tourne dans son propre processus et son propre dossier : npm run test:security
 */
const fs = require('fs'); const os = require('os'); const path = require('path'); const assert = require('node:assert/strict'); const { spawnSync } = require('child_process');
const { ROOT, MODULES } = require('./helpers/server');
const START = 1810000020000; // date fixe : résultats reproductibles

// ---------- Dans le processus enfant ----------
const CASES = {
  'un code ne resservira pas si l\'horloge recule'({ tf, on, tick, go }) {
    on(); go(90e3); assert.ok(tf.consume(tick()).ok); const old = tick(); go(300e3); assert.ok(tf.consume(tick()).ok); go(-300e3); assert.equal(tick(), old);
    assert.equal(tf.consume(old).ok, false, 'période déjà utilisée acceptée'); go(330e3); assert.ok(tf.consume(tick()).ok, 'période nouvelle refusée');
  },
  'horloge partie dans le futur puis remise à l\'heure : code de secours, puis nouveau téléphone'({ tf, on, tick, go, state }) {
    const codes = on(); go(3 * 365 * 86400e3); assert.ok(tf.consume(tick()).ok); const seen = state().lastStep; go(-3 * 365 * 86400e3 + 120e3);
    assert.equal(tf.consume(tick()).why, 'clock'); assert.equal(tf.describe().clockAhead, true); assert.ok(tf.consume(codes[0]).ok, 'propriétaire enfermé'); assert.ok(state().lastStep >= seen, 'le compteur a reculé'); assert.equal(tf.consume(tick()).ok, false);
    on(); go(60e3); assert.ok(tf.consume(tick()).ok, 'nouveau téléphone refusé'); assert.equal(tf.describe().clockAhead, false);
  },
  'pause : ni oubliée ni éternelle quand l\'horloge change'({ tf, on, tick, go }) {
    const codes = on(); go(90e3); const near = [-1, 0, 1].map((k) => tick(k * 30e3)); const bad = ['000000', '111111', '222222', '333333'].find((c) => !near.includes(c)); for (let k = 0; k < 5; k++) assert.equal(tf.consume(bad).ok, false);
    assert.equal(tf.consume(tick()).why, 'pause'); go(-60e3); assert.equal(tf.consume(tick()).ok, false); assert.ok(tf.consume(codes[1]).ok); go(60e3 + 301e3); assert.ok(tf.consume(tick()).ok);
  },
  'pause : doublée à chaque fois, jamais plus d\'une heure'({ tf, on, tick, go }) {
    on(); go(90e3); for (const minutes of [5, 10, 20, 40, 60, 60, 60]) {
      const near = [-1, 0, 1].map((k) => tick(k * 30e3)); const bad = ['000000', '111111', '222222', '333333'].find((c) => !near.includes(c)); for (let k = 0; k < 5; k++) assert.equal(tf.consume(bad).why, 'wrong', `pause encore active avant ${minutes} min`);
      go(minutes * 60e3 - 1000); assert.equal(tf.consume(tick()).why, 'pause', `pause de moins de ${minutes} min`); go(2000);
    }
    assert.ok(tf.consume(tick()).ok, 'propriétaire bloqué plus d\'une heure');
  },
  'écriture partielle de l\'état : refus, et l\'état d\'avant reste lisible'({ tf, on, tick, go, state }) {
    on(); go(90e3); const before = JSON.stringify(state()); const write = fs.writeSync;
    for (const size of [0, 1, 20, 200]) { fs.writeSync = (fd, s, ...a) => (typeof s === 'string' && s.includes('lastStep') ? write(fd, s.slice(0, size)) : write(fd, s, ...a)); assert.equal(tf.consume(tick()).ok, false, `${size} octets`); }
    fs.writeSync = write; assert.equal(JSON.stringify(state()), before); assert.equal(tf.status(), 'on'); assert.ok(tf.consume(tick()).ok, 'code perdu'); assert.deepEqual(left(), []);
  },
  'disque plein à chaque étape : rien n\'est à moitié fait'({ tf, on, tick, go, settings }) {
    const full = (name, when) => { const old = fs[name]; fs[name] = (...a) => { if (when(...a)) throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' }); return old(...a); }; return () => { fs[name] = old; }; };
    let undo = full('renameSync', (a, b) => b === tf.KEY_FILE); assert.throws(() => on()); undo(); assert.equal(tf.status(), 'off'); assert.deepEqual(left(), []);
    undo = full('renameSync', (a, b) => b === tf.FILE); assert.throws(() => on()); undo(); assert.equal(tf.status(), 'off');
    undo = full('renameSync', (a, b) => /settings\.json$/.test(b)); assert.throws(() => on()); undo(); assert.equal(tf.status(), 'off', 'activé à moitié'); assert.equal(settings.twoFactorExpected(), false);
    on(); undo = full('renameSync', (a, b) => b === tf.FILE); assert.throws(() => tf.disable()); undo(); assert.equal(tf.status(), 'on', 'désactivé en silence'); go(90e3); assert.ok(tf.consume(tick()).ok); assert.equal(settings.twoFactorExpected(), true);
  },
  'clé à moitié écrite : jamais gardée, et un reste d\'avant est mis de côté'({ tf, on, tick, go }) {
    const write = fs.writeSync; fs.writeSync = (fd, s, ...a) => (typeof s === 'string' && /^[0-9a-f]{64}\n$/.test(s) ? write(fd, s.slice(0, 10)) : write(fd, s, ...a)); assert.throws(() => on()); fs.writeSync = write; assert.ok(!fs.existsSync(tf.KEY_FILE)); assert.equal(tf.status(), 'off');
    fs.writeFileSync(tf.KEY_FILE, 'abc'); on(); go(90e3); assert.ok(tf.consume(tick()).ok); assert.equal(fs.readdirSync(dir).filter((f) => f.startsWith('two-factor.key.incomplete-')).length, 1); assert.equal((fs.statSync(tf.KEY_FILE).mode & 0o777).toString(8), '600');
  },
  'repère perdu : remis dès la lecture, sans rien désactiver'({ tf, on, tick, go, settings }) {
    on(); settings.setTwoFactorExpected(false); assert.equal(tf.status(), 'on'); assert.equal(settings.twoFactorExpected(), true);
    settings.setTwoFactorExpected(false); const old = fs.renameSync; fs.renameSync = (a, b) => { if (/settings\.json$/.test(b)) throw new Error('EROFS'); return old(a, b); }; assert.equal(tf.status(), 'on', 'refus alors que le second facteur est sain'); fs.renameSync = old; assert.equal(tf.status(), 'on'); assert.equal(settings.twoFactorExpected(), true); go(90e3); assert.ok(tf.consume(tick()).ok);
  },
  'repère sans fichier, fichier désactivé d\'une vieille sauvegarde : refus'({ tf, on, state }) {
    on(); const s = state(); fs.unlinkSync(tf.FILE); assert.equal(tf.status(), 'broken'); fs.writeFileSync(tf.FILE, JSON.stringify({ v: 1, enabled: false, epoch: 'vieux' })); assert.equal(tf.status(), 'broken'); assert.equal(tf.consume('').ok, false); fs.writeFileSync(tf.FILE, JSON.stringify(s)); assert.equal(tf.status(), 'on');
  }
};
// Arrêt brutal (SIGKILL) juste avant ou juste après chaque mise en place de fichier
const KILLS = [['activation', 'FILE', 'avant', 'off', false], ['activation', 'FILE', 'après', 'on', true], ['activation', 'settings', 'avant', 'on', true], ['activation', 'settings', 'après', 'on', true],
  ['arrêt', 'settings', 'avant', 'on', true], ['arrêt', 'settings', 'après', 'on', true], ['arrêt', 'FILE', 'avant', 'on', true], ['arrêt', 'FILE', 'après', 'off', false], ['code', 'FILE', 'avant', 'on', true], ['code', 'FILE', 'après', 'on', true]];

const dir = process.env.SETTINGS_FILE ? path.dirname(process.env.SETTINGS_FILE) : '';
const left = () => fs.readdirSync(dir).filter((f) => f.endsWith('.tmp'));
function child(name) {
  let now = Number(process.env.T_NOW || START); Date.now = () => now; const load = (m) => require(path.join(process.cwd(), m)); const tf = load('src/twoFactor'); const settings = load('src/settingsStore'); const otp = load('node_modules/otpauth'); let secret = process.env.T_SECRET || '';
  const tick = (d = 0) => new otp.TOTP({ secret: otp.Secret.fromBase32(secret) }).generate({ timestamp: now + d });
  const on = () => { const s = tf.begin('moi', 'labo'); secret = s.secret.replace(/ /g, ''); assert.equal(tf.confirm('un-autre', tick()).ok, false); const r = tf.confirm('moi', tick()); assert.ok(r.ok); return r.codes; };
  const ctx = { tf, settings, on, tick, go: (ms) => { now += ms; }, state: () => JSON.parse(fs.readFileSync(tf.FILE, 'utf8')) };
  if (!name.startsWith('kill:')) { CASES[name](ctx); return; }
  const [, action, target, when] = name.split(':'); const file = target === 'FILE' ? tf.FILE : process.env.SETTINGS_FILE;
  if (action === 'lire') { const st = tf.status(); fs.writeSync(1, JSON.stringify({ status: st, marker: settings.twoFactorExpected(), consumed: st === 'on' && process.env.T_CODE ? tf.consume(process.env.T_CODE).ok : null })); return; }
  if (action !== 'activation') { on(); now += 90e3; }
  const rename = fs.renameSync; fs.renameSync = (a, b) => { if (b !== file) return rename(a, b); if (when === 'après') { rename(a, b); } fs.writeSync(1, JSON.stringify({ secret, code: tick(), now })); process.kill(process.pid, 'SIGKILL'); return undefined; };
  if (action === 'activation') on(); else if (action === 'arrêt') tf.disable(); else tf.consume(tick());
}

if (process.argv[2] === 'enfant') child(process.argv[3]);
else {
  const { test } = require('node:test'); const json = (out) => JSON.parse(out.match(/\{"[^{}]*\}/g).pop()); // parmi d'éventuelles lignes de log
  const run = (name, d, env = {}) => spawnSync(process.execPath, [__filename, 'enfant', name], { cwd: d, encoding: 'utf8', timeout: 20000, env: { PATH: process.env.PATH, HOME: os.tmpdir(), SETTINGS_FILE: path.join(d, 'data', 'settings.json'), SESSIONS_FILE: path.join(d, 'data', 'sessions.json'), SLSKD_URL: 'http://127.0.0.1:1', SLSKD_API_KEY: 'fictive', AUTH_USER: 'labo', AUTH_PASSWORD: 'mot-de-passe-fictif-1', MUSICAMP_ROOT: ROOT, MUSICAMP_NODE_MODULES: MODULES, ...env } });
  const lab = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'musicamp-2fa-')); for (const x of ['src', 'lang', 'package.json']) fs.cpSync(path.join(ROOT, x), path.join(d, x), { recursive: true }); for (const x of ['public', 'themes']) fs.symlinkSync(path.join(ROOT, x), path.join(d, x)); fs.symlinkSync(MODULES, path.join(d, 'node_modules')); fs.mkdirSync(path.join(d, 'data')); fs.writeFileSync(path.join(d, 'data', 'settings.json'), JSON.stringify({ language: 'fr', setup: { done: true } })); return d; };
  for (const name of Object.keys(CASES)) test(`H-111 second facteur : ${name}`, () => { const d = lab(); try { const r = run(name, d); assert.equal(r.status, 0, (r.stderr || '').slice(0, 1500)); } finally { fs.rmSync(d, { recursive: true, force: true }); } });
  for (const [action, target, when, status, marker] of KILLS) {
    test(`H-111 arrêt brutal : ${action}, ${when} l'écriture de ${target === 'FILE' ? 'two-factor.json' : 'settings.json'} → ${status}`, () => {
      const d = lab(); try {
        const k = run(`kill:${action}:${target}:${when}`, d); assert.equal(k.signal, 'SIGKILL', (k.stderr || '').slice(0, 800)); const { secret, code, now } = json(k.stdout);
        const r = run('kill:lire', d, { T_SECRET: secret, T_NOW: String(now), T_CODE: action === 'code' ? code : '' }); const got = json(r.stdout); assert.equal(got.status, status); assert.equal(got.marker, marker);
        if (action === 'code') assert.equal(got.consumed, when === 'avant', when === 'avant' ? 'code perdu alors que rien n\'était enregistré' : 'code accepté deux fois');
        assert.equal(json(run('kill:lire', d).stdout).status, status, 'change à la lecture suivante');
      } finally { fs.rmSync(d, { recursive: true, force: true }); }
    });
  }
}
