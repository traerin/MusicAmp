/**
 * Outils communs aux sources de recherche SANS API (Bandcamp, Beatport) : ces sites n'ont pas d'API publique, on lit donc leurs pages
 * de résultats. Ce fichier regroupe ce qui est identique pour les deux : requête avec délai maximum, pause après un échec
 * (pour ne pas insister quand le site bloque ou a changé) et petit cache des réponses récentes.
 */
const axios = require('axios');
const config = require('./config');
const { log } = require('./logger');

const HEADERS = {
  'User-Agent': `${config.BROWSER_USER_AGENT} AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36`,
  'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
  'Accept-Language': 'en-US,en;q=0.9,fr;q=0.8'
};

const TIMEOUT_MS = 6000;
const PAUSE_AFTER_FAILURE_MS = 60 * 1000;
const CACHE_TTL_MS = 2 * 60 * 1000;
const CACHE_MAX = 60;

/**
 * @param {string} label nom affiché dans les logs (« Bandcamp »)
 * @returns {{ getHtml: (url: string, params?: object) => Promise<string>, remember: (key: string, produce: () => Promise<object[]>) => Promise<object[]> }}
 */
function createScraper(label) {
  let pausedUntil = 0;
  const cache = new Map(); // clé -> { at, items }

  /** Page HTML. Après un échec, la source est mise en pause une minute (les appels suivants échouent aussitôt, sans attendre). */
  async function getHtml(url, params) {
    if (Date.now() < pausedUntil) throw Object.assign(new Error('source en pause après une erreur récente'), { paused: true });
    try {
      const res = await axios.get(url, {
        params,
        headers: HEADERS,
        timeout: TIMEOUT_MS,
        responseType: 'text',
        transformResponse: (body) => body, // pas de décodage JSON automatique
        maxContentLength: 5 * 1024 * 1024
      });
      return typeof res.data === 'string' ? res.data : '';
    } catch (err) {
      pausedUntil = Date.now() + PAUSE_AFTER_FAILURE_MS;
      const status = err.response?.status;
      throw new Error(status ? `${label} a répondu HTTP ${status}${status === 403 || status === 429 ? ' (accès refusé ou trop de requêtes)' : ''}` : err.message);
    }
  }

  /** Résultats déjà obtenus pour la même recherche il y a moins de 2 minutes (ex. relance sur une version nettoyée, bot Telegram). */
  async function remember(key, produce) {
    const hit = cache.get(key);
    if (hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.items;
    let items;
    try {
      items = await produce();
    } catch (err) {
      if (err.paused) return []; // déjà signalé lors de l'échec : pas de message répété à chaque recherche pendant la pause
      throw err;
    }
    if (items.length > 0) { // une liste vide n'est pas gardée : elle peut venir d'un souci passager
      cache.set(key, { at: Date.now(), items });
      while (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value);
    }
    return items;
  }

  return { headers: HEADERS, getHtml, remember, warn: (message) => log(`⚠️ ${label} : ${message}`) };
}

module.exports = { createScraper };
