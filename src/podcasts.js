/**
 * Podcasts (2.1, première version) : abonnements par flux RSS, épisodes, position d'écoute, nouveaux épisodes.
 *
 * Volontairement à part de la musique : rien ne passe par Beets, le dossier de musique ni le serveur multimédia (Plex,
 * Jellyfin, Navidrome), et un épisode n'entre ni dans « Tous les titres », ni dans les playlists, les statistiques ou
 * les recommandations. Les podcasts marchent donc aussi sans serveur multimédia.
 *
 * Données (dossier data/, à côté de settings.json) :
 *  - podcasts.json : { podcasts: [{ id, url, title, author, description, link, hasImage, addedAt, checkedAt, seenAt,
 *    error, episodes: [{ id, guid, title, description, date, duration, url, type, size }] }] }
 *    (300 épisodes au plus par podcast, les plus récents) ;
 *  - podcast-progress.json : { <id d'épisode>: { pos, done, at } } (position d'écoute, épisode écouté) ;
 *  - podcast-art/<id> : pochette de chaque podcast (le lecteur n'affiche que des images servies par MusicAmp).
 *
 * Lecture : le lecteur demande /api/playlists/stream?id=ep:<id d'épisode>, relayé ici (requêtes Range, conversion MP3
 * si besoin) : le hors ligne et ses contrôles marchent comme pour la musique.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const net = require('net');
const dns = require('dns').promises;
const axios = require('axios');
const { XMLParser } = require('fast-xml-parser');
const { publicOnly, hostOf, sandboxProxied } = require('./security');
const libraryStream = require('./libraryStream');
const i18n = require('./i18n');
const { log } = require('./logger');

const DIR = path.dirname(process.env.SETTINGS_FILE || path.join(__dirname, '..', 'data', 'settings.json'));
const FILE = process.env.PODCASTS_FILE || path.join(DIR, 'podcasts.json');
const PROGRESS_FILE = path.join(path.dirname(FILE), 'podcast-progress.json');
const ART_DIR = path.join(path.dirname(FILE), 'podcast-art');
// Épisodes d'un podcast : un fichier par podcast (podcast-episodes/<id>.json). podcasts.json ne garde que les abonnements :
// l'ouvrir ou le revérifier ne réécrit pas des milliers d'épisodes. Tous les épisodes vus sont gardés (borne de sûreté).
const EP_DIR = path.join(path.dirname(FILE), 'podcast-episodes');
const MAX_EPISODES = 20000;
const FEED_MAX_BYTES = 15 * 1024 * 1024;

class PodcastError extends Error { constructor(status, message) { super(message); this.status = status; } }

const hash = (s, n) => crypto.createHash('sha1').update(String(s)).digest('hex').slice(0, n);
function readJson(file, fallback) { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { return fallback; } }
function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value), { mode: 0o600 }); // l'adresse d'un podcast privé contient souvent une clé
  fs.renameSync(tmp, file); // jamais un fichier à moitié écrit
}
let db = null;
const dirty = new Set(); // podcasts dont les épisodes ont changé depuis la dernière écriture
const epFile = (id) => path.join(EP_DIR, `${String(id).replace(/[^\w-]/g, '')}.json`);
function load() {
  if (db) return db;
  db = readJson(FILE, { podcasts: [] });
  if (!Array.isArray(db.podcasts)) db.podcasts = [];
  let migrate = false;
  for (const pod of db.podcasts) {
    if (Array.isArray(pod.episodes)) { dirty.add(pod.id); migrate = true; continue; } // ancien format : épisodes dans podcasts.json
    pod.episodes = readJson(epFile(pod.id), []);
  }
  // Migration (une fois) : épisodes sortis de podcasts.json vers podcast-episodes/ ; podcasts.json gardé en .avant-episodes
  if (migrate) { try { fs.copyFileSync(FILE, `${FILE}.avant-episodes`); } catch (e) { /* copie de sûreté seulement */ } save(); }
  return db;
}
function save() {
  const d = load();
  for (const id of dirty) { const pod = d.podcasts.find((p) => p.id === id); if (pod) writeJson(epFile(id), pod.episodes || []); }
  dirty.clear();
  writeJson(FILE, { ...d, podcasts: d.podcasts.map(({ episodes, ...pod }) => pod) });
}
let progress = null; let progressTimer = null;
const loadProgress = () => { if (!progress) progress = readJson(PROGRESS_FILE, {}); return progress; };
const saveProgressSoon = () => { clearTimeout(progressTimer); progressTimer = setTimeout(() => writeJson(PROGRESS_FILE, loadProgress()), 1500); };

// --- Lecture d'un flux --------------------------------------------------------------------------------------------
// Entités XML/HTML (&amp; &#x27; &eacute;…) décodées ici, valeur par valeur : la bibliothèque XML les refuse au-delà de
// 1 000 dans un document (protection contre les fichiers piégés), et un vrai flux de plusieurs centaines d'épisodes les dépasse.
const LATIN1 = 'nbsp iexcl cent pound curren yen brvbar sect uml copy ordf laquo not shy reg macr deg plusmn sup2 sup3 acute micro para middot cedil sup1 ordm raquo frac14 frac12 frac34 iquest Agrave Aacute Acirc Atilde Auml Aring AElig Ccedil Egrave Eacute Ecirc Euml Igrave Iacute Icirc Iuml ETH Ntilde Ograve Oacute Ocirc Otilde Ouml times Oslash Ugrave Uacute Ucirc Uuml Yacute THORN szlig agrave aacute acirc atilde auml aring aelig ccedil egrave eacute ecirc euml igrave iacute icirc iuml eth ntilde ograve oacute ocirc otilde ouml divide oslash ugrave uacute ucirc uuml yacute thorn yuml'.split(' ');
const NAMED = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", OElig: 'Œ', oelig: 'œ', Scaron: 'Š', scaron: 'š', Yuml: 'Ÿ', circ: 'ˆ', tilde: '˜', ensp: ' ', emsp: ' ', thinsp: ' ', zwnj: '', zwj: '', ndash: '–', mdash: '—', lsquo: '‘', rsquo: '’', sbquo: '‚', ldquo: '“', rdquo: '”', bdquo: '„', dagger: '†', Dagger: '‡', bull: '•', hellip: '…', permil: '‰', prime: '′', lsaquo: '‹', rsaquo: '›', euro: '€', trade: '™', hearts: '♥' };
LATIN1.forEach((n, i) => { NAMED[n] = String.fromCodePoint(160 + i); });
const decode = (str) => (String(str).indexOf('&') < 0 ? String(str) : String(str).replace(/&(#x[0-9a-f]+|#\d+|[a-z][a-z0-9]*);/gi, (m, e) => {
  if (e[0] === '#') { const n = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : Number(e.slice(1)); return n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : m; }
  return Object.prototype.hasOwnProperty.call(NAMED, e) ? NAMED[e] : m;
}));
/** Décode toutes les valeurs (textes et attributs) d'un document lu sans les entités. */
function decodeTree(v) {
  if (typeof v === 'string') return decode(v);
  if (Array.isArray(v)) return v.map(decodeTree);
  if (v && typeof v === 'object') { for (const k of Object.keys(v)) v[k] = decodeTree(v[k]); }
  return v;
}
const text = (v) => {
  if (v == null) return '';
  if (typeof v === 'object') return text(v['#text'] ?? v['@_href'] ?? '');
  return String(v).trim();
};
/** Texte d'une description HTML : balises retirées, entités courantes décodées, longueur bornée. */
function plain(html, max) {
  const s = text(html).replace(/<br\s*\/?>/gi, '\n').replace(/<\/p>/gi, '\n').replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (m, n) => String.fromCodePoint(Number(n))).replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}
/** Durée iTunes : « 1:02:03 », « 62:03 » ou un nombre de secondes. */
function duration(v) {
  const s = text(v); if (!s) return 0;
  if (/^\d+(\.\d+)?$/.test(s)) return Math.round(Number(s));
  const parts = s.split(':').map(Number); if (parts.some((x) => !Number.isFinite(x))) return 0;
  return parts.reduce((a, x) => a * 60 + x, 0);
}
const AUDIO_EXT = /\.(mp3|m4a|aac|ogg|oga|opus|mp4|wav|flac)(\?|$)/i;
const asArray = (v) => (v == null ? [] : Array.isArray(v) ? v : [v]);

/** Flux RSS de podcast → { title, author, description, link, image, episodes }. */
function parseFeed(xml) {
  const parser = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: '@_', trimValues: true, processEntities: false });
  let doc;
  try { doc = decodeTree(parser.parse(String(xml).replace(/^\uFEFF/, '').trimStart())); } catch (e) {
    log(`${i18n.t('log.podcast_feed_unreadable_x', e.message)}`);
    throw new PodcastError(422, i18n.t('server.podcast_not_a_feed'));
  }
  if (doc && doc.feed && !doc.rss) return parseAtom(doc.feed);
  const ch = doc && doc.rss && doc.rss.channel;
  if (!ch) throw new PodcastError(422, i18n.t('server.podcast_not_a_feed'));
  const c = Array.isArray(ch) ? ch[0] : ch;
  const image = (c['itunes:image'] && c['itunes:image']['@_href']) || (c.image && text(c.image.url)) || '';
  const episodes = [];
  for (const it of asArray(c.item)) {
    // Fichier audio seulement : type « audio/… », ou sans type mais avec une extension audio (jamais une vidéo)
    const enc = asArray(it.enclosure).find((e) => { if (!e || !e['@_url']) return false; const ty = String(e['@_type'] || ''); return ty.startsWith('audio') || (!ty && AUDIO_EXT.test(e['@_url']) && !/\.mp4(\?|$)/i.test(e['@_url'])); });
    if (!enc) continue; // vidéo, ou épisode sans fichier
    const guid = text(it.guid) || enc['@_url'];
    const d = new Date(text(it.pubDate));
    episodes.push({
      guid, title: plain(it.title, 300) || plain(it['itunes:title'], 300), description: plain(it['content:encoded'] || it.description || it['itunes:summary'], 1500),
      date: Number.isNaN(d.getTime()) ? null : d.toISOString(), duration: duration(it['itunes:duration']), url: enc['@_url'],
      type: String(enc['@_type'] || ''), size: Number(enc['@_length']) || 0
    });
  }
  return {
    title: plain(c.title, 200), author: plain(c['itunes:author'] || c.managingEditor || c['itunes:owner']?.['itunes:name'], 200),
    description: plain(c.description || c['itunes:summary'], 1500), link: text(c.link), image, episodes
  };
}
// Certains sites (CDN, protections anti-robots) refusent ou déforment la réponse pour un « User-Agent » inconnu :
// second essai avec les en-têtes d'un navigateur.
const BROWSER = { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36', 'Accept-Language': 'fr-FR,fr;q=0.9,en;q=0.8' };
/** Flux Atom (rare pour un podcast) : épisodes = entrées avec un lien « enclosure » audio. */
function parseAtom(f) {
  const href = (links, rel) => { const l = asArray(links).find((x) => x && (x['@_rel'] || 'alternate') === rel); return l ? l['@_href'] : ''; };
  const episodes = [];
  for (const it of asArray(f.entry)) {
    const enc = asArray(it.link).find((x) => x && x['@_rel'] === 'enclosure' && (String(x['@_type'] || '').startsWith('audio') || AUDIO_EXT.test(String(x['@_href'] || ''))));
    if (!enc) continue;
    const d = new Date(text(it.published || it.updated));
    episodes.push({ guid: text(it.id) || enc['@_href'], title: plain(it.title, 300), description: plain(it.summary || it.content, 1500), date: Number.isNaN(d.getTime()) ? null : d.toISOString(),
      duration: 0, url: enc['@_href'], type: String(enc['@_type'] || ''), size: Number(enc['@_length']) || 0 });
  }
  return { title: plain(f.title, 200), author: plain(f.author && f.author.name, 200), description: plain(f.subtitle, 1500), link: href(f.link, 'alternate'), image: text(f.logo || f.icon), episodes };
}
async function getText(url, headers, allow = '') { // allow : hôte tapé par la personne (voir security.publicOnly)
  try {
    const r = await axios.get(url, { ...publicOnly(url, allow), timeout: 25000, maxContentLength: FEED_MAX_BYTES, maxBodyLength: FEED_MAX_BYTES, responseType: 'text', transformResponse: (x) => x, headers: { ...headers, Accept: 'application/rss+xml, application/atom+xml, application/xml, text/xml, text/html;q=0.9, */*;q=0.8' } });
    return { body: String(r.data || ''), type: String(r.headers['content-type'] || ''), finalUrl: (r.request && r.request.res && r.request.res.responseUrl) || url };
  } catch (e) {
    throw new PodcastError(502, i18n.t('server.podcast_feed_unreachable', e.response ? `HTTP ${e.response.status}` : (e.code || e.message)));
  }
}
/** Ce qui a été reçu à la place d'un flux, pour le message d'erreur : type et début du contenu. */
const received = (r) => `${r.type.split(';')[0] || '?'}, ${r.body.length} o${r.body.trim() ? ` : « ${r.body.trim().replace(/\s+/g, ' ').slice(0, 60)} »` : ''}`;
/** Lit une adresse : { feed } si c'est un flux, sinon { page } (la réponse) ; second essai « navigateur » si besoin. */
async function readUrl(url, allow) {
  let r = await getText(url, UA, allow);
  try { return { url, feed: parseFeed(r.body) }; } catch (e) { /* essai suivant */ }
  try { const r2 = await getText(url, BROWSER, allow); try { return { url, feed: parseFeed(r2.body) }; } catch (e) { r = r2; } } catch (e) { /* on garde la première réponse */ }
  return { url, page: r };
}
async function fetchFeed(url, allow) {
  const r = await readUrl(url, allow);
  if (r.feed) return r.feed;
  log(`${i18n.t('log.podcast_not_a_feed_x_x', url, received(r.page))}`);
  throw new PodcastError(422, i18n.t('server.podcast_not_a_feed_x', received(r.page)));
}
function checkUrl(url) {
  let u; try { u = new URL(String(url || '').trim()); } catch (e) { throw new PodcastError(400, i18n.t('server.podcast_bad_url')); }
  if (!/^https?:$/.test(u.protocol)) throw new PodcastError(400, i18n.t('server.podcast_bad_url'));
  return u.toString();
}

// --- Abonnements ------------------------------------------------------------------------------------------------
/** Épisodes du flux fusionnés avec ceux déjà connus (identifiants stables), les plus récents d'abord. */
function mergeEpisodes(pod, fresh) {
  const known = new Map((pod.episodes || []).map((e) => [e.id, e]));
  const now = new Date().toISOString();
  // foundAt : quand MusicAmp a vu l'épisode pour la première fois (« nouveau » se décide là-dessus, pas sur la date de
  // publication : un épisode publié avant ta dernière visite mais trouvé après est bien nouveau pour toi)
  for (const e of fresh) { const id = hash(`${pod.id}|${e.guid}`, 16); const old = known.get(id); known.set(id, { ...(old || {}), ...e, id, foundAt: (old && old.foundAt) || now }); }
  return [...known.values()].sort((a, b) => String(b.date || '').localeCompare(String(a.date || ''))).slice(0, MAX_EPISODES);
}
async function saveArt(pod, imageUrl) {
  if (!imageUrl) return false;
  try {
    const get = (h) => axios.get(imageUrl, { ...publicOnly(imageUrl, hostOf(pod.url)), responseType: 'arraybuffer', timeout: 20000, maxContentLength: 8 * 1024 * 1024, headers: h });
    const r = await get(UA).catch(() => get(BROWSER));
    const type = String(r.headers['content-type'] || '');
    if (!type.startsWith('image/')) return false;
    fs.mkdirSync(ART_DIR, { recursive: true });
    fs.writeFileSync(path.join(ART_DIR, pod.id), Buffer.from(r.data));
    fs.writeFileSync(path.join(ART_DIR, `${pod.id}.type`), type);
    return true;
  } catch (e) { return false; }
}
// --- Trouver le flux : lien Apple Podcasts, page d'une émission (Radio France…), recherche par nom -----------------------
const UA = { 'User-Agent': 'MusicAmp (podcasts)' };
/** Identifiant Apple d'un lien Apple Podcasts (podcasts.apple.com/…/id123456789), sinon null. */
function appleId(u) {
  const x = new URL(u);
  if (!/(^|\.)(podcasts|itunes)\.apple\.com$/i.test(x.hostname)) return null;
  const m = /\/id(\d{3,})/.exec(x.pathname) || /[?&]id=(\d{3,})/.exec(x.search);
  return m ? m[1] : null;
}
/** Adresse du flux d'un podcast Apple (service de recherche public d'Apple, sans compte). */
async function appleFeed(id) {
  let r;
  try { r = await axios.get('https://itunes.apple.com/lookup', { params: { id, entity: 'podcast' }, timeout: 15000, headers: UA }); } catch (e) {
    throw new PodcastError(502, i18n.t('server.podcast_feed_unreachable', e.response ? `HTTP ${e.response.status}` : (e.code || e.message)));
  }
  const hit = asArray(r.data && r.data.results).find((x) => x && x.feedUrl);
  if (!hit) throw new PodcastError(422, i18n.t('server.podcast_apple_no_feed'));
  return hit.feedUrl;
}
/** Liens vers un flux dans une page web : <link rel="alternate" type="application/rss+xml">, puis liens « rss / feed / .xml ». */
/**
 * Flux proposés par une page web, le plus probable d'abord : (1) flux de podcast reconnus (Radio France…) écrits n'importe où
 * dans la page, y compris dans ses données (« https:\/\/… », « / ») ; (2) liens <link rel="alternate"> ; (3) autres liens
 * qui ressemblent à un flux. Une page d'émission propose souvent aussi le flux des actualités du site : il passe après.
 */
function feedLinksIn(html, base) {
  const text = String(html).replace(/\\u002[Ff]/g, '/').replace(/\\\//g, '/').replace(/&amp;/g, '&');
  const out = [];
  const add = (href) => { try { const u = new URL(href, base).toString(); if (/^https?:/.test(u) && !out.includes(u)) out.push(u); } catch (e) { /* lien invalide */ } };
  for (const m of text.matchAll(/https?:\/\/[^\s"'<>\\]*radiofrance-podcast\.net\/podcast\d*\/rss_[\w-]+\.xml/gi)) add(m[0]);
  for (const m of text.matchAll(/https?:\/\/(?:feeds?\.[^\s"'<>\\/]+|[^\s"'<>\\/]*(?:acast|ausha|audiomeans|libsyn|megaphone|anchor|spreaker|podbean|buzzsprout|simplecast|omny|art19|soundcloud)[^\s"'<>\\/]*)\/[^\s"'<>\\]*/gi)) add(m[0]);
  for (const m of text.matchAll(/<link\b[^>]*>/gi)) {
    const tag = m[0];
    if (/rel=["']?alternate/i.test(tag) && /type=["']?application\/(rss|atom)\+xml/i.test(tag)) { const h = /href=["']([^"']+)/i.exec(tag); if (h) add(h[1]); }
  }
  for (const m of text.matchAll(/(?:href|content)=["']([^"']+)["']/gi)) {
    if (/(\/rss\b|\/feed\b|[./_-]rss[./_-]|\.rss\b|rss\.xml|feed\.xml|\/podcast\.xml)/i.test(m[1])) add(m[1]);
  }
  return out.slice(0, 8);
}
/**
 * Adresse donnée → flux à suivre. Accepte l'adresse d'un flux RSS, un lien Apple Podcasts, ou la page web d'une émission
 * (le flux est cherché dans la page). Renvoie { url, feed }.
 */
async function resolveFeed(u) {
  const apple = appleId(u);
  if (apple) { const url = await appleFeed(apple); return { url, feed: await fetchFeed(url) }; }
  const r = await readUrl(u, hostOf(u));
  if (r.feed) { if (!r.feed.episodes.length) throw new PodcastError(422, i18n.t('server.podcast_no_audio_x', r.feed.title || u)); return r; }
  const body = r.page.body;
  if (!/<html|<!doctype html/i.test(body.slice(0, 2000))) {
    log(`${i18n.t('log.podcast_not_a_feed_x_x', u, received(r.page))}`);
    throw new PodcastError(422, i18n.t('server.podcast_not_a_feed_x', received(r.page)));
  }
  const finalUrl = r.page.finalUrl;
  const skipped = [];
  for (const link of feedLinksIn(body, finalUrl)) {
    try {
      checkUrl(link);
      const feed = await fetchFeed(link, hostOf(u));
      if (feed.episodes.length) return { url: link, feed };
      skipped.push(feed.title || link); // flux d'articles (actualités du site) : pas un podcast
    } catch (e) { /* lien suivant */ }
  }
  if (skipped.length) log(`${i18n.t('log.podcast_page_feeds_without_audio_x_x', u, skipped.join(' ; '))}`);
  throw new PodcastError(422, i18n.t('server.podcast_no_feed_on_page'));
}
// --- Recherche et catégories ---------------------------------------------------------------------------------------
// Annuaires publics, sans compte : Apple Podcasts (podcasts par nom et par auteur, puis épisodes : retrouve une émission
// par le nom de son animateur), et gpodder.net en secours (cherche aussi dans les descriptions). Résultats gardés 10 min
// (Apple limite le nombre de demandes ; la recherche se fait pendant la frappe).
const SEARCH_TTL = 10 * 60 * 1000;
const TOP_TTL = 6 * 3600 * 1000;
const memo = new Map();
async function cached(key, ttl, fn) {
  const hit = memo.get(key);
  if (hit && Date.now() - hit.at < ttl) return hit.value;
  const value = await fn();
  memo.set(key, { at: Date.now(), value });
  if (memo.size > 300) memo.delete(memo.keys().next().value);
  return value;
}
const feedKey = (u) => String(u || '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').replace(/\/+$/, '');
const country = (c) => (/^[a-z]{2}$/i.test(String(c || '')) ? String(c).toLowerCase() : 'fr');
const why = (e) => (e.response ? `HTTP ${e.response.status}` : (e.code || e.message));
async function apple(pathname, params) {
  const r = await axios.get(`https://itunes.apple.com/${pathname}`, { params, timeout: 12000, headers: { ...UA, Accept: 'application/json' } });
  const data = typeof r.data === 'string' ? JSON.parse(r.data) : r.data; // Apple répond parfois en « text/javascript »
  return asArray(data && data.results);
}
/** Identifiants Apple → podcasts avec leur flux (une seule demande pour 100 identifiants au plus). */
async function appleLookup(ids, c) {
  const list = [...new Set(ids.map(String))].slice(0, 100);
  if (!list.length) return [];
  return apple('lookup', { id: list.join(','), entity: 'podcast', country: c });
}
function fromApple(x) {
  return { title: String(x.collectionName || x.trackName || '').slice(0, 200), author: String(x.artistName || '').slice(0, 200), feedUrl: x.feedUrl || '',
    art: imgUrl(x.artworkUrl600 || x.artworkUrl100), count: Number(x.trackCount) || 0, genre: String(x.primaryGenreName || '') };
}
/** Image d'un résultat (Apple, gpodder…) : passée par le relais du serveur (la page n'affiche que des images du site). */
const imgUrl = (u) => (/^https?:\/\//i.test(String(u || '')) ? `/api/podcasts/img?u=${encodeURIComponent(u)}` : '');
const IMG_DIR = path.join(ART_DIR, 'search');
const IMG_TTL = 30 * 864e5;
/** Adresse sûre pour le serveur : http(s), port normal, et un nom qui ne mène pas au réseau local (pas de relais vers l'intérieur). */
async function assertPublic(u) {
  const x = new URL(u);
  if (!/^https?:$/.test(x.protocol) || (x.port && !['80', '443'].includes(x.port)) || x.username || x.password) throw new Error('adresse refusée');
  const { isPrivateIp } = require('./security');
  const addrs = net.isIP(x.hostname) ? [{ address: x.hostname }] : await dns.lookup(x.hostname, { all: true });
  if (!addrs.length || addrs.some((a) => isPrivateIp(a.address))) throw new Error('adresse locale refusée');
}
/** GET /api/podcasts/img?u= : image d'un résultat de recherche, gardée 30 jours. Uniquement des images, 5 Mo au plus. */
async function searchImage(req, res) {
  const u = String(req.query.u || '');
  const file = path.join(IMG_DIR, crypto.createHash('md5').update(u).digest('hex'));
  const send = () => { sandboxProxied(res); res.set('Cache-Control', 'private, max-age=604800'); res.type(fs.readFileSync(`${file}.type`, 'utf8')); return res.sendFile(file); };
  try { const st = fs.statSync(file); if (Date.now() - st.mtimeMs < IMG_TTL && fs.existsSync(`${file}.type`)) return send(); } catch (e) { /* pas encore gardée */ }
  try {
    let url = u;
    for (let hop = 0; ; hop++) {
      await assertPublic(url);
      const r = await axios.get(url, { responseType: 'arraybuffer', timeout: 15000, maxContentLength: 5 * 1024 * 1024, maxRedirects: 0, validateStatus: (s) => s < 400, headers: BROWSER });
      if (r.status >= 300) { if (hop >= 3 || !r.headers.location) throw new Error('redirections'); url = new URL(r.headers.location, url).toString(); continue; }
      const type = String(r.headers['content-type'] || '').split(';')[0];
      if (!type.startsWith('image/') || type.includes('svg')) throw new Error('pas une image');
      fs.mkdirSync(IMG_DIR, { recursive: true });
      fs.writeFileSync(file, Buffer.from(r.data)); fs.writeFileSync(`${file}.type`, type);
      return send();
    }
  } catch (e) { return res.status(404).end(); }
}
async function searchApple(term, c) {
  const [byName, byAuthor, episodes] = await Promise.allSettled([
    apple('search', { term, media: 'podcast', entity: 'podcast', limit: 25, country: c }),
    apple('search', { term, media: 'podcast', entity: 'podcast', attribute: 'authorTerm', limit: 15, country: c }),
    apple('search', { term, media: 'podcast', entity: 'podcastEpisode', limit: 40, country: c })
  ]);
  if (byName.status === 'rejected' && byAuthor.status === 'rejected' && episodes.status === 'rejected') throw byName.reason;
  const shows = [...(byName.value || []), ...(byAuthor.value || [])];
  // Épisodes trouvés (nom d'un animateur, d'un invité, sujet) : leurs émissions, sans celles déjà trouvées par leur nom
  const have = new Set(shows.map((x) => String(x.collectionId)));
  const viaEpisodes = [...new Set((episodes.value || []).map((x) => String(x.collectionId || '')).filter((id) => id && !have.has(id)))].slice(0, 15);
  let extra = [];
  if (viaEpisodes.length) { try { extra = await appleLookup(viaEpisodes, c); } catch (e) { /* les émissions trouvées par leur nom suffisent */ } }
  return [...shows.map((x) => ({ ...fromApple(x), via: 'name' })), ...extra.map((x) => ({ ...fromApple(x), via: 'episode' }))];
}
async function searchGpodder(term) {
  const r = await axios.get('https://gpodder.net/search.json', { params: { q: term }, timeout: 12000, headers: UA });
  const { getCachedCoverUrl } = require('./helpers');
  void getCachedCoverUrl;
  return asArray(r.data).filter((x) => x && x.url).slice(0, 25).map((x) => ({
    title: String(x.title || x.url).slice(0, 200), author: String(x.author || '').slice(0, 200), feedUrl: x.url, site: /^https?:\/\//.test(String(x.website || '')) ? x.website : '',
    art: imgUrl(x.scaled_logo_url || x.logo_url), count: 0, genre: '', via: 'gpodder'
  }));
}
/**
 * Recherche par nom d'émission ou de personne. Renvoie { results, failed } : failed = annuaires qui n'ont pas répondu
 * (affiché sous les résultats). Erreur seulement si aucun annuaire ne répond.
 */
async function search(q, cc) {
  const term = String(q || '').replace(/\s+/g, ' ').trim().slice(0, 120);
  if (term.length < 2) return { results: [], failed: [] };
  const c = country(cc);
  const out = await cached(`s|${c}|${term.toLowerCase()}`, SEARCH_TTL, async () => {
    const [a, g] = await Promise.allSettled([searchApple(term, c), searchGpodder(term)]);
    const failed = [];
    if (a.status === 'rejected') { failed.push({ source: 'Apple Podcasts', error: why(a.reason) }); log(`${i18n.t('log.podcast_search_failed_x_x', 'Apple Podcasts', why(a.reason))}`); }
    if (g.status === 'rejected') { failed.push({ source: 'gpodder.net', error: why(g.reason) }); log(`${i18n.t('log.podcast_search_failed_x_x', 'gpodder.net', why(g.reason))}`); }
    if (failed.length === 2) throw new PodcastError(502, i18n.t('server.podcast_search_unreachable', failed.map((f) => `${f.source} : ${f.error}`).join(' ; ')));
    const seen = new Set(); const results = [];
    // Apple d'abord (pochettes, catégories), puis ce que gpodder.net trouve en plus
    // Même émission trouvée dans les deux annuaires (même flux, ou même nom quand Apple n'a pas de flux public) : une seule ligne,
    // avec la pochette d'Apple si l'autre n'en a pas
    const norm = (t) => String(t || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, ' ').trim();
    const all = [...(a.value || []), ...(g.value || [])];
    // Pochette : celle d'Apple d'abord (à jour), même pour une émission dont le flux vient de gpodder.net (pochettes souvent anciennes)
    const artByName = new Map();
    for (const r of all) if (r.art && r.via !== 'gpodder' && !artByName.has(norm(r.title))) artByName.set(norm(r.title), r.art);
    for (const r of all) if (r.art && !artByName.has(norm(r.title))) artByName.set(norm(r.title), r.art);
    const withFeed = new Set(all.filter((r) => r.feedUrl).map((r) => norm(r.title)));
    for (const r of all) {
      if (!r.feedUrl) { const n = norm(r.title); if (withFeed.has(n) || seen.has(`t|${n}`)) continue; seen.add(`t|${n}`); results.push({ ...r, noFeed: true }); continue; }
      const k = feedKey(r.feedUrl); if (seen.has(k)) continue; seen.add(k);
      results.push({ ...r, art: artByName.get(norm(r.title)) || r.art || '' });
    }
    return { results: results.slice(0, 40), failed };
  });
  // Déjà suivi : la pochette du flux (celle de « Mes podcasts »)
  const mine = new Map(load().podcasts.map((p) => [feedKey(p.url), p]));
  return { results: out.results.map((r) => { const p = mine.get(feedKey(r.feedUrl)); return { ...r, subscribed: !!p, ...(p && p.hasImage ? { art: `/api/podcasts/art/${p.id}` } : {}) }; }), failed: out.failed };
}
/** Catégories d'Apple Podcasts (identifiants de genre d'Apple) ; leur nom est traduit dans le lecteur. */
const GENRES = [1324, 1489, 1487, 1488, 1303, 1533, 1301, 1310, 1321, 1304, 1545, 1309, 1318, 1512, 1502, 1305, 1483, 1314, 1511];
/** Podcasts les plus écoutés d'une catégorie (classement d'Apple), avec leur flux. Gardés 6 h. */
async function top(genre, cc) {
  const g = Number(genre);
  if (!GENRES.includes(g)) throw new PodcastError(400, i18n.t('server.invalid_request'));
  const c = country(cc);
  const out = await cached(`t|${c}|${g}`, TOP_TTL, async () => {
    let ids = [];
    try {
      const r = await axios.get(`https://itunes.apple.com/${c}/rss/toppodcasts/limit=50/genre=${g}/json`, { timeout: 12000, headers: UA });
      const data = typeof r.data === 'string' ? JSON.parse(r.data) : r.data;
      ids = asArray(data && data.feed && data.feed.entry).map((e) => e && e.id && e.id.attributes && e.id.attributes['im:id']).filter(Boolean);
    } catch (e) { log(`${i18n.t('log.podcast_search_failed_x_x', 'Apple (classement)', why(e))}`); }
    let list;
    try {
      // Classement indisponible : recherche d'Apple limitée à la catégorie
      list = ids.length ? await appleLookup(ids, c) : await apple('search', { term: 'podcast', media: 'podcast', entity: 'podcast', genreId: g, limit: 50, country: c });
    } catch (e) { throw new PodcastError(502, i18n.t('server.podcast_search_unreachable', `Apple Podcasts : ${why(e)}`)); }
    const rank = new Map(ids.map((id, i) => [String(id), i]));
    return list.filter((x) => x && x.feedUrl).sort((a, b) => (rank.get(String(a.collectionId)) ?? 999) - (rank.get(String(b.collectionId)) ?? 999)).map(fromApple);
  });
  const mine = new Set(load().podcasts.map((p) => feedKey(p.url)));
  return { genre: g, results: out.map((r) => ({ ...r, subscribed: mine.has(feedKey(r.feedUrl)) })) };
}

async function add(url, site) {
  const u0 = checkUrl(url);
  const d = load();
  const known = d.podcasts.find((p) => feedKey(p.url) === feedKey(u0));
  if (known) return summary(known);
  let found;
  try { found = await resolveFeed(u0); } catch (e) {
    // Flux d'un annuaire périmé (déplacé, remplacé par une page) : le flux est cherché sur le site de l'émission
    let s0 = null; try { s0 = site ? checkUrl(site) : null; } catch (x) { /* pas d'adresse de site valable */ }
    if (!s0) throw e;
    try { found = await resolveFeed(s0); } catch (x) { throw e; }
  }
  const { url: u, feed } = found;
  checkUrl(u);
  const id = hash(u, 12);
  const existing = d.podcasts.find((p) => p.id === id || feedKey(p.url) === feedKey(u));
  if (existing) return summary(existing);
  const now = new Date().toISOString();
  const pod = { id, url: u, title: feed.title || u, author: feed.author, description: feed.description, link: feed.link, addedAt: now, checkedAt: now, seenAt: now, episodes: [] };
  pod.episodes = mergeEpisodes(pod, feed.episodes); dirty.add(pod.id);
  pod.seenAt = new Date().toISOString(); // à l'abonnement, rien n'est « nouveau »
  pod.hasImage = await saveArt(pod, feed.image);
  load().podcasts.push(pod); save();
  return summary(pod);
}
/** Revérifie un podcast : nouveaux épisodes ajoutés, anciens gardés. Renvoie le nombre de nouveaux. */
async function refresh(id) {
  const pod = find(id);
  const before = new Set(pod.episodes.map((e) => e.id));
  try {
    const feed = await fetchFeed(pod.url, hostOf(pod.url));
    pod.episodes = mergeEpisodes(pod, feed.episodes); dirty.add(pod.id);
    Object.assign(pod, { title: feed.title || pod.title, author: feed.author || pod.author, description: feed.description || pod.description, error: null });
    if (!pod.hasImage && feed.image) pod.hasImage = await saveArt(pod, feed.image);
  } catch (e) { pod.error = e.message; pod.checkedAt = new Date().toISOString(); save(); throw e; }
  pod.checkedAt = new Date().toISOString(); save();
  return pod.episodes.filter((e) => !before.has(e.id)).length;
}
function find(id) {
  const pod = load().podcasts.find((p) => p.id === String(id));
  if (!pod) throw new PodcastError(404, i18n.t('server.podcast_not_found'));
  return pod;
}
const isNew = (pod, e) => Boolean(e.foundAt && pod.seenAt && e.foundAt > pod.seenAt && !(loadProgress()[e.id] || {}).done);
function summary(pod) {
  const latest = pod.episodes[0];
  return { id: pod.id, title: pod.title, author: pod.author, hasImage: !!pod.hasImage, count: pod.episodes.length, newCount: pod.episodes.filter((e) => isNew(pod, e)).length, latest: latest ? latest.date : null, error: pod.error || null };
}
function list() { return { podcasts: load().podcasts.map(summary).sort((a, b) => String(b.latest || '').localeCompare(String(a.latest || ''))) }; }
/**
 * Podcast et ses épisodes (par pages : offset, limit ≤ 200 ; total = nombre d'épisodes), avec la position d'écoute.
 * Ouvrir la première page fait passer ses nouveaux épisodes pour « vus ».
 */
function get(id, { offset = 0, limit = 0 } = {}) {
  const pod = find(id); const p = loadProgress();
  const from = Math.max(0, Number(offset) || 0);
  const n = Number(limit) > 0 ? Math.min(200, Number(limit)) : pod.episodes.length;
  const out = { ...summary(pod), url: pod.url, description: pod.description, link: pod.link, checkedAt: pod.checkedAt, total: pod.episodes.length, offset: from,
    episodes: pod.episodes.slice(from, from + n).map((e) => ({ id: e.id, title: e.title, description: e.description, date: e.date, duration: e.duration, size: e.size, isNew: isNew(pod, e), pos: (p[e.id] || {}).pos || 0, done: !!(p[e.id] || {}).done })) };
  if (!from) { pod.seenAt = new Date().toISOString(); save(); }
  return out;
}
function remove(id) {
  const pod = find(id); const d = load();
  d.podcasts = d.podcasts.filter((x) => x.id !== pod.id); save();
  const p = loadProgress(); for (const e of pod.episodes) delete p[e.id]; saveProgressSoon();
  for (const f of [pod.id, `${pod.id}.type`]) fs.rmSync(path.join(ART_DIR, f), { force: true });
  fs.rmSync(epFile(pod.id), { force: true });
  return { ok: true };
}
function setProgress(epId, pos, done) {
  const id = String(epId || '').slice(0, 40); if (!id) throw new PodcastError(400, i18n.t('server.podcast_not_found'));
  const p = loadProgress();
  p[id] = { pos: Math.max(0, Math.round(Number(pos) || 0)), done: done === true, at: Date.now() };
  saveProgressSoon();
  return { ok: true };
}
/** Fichier OPML (export d'une autre application) : chaque flux ajouté, un par un. */
async function importOpml(xml) {
  const urls = [...String(xml || '').matchAll(/xmlUrl\s*=\s*"([^"]+)"/gi)].map((m) => m[1].replace(/&amp;/g, '&')).slice(0, 300);
  if (!urls.length) throw new PodcastError(422, i18n.t('server.podcast_opml_empty'));
  const failed = []; let added = 0;
  for (const u of urls) { try { await add(u); added++; } catch (e) { failed.push({ url: u, error: e.message }); } }
  return { added, failed };
}
function episodeById(epId) {
  for (const pod of load().podcasts) { const e = pod.episodes.find((x) => x.id === String(epId)); if (e) return { pod, e }; }
  throw new PodcastError(404, i18n.t('server.podcast_not_found'));
}

// --- Lecture et pochettes -----------------------------------------------------------------------------------------
/** Fichier d'un épisode, relayé (requêtes Range comprises) ; `mp3=1` : converti, pour un format que l'appareil ne lit pas. */
function stream(req, res, epId) {
  let found; try { found = episodeById(epId); } catch (e) { return res.status(404).end(); }
  const name = `episode${(AUDIO_EXT.exec(found.e.url) || ['.mp3'])[0].replace(/\?$/, '')}`;
  let guard; try { guard = publicOnly(found.e.url, hostOf(found.pod.url)); } catch (e) { return res.status(404).end(); }
  if (req.query.mp3 === '1') return streamMp3(req, res, found.e.url, guard);
  return libraryStream.proxy(req, res, found.e.url, { 'User-Agent': 'MusicAmp (podcasts)' }, { name, guard });
}
/** Conversion : l'adresse finale est d'abord vérifiée ici (redirections), puis ffmpeg ne lit que du web et de vrais formats audio (ni liste, ni fichier local). */
const FF_LIMITS = ['-protocol_whitelist', 'http,https,tcp,tls,crypto', '-format_whitelist', 'mp3,aac,mov,mp4,m4a,3gp,3g2,mj2,ogg,flac,wav,aiff,matroska,webm'];
async function streamMp3(req, res, url, guard) {
  let finalUrl;
  try {
    const r = await axios.get(url, { ...guard, responseType: 'stream', timeout: 20000, headers: { 'User-Agent': 'MusicAmp (podcasts)' } });
    finalUrl = (r.request && r.request.res && r.request.res.responseUrl) || url; r.data.destroy();
  } catch (e) { return res.status(502).end(); }
  return libraryStream.mp3(req, res, finalUrl, {}, { limits: FF_LIMITS });
}
function art(req, res, id) {
  const file = path.join(ART_DIR, String(id).replace(/[^a-f0-9]/g, ''));
  if (!fs.existsSync(file)) return res.status(404).end();
  let type = 'image/jpeg'; try { type = fs.readFileSync(`${file}.type`, 'utf8') || type; } catch (e) { /* rien */ }
  sandboxProxied(res); // image venue d'un flux : jamais exécutée si elle est ouverte directement (SVG)
  res.set({ 'Content-Type': type, 'Cache-Control': 'private, max-age=604800' });
  return res.sendFile(file);
}

// --- Nouveaux épisodes chaque nuit --------------------------------------------------------------------------------
async function refreshAll() {
  let fresh = 0; let failed = 0;
  for (const pod of load().podcasts) { try { fresh += await refresh(pod.id); } catch (e) { failed++; } }
  if (fresh || failed) log(i18n.t('log.podcasts_checked', fresh, failed));
  return { fresh, failed };
}
/** Chaque nuit vers 4 h 40 (heure du serveur) ; rien à faire sans abonnement. */
function startSchedule() {
  const next = () => { const d = new Date(); d.setHours(4, 40, 0, 0); if (d <= new Date()) d.setDate(d.getDate() + 1); return d - new Date(); };
  const tick = () => { if (load().podcasts.length) refreshAll().catch(() => {}); setTimeout(tick, next()).unref(); };
  setTimeout(tick, next()).unref();
}

/** Routes : toutes derrière la connexion (comme le reste de /api). */
function registerRoutes(app) {
  const route = (fn) => async (req, res) => {
    try { res.json(await fn(req)); } catch (e) { res.status(e instanceof PodcastError ? e.status : 500).json({ error: e.message }); }
  };
  app.get('/api/podcasts', route(() => list()));
  app.get('/api/podcasts/search', route((req) => search(req.query.q, req.query.country)));
  app.get('/api/podcasts/genres', route(() => ({ genres: GENRES })));
  app.get('/api/podcasts/img', searchImage);
  app.get('/api/podcasts/top', route((req) => top(req.query.genre, req.query.country)));
  app.post('/api/podcasts', route((req) => add(req.body && req.body.url, req.body && req.body.site)));
  app.post('/api/podcasts/opml', route((req) => importOpml(req.body && req.body.opml)));
  app.post('/api/podcasts/progress', route((req) => setProgress(req.body && req.body.id, req.body && req.body.pos, req.body && req.body.done)));
  app.get('/api/podcasts/art/:id', (req, res) => art(req, res, req.params.id));
  app.get('/api/podcasts/:id', route((req) => get(req.params.id, { offset: req.query.offset, limit: req.query.limit })));
  app.post('/api/podcasts/:id/refresh', route(async (req) => ({ fresh: await refresh(req.params.id), podcast: summary(find(req.params.id)) })));
  app.delete('/api/podcasts/:id', route((req) => remove(req.params.id)));
}

module.exports = { registerRoutes, startSchedule, stream, refreshAll, _parseFeed: parseFeed, _feedLinksIn: feedLinksIn, _appleId: appleId, _feedKey: feedKey, _memo: memo, _reset() { db = null; progress = null; } };
