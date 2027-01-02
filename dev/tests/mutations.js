'use strict';
/**
 * Les tests de sécurité servent-ils à quelque chose ? Retire une protection à la fois, dans une copie jetable du code, et lance le test qui la couvre :
 * il doit ÉCHOUER. S'il passe encore, la protection pourrait disparaître sans que personne ne le voie.
 *   npm run test:mutations            toutes (quelques minutes)
 *   npm run test:mutations -- cache   seulement celles dont le nom contient « cache »
 * Le texte à retirer doit exister une seule fois : si le code a changé, le contrôle le dit et demande de mettre cette liste à jour.
 */
const fs = require('fs'); const os = require('os'); const path = require('path'); const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..', '..');
const MODULES = path.resolve(process.env.MUSICAMP_NODE_MODULES || path.join(ROOT, 'node_modules'));
const OLD = 'security.test.js'; const STORE = 'two-factor-storage.test.js'; const H112 = 'security-h112.test.js'; const KEYS = 'passkeys.test.js';

// nom, fichier, texte retiré, remplacement, suite, test qui doit échouer
const LIST = [
  ['cache : pages de connexion et réglages', 'src/security.js', "if (PRIVATE_PATH.test(req.path)) res.setHeader('Cache-Control', 'no-store'); else if", 'if', OLD, 'H-101 cache'],
  ['cache : erreurs de l\'API', 'src/security.js', "if (status >= 400 && res.getHeader('Cache-Control') === API_CACHE)", 'if (false)', H112, 'erreurs de l'],
  ['code à usage unique', 'src/twoFactor.js', 'step !== null && step > s.lastStep', 'step !== null', OLD, 'H-107 connexion'],
  ['code à usage unique, horloge reculée', 'src/twoFactor.js', 'step !== null && step > s.lastStep', 'step !== null && (step > s.lastStep || clockAhead(s))', STORE, 'horloge'],
  ['code de secours à usage unique', 'src/twoFactor.js', 'k >= 0 && !s.codes[k].usedAt', 'k >= 0', OLD, 'codes de secours'],
  ['mot de passe seul : pas de session', 'src/security.js', "return res.status(401).json({ codeNeeded: true, pow: count >= POW_AFTER }); }", 'issueSession(req, res, { remember: true }); return res.json({ ok: true }); }', OLD, 'deux écrans|H-107 connexion'],
  ['second facteur actif : inconnu pas informé', 'src/security.js', "error: ok ? codeError(code.why) : genericError()", "error: ok ? codeError(code.why) : genericError() + (second === 'on' ? ' code' : '')", OLD, 'deux écrans'],
  ['pause après des codes faux', 'src/twoFactor.js', 's.until > now && s.until - now <= PAUSE_MAX_MS', 'false', OLD, 'essais répétés'],
  ['écriture incomplète refusée', 'src/twoFactor.js', "if (fs.writeSync(fd, text) !== Buffer.byteLength(text)) throw new Error('écriture incomplète');", 'fs.writeSync(fd, text);', STORE, ''],
  ['repère du second facteur remis', 'src/twoFactor.js', 'try { settings().setTwoFactorExpected(true); say(', 'try { say(', STORE, ''],
  ['second facteur disparu', 'src/twoFactor.js', 'return expected ? broken(new Error(`${path.basename(FILE)} absent`)) : { status: \'off\' };', "return { status: 'off' };", OLD, 'panne du stockage|restauration'],
  ['réglages perdus', 'src/settingsStore.js', "if (blank && install.get() === 'on') data.authLost = true;", '', H112, 'settings.json absent|objet vide'],
  ['identifiants retirés', 'src/settingsStore.js', "(install.get() === 'on' && !config.AUTH_OPTIONAL)", 'false', H112, 'perte en cours de vie'],
  ['installation neuve : compte demandé', 'src/settingsStore.js', "config.AUTH_OPTIONAL ? 'open' : 'new'", "'open'", H112, 'installation neuve'],
  ['AUTH_REQUIRED dans l\'assistant', 'src/setupWizard.js', 'if (admin.skip === true && config.AUTH_REQUIRED)', 'if (false)', H112, 'sans mot de passe si on le choisit'],
  ['assistant : réponses jamais gardées', 'src/setupWizard.js', "  res.setHeader('Cache-Control', 'no-store'); // un refus", '  // un refus', H112, 'installation neuve|assistant|cache'],
  ['assistant : dossiers vérifiés avant de finir', 'src/setupWizard.js', 'const dirs = await testDirs(', 'const dirs = testDirs(', H112, 'assistant complet'],
  ['écoute coupée à la déconnexion', 'src/index.js', 'app.use(security.watchStream);', '', H112, 'écoute'],
  ['un seul serveur par dossier', 'src/instanceLock.js', "if (await answers()) return 'taken';", '', H112, 'instance unique'],
  ['proxy : adresse inventée', 'src/security.js', 'if (/^(true|oui|yes|\\*)$/i.test(v)) return 1;', 'if (/^(true|oui|yes|\\*)$/i.test(v)) return true;', H112, 'proxy'],
  ['passkey : défi à usage unique', 'src/passkeys.js', 'const x = waiting[kind].get(challenge); waiting[kind].delete(challenge);', 'const x = waiting[kind].get(challenge);', KEYS, 'rejeu'],
  ['passkey : personne vérifiée', 'src/passkeys.js', 'requireUserVerification: true, credential:', 'requireUserVerification: false, credential:', KEYS, 'rejeu'],
  ['passkey : domaine de création', 'src/passkeys.js', 'k.id === response.id && k.rpId === c.rpId', 'k.id === response.id', KEYS, 'rejeu'],
  ['passkey : mot de passe et code pour ajouter', 'src/security.js', 'if (!proven(req, res, body)) return undefined; // en dernier', '// en dernier', KEYS, 'ajout|double authentification'],
  ['passkey retirée : ses sessions fermées', 'src/security.js', 'sessions.revokePasskey(passkeys.ref(k.id), mine && mine.id)', '0', KEYS, 'double authentification'],
  ['passkey : rien sans compteur enregistré', 'src/passkeys.js', "catch (e) { return { ok: false, why: 'storage', detail: e.message }; }", 'catch (e) { /* ignoré */ }', KEYS, 'disque plein'],
  ['passkeys effacées avec la connexion', 'src/settingsRoutes.js', "if (turnedOff) require('./passkeys').clear();", '', KEYS, 'connexion retirée'],
  ['logs : sortie fermée', 'src/logger.js', "for (const out of [process.stdout, process.stderr]) out.on('error',", "for (const out of []) out.on('error',", H112, 'logs : plus personne'],
  ['Telegram fermé par défaut', 'src/settingsStore.js', "if (first && (!blank || LEGACY_HISTORY) &&", 'if (first &&', H112, 'Telegram'],
];

const only = process.argv[2] || ''; let bad = 0; let done = 0;
for (const [name, file, from, to, suite, pattern] of LIST) {
  if (!name.includes(only)) continue; done++;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'musicamp-mut-'));
  try {
    for (const d of ['src', 'scripts', 'lang']) fs.cpSync(path.join(ROOT, d), path.join(dir, d), { recursive: true });
    for (const d of ['public', 'themes']) fs.symlinkSync(path.join(ROOT, d), path.join(dir, d)); fs.copyFileSync(path.join(ROOT, 'package.json'), path.join(dir, 'package.json')); fs.symlinkSync(MODULES, path.join(dir, 'node_modules'));
    const f = path.join(dir, file); const text = fs.readFileSync(f, 'utf8'); const found = text.split(from).length - 1;
    if (found !== 1) { console.log(`❌ ${name} : texte trouvé ${found} fois dans ${file}, liste à mettre à jour`); bad++; continue; }
    fs.writeFileSync(f, text.replace(from, () => to));
    const env = { ...process.env, MUSICAMP_ROOT: dir, MUSICAMP_NODE_MODULES: MODULES }; delete env.NODE_TEST_CONTEXT;
    const r = spawnSync(process.execPath, ['--test', '--test-force-exit', '--test-timeout=90000', '--test-reporter=tap', ...(pattern ? [`--test-name-pattern=${pattern}`] : []), path.join(__dirname, suite)], { env, encoding: 'utf8', timeout: 5 * 60 * 1000 });
    const ran = (r.stdout.match(/^(?:not )?ok \d+ - (?!.*# SKIP).*$/gm) || []); const failed = ran.filter((l) => l.startsWith('not ok'));
    if (!ran.length || ran.some((l) => l.trim().endsWith('.test.js'))) { // une seule ligne au nom du fichier : il ne s'est pas chargé, l'échec ne prouve rien
       console.log(`❌ ${name} : aucun test lancé`); bad++; } else if (!failed.length) { console.log(`❌ ${name} : protection retirée, et aucun test ne le voit`); bad++; } else console.log(`✅ ${name} : vu par « ${failed[0].replace(/^not ok \d+ - /, '')} »`);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}
console.log(`${done - bad}/${done} protections couvertes`); process.exit(bad || !done ? 1 : 0);
