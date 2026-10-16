/**
 * Journalisation : console horodatée + historique + diffusion en temps réel (SSE)
 * vers la page « Logs » de l'interface.
 *
 * IMPORTANT : ce module doit être chargé en premier. En le chargeant, il
 * remplace console.log / console.error pour que TOUT message (même ceux des
 * bibliothèques) apparaisse aussi dans la page Logs.
 */

const MAX_LOG_HISTORY = 1000;

const logHistory = [];
let logClients = []; // connexions SSE ouvertes (une par onglet « Logs »)

const originalConsoleLog = console.log;

/** Envoie un message à un client SSE. */
function sendToClient(client, message) {
  client.write(`data: ${JSON.stringify({ message })}\n\n`);
}

/** Journalise un message (console + historique + clients SSE connectés). */
function log(message) {
  const formatted = `[${new Date().toLocaleTimeString('fr-FR')}] ${message}`;

  logHistory.push(formatted);
  if (logHistory.length > MAX_LOG_HISTORY) logHistory.shift();

  originalConsoleLog(formatted);

  // On en profite pour retirer les clients dont la connexion est coupée
  logClients = logClients.filter((client) => {
    try {
      sendToClient(client, formatted);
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
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders();

    logClients.push(res);

    // Rejoue l'historique pour que la page affiche aussi ce qui s'est passé avant
    logHistory.forEach((line) => sendToClient(res, line));
    sendToClient(res, `[${new Date().toLocaleTimeString('fr-FR')}] 🟢 Connecté au flux de logs en temps réel`);

    req.on('close', () => {
      logClients = logClients.filter((client) => client !== res);
    });
  });

  app.delete('/api/logs', (req, res) => {
    logHistory.length = 0;
    res.json({ success: true, message: 'Logs effacés' });
  });
}

module.exports = { log, registerLogRoutes };
