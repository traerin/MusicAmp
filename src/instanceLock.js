'use strict';
/**
 * Un seul MusicAmp par dossier data/. Deux serveurs sur les mêmes fichiers s'écrasent l'un l'autre (réglages, sessions, files d'attente), et un code
 * du second facteur pourrait servir deux fois. Le premier ouvre un socket local dans data/ ; le suivant s'y connecte, comprend, explique et s'arrête.
 *   - arrêt brutal, conteneur recréé : plus personne ne répond, le socket est repris aussitôt ; aucune attente, aucun fichier de verrou à effacer ;
 *   - aucune écriture périodique (un disque en veille le reste) ;
 *   - marche entre conteneurs du même serveur. Pas entre deux machines sur un disque réseau, ni là où les sockets locaux sont impossibles (certains
 *     partages, Docker Desktop) : dans ce cas le serveur démarre comme avant.
 */
const fs = require('fs');
const net = require('net');
const path = require('path');

const FILE = process.env.INSTANCE_SOCKET || path.join(path.dirname(process.env.SETTINGS_FILE || path.join(__dirname, '..', 'data', 'settings.json')), '.musicamp.sock');

/** true : quelqu'un répond. false : personne. */
const answers = () => new Promise((resolve) => {
  const c = net.connect(FILE); const end = (v) => { c.destroy(); resolve(v); };
  c.once('connect', () => end(true)); c.once('error', (e) => end(e.code === 'EAGAIN')); c.setTimeout(2000, () => end(true));
});
const listen = () => new Promise((resolve, reject) => { const s = net.createServer((c) => c.destroy()); s.once('error', reject); s.listen(FILE, () => { s.unref(); resolve(s); }); });

/** @returns {Promise<'ok'|'taken'|'unsupported'>} */
async function acquire() {
  if (Buffer.byteLength(FILE) > 100) return 'unsupported'; // limite du système pour un socket local
  for (let k = 0; k < 2; k++) {
    try { fs.mkdirSync(path.dirname(FILE), { recursive: true }); const s = await listen(); s.on('error', () => {}); return 'ok'; } catch (e) {
      if (e.code !== 'EADDRINUSE') return 'unsupported';
      if (await answers()) return 'taken';
      try { fs.unlinkSync(FILE); } catch (x) { if (x.code !== 'ENOENT') return 'unsupported'; }
    }
  }
  return 'taken';
}
module.exports = { acquire, FILE };
