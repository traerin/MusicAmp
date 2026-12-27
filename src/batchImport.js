/**
 * Import par lot : une liste de recherches (texte ou lien), traitées plusieurs à la fois (réglable : 1 à 5, défaut 3).
 *
 * Chaque ligne suit le même chemin qu'une demande faite depuis la page d'accueil :
 *   recherche Soulseek -> sélection (recherche + replis) -> téléchargement.
 * Rien trouvé : la demande va dans « Échecs » (réessayée plus tard selon les réglages), comme pour toute recherche.
 *
 * - N lignes en même temps (« Recherches en parallèle », page Import par lot) : la recherche Soulseek d'une ligne prend souvent
 *   une minute ou plus, les traiter en parallèle accélère beaucoup le lot. Un téléchargement lancé ne bloque pas la ligne suivante.
 *   La file continue même si la page est fermée.
 * - La file est enregistrée (data/batch-import.json) : un redémarrage de l'application la reprend où elle en était.
 * - Soulseek déconnecté : la file attend la reconnexion (aucune ligne n'est perdue).
 * - Pause (bouton de la page) : aucune nouvelle ligne n'est prise ; les recherches déjà en cours se terminent, les téléchargements
 *   lancés continuent. La pause est gardée après un redémarrage ; « Reprendre » repart où la file en était.
 *
 * États d'une ligne : pending (en attente) · working (recherche en cours) · started (lancé : téléchargement en cours) · done (ajouté à la bibliothèque) ·
 *                     failed (aucune source : dans « Échecs ») · error (erreur) · cancelled (annulée).
 */
const i18n = require('./i18n');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { log } = require('./logger');
const { transition: setState, afterRestart } = require('./stateMachines'); // états : voir src/stateMachines.js
// Changement d'état d'une ligne : l'heure de sa fin (terminée, échouée, annulée) est notée (`endedAt`), pour que le
// lecteur n'affiche plus un échec au bout de quelques minutes (src/albumMissing.js)
const ENDS = new Set(['done', 'failed', 'error', 'cancelled']);
function transition(machine, entity, to) {
  setState(machine, entity, to);
  if (machine === 'batchItem') entity.endedAt = ENDS.has(to) ? Date.now() : null;
  return entity;
}
const { HttpError, sleep, plainSearchText } = require('./helpers');
const settings = require('./settingsStore');

const BATCH_FILE = process.env.BATCH_FILE || path.join(__dirname, '..', 'data', 'batch-import.json');
const MAX_ITEMS_PER_REQUEST = 1000; // par envoi (la page envoie les longues listes par paquets de 200) : pas de limite sur la liste elle-même
const LARGE_QUEUE = 1000;           // au-delà, l'enregistrement de la file est regroupé (au plus une écriture par seconde)
const STATE_PAGE = 300;             // lignes renvoyées à la page par défaut (la suite se charge au défilement)
const MAX_TEXT = 200;
const MAX_URL = 500;
const QUALITIES = ['greater', 'exact', 'lower'];
const MODES = ['track', 'album'];
const PAUSE_BETWEEN_ITEMS_MS = 500;
const OFFLINE_CHECK_MS = 30 * 1000;
const FINISHED = new Set(['started', 'done', 'failed', 'error', 'cancelled']);

let items = load();
let activeWorkers = 0; // lignes traitées en ce moment (une « tâche » par ligne en parallèle)
let stopRequested = false;
let lastOfflineLog = 0;
const concurrency = () => settings.getBatchSettings().concurrency;
const paused = () => settings.getBatchSettings().paused;

// -----------------------------------------------------------------------------
// Enregistrement
// -----------------------------------------------------------------------------

function load() {
  try {
    const parsed = JSON.parse(fs.readFileSync(BATCH_FILE, 'utf8'));
    // une ligne « en cours » au moment d'un arrêt n'a pas abouti : elle repart en attente
    return Array.isArray(parsed)
      ? parsed.filter((i) => i && typeof i.id === 'string').map((i) => (afterRestart('batchItem', i.status) !== i.status ? { ...i, status: afterRestart('batchItem', i.status), message: '' } : i))
      : [];
  } catch (err) {
    if (err.code !== 'ENOENT') log(`${i18n.t('log.batch_import_ignored_x_can_t', BATCH_FILE, err.message)}`);
    return [];
  }
}

let persistTimer = null;

/**
 * Enregistre la file. Petite file : tout de suite. Grande file (plusieurs Mo de JSON) : regroupé, au plus une écriture par
 * seconde, pour ne pas réécrire le fichier à chaque changement d'état d'une ligne.
 */
function persist() {
  if (items.length <= LARGE_QUEUE) { clearTimeout(persistTimer); persistTimer = null; return writeNow(); }
  if (!persistTimer) persistTimer = setTimeout(() => { persistTimer = null; writeNow(); }, 1000);
}

function writeNow() {
  try {
    fs.mkdirSync(path.dirname(BATCH_FILE), { recursive: true });
    const tmp = `${BATCH_FILE}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(items, null, 2));
    fs.renameSync(tmp, BATCH_FILE); // écriture atomique
  } catch (err) {
    log(`${i18n.t('log.batch_import_can_t_save_x', err.message)}`);
  }
}

// -----------------------------------------------------------------------------
// Validation des lignes reçues
// -----------------------------------------------------------------------------

const clean = (value, max) => (typeof value === 'string' ? value.replace(/\s+/g, ' ').trim().slice(0, max) : '');

function isHttpUrl(text) {
  try {
    const u = new URL(text);
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch (e) {
    return false;
  }
}

/** Texte affiché pour une ligne. */
function labelOf(item) {
  if (item.kind === 'url') return item.url;
  if (item.artist && (item.title || item.album)) return `${item.artist} – ${item.mode === 'album' ? (item.album || item.title) : (item.title || item.album)}`;
  return item.text;
}

/** Identité d'une ligne (pour ne pas la mettre deux fois en attente). */
const keyOf = (item) => [item.kind, item.mode, item.qualityMode, (item.kind === 'url' ? item.url : labelOf(item)).toLowerCase(), item.kind === 'pick' ? (item.pick.id || '') : ''].join('|');

/** Résultat de recherche choisi (carte) : champs nettoyés, ou null s'il est inutilisable. */
function normalizePick(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const type = MODES.includes(raw.type) ? raw.type : null;
  const title = clean(raw.title, MAX_TEXT);
  if (!type || !title) return null;
  const rawId = typeof raw.id === 'string' || typeof raw.id === 'number' ? String(raw.id).slice(0, 120) : '';
  const cover = clean(raw.cover, MAX_URL);
  const year = Number.isFinite(Number(raw.year)) && Number(raw.year) > 0 ? Number(raw.year) : null;
  return {
    type, title,
    artist: clean(raw.artist, MAX_TEXT),
    album: clean(raw.album, MAX_TEXT),
    id: rawId || null,
    year,
    cover: /^(https?:\/\/|\/)/.test(cover) ? cover : '',
    scOnly: raw.scOnly === true,
    fallbackQueries: (Array.isArray(raw.fallbackQueries) ? raw.fallbackQueries : []).map((t) => clean(t, MAX_TEXT)).filter(Boolean).slice(0, 3)
  };
}

/**
 * Normalise une ligne reçue du navigateur ; renvoie null si elle est inutilisable.
 * Forme attendue : { url } ou { text } ou { artist, title|album } (+ mode, qualityMode facultatifs).
 */
function normalizeItem(raw, defaults) {
  if (!raw || typeof raw !== 'object') return null;
  const mode = MODES.includes(raw.mode) ? raw.mode : defaults.mode;
  const qualityMode = QUALITIES.includes(raw.qualityMode) ? raw.qualityMode : defaults.qualityMode;
  const url = clean(raw.url, MAX_URL);
  const artist = clean(raw.artist, MAX_TEXT);
  const title = clean(raw.title, MAX_TEXT);
  const album = clean(raw.album, MAX_TEXT);
  const text = clean(raw.text, MAX_TEXT);

  let item;
  const pick = normalizePick(raw.pick);
  if (pick) {
    // Résultat choisi par l'utilisateur dans les propositions : même demande qu'une carte de la page d'accueil
    return {
      id: crypto.randomBytes(6).toString('hex'), kind: 'pick', pick,
      artist: pick.artist, title: pick.type === 'album' ? '' : pick.title, album: pick.type === 'album' ? (pick.album || pick.title) : pick.album,
      mode: pick.type, qualityMode, status: 'pending', message: '', createdAt: Date.now()
    };
  }
  if (url) {
    if (!isHttpUrl(url)) return null;
    item = { kind: 'url', url };
  } else if (artist && (title || album)) {
    item = { kind: 'text', artist, title, album };
  } else if (text) {
    item = isHttpUrl(text) ? { kind: 'url', url: text } : { kind: 'text', text };
  } else {
    return null;
  }
  // Morceau manquant d'un album (lecteur) : il prend les tags de cet album, quel que soit le fichier trouvé (voir trackTags)
  const slot = mode === 'track' && item.kind === 'text' ? normalizeSlot(raw.albumSlot) : null;
  return { id: crypto.randomBytes(6).toString('hex'), ...item, ...(slot ? { albumSlot: slot } : {}), mode, qualityMode, status: 'pending', message: '', createdAt: Date.now() };
}

/** Place du morceau dans son album : { album, albumArtist, year, track, trackCount } ou null. */
function normalizeSlot(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const album = clean(raw.album, MAX_TEXT);
  if (!album) return null;
  const n = (v, max) => (Number.isInteger(Number(v)) && Number(v) > 0 && Number(v) <= max ? Number(v) : null);
  return { album, albumArtist: clean(raw.albumArtist, MAX_TEXT), year: n(raw.year, 9999), track: n(raw.track, 999), trackCount: n(raw.trackCount, 999), albumDir: '' };
}

// -----------------------------------------------------------------------------
// Une ligne : recherche + sélection + téléchargement
// -----------------------------------------------------------------------------

function loadDownloader() {
  return require('./downloader'); // chargé à la demande : évite une dépendance circulaire au démarrage
}

/**
 * Prépare la demande d'une ligne : texte de recherche + métadonnées, au même format que les cartes de la page d'accueil.
 * Un lien est d'abord résolu (artiste, titre) ; en mode album, un lien ou un texte libre sont cherchés par mots (rawAlbum).
 */
async function buildRequest(item) {
  let artist = item.artist || '';
  let title = item.title || '';
  let album = item.album || '';
  let cover = '';
  let id = null;
  let year = null;
  let fromUrl = false;

  if (item.kind === 'pick') {
    const p = item.pick;
    const query = [p.artist, p.title].filter(Boolean).join(' ').trim();
    if (!query) throw new HttpError(400, i18n.t('server.empty_line'));
    return {
      query,
      mode: p.type,
      meta: {
        id: p.id, title: p.title, artist: p.artist, album: p.album || (p.type === 'album' ? p.title : ''), year: p.year,
        cover: p.cover || '/assets/placeholder.svg', scOnly: p.scOnly, fallbackQueries: p.fallbackQueries
      }
    };
  }

  if (item.kind === 'url') {
    const { resolveMetadata } = require('./metadata');
    const meta = await resolveMetadata({ url: item.url });
    artist = meta.artist || '';
    title = meta.title || '';
    album = meta.album || '';
    cover = meta.cover || '';
    id = meta.id || null;
    year = meta.year || null;
    fromUrl = true;
    if (!title && !album) throw new HttpError(400, i18n.t('server.no_readable_title_on_this_link'));
  }

  const isAlbum = item.mode === 'album';
  const name = isAlbum ? (album || title) : title;

  // Texte libre : cherché par mots, comme la carte « Chercher sur Soulseek »
  if (item.kind === 'text' && !artist) {
    return { query: item.text, mode: item.mode, meta: { id: null, title: '', artist: '', album: '', year: null, cover: '', scOnly: true, fallbackQueries: [], ...(isAlbum ? { rawAlbum: true } : {}) } };
  }

  const query = [artist, name].filter(Boolean).join(' ').trim();
  if (!query) throw new HttpError(400, i18n.t('server.empty_line'));

  // Album sans liste officielle de pistes (lien, ou artiste + album saisis) : recherche par mots du dossier
  if (isAlbum) {
    return { query, mode: 'album', meta: { id: null, title: '', artist: '', album: '', year: null, cover: '', scOnly: true, fallbackQueries: [], rawAlbum: true } };
  }
  return {
    query,
    mode: 'track',
    meta: { id: fromUrl ? id : null, title, artist, album, year, cover: cover || '/assets/placeholder.svg', fallbackQueries: [], ...(item.albumSlot ? { albumSlot: item.albumSlot } : {}) }
  };
}

async function processItem(item) {
  const downloader = loadDownloader();
  const request = await buildRequest(item);
  item.resolvedQuery = request.query;

  const { data: search } = await downloader.slskdApi.post('/api/v0/searches', { searchText: plainSearchText(request.query) });
  log(`${i18n.t('log.batch_import_x_x_x', request.query, request.mode, item.qualityMode)}`);
  const result = await downloader.autoDownloadWithFallback(String(search.id), {
    queueKind: 'retry', // import par lot : même réglage de file d'attente que les relances des échecs (Réglages › Téléchargements)
    mode: request.mode,
    qualityMode: item.qualityMode,
    meta: request.meta,
    officialTracks: []
  });

  if (result.success) {
    transition('batchItem', item, 'started');
    item.message = result.message || 'Téléchargement lancé.';
    item.downloadKey = result.downloadKey || null; // pour passer à « Téléchargé » (ou « Sans source ») à la fin du téléchargement
  } else if (result.failureId) {
    transition('batchItem', item, 'failed');
    item.message = result.message || 'Aucune source trouvée : ajoutée à « Échecs ».';
  } else {
    transition('batchItem', item, 'error');
    item.message = result.message || 'Erreur pendant la recherche.';
  }
}

/**
 * Message d'erreur compréhensible : dit QUI a refusé (slskd pour la recherche ou le téléchargement, ou le site d'un lien)
 * au lieu du seul « Request failed with status code 500 ».
 */
function describeError(err) {
  const status = err.response?.status;
  const body = err.response?.data;
  const detail = typeof body === 'string' ? body : (body && (body.message || body.title || body.error)) || '';
  const short = String(detail || '').replace(/\s+/g, ' ').trim().slice(0, 160);
  if (!status) return err.message || 'Erreur inconnue';
  const url = String(err.config?.url || '');
  let who;
  if (url.includes('/api/v0/transfers')) who = 'slskd a refusé le lancement du téléchargement';
  else if (url.includes('/api/v0/searches')) who = 'slskd a refusé la recherche';
  else if (url.includes('/api/v0/')) who = 'slskd a répondu une erreur';
  else {
    let host = '';
    try { host = new URL(url, err.config?.baseURL).hostname; } catch (e) { /* adresse illisible */ }
    who = host ? `le site ${host} a répondu une erreur` : 'erreur réseau';
  }
  return `${who} (HTTP ${status}${short ? ` : ${short}` : ''})`;
}

/**
 * Fin des téléchargements lancés par la file : la ligne passe de « Lancé » à « Ajouté », ou revient en « Sans source »
 * si le transfert a échoué (la demande est alors dans « Échecs »), ou « Annulée ».
 */
let downloadListenersReady = false;
function listenToDownloads() {
  if (downloadListenersReady) return;
  downloadListenersReady = true;
  const events = loadDownloader().downloadEvents;
  if (!events) return;
  const update = (key, apply) => {
    let changed = false;
    for (const i of items) {
      if (i.status === 'started' && i.downloadKey && i.downloadKey === key) { apply(i); changed = true; }
    }
    if (changed) persist();
  };
  events.on('finished', ({ key, quality, imported }) => update(key, (i) => {
    transition('batchItem', i, 'done');
    i.message = `Ajouté à la bibliothèque${quality ? ` (${quality})` : ''}${imported ? '' : ' — pas rangé par Beets : voir les logs'}.`;
    i.doneAt = Date.now();
  }));
  events.on('failed', ({ key, reason }) => update(key, (i) => {
    transition('batchItem', i, 'failed');
    i.message = `${reason || 'Transfert échoué'} : replacée dans « Échecs ».`;
  }));
  events.on('cancelled', ({ key }) => update(key, (i) => {
    transition('batchItem', i, 'cancelled');
    i.message = 'Téléchargement annulé.';
  }));

  // Filet de sécurité : ligne « Lancée » dont le téléchargement a disparu sans signaler sa fin (serveur redémarré
  // pendant le téléchargement, par exemple). Sans lui, elle resterait « Lancée » pour toujours.
  const isLost = typeof loadDownloader().lostDownloadWatch === 'function' ? loadDownloader().lostDownloadWatch() : null;
  if (isLost) {
    setInterval(() => {
      let changed = false;
      for (const i of items) {
        if (i.status !== 'started' || !isLost(i.downloadKey, i.finishedAt || i.createdAt)) continue;
        transition('batchItem', i, 'error');
        i.message = 'Le téléchargement s\'est arrêté sans aboutir (le serveur a sans doute redémarré) : « Réessayer les erreurs » le relance.';
        changed = true;
      }
      if (changed) persist();
    }, 60 * 1000).unref?.();
  }
}

/** Attend que Soulseek soit connecté (la file ne perd aucune ligne). Renvoie false si l'arrêt est demandé. */
async function waitForSoulseek() {
  const downloader = loadDownloader();
  for (;;) {
    if (stopRequested) return false;
    try {
      if (downloader.isSoulseekOnline(await downloader.getSoulseekState())) return true;
    } catch (e) { /* état illisible : on réessaie */ }
    if (Date.now() - lastOfflineLog > OFFLINE_CHECK_MS - 1000) { // un seul message pour toutes les tâches
      lastOfflineLog = Date.now();
      log(i18n.t('log.batch_import_paused_soulseek_isn_t'));
    }
    await sleep(OFFLINE_CHECK_MS);
  }
}

/**
 * Une « tâche » : prend la prochaine ligne en attente, la traite, recommence. Plusieurs tâches tournent en même temps
 * (autant que le réglage « Recherches en parallèle ») ; chacune s'arrête quand il n'y a plus rien à faire, ou quand le réglage
 * a été baissé.
 */
async function worker(n) {
  activeWorkers += 1;
  try {
    await sleep(n * 1500); // départs décalés : les recherches n'arrivent pas toutes à la même seconde sur slskd
    for (;;) {
      if (stopRequested || paused() || activeWorkers > concurrency()) break;
      if (!(await waitForSoulseek())) break;
      if (paused()) break; // mise en pause pendant l'attente de Soulseek
      const item = items.find((i) => i.status === 'pending'); // pris et marqué sans pause : deux tâches ne prennent jamais la même ligne
      if (!item) break;
      transition('batchItem', item, 'working');
      item.message = '';
      persist();
      try {
        await processItem(item);
      } catch (err) {
        transition('batchItem', item, 'error');
        item.message = describeError(err);
        log(`${i18n.t('log.batch_import_x_x', labelOf(item), item.message)}`);
      }
      if (item.status === 'working') transition('batchItem', item, 'error'); // garde-fou : jamais d'état bloqué
      item.finishedAt = Date.now();
      persist();
      await sleep(PAUSE_BETWEEN_ITEMS_MS);
    }
  } finally {
    activeWorkers -= 1;
    if (activeWorkers === 0) {
      const counts = summary();
      if (paused()) log(`${i18n.t('log.batch_import_paused_x_line_s', counts.pending)}`);
      else if (counts.pending === 0) log(`${i18n.t('log.batch_import_searches_finished_x_download', counts.started + counts.done, counts.failed, counts.error)}`);
    }
  }
}

/** Démarre les tâches manquantes (jusqu'au réglage, sans dépasser le nombre de lignes en attente). */
function runQueue() {
  listenToDownloads();
  stopRequested = false;
  if (paused()) return Promise.resolve(); // en pause : les lignes ajoutées attendent « Reprendre »
  const pending = items.filter((i) => i.status === 'pending').length;
  const missing = Math.min(concurrency() - activeWorkers, pending); // les tâches en cours ont déjà leur ligne : chaque ligne en attente peut en occuper une de plus
  for (let k = 0; k < missing; k += 1) worker(k).catch((err) => log(`${i18n.t('log.batch_import_x', err.message)}`));
  return Promise.resolve();
}

/** Met la file en pause (true) ou la reprend (false). Les lignes déjà en recherche se terminent. */
function setPaused(value) {
  const want = Boolean(value);
  if (want === paused()) return want;
  settings.update({ batch: { paused: want } });
  log(want ? `${i18n.t('server.batch_import_paused_x_line_s', summary().pending)}` : i18n.t('server.batch_import_queue_resumed'));
  if (!want) runQueue().catch((err) => log(`${i18n.t('log.batch_import_x', err.message)}`));
  return want;
}

/** Change le nombre de lignes traitées en même temps ; une hausse démarre aussitôt les tâches en plus. */
function setConcurrency(value) {
  settings.update({ batch: { concurrency: value } });
  runQueue();
  return concurrency();
}

// -----------------------------------------------------------------------------
// API du module
// -----------------------------------------------------------------------------

/**
 * Ajoute des lignes à la file et démarre le traitement.
 * @returns {{added: number, skipped: number, invalid: number}}
 */
function enqueue(rawItems, { mode = 'track', qualityMode = 'greater', from = '' } = {}) { // from : 'player' si demandé depuis le lecteur
  if (!Array.isArray(rawItems) || rawItems.length === 0) throw new HttpError(400, i18n.t('server.no_line_to_import'));
  if (rawItems.length > MAX_ITEMS_PER_REQUEST) throw new HttpError(400, `${i18n.t('server.too_many_lines_in_a_single', MAX_ITEMS_PER_REQUEST)}`);
  const defaults = {
    mode: MODES.includes(mode) ? mode : 'track',
    qualityMode: QUALITIES.includes(qualityMode) ? qualityMode : 'greater'
  };

  const waiting = new Set(items.filter((i) => i.status === 'pending' || i.status === 'working').map(keyOf));
  let added = 0;
  let skipped = 0;
  let invalid = 0;
  for (const raw of rawItems) {
    const item = normalizeItem(raw, defaults);
    if (!item) { invalid++; continue; }
    const key = keyOf(item);
    if (waiting.has(key)) { skipped++; continue; } // déjà en attente
    waiting.add(key);
    if (from === 'player') { item.from = 'player'; const n = nameOf(item); require('./playerDownloads').note(item.mode, n.artist, n.name); }
    items.push(item);
    added++;
  }
  if (added > 0) {
    persist();
    log(`${i18n.t('log.batch_import_x_line_s_added', added, skipped ? `, ${i18n.t('batch.x_already_waiting', skipped)}` : '', invalid ? `, ${invalid} invalide(s)` : '')}`);
    runQueue().catch((err) => log(`${i18n.t('log.batch_import_x', err.message)}`));
  }
  return { added, skipped, invalid };
}

function summary() {
  const counts = { pending: 0, working: 0, started: 0, done: 0, failed: 0, error: 0, cancelled: 0 };
  for (const i of items) counts[i.status] = (counts[i.status] || 0) + 1;
  return counts;
}

/**
 * État pour la page. Une longue file n'est pas renvoyée en entier : seulement les `limit` premières lignes (de l'état `filter`
 * s'il y en a un) ; `total` / `matching` disent combien il y en a en tout, pour afficher la suite au défilement.
 */
function state({ filter = 'all', limit = STATE_PAGE } = {}) {
  const wanted = filter && filter !== 'all' ? items.filter((i) => i.status === filter) : items;
  const n = Math.max(1, Math.min(Number.parseInt(limit, 10) || STATE_PAGE, 100000));
  return {
    running: activeWorkers > 0,
    paused: paused(),
    defaultQuality: require('./libraryProfiles').current().options.defaultQuality, // qualité proposée par défaut (profil actif)
    concurrency: concurrency(),
    counts: summary(),
    total: items.length,
    matching: wanted.length,
    items: wanted.slice(0, n).map((i) => ({
      id: i.id,
      label: labelOf(i),
      kind: i.kind,
      mode: i.mode,
      qualityMode: i.qualityMode,
      status: i.status,
      message: i.message || '',
      endedAt: i.endedAt || null,
      query: i.resolvedQuery || ''
    }))
  };
}

/**
 * Lignes pas encore lancées, au format de la page « Import par lot » (fichier .json à recharger plus tard) :
 * en attente, en cours de recherche, en erreur, et annulées avant d'avoir été lancées. Les lignes « Sans source » n'y sont pas :
 * elles sont déjà dans « Échecs », qui les réessaie. Un résultat choisi dans les propositions garde son choix (`pick`).
 */
function exportUnlaunched() {
  const unlaunched = items.filter((i) => ['pending', 'working', 'error'].includes(i.status) || (i.status === 'cancelled' && !i.downloadKey));
  return unlaunched.map((i) => {
    const out = { mode: i.mode, quality: i.qualityMode };
    if (i.kind === 'url') return { url: i.url, ...out };
    if (i.kind === 'pick') {
      const p = i.pick;
      return { artist: p.artist, ...(p.type === 'album' ? { album: p.album || p.title } : { title: p.title, album: p.album || '' }), ...out, mode: p.type, pick: p };
    }
    if (i.artist) return { artist: i.artist, ...(i.title ? { title: i.title } : {}), ...(i.album ? { album: i.album } : {}), ...out };
    return { text: i.text, ...out };
  });
}

// --- Page « Téléchargements » du lecteur (src/playerDownloads.js) ---
/** Artiste et nom d'une ligne ; texte libre ou lien : ce qui est tapé, ou la recherche faite d'après le lien. */
const nameOf = (i) => ({ artist: i.artist || '', name: (i.mode === 'album' ? i.album || i.title : i.title) || i.resolvedQuery || i.text || i.url || '' });
const rows = () => items.map((i) => ({ id: i.id, mode: i.mode, album: i.album || '', qualityMode: i.qualityMode, status: i.status, message: i.message || '', createdAt: i.createdAt, endedAt: i.endedAt || null, from: i.from || '', slot: Boolean(i.albumSlot), downloadKey: i.downloadKey || '', dismissed: Boolean(i.dismissed), ...nameOf(i) }));
function cancelOne(id) {
  const i = items.find((x) => x.id === id && x.status === 'pending');
  if (!i) return false;
  transition('batchItem', i, 'cancelled'); i.message = 'Annulée.'; persist();
  return true;
}
function dismiss(id) {
  const i = items.find((x) => x.id === id);
  if (!i) return false;
  i.dismissed = true; persist();
  return true;
}

/** Annule les lignes pas encore traitées (celle en cours se termine). */
function cancelPending() {
  let n = 0;
  for (const i of items) {
    if (i.status === 'pending') { transition('batchItem', i, 'cancelled'); i.message = 'Annulée.'; n++; }
  }
  if (n) persist();
  return n;
}

/** Retire de la liste les lignes terminées (lancées, sans source, en erreur, annulées). */
function clearFinished() {
  const before = items.length;
  items = items.filter((i) => !FINISHED.has(i.status));
  if (items.length !== before) persist();
  return before - items.length;
}

/** Remet en attente les lignes en erreur (ou sans source) et relance le traitement. */
function retryErrors() {
  let n = 0;
  for (const i of items) {
    if (i.status === 'error') { transition('batchItem', i, 'pending'); i.message = ''; n++; }
  }
  if (n) {
    persist();
    runQueue().catch((err) => log(`${i18n.t('log.batch_import_x', err.message)}`));
  }
  return n;
}

/** Au démarrage : reprend la file si des lignes attendaient. */
function resume() {
  listenToDownloads(); // des lignes « En téléchargement » d'avant le redémarrage peuvent encore se terminer
  if (items.some((i) => i.status === 'pending')) {
    if (paused()) { log(`${i18n.t('log.batch_import_paused_x_line_s_2', summary().pending)}`); return; }
    log(`${i18n.t('log.batch_import_queue_resumed_x_line', summary().pending)}`);
    runQueue().catch((err) => log(`${i18n.t('log.batch_import_x', err.message)}`));
  }
}

module.exports = { rows, cancelOne, dismiss, isPaused: () => paused(), enqueue, state, setConcurrency, setPaused, exportUnlaunched, cancelPending, clearFinished, retryErrors, resume, _internals: { normalizeItem, labelOf, buildRequest, describeError } };
