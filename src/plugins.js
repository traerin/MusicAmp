/**
 * Plugins : ajouter des fonctions ou changer l'apparence sans toucher au code de l'application.
 *
 * Pourquoi : quelqu'un qui modifie directement les fichiers de l'application doit refaire ses modifications à chaque mise
 * à jour. Un plugin vit dans son propre dossier, en dehors du code (plugins/, ignoré par Git et par les mises à jour) :
 * on met l'application à jour, les plugins restent, et ils continuent de marcher tant qu'ils passent par ce qui est
 * décrit ici (l'« API des plugins », numérotée : voir API_VERSION et docs/PLUGINS.md).
 *
 * Un plugin = un dossier plugins/<identifiant>/ avec :
 *   plugin.json   description : nom, version, auteur, numéro d'API, options affichées dans les Réglages, et les parties
 *                 ci-dessous (toutes facultatives)
 *   public/…      fichiers pour le navigateur (CSS, JavaScript, images) : les seuls servis au navigateur
 *   server.js     code côté serveur : événements, filtres (modifier une décision), actions, commandes Telegram, adresses d'API
 *
 * Activation : Réglages > Plugins (un plugin ajouté est désactivé tant qu'on ne l'a pas activé). La partie navigateur
 * s'applique au prochain chargement de page ; la partie serveur au prochain redémarrage (du code Node déjà chargé ne
 * peut pas être retiré proprement). Une erreur dans un plugin est écrite dans les logs et n'arrête jamais l'application.
 *
 * Sécurité : la partie serveur d'un plugin peut tout faire dans le conteneur (lire les réglages, les mots de passe, la
 * bibliothèque). Rien ne s'installe depuis le site : il faut copier le dossier sur le serveur, et l'activer.
 */
const i18n = require('./i18n');
const fs = require('fs');
const path = require('path');
const express = require('express');
const { log } = require('./logger');

/** Version de l'API des plugins. Augmente seulement quand un changement peut casser un plugin existant. */
const API_VERSION = 1;

const PLUGINS_DIR = process.env.PLUGINS_DIR || path.join(__dirname, '..', 'plugins');
const DATA_DIR = path.join(__dirname, '..', 'data');
const STATE_FILE = process.env.PLUGINS_STATE_FILE || path.join(DATA_DIR, 'plugins.json');
const PLUGIN_DATA_DIR = process.env.PLUGINS_DATA_DIR || path.join(DATA_DIR, 'plugins');

const ID = /^[a-z0-9][a-z0-9-]{0,47}$/;
const MAX_MANIFEST_BYTES = 64 * 1024;

/**
 * Événements auxquels un plugin peut réagir (serveur : plugin.on ; navigateur : app.on pour ceux de BROWSER_EVENTS).
 * Les données de chacun sont décrites dans docs/PLUGINS.md.
 */
const EVENTS = [
  'app:ready',          // l'application a démarré
  'request:created',    // une demande de téléchargement arrive (site, Telegram, API, import par lot, plugin)
  'download:started',   // une source a été choisie, le transfert démarre
  'download:completed', // un album ou un titre vient d'être rangé dans la bibliothèque
  'download:failed',    // une recherche n'a rien donné (elle sera réessayée)
  'plex:scan',          // un scan de la bibliothèque Plex vient d'être demandé
  'library:scan',       // un scan de la bibliothèque (Plex, Jellyfin ou Navidrome) vient d'être demandé
  'set:analyzed',       // la reconnaissance des morceaux d'un set est terminée
  'library:deleted',    // des fichiers ont été supprimés de la bibliothèque
  'library:moved',      // des fichiers ont été déplacés vers un autre profil
  'tool:finished'       // un outil de la page Outils vient de finir (analyse ou réparation)
];
/** Événements aussi envoyés aux navigateurs ouverts (pour app.on côté navigateur). */
const BROWSER_EVENTS = new Set(['request:created', 'download:started', 'download:completed', 'download:failed', 'set:analyzed', 'library:deleted', 'library:moved']);

/**
 * Filtres : le plugin peut changer une décision de l'application. Chaque filtre reçoit la valeur (déjà passée par les
 * plugins précédents) et renvoie la nouvelle ; une erreur ou une valeur invalide laisse la valeur inchangée.
 *   sync  : appelé au milieu d'un calcul (des milliers de fois par recherche) : la fonction doit répondre tout de suite
 *   async : la fonction peut attendre (async / Promise), dans la limite de timeoutMs
 */
const FILTERS = {
  'search:query': { async: true, timeoutMs: 3000, valid: (v) => typeof v === 'string' && v.trim() !== '' },
  'source:accept': { async: false, valid: (v) => typeof v === 'boolean' },
  'source:score': { async: false, valid: (v) => typeof v === 'number' && Number.isFinite(v) },
  'import:before': { async: true, timeoutMs: 120000, valid: () => true } // attendu avant Beets ; la valeur renvoyée est ignorée
};

/** Fichiers que le navigateur peut recevoir depuis public/ d'un plugin. */
const BROWSER_TYPES = {
  '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.woff2': 'font/woff2', '.woff': 'font/woff', '.ttf': 'font/ttf', '.otf': 'font/otf',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif', '.avif': 'image/avif', '.svg': 'image/svg+xml'
};
/** Types d'options qu'un plugin peut déclarer dans plugin.json (« settings »). */
const SETTING_TYPES = ['text', 'password', 'number', 'checkbox', 'select', 'textarea'];

let io = null; // Socket.IO, pour envoyer les événements aux navigateurs (voir setIo)

// =============================================================================
// ÉTAT : plugins activés (data/plugins.json)
// =============================================================================

let enabledIds = null; // Set des identifiants activés

function loadState() {
  if (enabledIds) return enabledIds;
  try {
    const data = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
    enabledIds = new Set((Array.isArray(data.enabled) ? data.enabled : []).filter((id) => ID.test(id)));
  } catch (err) {
    enabledIds = new Set();
  }
  return enabledIds;
}

function saveState() {
  writeJson(STATE_FILE, { enabled: [...loadState()].sort() });
}

/** Écriture sûre : fichier temporaire puis renommage (jamais de fichier à moitié écrit). */
function writeJson(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(`${file}.tmp`, JSON.stringify(data, null, 2), { mode: 0o600 }); // un réglage de plugin peut être une clé
  fs.renameSync(`${file}.tmp`, file);
}

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (err) { return fallback; }
}

// =============================================================================
// DÉCOUVERTE : lecture des dossiers et des plugin.json
// =============================================================================

const text = (value, max) => (typeof value === 'string' ? value.trim().slice(0, max) : '');

/** Chemin relatif sûr (pas de « .. », pas de chemin absolu) ; null sinon. */
function safeRelative(file) {
  const value = String(file || '').replace(/\\/g, '/');
  if (!value || value.startsWith('/') || value.split('/').some((part) => part === '..' || part === '')) return null;
  return value;
}

/** Options déclarées dans plugin.json (« settings ») : liste vérifiée ; les problèmes vont dans `problems`. */
function readSettingFields(list, problems) {
  if (list === undefined) return [];
  if (!Array.isArray(list)) { problems.push('plugin.json : « settings » doit être une liste.'); return []; }
  const fields = [];
  for (const raw of list.slice(0, 40)) {
    const key = text(raw && raw.key, 40);
    const type = SETTING_TYPES.includes(raw && raw.type) ? raw.type : 'text';
    if (!/^[a-zA-Z][\w-]*$/.test(key) || fields.some((f) => f.key === key)) { problems.push(`plugin.json : option « ${String(raw && raw.key).slice(0, 40)} » : « key » manquant, invalide ou en double.`); continue; }
    const field = { key, type, label: text(raw.label, 80) || key, help: text(raw.help, 300), placeholder: text(raw.placeholder, 120) };
    if (type === 'select') {
      field.options = (Array.isArray(raw.options) ? raw.options : []).slice(0, 50)
        .map((o) => (typeof o === 'object' && o ? { value: String(o.value ?? ''), label: text(o.label, 80) || String(o.value ?? '') } : { value: String(o), label: String(o) }));
      if (!field.options.length) { problems.push(`plugin.json : option « ${key} » : « options » vide.`); continue; }
    }
    if (type === 'number') { field.min = Number.isFinite(raw.min) ? raw.min : null; field.max = Number.isFinite(raw.max) ? raw.max : null; }
    field.default = normalizeSetting(field, raw.default, emptyValue(field));
    fields.push(field);
  }
  return fields;
}

/** Valeur d'une option sans valeur par défaut déclarée. */
function emptyValue(field) {
  if (field.type === 'checkbox') return false;
  if (field.type === 'number') return null;
  if (field.type === 'select') return field.options[0].value;
  return '';
}

/** Valeur d'option convertie dans son type ; `fallback` si elle n'est pas valable. */
function normalizeSetting(field, value, fallback) {
  switch (field.type) {
    case 'checkbox': return typeof value === 'boolean' ? value : fallback;
    case 'number': {
      const n = typeof value === 'number' ? value : (typeof value === 'string' && value.trim() !== '' ? Number(value) : NaN);
      if (!Number.isFinite(n)) return fallback;
      if (field.min !== null && n < field.min) return fallback;
      if (field.max !== null && n > field.max) return fallback;
      return n;
    }
    case 'select': return value !== undefined && value !== null && field.options.some((o) => o.value === String(value)) ? String(value) : fallback;
    default: return typeof value === 'string' ? value.slice(0, field.type === 'textarea' ? 20000 : 2000) : fallback;
  }
}

/** Lit et vérifie un dossier de plugin. Ne lance jamais d'exception : les problèmes sont dans `problems`. */
function readPlugin(id) {
  const dir = path.join(PLUGINS_DIR, id);
  const plugin = { id, dir, name: id, version: '', description: '', author: '', homepage: '', api: null, css: [], js: [], server: null, settings: [], problems: [] };
  let manifest;
  try {
    const stat = fs.statSync(path.join(dir, 'plugin.json'));
    if (stat.size > MAX_MANIFEST_BYTES) throw new Error('fichier trop gros');
    manifest = JSON.parse(fs.readFileSync(path.join(dir, 'plugin.json'), 'utf8'));
    if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) throw new Error('ce n\'est pas un objet JSON');
  } catch (err) {
    plugin.problems.push(err.code === 'ENOENT' ? 'plugin.json manquant.' : `plugin.json illisible : ${err.message}`);
    return plugin;
  }
  plugin.name = text(manifest.name, 80) || id;
  plugin.version = text(manifest.version, 30);
  plugin.description = text(manifest.description, 300);
  plugin.author = text(manifest.author, 80);
  plugin.homepage = /^https?:\/\//i.test(text(manifest.homepage, 300)) ? text(manifest.homepage, 300) : '';
  plugin.api = Number.isInteger(manifest.api) ? manifest.api : null;
  if (plugin.api === null) plugin.problems.push('plugin.json : « api » manquant (numéro de l\'API des plugins visée, par exemple 1).');
  else if (plugin.api > API_VERSION) plugin.problems.push(`Prévu pour une version plus récente de l'application (API ${plugin.api}, celle-ci propose l'API ${API_VERSION}) : mets l'application à jour.`);
  else if (plugin.api < 1) plugin.problems.push('plugin.json : « api » invalide.');

  // Navigateur : fichiers de public/, chargés dans cet ordre sur toutes les pages
  const browser = manifest.browser && typeof manifest.browser === 'object' ? manifest.browser : {};
  for (const [kind, ext] of [['css', '.css'], ['js', '.js']]) {
    for (const file of Array.isArray(browser[kind]) ? browser[kind].slice(0, 20) : []) {
      const rel = safeRelative(file);
      if (!rel || path.extname(rel).toLowerCase() !== ext) { plugin.problems.push(`browser.${kind} : « ${String(file).slice(0, 80)} » n'est pas un fichier ${ext} de public/.`); continue; }
      if (!fs.existsSync(path.join(dir, 'public', rel))) { plugin.problems.push(`Fichier introuvable : public/${rel}`); continue; }
      plugin[kind].push(rel);
    }
  }
  // Serveur
  if (manifest.server !== undefined) {
    const rel = safeRelative(manifest.server);
    if (!rel || path.extname(rel) !== '.js' || rel.startsWith('public/')) plugin.problems.push('plugin.json : « server » doit être un fichier .js du plugin, hors de public/.');
    else if (!fs.existsSync(path.join(dir, rel))) plugin.problems.push(`Fichier introuvable : ${rel}`);
    else plugin.server = rel;
  }
  plugin.settings = readSettingFields(manifest.settings, plugin.problems);
  return plugin;
}

/** Tous les plugins du dossier (ce qui commence par « _ » ou « . » est ignoré, comme pour les thèmes). */
function discover() {
  let names = [];
  try { names = fs.readdirSync(PLUGINS_DIR, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name); } catch (err) { /* pas de dossier plugins/ : aucun plugin */ }
  return names.filter((name) => ID.test(name)).sort().map(readPlugin);
}

const findPlugin = (id) => (ID.test(String(id || '')) ? discover().find((p) => p.id === id) || null : null);
const isUsable = (plugin) => plugin.problems.length === 0;
const isEnabled = (id) => loadState().has(id);

// =============================================================================
// OPTIONS DES PLUGINS (Réglages > Plugins) : data/plugins/<id>.settings.json
// =============================================================================

const settingsFile = (id) => path.join(PLUGIN_DATA_DIR, `${id}.settings.json`);

/** Valeurs des options d'un plugin, complétées par leurs valeurs par défaut. */
function settingValues(plugin) {
  const saved = readJson(settingsFile(plugin.id), {});
  const values = {};
  for (const field of plugin.settings) values[field.key] = normalizeSetting(field, saved[field.key], field.default);
  return values;
}

/** Enregistre les options envoyées par la page Réglages. Mot de passe laissé vide : on garde l'ancien. */
function saveSettingValues(plugin, incoming) {
  const saved = readJson(settingsFile(plugin.id), {});
  const next = {};
  for (const field of plugin.settings) {
    const value = incoming && Object.prototype.hasOwnProperty.call(incoming, field.key) ? incoming[field.key] : undefined;
    if (field.type === 'password' && (value === undefined || value === '')) { if (saved[field.key]) next[field.key] = saved[field.key]; continue; }
    if (value === undefined) { if (saved[field.key] !== undefined) next[field.key] = saved[field.key]; continue; }
    if (field.type === 'number' && (value === '' || value === null)) continue; // champ vidé : valeur par défaut
    const normalized = normalizeSetting(field, value, undefined);
    if (normalized === undefined) throw Object.assign(new Error(`« ${field.label} » : valeur invalide.`), { status: 400 });
    next[field.key] = normalized;
  }
  writeJson(settingsFile(plugin.id), next);
  return next;
}

/** Ce que la page Réglages (et le navigateur) peut voir : les mots de passe sont remplacés par « déjà renseigné ». */
function publicSettings(plugin) {
  const values = settingValues(plugin);
  const out = {};
  for (const field of plugin.settings) out[field.key] = field.type === 'password' ? '' : values[field.key];
  const secretsSet = plugin.settings.filter((f) => f.type === 'password' && values[f.key]).map((f) => f.key);
  return { values: out, secretsSet };
}

// =============================================================================
// PARTIE SERVEUR : chargement au démarrage, événements, filtres, actions
// =============================================================================

/** id -> { plugin, router, handlers: Map(event -> [fn]), filters: Map(nom -> [fn]), commands: Map, timers: [], error } */
const loaded = new Map();
/** Plugin serveur actif : chargé sans erreur et toujours activé (le désactiver coupe tout de suite ses adresses, événements, filtres). */
const activeEntry = (id) => {
  const entry = loaded.get(id);
  return entry && !entry.error && isEnabled(id) ? entry : null;
};
const activeEntries = () => [...loaded.keys()].map(activeEntry).filter(Boolean);

/** Une erreur répétée (un filtre appelé des milliers de fois) n'est écrite qu'une fois par minute. */
const lastErrorAt = new Map();
function reportError(id, where, err) {
  const key = `${id}|${where}`;
  if (Date.now() - (lastErrorAt.get(key) || 0) < 60000) return;
  lastErrorAt.set(key, Date.now());
  log(`${i18n.t('log.plugin_x_x_x', id, where, err && err.message ? err.message : err)}`);
}

/** Réglages libres du plugin (data/plugins/<id>.json) : petit stockage clé -> valeur. */
function createStore(id) {
  const file = path.join(PLUGIN_DATA_DIR, `${id}.json`);
  let values = null;
  const read = () => { if (!values) values = readJson(file, {}) || {}; return values; };
  return {
    get: (key, fallback) => (Object.prototype.hasOwnProperty.call(read(), key) ? read()[key] : fallback),
    all: () => JSON.parse(JSON.stringify(read())),
    set(key, value) { read()[key] = value; writeJson(file, values); }
  };
}

const withTimeout = (promise, ms, what) => Promise.race([
  promise,
  new Promise((resolve, reject) => setTimeout(() => reject(new Error(`${what} : pas de réponse après ${Math.round(ms / 1000)} s`)), ms).unref?.())
]);

/** Ce que reçoit la fonction exportée par server.js. Tout le reste de l'application est hors contrat (peut changer). */
function createContext(plugin, entry) {
  const prefix = `🧩 [${plugin.name}]`;
  const pluginLog = (message) => log(`${prefix} ${message}`);
  return Object.freeze({
    id: plugin.id,
    apiVersion: API_VERSION,
    log: pluginLog,
    /** Routeur Express monté sur /api/plugin/<id>/ (derrière la connexion du site, comme le reste de l'API). */
    router: entry.router,

    /** Réagir à un événement (voir EVENTS). */
    on(event, handler) {
      if (!EVENTS.includes(event)) throw new Error(`Événement inconnu : « ${event} » (connus : ${EVENTS.join(', ')}).`);
      if (typeof handler !== 'function') throw new Error('on(événement, fonction) : la fonction manque.');
      if (!entry.handlers.has(event)) entry.handlers.set(event, []);
      entry.handlers.get(event).push(handler);
    },

    /** Changer une décision de l'application (voir FILTERS). */
    filter(name, fn) {
      if (!FILTERS[name]) throw new Error(`Filtre inconnu : « ${name} » (connus : ${Object.keys(FILTERS).join(', ')}).`);
      if (typeof fn !== 'function') throw new Error('filter(nom, fonction) : la fonction manque.');
      if (!entry.filters.has(name)) entry.filters.set(name, []);
      entry.filters.get(name).push(fn);
    },

    /** Réglages libres du plugin, conservés entre les redémarrages et les mises à jour. */
    store: createStore(plugin.id),

    /** Options du plugin, celles déclarées dans plugin.json et réglées dans Réglages > Plugins (relues à chaque appel). */
    settings: Object.freeze({
      get: (key) => settingValues(findPlugin(plugin.id) || plugin)[key],
      all: () => settingValues(findPlugin(plugin.id) || plugin)
    }),

    /** Dossier où le plugin peut écrire ses propres fichiers (créé au besoin). */
    get dataDir() {
      const dir = path.join(PLUGIN_DATA_DIR, plugin.id);
      fs.mkdirSync(dir, { recursive: true });
      return dir;
    },

    /** Lance `fn` régulièrement (au moins toutes les minutes ; arrêté si le plugin est désactivé). */
    every(ms, fn) {
      if (!(Number(ms) >= 60000)) throw new Error('every(ms, fonction) : 60000 ms (1 minute) au minimum.');
      if (typeof fn !== 'function') throw new Error('every(ms, fonction) : la fonction manque.');
      const timer = setInterval(() => {
        if (!activeEntry(plugin.id)) return;
        Promise.resolve().then(fn).catch((err) => reportError(plugin.id, 'every', err));
      }, Number(ms));
      timer.unref?.();
      entry.timers.push(timer);
    },

    /** Demander un téléchargement, comme le bouton du site. Renvoie { success, message }. */
    downloads: Object.freeze({
      request: (request) => requestDownload(plugin, request)
    }),

    /** Telegram : envoyer un message, ajouter une commande (ex. /stats). */
    telegram: Object.freeze({
      send: (message, options = {}) => sendTelegram(message, options),
      command(name, { description = '', run } = {}) {
        const clean = String(name || '').replace(/^\//, '').toLowerCase();
        if (!/^[a-z][a-z0-9_]{0,31}$/.test(clean)) throw new Error(`telegram.command : nom « ${name} » invalide (lettres minuscules, chiffres, « _ »).`);
        if (RESERVED_COMMANDS.has(clean)) throw new Error(`telegram.command : /${clean} est réservée à l'application.`);
        if (typeof run !== 'function') throw new Error('telegram.command(nom, { run }) : la fonction run manque.');
        entry.commands.set(clean, { description: text(description, 200), run });
      }
    }),

    /**
     * Page Outils : ajouter un outil (carte, champs, actions, console, compte rendu, vue « Résultat »), ou changer un outil
     * existant (textes, ou commande lancée). La commande d'un outil est lancée comme celles de l'application : sortie en
     * direct, une seule à la fois, refusée pendant un téléchargement si elle modifie. Voir docs/PLUGINS.md.
     */
    tools: Object.freeze({
      add: (def) => require('./tools').registerPluginTool(plugin.id, plugin.name, def),
      override: (toolId, patch) => require('./tools').overrideTool(plugin.id, toolId, patch),
      /** Commande « node <fichier du plugin> <arguments> » (le fichier doit être dans le dossier du plugin). */
      node(file, args = [], extra = {}) {
        const dir = path.join(PLUGINS_DIR, plugin.id);
        const full = path.resolve(dir, String(file || ''));
        if (!full.startsWith(dir + path.sep) || !fs.existsSync(full)) throw new Error(`tools.node : « ${file} » introuvable dans le dossier du plugin.`);
        return { cmd: process.execPath, args: [full, ...args.map(String)], ...extra };
      }
    }),

    /** Mail (serveur d'envoi de Réglages > Téléchargements). Sans « to » : les destinataires du résumé des échecs. */
    mail: Object.freeze({
      send: (mail) => sendMail(mail)
    })
  });
}

/** Charge la partie serveur des plugins activés. Appelé une fois, au démarrage, avant les routes de repli. */
async function loadServerPlugins() {
  for (const plugin of discover()) {
    if (!plugin.server || !isEnabled(plugin.id) || !isUsable(plugin)) continue;
    const entry = { plugin, router: express.Router(), handlers: new Map(), filters: new Map(), commands: new Map(), timers: [], error: null };
    loaded.set(plugin.id, entry);
    try {
      const exported = require(path.join(plugin.dir, plugin.server));
      const setup = typeof exported === 'function' ? exported : exported && typeof exported.setup === 'function' ? exported.setup : null;
      if (!setup) throw new Error(`${plugin.server} doit exporter une fonction (module.exports = (plugin) => { … }).`);
      await setup(createContext(plugin, entry));
      log(`${i18n.t('log.plugin_loaded_x_x', plugin.name, plugin.version ? ` ${plugin.version}` : '')}`);
    } catch (err) {
      entry.error = err.message;
      entry.handlers.clear(); entry.filters.clear(); entry.commands.clear();
      entry.timers.forEach(clearInterval);
      log(`${i18n.t('log.plugin_x_error_while_loading_it', plugin.name, err.stack || err.message)}`);
    }
  }
}

/** Socket.IO de l'application : les événements de BROWSER_EVENTS sont aussi envoyés aux navigateurs. */
function setIo(socketServer) { io = socketServer; }

/**
 * Prévient les plugins d'un événement. Ne bloque jamais l'appelant et n'échoue jamais : chaque plugin reçoit sa propre
 * copie des données, et ses erreurs vont dans les logs.
 */
function emit(event, payload = {}) {
  setImmediate(() => {
    if (io && BROWSER_EVENTS.has(event) && loadState().size) io.emit('plugin_event', { event, data: payload }); // seulement s'il y a des plugins activés
    for (const entry of activeEntries()) {
      for (const handler of entry.handlers.get(event) || []) {
        let copy;
        try { copy = JSON.parse(JSON.stringify(payload)); } catch (err) { copy = {}; }
        Promise.resolve().then(() => handler(copy)).catch((err) => reportError(entry.plugin.id, `événement ${event}`, err));
      }
    }
  });
}

/** Y a-t-il au moins un plugin actif qui utilise ce filtre ? (évite tout travail quand il n'y en a pas) */
const hasFilter = (name) => activeEntries().some((entry) => entry.filters.has(name));

/** Filtre synchrone : chaque plugin reçoit la valeur rendue par le précédent. */
function applyFilterSync(name, value, info) {
  if (!loaded.size) return value;
  let current = value;
  for (const entry of activeEntries()) {
    for (const fn of entry.filters.get(name) || []) {
      try {
        const next = fn(current, info);
        if (next && typeof next.then === 'function') { reportError(entry.plugin.id, `filtre ${name}`, new Error('ce filtre doit répondre tout de suite (pas de async / Promise)')); continue; }
        if (FILTERS[name].valid(next)) current = next;
      } catch (err) {
        reportError(entry.plugin.id, `filtre ${name}`, err);
      }
    }
  }
  return current;
}

/** Filtre asynchrone : idem, chaque plugin peut attendre (dans la limite du filtre). */
async function applyFilter(name, value, info) {
  if (!loaded.size) return value;
  let current = value;
  for (const entry of activeEntries()) {
    for (const fn of entry.filters.get(name) || []) {
      try {
        const next = await withTimeout(Promise.resolve().then(() => fn(current, info)), FILTERS[name].timeoutMs, `filtre ${name}`);
        if (next !== undefined && FILTERS[name].valid(next)) current = next;
      } catch (err) {
        reportError(entry.plugin.id, `filtre ${name}`, err);
      }
    }
  }
  return current;
}

// ---------- Actions données aux plugins ----------

const QUALITIES = ['greater', 'exact', 'lower'];

async function requestDownload(plugin, request = {}) {
  const kind = request.kind === 'album' ? 'album' : 'track';
  const artist = text(request.artist, 200);
  const title = text(request.title, 300);
  const album = text(request.album, 300);
  const query = text(request.query, 300) || [artist, kind === 'album' ? (album || title) : title].filter(Boolean).join(' ');
  if (!query) throw new Error('downloads.request : il faut au moins « query », ou « artist » et « title ».');
  const qualityMode = QUALITIES.includes(request.quality) ? request.quality : 'greater';
  const downloader = require('./downloader');
  const searchId = await downloader.startSlskdSearch(query);
  const meta = { artist, title: kind === 'album' ? (album || title) : title, album, ...(request.id ? { id: String(request.id) } : {}) };
  log(`${i18n.t('log.x_download_requested_x', plugin.name, query)}`);
  return downloader.autoDownloadWithFallback(String(searchId), {
    mode: kind, qualityMode, meta, searchText: query, origin: `plugin:${plugin.id}`,
    // Album sans identifiant de catalogue : pas de liste officielle des pistes, recherche par les mots (comme « Chercher directement »)
    rawAlbum: kind === 'album' && !request.id
  });
}

async function sendTelegram(message, { chatId } = {}) {
  const bot = require('./telegramBot');
  if (!bot.isBotActive()) throw new Error('telegram.send : le bot Telegram n\'est pas actif.');
  const to = chatId ? [String(chatId)] : require('./settingsStore').getTelegramChatIds();
  if (!to.length) throw new Error('telegram.send : aucune discussion autorisée dans Réglages › Sécurité › Telegram (ou donne chatId).');
  for (const id of to) await bot.sendTelegramText(id, String(message).slice(0, 4000));
  return to.length;
}

async function sendMail({ to, subject, text: body, html } = {}) {
  const settings = require('./settingsStore');
  const mailer = require('./mailer');
  if (!mailer.isConfigured()) throw new Error('mail.send : envoi de mails non configuré (Réglages › Téléchargements › Résumé des échecs).');
  const recipients = to ? (Array.isArray(to) ? to : [to]) : settings.parseEmails(settings.getDigestSettings().email || '');
  if (!recipients.length) throw new Error('mail.send : aucun destinataire (donne « to », ou renseigne l\'adresse du résumé des échecs).');
  if (!subject || !body) throw new Error('mail.send : « subject » et « text » sont obligatoires.');
  await mailer.sendMail({ to: recipients, subject: String(subject).slice(0, 200), text: String(body), ...(html ? { html: String(html) } : {}) });
}

// ---------- Commandes Telegram ----------

/** Commandes de l'application elle-même : un plugin ne peut pas les prendre. */
const RESERVED_COMMANDS = new Set(['start', 'help', 'aide', 'settings']);

/** Commandes des plugins actifs : [{ command, description, plugin }]. */
function telegramCommands() {
  const list = [];
  for (const entry of activeEntries()) for (const [command, c] of entry.commands) list.push({ command, description: c.description || entry.plugin.name, plugin: entry.plugin.id });
  return list;
}

/**
 * Message Telegram commençant par « / » : exécute la commande d'un plugin, si elle existe.
 * @returns {Promise<string|null>} la réponse à envoyer ('' si le plugin a répondu lui-même), null si aucune commande ne correspond
 */
async function runTelegramCommand(textMessage, { chatId, user }) {
  const match = String(textMessage || '').match(/^\/([a-zA-Z][\w]*)(?:@\w+)?(?:\s+([\s\S]*))?$/);
  if (!match) return null;
  const name = match[1].toLowerCase();
  for (const entry of activeEntries()) {
    const command = entry.commands.get(name);
    if (!command) continue;
    try {
      const reply = await withTimeout(Promise.resolve().then(() => command.run((match[2] || '').trim(), { chatId: String(chatId), user })), 30000, `commande /${name}`);
      return reply === undefined || reply === null ? '' : String(reply).slice(0, 4000);
    } catch (err) {
      reportError(entry.plugin.id, `commande /${name}`, err);
      return `⚠️ La commande /${name} a échoué (détails dans les logs).`;
    }
  }
  return null;
}

// =============================================================================
// ROUTES : liste, activation et options (Réglages), fichiers navigateur, API des plugins
// =============================================================================

/** Description d'un plugin pour la page Réglages. */
function describe(plugin) {
  const entry = loaded.get(plugin.id);
  const enabled = isEnabled(plugin.id);
  return {
    id: plugin.id, name: plugin.name, version: plugin.version, description: plugin.description, author: plugin.author, homepage: plugin.homepage,
    api: plugin.api,
    parts: { css: plugin.css.length > 0, js: plugin.js.length > 0, server: Boolean(plugin.server) },
    enabled,
    problems: plugin.problems,
    error: entry?.error || null,
    settings: plugin.settings,
    ...(plugin.settings.length && isUsable(plugin) ? publicSettings(plugin) : {}),
    // Partie serveur : activée mais pas encore chargée, ou désactivée mais encore en mémoire -> redémarrage
    needsRestart: Boolean(plugin.server) && isUsable(plugin) && (enabled ? !entry : Boolean(entry && !entry.error))
  };
}

/** Plugins actifs côté navigateur : leurs fichiers CSS et JS (l'adresse change quand le fichier change, pour le cache). */
function browserList() {
  return discover().filter((p) => isEnabled(p.id) && isUsable(p) && (p.css.length || p.js.length)).map((p) => {
    const url = (rel) => {
      let stamp = 0;
      try { stamp = Math.round(fs.statSync(path.join(p.dir, 'public', rel)).mtimeMs); } catch (err) { /* supprimé entre-temps */ }
      return `/plugins/${p.id}/${rel.split('/').map(encodeURIComponent).join('/')}?v=${stamp}`;
    };
    return { id: p.id, name: p.name, css: p.css.map(url), js: p.js.map(url) };
  });
}

function registerPluginRoutes(app) {
  app.get('/api/plugins', (req, res) => {
    res.json({ api: API_VERSION, folder: 'plugins/', plugins: discover().map(describe) });
  });

  app.get('/api/plugins/browser', (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json({ api: API_VERSION, plugins: browserList() });
  });

  app.post('/api/plugins/:id', (req, res) => {
    const plugin = findPlugin(req.params.id);
    if (!plugin) return res.status(404).json({ error: 'Plugin introuvable.' });
    const enabled = req.body?.enabled === true;
    if (enabled && !isUsable(plugin)) return res.status(400).json({ error: `Impossible d'activer « ${plugin.name} » : ${plugin.problems[0]}` });
    if (enabled) loadState().add(plugin.id); else loadState().delete(plugin.id);
    saveState();
    log(`${i18n.t('log.plugin_x_x', enabled ? i18n.t('settings.on') : i18n.t('settings.off'), plugin.name)}`);
    return res.json(describe(plugin));
  });

  // Options du plugin : lecture (mots de passe masqués) et enregistrement
  app.get('/api/plugins/:id/settings', (req, res) => {
    const plugin = findPlugin(req.params.id);
    if (!plugin || !isUsable(plugin)) return res.status(404).json({ error: 'Plugin introuvable.' });
    res.json({ fields: plugin.settings, ...publicSettings(plugin) });
  });
  app.post('/api/plugins/:id/settings', (req, res) => {
    const plugin = findPlugin(req.params.id);
    if (!plugin || !isUsable(plugin)) return res.status(404).json({ error: 'Plugin introuvable.' });
    try {
      saveSettingValues(plugin, req.body?.values);
    } catch (err) {
      return res.status(err.status || 500).json({ error: err.message });
    }
    log(`${i18n.t('log.options_saved_x', plugin.name)}`);
    return res.json({ fields: plugin.settings, ...publicSettings(plugin) });
  });

  // Fichiers navigateur : seulement ceux du dossier public/ d'un plugin activé, et des types prévus
  const statics = new Map();
  app.get('/plugins/:id/*', (req, res, next) => {
    const { id } = req.params;
    if (!ID.test(id) || !isEnabled(id)) return res.status(404).end();
    const rel = safeRelative(decodeURIComponent(req.params[0] || ''));
    const type = rel && BROWSER_TYPES[path.extname(rel).toLowerCase()];
    if (!type) return res.status(404).end();
    const root = path.join(PLUGINS_DIR, id, 'public');
    if (!statics.has(root)) statics.set(root, express.static(root, { dotfiles: 'deny', index: false, maxAge: 0, fallthrough: false }));
    res.type(type);
    req.url = `/${rel}`;
    return statics.get(root)(req, res, (err) => (err && err.status === 404 ? res.status(404).end() : next(err)));
  });

  // Adresses d'API d'un plugin serveur : /api/plugin/<id>/…
  app.use('/api/plugin/:id', (req, res, next) => {
    const entry = ID.test(req.params.id) ? activeEntry(req.params.id) : null;
    if (!entry) return res.status(404).json({ error: 'Plugin introuvable ou désactivé.' });
    return entry.router(req, res, (err) => {
      if (err) return next(err);
      return res.status(404).json({ error: 'Adresse inconnue pour ce plugin.' });
    });
  });
}

module.exports = {
  API_VERSION, EVENTS, FILTERS, PLUGINS_DIR,
  discover, loadServerPlugins, registerPluginRoutes, setIo,
  emit, hasFilter, applyFilter, applyFilterSync,
  telegramCommands, runTelegramCommand
};
