'use strict';
/**
 * Préchargé (node -r) dans le serveur des tests de sécurité, jamais dans l'application :
 *   LAB_CLOCK  fichier contenant un décalage en millisecondes : avance l'horloge du serveur sans attendre
 *   LAB_FULL   si ce fichier existe, toute écriture de two-factor.json ou passkeys.json échoue (disque plein)
 */
const fs = require('fs');
const now = Date.now; const clock = process.env.LAB_CLOCK; const full = process.env.LAB_FULL;
Date.now = () => { let d = 0; try { d = Number(fs.readFileSync(clock, 'utf8')) || 0; } catch (e) { /* pas de décalage */ } return now() + d; };
const open = fs.openSync;
fs.openSync = (p, ...a) => { if (full && /(?:two-factor|passkeys)\.json\..*\.tmp$/.test(String(p)) && fs.existsSync(full)) throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' }); return open(p, ...a); };
