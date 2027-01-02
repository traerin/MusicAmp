/**
 * Journalisation : console horodatée + historique + diffusion en temps réel (SSE)
 * vers la page « Logs » de l'interface.
 *
 * IMPORTANT : ce module doit être chargé en premier. En le chargeant, il
 * remplace console.log / console.error pour que TOUT message (même ceux des
 * bibliothèques) apparaisse aussi dans la page Logs.
 */

const MAX_LOG_HISTORY = 1000;

const { KINDS, ofKey, ofText, levelOf } = require('./logKinds');
const logHistory = []; // { text, kind, level } : type et niveau servent aux filtres de la page (src/logKinds.js)
let logClients = []; // connexions SSE ouvertes (une par onglet « Logs »)

const originalConsoleLog = console.log;
// Sortie fermée (terminal quitté, collecteur de logs arrêté) : sans ceci, l'erreur d'écriture était elle-même écrite dans les logs, en boucle, sans fin
for (const out of [process.stdout, process.stderr]) out.on('error', () => { /* plus personne ne lit : la page Logs garde tout */ });

/** Envoie une ligne à un client SSE. */
function sendToClient(client, line) {
  client.write(`data: ${JSON.stringify({ message: line.text, kind: line.kind, level: line.level })}\n\n`);
}

/** Horodatage des lignes : date et heure (« 26/10/2026 14:32:05 »), pour s'y retrouver d'un jour à l'autre. */
function stamp() {
  const d = new Date();
  let loc = 'fr-FR';
  try { const i18n = require('./i18n'); loc = i18n.current() === 'en' ? 'en-GB' : i18n.localeOf(i18n.current()); } catch (e) { /* français */ }
  return `${d.toLocaleDateString(loc)} ${d.toLocaleTimeString(loc)}`;
}

/** Journalise un message (console + historique + clients SSE connectés). */
function log(message) {
  // Ligne traduite dans la langue de l'interface (lang/, voir src/i18n.js) ; en français, inchangée
  let text = message; let key = '';
  try { key = require('./i18n').logKeyOf(String(message)); } catch (e) { /* réglages pas encore chargés */ }
  try { if (typeof text === 'string') text = require('./i18n').tr(text); } catch (e) { /* réglages pas encore chargés */ }
  try { text = require('./redact')(text); } catch (e) { /* configuration pas encore chargée */ }
  const formatted = `[${stamp()}] ${text}`;

  const line = { text: formatted, kind: key ? ofKey(key) : ofText(String(text)), level: levelOf(text, key) };
  logHistory.push(line);
  if (logHistory.length > MAX_LOG_HISTORY) logHistory.shift();

  originalConsoleLog(formatted);

  // On en profite pour retirer les clients dont la connexion est coupée
  logClients = logClients.filter((client) => {
    try {
      sendToClient(client, line);
      return true;
    } catch (err) {
      return false;
    }
  });
}

/** Convertit les arguments de console.log en une seule chaîne lisible. */
function formatArgs(args) {
  return args
    .map((arg) => {
      if (arg instanceof Error) return arg.stack || arg.message;
      return typeof arg === 'object' ? JSON.stringify(arg) : arg;
    })
    .join(' ');
}

console.log = (...args) => log(formatArgs(args));
console.error = (...args) => log(`❌ ${formatArgs(args)}`);

/** Routes de l'API des logs : flux temps réel + effacement de l'historique. */
function registerLogRoutes(app) {
  app.get('/api/logs/stream', (req, res) => {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders();

    logClients.push(res);
    require('./security').watchLive(req, () => res.end()); // session fermée : le flux s'arrête aussi

    // Rejoue l'historique pour que la page affiche aussi ce qui s'est passé avant
    logHistory.forEach((line) => sendToClient(res, line));
    sendToClient(res, { text: `[${stamp()}] 🟢 Connecté au flux de logs en temps réel`, kind: 'system', level: 'info' });

    req.on('close', () => {
      logClients = logClients.filter((client) => client !== res);
    });
  });

  // Dernières lignes en une fois (version light du site, sans flux en temps réel) : ?last=200 (1000 au plus) ;
  // filtres facultatifs : &kind=search,download… et &level=warn (avertissements et erreurs) ou error
  app.get('/api/logs', (req, res) => {
    const last = Math.min(MAX_LOG_HISTORY, Math.max(1, parseInt(req.query.last, 10) || 200));
    const wanted = String(req.query.kind || '').split(',').filter((k) => KINDS.includes(k));
    const levels = { warn: ['warn', 'error'], error: ['error'] }[req.query.level];
    const list = logHistory.filter((l) => (!wanted.length || wanted.includes(l.kind)) && (!levels || levels.includes(l.level)));
    res.json({ lines: list.slice(-last).map((l) => l.text), total: logHistory.length });
  });

  app.delete('/api/logs', (req, res) => {
    logHistory.length = 0;
    res.json({ success: true, message: 'Logs effacés' });
  });
}

module.exports = { log, registerLogRoutes };
