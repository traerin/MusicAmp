'use strict';
/**
 * Téléphone et codes de secours perdus : retire le second facteur et toutes les passkeys. À lancer sur le serveur, c'est l'accès au serveur qui prouve l'identité :
 *   docker exec musicamp node scripts/two-factor-reset.js --yes
 * Le mot de passe reste demandé, toutes les sessions sont fermées, aucun redémarrage. Ensuite : se connecter, puis réactiver dans Réglages › Sécurité.
 */
if (!process.argv.includes('--yes')) {
  console.log('This turns off two-factor sign-in, removes every passkey and signs out every device. The password is still required.\nRun again with --yes to confirm.');
  process.exit(1);
}
try {
  const removed = require('../src/passkeys').clear(); // d'abord : si la suite échoue, le second facteur reste exigé
  const file = require('../src/twoFactor').reset();
  console.log(`Two-factor sign-in is off (${file}). Passkeys removed: ${removed}. Sign in with your password, then turn it on again in Settings > Security.`);
} catch (e) { console.error(`Could not reset: ${e.message}`); process.exit(1); }
