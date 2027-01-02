'use strict';
/**
 * Première installation, ou réglages perdus ? data/install.json garde, à part de settings.json, une seule information : ce site avait-il une connexion ?
 *   new   pas encore de choix : l'assistant demande un compte (code affiché dans les logs)
 *   on    connexion active (identifiant et mot de passe, dans Réglages ou le docker-compose)
 *   open  choix d'un site sans mot de passe, ou installation d'avant ce fichier qui n'en avait pas
 * Sans ce témoin, un settings.json disparu (volume mal monté, restauration partielle, fichier effacé) ressemblait à un site sans mot de passe, et
 * s'ouvrait à tous. Avec « on » et plus aucun identifiant : verrouillé (settingsStore.getAuth). Rien de secret ici. Un témoin illisible compte comme « on ».
 *
 * Tout data/ perdu : plus aucun témoin, donc « première installation » ; l'assistant s'affiche, et il faut le code des logs pour continuer.
 */
const fs = require('fs');
const path = require('path');

const DIR = path.dirname(process.env.SETTINGS_FILE || path.join(__dirname, '..', 'data', 'settings.json'));
const FILE = process.env.INSTALL_STATE_FILE || path.join(DIR, 'install.json');
const STATES = ['new', 'on', 'open'];

let state = (() => {
  try { const s = JSON.parse(fs.readFileSync(FILE, 'utf8')); return s && STATES.includes(s.login) ? s.login : 'on'; } catch (e) { return e.code === 'ENOENT' ? null : 'on'; }
})();

/** Enregistre l'état s'il change. Dossier en lecture seule : gardé en mémoire, redécidé au prochain démarrage. */
function set(login) {
  if (state === login) return; state = login; const tmp = `${FILE}.${process.pid}.tmp`;
  try { fs.mkdirSync(path.dirname(FILE), { recursive: true }); fs.writeFileSync(tmp, JSON.stringify({ v: 1, login, at: new Date().toISOString() }), { mode: 0o600 }); fs.renameSync(tmp, FILE); } catch (e) { try { fs.unlinkSync(tmp); } catch (x) { /* pas créé */ } }
}

const json = (file) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { return e.code === 'ENOENT' ? null : undefined; } }; // undefined : présent mais illisible
/** Installation d'avant ce fichier : une connexion servait-elle ? (sessions encore valables, second facteur actif ou illisible) */
function hadLogin() {
  const sessions = json(process.env.SESSIONS_FILE || path.join(DIR, 'sessions.json')); const second = json(process.env.TWO_FACTOR_FILE || path.join(DIR, 'two-factor.json'));
  return (Array.isArray(sessions) && sessions.some((s) => s && Number(s.expiresAt) > Date.now())) || second === undefined || Boolean(second && second.enabled !== false);
}

module.exports = { get: () => state, set, hadLogin, FILE };
