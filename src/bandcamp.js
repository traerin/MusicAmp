/**
 * Source de recherche « Bandcamp » (morceaux).
 *
 * Bandcamp n'a pas d'API officielle : on interroge d'abord l'API JSON de sa barre de recherche, puis, si elle ne répond pas ou ne
 * renvoie rien, on lit la page de résultats du site (bandcamp.com/search?item_type=t). Conséquences :
 *   - si Bandcamp change la structure de sa page, la source renvoie une liste vide (un message explicite dans les logs) ;
 *   - une erreur ou une lenteur de cette source ne bloque jamais les autres (délai maximum + pause d'une minute après un échec) ;
 *   - seule la première page est lue ; pas d'extrait audio (il faudrait ouvrir la page de chaque morceau).
 * Désactivable dans Réglages > Sources de recherche.
 */
const cheerio = require('cheerio');
const { getCachedCoverUrl } = require('./helpers');
const axios = require('axios');
const { createScraper } = require('./scrapeUtils');
const settings = require('./settingsStore');
const { log } = require('./logger');

const scraper = createScraper('Bandcamp');
const SEARCH_URL = 'https://bandcamp.com/search';
const API_URL = 'https://bandcamp.com/api/bcsearch_public_api/1/autocomplete_elastic';
const MAX_RESULTS = 15;

// Bandcamp répond parfois par une page « Client Challenge » (vérification anti-robot) au lieu des résultats : on n'insiste pas, et on ne
// cherche pas à la contourner. La source se met en pause 30 minutes (au lieu d'une requête perdue à chaque recherche) et le dit une fois.
const BLOCKED_PAUSE_MS = 30 * 60 * 1000;
let blockedUntil = 0;
const isChallenge = (body) => typeof body === 'string' && /client challenge|_fs-ch-|just a moment|verify you are human/i.test(body);
function markBlocked() {
  if (Date.now() >= blockedUntil) scraper.warn('Bandcamp refuse les accès automatiques depuis ce serveur (vérification anti-robot « Client Challenge »). Source mise en pause 30 min ; tu peux la décocher dans Réglages > Sources de recherche.');
  blockedUntil = Date.now() + BLOCKED_PAUSE_MS;
}

const squeeze = (text) => String(text || '').replace(/\s+/g, ' ').trim();

/** Pochette en grande taille : les vignettes de la recherche sont minuscules, « _10 » est le format de la page du morceau. */
const bigCover = (url) => (url ? url.replace(/_\d+\.(jpg|png)(\?.*)?$/i, '_10.$1') : null);

/** « from Album by Artiste » / « by Artiste » -> { album, artist } (le dernier « by » sépare l'artiste, un titre d'album pouvant en contenir un). */
function parseSubhead(text) {
  const match = squeeze(text).match(/^(?:(?:from|de)\s+(.+)\s+)?(?:by|par)\s+(.+)$/i);
  return match ? { album: match[1] || null, artist: match[2] } : null;
}

/**
 * Page de résultats Bandcamp -> fiches de morceau (format des autres sources).
 * @returns {{items: object[], rows: number}} `rows` = nombre de résultats trouvés dans la page (0 : page vide ou structure changée)
 */
function parseBandcampSearch(html) {
  const $ = cheerio.load(html);
  const rows = $('li.searchresult');
  const items = [];

  rows.each((_, element) => {
    const row = $(element);
    const url = squeeze(row.find('.itemurl').first().text()) || (row.find('.heading a').first().attr('href') || '').split('?')[0];
    if (!/^https?:\/\/[^/]+\/track\//i.test(url)) return; // morceaux seulement (albums et artistes ignorés)

    const title = squeeze(row.find('.heading').first().text());
    const sub = parseSubhead(row.find('.subhead').first().text());
    if (!title || !sub || !sub.artist) return;

    const cover = row.find('.art img').first().attr('src') || row.find('.art img').first().attr('data-src') || null;
    const year = (squeeze(row.find('.released').first().text()).match(/\b(19|20)\d{2}\b/) || [])[0] || null;

    items.push({
      id: `bc_${Buffer.from(url).toString('base64url')}`,
      type: 'track',
      source: 'bandcamp',
      title,
      artist: sub.artist,
      artistId: null, // pas d'identifiant commun avec Deezer / MusicBrainz : la fiche artiste est cherchée par nom
      album: sub.album || 'Single / Inconnu',
      year,
      cover: getCachedCoverUrl(bigCover(cover)),
      preview: null,
      featuring: null,
      sourceUrl: url
    });
  });

  return { items: items.slice(0, MAX_RESULTS), rows: rows.length };
}

// =============================================================================
// VIA BRAVE SEARCH (API officielle de recherche web) — la recherche du site Bandcamp refuse les accès automatiques
// =============================================================================

const BRAVE_URL = 'https://api.search.brave.com/res/v1/web/search';
const BRAVE_PAUSE_MS = 10 * 60 * 1000;
let bravePausedUntil = 0;

const decodeEntities = (t) => String(t || '')
  .replace(/<[^>]*>/g, '')
  .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
  .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCharCode(parseInt(n, 16)))
  .replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&');
const clean = (t) => squeeze(decodeEntities(t));

/** Url de morceau Bandcamp (artiste.bandcamp.com/track/…), sans paramètres ; '' sinon. */
function trackUrlOf(url) {
  const u = String(url || '').split(/[?#]/)[0];
  return /^https?:\/\/[a-z0-9-]+\.bandcamp\.com\/track\/[^/]+\/?$/i.test(u) ? u.replace(/\/$/, '') : '';
}

/**
 * Titre et description d'un résultat de moteur de recherche -> { title, artist, album, year }.
 * Formes courantes des pages Bandcamp : « Titre | Artiste », « Titre | Artiste | Bandcamp », « Titre, by Artiste » ;
 * description : « Titre by Artiste, released 12 March 2021 … from the album Album … ».
 */
function parseSearchHit(rawTitle, rawDesc) {
  const t = clean(rawTitle).replace(/\s*[|\-–]\s*Bandcamp\s*$/i, '');
  const d = clean(rawDesc);
  let title = '';
  let artist = '';
  const pipe = t.split(/\s+\|\s+/);
  if (pipe.length >= 2) { [title, artist] = pipe; }
  else {
    const by = t.match(/^(.+?),\s+(?:by|par)\s+(.+)$/i);
    if (by) { [, title, artist] = by; }
  }
  if (!artist) {
    const m = d.match(/^(.+?)\s+by\s+(.+?)(?:,\s*released|\s*$|\.\s)/i);
    if (m) { title = title || m[1]; artist = m[2]; }
  }
  title = squeeze(title || t);
  const album = ((d.match(/from the album\s+(.+?)(?:\s+by\s+|[.,]\s|$)/i) || [])[1] || '').trim() || null;
  const year = ((d.match(/\breleased\s+(?:\w+\s+)?(?:\w+\s+)?((?:19|20)\d{2})\b/i) || [])[1]) || null;
  return { title, artist: squeeze(artist), album, year };
}

/** Réponse JSON de Brave Search -> fiches de morceau (même format que les autres fonctions de ce fichier). */
function parseBraveResults(data) {
  const results = data && data.web && Array.isArray(data.web.results) ? data.web.results : [];
  const items = [];
  const seen = new Set();
  for (const r of results) {
    const url = trackUrlOf(r && r.url);
    if (!url || seen.has(url)) continue;
    const hit = parseSearchHit(r.title, r.description);
    if (!hit.title || !hit.artist) continue;
    seen.add(url);
    // Pochette : seulement si elle vient de Bandcamp (bcbits.com, déjà autorisé par le proxy des pochettes)
    const original = r.thumbnail && (r.thumbnail.original || r.thumbnail.src);
    const cover = /^https:\/\/[^/]*bcbits\.com\//i.test(original || '') ? bigCover(original) : null;
    items.push({
      id: `bc_${Buffer.from(url).toString('base64url')}`,
      type: 'track',
      source: 'bandcamp',
      title: hit.title,
      artist: hit.artist,
      artistId: null,
      album: hit.album || 'Single / Inconnu',
      year: hit.year,
      cover: getCachedCoverUrl(cover),
      preview: null,
      featuring: null,
      sourceUrl: url
    });
    if (items.length >= MAX_RESULTS) break;
  }
  return items;
}

/** Recherche « texte site:bandcamp.com » sur Brave Search. */
async function searchViaBrave(text, key) {
  const res = await axios.get(BRAVE_URL, {
    params: { q: `${text} site:bandcamp.com`, count: 20, safesearch: 'off' },
    headers: { Accept: 'application/json', 'X-Subscription-Token': key },
    timeout: 6000
  });
  return parseBraveResults(res.data);
}

/** Url d'un résultat de l'API : « item_url_path » est en général complète, sinon on la compose avec « item_url_root ». */
function apiUrlOf(r) {
  const path = String(r.item_url_path || '');
  if (/^https?:\/\//i.test(path)) return path.split('?')[0];
  const root = String(r.item_url_root || '').replace(/\/$/, '');
  return root && path ? `${root}${path.startsWith('/') ? '' : '/'}${path}`.split('?')[0] : '';
}

/**
 * Réponse JSON de l'API de recherche de Bandcamp -> fiches de morceau (même format que parseBandcampSearch).
 * @returns {object[]} vide si la réponse n'a pas la forme attendue
 */
function parseApiResults(data) {
  const results = data && data.auto && Array.isArray(data.auto.results) ? data.auto.results : [];
  const items = [];
  for (const r of results) {
    if (!r || (r.type && r.type !== 't')) continue; // morceaux seulement
    const url = apiUrlOf(r);
    const title = squeeze(r.name);
    const artist = squeeze(r.band_name);
    if (!/^https?:\/\/[^/]+\/track\//i.test(url) || !title || !artist) continue;
    const cover = r.img || (r.img_id ? `https://f4.bcbits.com/img/a${r.img_id}_10.jpg` : null);
    items.push({
      id: `bc_${Buffer.from(url).toString('base64url')}`,
      type: 'track',
      source: 'bandcamp',
      title,
      artist,
      artistId: null,
      album: squeeze(r.album_name) || 'Single / Inconnu',
      year: null,
      cover: getCachedCoverUrl(bigCover(cover)),
      preview: null,
      featuring: null,
      sourceUrl: url
    });
    if (items.length >= MAX_RESULTS) break;
  }
  return items;
}

/** API JSON de Bandcamp (celle que la barre de recherche du site utilise) : plus stable que la lecture de la page. */
async function searchViaApi(text) {
  const res = await axios.post(API_URL, { search_text: text, search_filter: 't', full_page: true, fan_id: null }, {
    headers: { ...scraper.headers, 'Content-Type': 'application/json', Accept: 'application/json' },
    timeout: 6000
  });
  if (isChallenge(res.data)) throw Object.assign(new Error('vérification anti-robot'), { blocked: true });
  return parseApiResults(res.data);
}

/**
 * @param {string} q       texte de recherche
 * @param {number} offset  seule la première page est disponible (offset > 0 : liste vide)
 * @returns {Promise<object[]>}
 */
async function searchBandcamp(q, offset = 0) {
  if (offset > 0) return [];
  const text = squeeze(q);
  if (!text) return [];
  const braveKey = settings.getBraveSearchKey();
  if (Date.now() < blockedUntil && !braveKey) return [];

  return scraper.remember(text.toLowerCase(), async () => {
    // 0) Brave Search (si une clé est réglée) ; 1) l'API JSON du site ; 2) à défaut, la page de résultats (ancienne méthode)
    if (braveKey && Date.now() >= bravePausedUntil) {
      try {
        return await searchViaBrave(text, braveKey);
      } catch (err) {
        const status = err.response?.status;
        bravePausedUntil = Date.now() + BRAVE_PAUSE_MS;
        log(`⚠️ Bandcamp via Brave Search : ${status === 401 || status === 403 ? 'clé refusée' : status === 429 ? 'quota ou débit dépassé' : status === 402 ? 'abonnement requis' : (status ? `HTTP ${status}` : err.message)} (pause 10 min).`);
      }
    }
    if (Date.now() < blockedUntil) return [];
    try {
      const fromApi = await searchViaApi(text);
      if (fromApi.length > 0) return fromApi;
    } catch (err) {
      if (err.blocked) { markBlocked(); return []; } // la page est protégée de la même façon : inutile de la demander aussi
      scraper.warn(`API de recherche indisponible (${err.response?.status ? `HTTP ${err.response.status}` : err.message}), lecture de la page à la place.`);
    }
    const html = await scraper.getHtml(SEARCH_URL, { q: text, item_type: 't' });
    if (isChallenge(html)) { markBlocked(); return []; }
    const { items, rows } = parseBandcampSearch(html);
    if (rows === 0 && !/no results|aucun résultat/i.test(html) && html.length > 2000) {
      scraper.warn('la page reçue ne contient aucun résultat reconnaissable (Bandcamp a peut-être changé sa page, ou demande une vérification).');
    }
    return items;
  });
}

module.exports = { searchBandcamp, parseBandcampSearch, parseApiResults, parseBraveResults, parseSearchHit, parseSubhead };
