'use strict';
/**
 * Fichiers de data/ qui contiennent (ou peuvent contenir) un secret : mot de passe chiffré, jetons, clés, adresses privées de podcasts, réglages de plugins.
 * Écrits en 0600 par leur module ; ici, au démarrage, ceux d'une ancienne version sont refermés aussi. Rien n'est lu, déplacé ni effacé, et les
 * autres fichiers (musique, beets, slskd…) ne sont pas touchés. Sans effet sur un disque réseau sans droits Unix.
 */
const fs = require('fs');
const path = require('path');
const DATA = path.join(__dirname, '..', 'data');
const SET = path.dirname(process.env.SETTINGS_FILE || path.join(DATA, 'settings.json'));
const NAMES = /^(?:settings\.json(?:\..+)?|sessions\.json|two-factor\.(?:json|key)|passkeys\.json(?:\..+)?|beatport-token\.json|podcasts\.json|telegram_sessions\.json)$/;

function harden() {
  const files = [process.env.SESSIONS_FILE, process.env.BEATPORT_TOKEN_FILE, process.env.PODCASTS_FILE, process.env.TWO_FACTOR_FILE, process.env.PASSKEYS_FILE].filter(Boolean);
  for (const dir of new Set([DATA, SET, __dirname])) { try { for (const f of fs.readdirSync(dir)) if (NAMES.test(f)) files.push(path.join(dir, f)); } catch (e) { /* absent */ } }
  for (const dir of new Set([process.env.PLUGINS_DATA_DIR || path.join(DATA, 'plugins')])) { try { for (const f of fs.readdirSync(dir)) if (f.endsWith('.json')) files.push(path.join(dir, f)); } catch (e) { /* aucun plugin */ } }
  let n = 0;
  for (const f of files) { try { const st = fs.lstatSync(f); if (st.isFile() && (st.mode & 0o077)) { fs.chmodSync(f, 0o600); n++; } } catch (e) { /* droits insuffisants : inchangé */ } }
  return n;
}
module.exports = { harden };
