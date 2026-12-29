'use strict';
/**
 * Lancé avant le démarrage (npm start → prestart) : installe les dépendances de package.json qui manquent dans
 * node_modules. Utile quand le dossier de l'application est monté depuis le serveur (docker-compose :
 * …/musicamp:/app) : le node_modules utilisé est alors celui de ce dossier, pas celui de l'image, et une mise à jour
 * qui ajoute une dépendance la laisserait absente (« Cannot find module … »).
 * Met aussi à jour celles dont la version n'est pas celle du package-lock.json.
 * Rien ne se passe si tout est déjà là. En cas d'échec (pas de réseau…), le démarrage continue.
 */
const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');

const root = path.join(__dirname, '..');
let pkg;
try { pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')); } catch (e) { process.exit(0); }
const installed = (dir) => { try { return JSON.parse(fs.readFileSync(path.join(root, dir, 'package.json'), 'utf8')).version; } catch (e) { return null; } };
const missing = Object.keys(pkg.dependencies || {}).filter((name) => !installed(`node_modules/${name}`));
// Version installée différente de celle du package-lock.json : correctif de sécurité pas encore pris (npm install suit ce fichier)
let locked = {}; try { locked = JSON.parse(fs.readFileSync(path.join(root, 'package-lock.json'), 'utf8')).packages || {}; } catch (e) { /* sans lock : seulement les manquantes */ }
const outdated = Object.entries(locked).filter(([dir, p]) => dir && p.version && !p.dev && !p.link && installed(dir) && installed(dir) !== p.version).map(([dir]) => dir.replace(/^node_modules\//, ''));
if (!missing.length && !outdated.length) process.exit(0);

if (missing.length) console.log(`📦 Dépendances manquantes : ${missing.join(', ')}. Installation…`);
if (outdated.length) console.log(`📦 Dépendances à mettre à jour : ${outdated.join(', ')}. Installation…`);
try {
  execSync('npm install --omit=dev --no-audit --no-fund', { cwd: root, stdio: 'inherit', timeout: 10 * 60 * 1000 });
  console.log('📦 Dépendances installées.');
} catch (e) {
  console.log(`⚠️ Installation impossible (${e.message}). Lance-la à la main : npm install --omit=dev`);
}
