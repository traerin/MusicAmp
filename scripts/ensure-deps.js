'use strict';
/**
 * Lancé avant le démarrage (npm start → prestart) : installe les dépendances de package.json qui manquent dans
 * node_modules. Utile quand le dossier de l'application est monté depuis le serveur (docker-compose :
 * …/musicamp:/app) : le node_modules utilisé est alors celui de ce dossier, pas celui de l'image, et une mise à jour
 * qui ajoute une dépendance la laisserait absente (« Cannot find module … »).
 * Rien ne se passe si tout est déjà là. En cas d'échec (pas de réseau…), le démarrage continue.
 */
const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');

const root = path.join(__dirname, '..');
let pkg;
try { pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')); } catch (e) { process.exit(0); }
const missing = Object.keys(pkg.dependencies || {}).filter((name) => !fs.existsSync(path.join(root, 'node_modules', name, 'package.json')));
if (!missing.length) process.exit(0);

console.log(`📦 Dépendances manquantes : ${missing.join(', ')}. Installation…`);
try {
  execSync('npm install --omit=dev --no-audit --no-fund', { cwd: root, stdio: 'inherit', timeout: 10 * 60 * 1000 });
  console.log('📦 Dépendances installées.');
} catch (e) {
  console.log(`⚠️ Installation impossible (${e.message}). Lance-la à la main : npm install --omit=dev`);
}
