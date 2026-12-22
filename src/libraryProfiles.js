/**
 * Profils de bibliothèque : « bibliothèque musicale Plex ou Jellyfin + dossier de rangement ».
 *
 * Un profil = { id, name, server ('plex', 'jellyfin', 'emby' ou 'navidrome', Plex si absent), sectionId (bibliothèque du serveur : numéro
 * Plex ou Navidrome, identifiant Jellyfin), sectionTitle (nom, pour l'affichage), musicDir (dossier vu par l'application) }.
 * Un seul profil est « actif » à la fois : c'est lui qui sert à ranger les fichiers (Beets), à scanner Plex / Jellyfin et aux playlists.
 *
 * Le profil « Par défaut (.env) » existe toujours : il reprend MEDIA_SERVER (plex par défaut), PLEX_SECTION_ID,
 * JELLYFIN_LIBRARY_ID ou NAVIDROME_LIBRARY_ID, MUSIC_DIR et BEETS_CONFIG de l'environnement.
 * Il est actif tant qu'aucun autre profil n'est choisi, donc rien ne change pour une installation existante.
 *
 * Beets range les fichiers dans le dossier `directory` de SA configuration : chaque profil créé a donc sa propre configuration,
 * générée à partir de beets-config.yaml (seules les lignes directory / library / log changent) dans data/beets/<id>/config.yaml,
 * avec sa propre base de données. Elle est régénérée si le dossier du profil change, et supprimée avec le profil.
 *
 * Un profil peut aussi avoir :
 *   - sa couleur d'accentuation, le nom de l'application et le style de l'interface (vide = ceux de Réglages > Apparence) : ils s'appliquent à toute
 *     l'interface tant que ce profil est actif ;
 *   - ses formats de nommage Beets (paths : default / singleton / comp) : écrits dans sa configuration Beets générée
 *     (vide = ceux de beets-config.yaml). Le profil « Par défaut (.env) » utilise directement ton beets-config.yaml : jamais modifié ;
 *   - ses options de téléchargement (options, Réglages › Bibliothèque › « Réglages du profil ») :
 *       lossless       formats sans perte acceptés (flac / alac / wav / aiff ; tous par défaut) : un fichier sans perte dans un
 *                      autre format n'est jamais téléchargé pour ce profil (certaines platines lisent mal le FLAC, par exemple) ;
 *       tagging        tags des morceaux avant Beets : missing (compléter, défaut) / request (album de la demande) / off ;
 *       autoGenres     après chaque import, genre complété (MusicBrainz puis Deezer) pour un album arrivé sans genre (false par défaut) ;
 *       defaultQuality qualité proposée par défaut (import par lot, applications externes) : greater (FLAC…, défaut) / exact (320) / lower.
 *       qualityFallback repli de qualité quand la qualité demandée est introuvable (voir qualityChainFor) : none (défaut, aucun
 *                      repli) / lossless-320 / lossless-320-lower / 320-lower.
 *       qualityFallbackWhen quand ce repli joue : first (défaut, dès le premier téléchargement) / retries (seulement pour les
 *                      relances depuis « Échecs » : le premier essai reste dans la qualité demandée).
 *     Pour le profil « Par défaut (.env) », elles sont gardées dans envOptions. Une demande garde le profil actif au moment où elle
 *     est faite : ses options la suivent jusqu'au rangement, même si le profil actif change entre-temps.
 *
 * Stockage : data/library-profiles.json (à côté de settings.json). Relu à chaque changement, jamais besoin de redémarrer.
 */
const i18n = require('./i18n');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const config = require('./config');
const { log } = require('./logger');
const mediaServer = require('./mediaServer');

const DATA_DIR = path.dirname(process.env.SETTINGS_FILE || path.join(__dirname, '..', 'data', 'settings.json'));
const PROFILES_FILE = process.env.LIBRARY_PROFILES_FILE || path.join(DATA_DIR, 'library-profiles.json');
const BEETS_DIR = path.join(DATA_DIR, 'beets');
const ENV_ID = 'env';
const NAME_MAX = 60;
const MAX_PROFILES = 20;
const APP_NAME_MAX = 24;       // comme Réglages > Apparence
const PATH_MAX = 300;
const PATH_KEYS = ['default', 'singleton', 'comp'];
// Formats par défaut de Beets, utilisés si beets-config.yaml n'en définit pas
const BEETS_BUILTIN_PATHS = Object.freeze({
  default: '$albumartist/$album%aunique{}/$track $title',
  singleton: 'Non-Album/$artist/$title',
  comp: 'Compilations/$album%aunique{}/$track $title'
});

/** Formats sans perte reconnus (voir downloader.iterateAudioFiles : FLAC, ALAC dans un .m4a, WAV, AIFF). */
const LOSSLESS_FORMATS = Object.freeze(['flac', 'alac', 'wav', 'aiff']);
const LOSSLESS_LABELS = Object.freeze({ flac: 'FLAC (.flac)', alac: 'ALAC (.m4a)', wav: 'WAV (.wav)', aiff: 'AIFF (.aiff, .aif)' });
const TAGGING_MODES = Object.freeze(['missing', 'request', 'off']);
const QUALITY_MODES = Object.freeze(['greater', 'exact', 'lower']);
/** Repli de qualité : qualités essayées dans l'ordre (greater = sans perte, exact = MP3 320, lower = MP3 < 320). */
const FALLBACK_CHAINS = Object.freeze({
  none: [],
  'lossless-320': ['greater', 'exact'],
  'lossless-320-lower': ['greater', 'exact', 'lower'],
  '320-lower': ['exact', 'lower']
});
const FALLBACK_WHEN = Object.freeze(['first', 'retries']);
const OPTION_DEFAULTS = Object.freeze({ lossless: LOSSLESS_FORMATS, tagging: 'missing', defaultQuality: 'greater', qualityFallback: 'none', qualityFallbackWhen: 'first', autoGenres: false });

/** Options d'un profil, complétées par les valeurs par défaut (ce qui est enregistré peut être partiel ou ancien). */
function readOptions(stored) {
  const o = stored && typeof stored === 'object' ? stored : {};
  const lossless = Array.isArray(o.lossless) ? LOSSLESS_FORMATS.filter((f) => o.lossless.includes(f)) : [];
  return {
    lossless: lossless.length ? lossless : [...OPTION_DEFAULTS.lossless],
    tagging: TAGGING_MODES.includes(o.tagging) ? o.tagging : OPTION_DEFAULTS.tagging,
    defaultQuality: QUALITY_MODES.includes(o.defaultQuality) ? o.defaultQuality : OPTION_DEFAULTS.defaultQuality,
    qualityFallback: Object.prototype.hasOwnProperty.call(FALLBACK_CHAINS, o.qualityFallback) ? o.qualityFallback : OPTION_DEFAULTS.qualityFallback,
    qualityFallbackWhen: FALLBACK_WHEN.includes(o.qualityFallbackWhen) ? o.qualityFallbackWhen : OPTION_DEFAULTS.qualityFallbackWhen,
    autoGenres: o.autoGenres === true
  };
}

/** Erreur de saisie : le message est affiché tel quel. */
class ProfileError extends Error {}

// ---------------------------------------------------------------------------
// Fichier
// ---------------------------------------------------------------------------

function readFile() {
  try {
    const parsed = JSON.parse(fs.readFileSync(PROFILES_FILE, 'utf8'));
    const items = Array.isArray(parsed.items) ? parsed.items.filter((p) => p && typeof p.id === 'string' && p.musicDir) : [];
    const out = { active: typeof parsed.active === 'string' ? parsed.active : ENV_ID, items };
    if (parsed.envOptions && typeof parsed.envOptions === 'object') out.envOptions = parsed.envOptions;
    return out;
  } catch (err) {
    if (err.code !== 'ENOENT') log(`${i18n.t('log.library_profiles_ignored_x_can_t', PROFILES_FILE, err.message)}`);
    return { active: ENV_ID, items: [] };
  }
}

let store = readFile();

function writeFile() {
  fs.mkdirSync(path.dirname(PROFILES_FILE), { recursive: true });
  const tmp = `${PROFILES_FILE}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(store, null, 2));
  fs.renameSync(tmp, PROFILES_FILE);
}

// ---------------------------------------------------------------------------
// Lecture
// ---------------------------------------------------------------------------

function beetsConfigPath(id) {
  return path.join(BEETS_DIR, id, 'config.yaml');
}

function envProfile() {
  const server = mediaServer.normalize(config.MEDIA_SERVER);
  return {
    id: ENV_ID,
    name: i18n.t('server.default_profile_env'),
    server,
    sectionId: server === 'jellyfin' ? mediaServer.cleanLibraryId('jellyfin', config.JELLYFIN_LIBRARY_ID)
      : server === 'emby' ? mediaServer.cleanLibraryId('emby', config.EMBY_LIBRARY_ID)
      : server === 'navidrome' ? mediaServer.cleanLibraryId('navidrome', config.NAVIDROME_LIBRARY_ID) : String(config.PLEX_SECTION_ID || ''),
    sectionTitle: '',
    musicDir: config.MUSIC_DIR,
    beetsConfig: config.BEETS_CONFIG,
    accent: '',
    appName: '',
    uiStyle: '',
    paths: {},
    options: readOptions(store.envOptions),
    builtin: true
  };
}

function withBeets(p) {
  return { ...p, server: mediaServer.normalize(p.server), accent: p.accent || '', appName: p.appName || '', uiStyle: p.uiStyle || '', paths: p.paths || {}, options: readOptions(p.options), beetsConfig: beetsConfigPath(p.id), builtin: false };
}

/** Tous les profils (le profil .env en premier). */
function list() {
  return [envProfile(), ...store.items.map(withBeets)];
}

/** Profil par identifiant, ou null s'il n'existe plus. */
function byId(id) {
  return list().find((p) => p.id === id) || null;
}

/** Profil actif (retombe sur le profil .env si l'actif a été supprimé). */
function current() {
  return list().find((p) => p.id === store.active) || envProfile();
}

/** Dossiers de bibliothèque de tous les profils (la suppression de fichiers reste permise dans chacun). */
function allMusicDirs() {
  return [...new Set(list().map((p) => p.musicDir).filter(Boolean))];
}

/** Profil dont le dossier contient ce fichier (le plus précis d'abord), ou null si le fichier est hors de toute bibliothèque. */
function ownerOf(file) {
  const target = path.resolve(String(file || ''));
  const inside = (root) => {
    const rel = path.relative(path.resolve(root), target);
    return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
  };
  const hits = list().filter((p) => inside(p.musicDir)).sort((a, b) => path.resolve(b.musicDir).length - path.resolve(a.musicDir).length);
  return hits[0] || null;
}

function forPath(file) {
  return ownerOf(file) || current();
}

function view() {
  const active = current().id;
  return {
    active,
    pathDefaults: basePaths(),
    profiles: list().map((p) => ({
      id: p.id, name: p.name, server: p.server, serverLabel: mediaServer.labelOf(p.server), sectionId: p.sectionId, sectionTitle: p.sectionTitle || '', musicDir: p.musicDir, builtin: p.builtin, active: p.id === active,
      accent: p.accent || '', appName: p.appName || '', uiStyle: p.uiStyle || '', paths: p.paths || {}, options: p.options
    })),
    optionChoices: { lossless: LOSSLESS_FORMATS.map((id) => ({ id, label: LOSSLESS_LABELS[id] })), tagging: [...TAGGING_MODES], defaultQuality: [...QUALITY_MODES] },
    optionDefaults: { ...OPTION_DEFAULTS, lossless: [...OPTION_DEFAULTS.lossless] },
    servers: mediaServer.statusView()
  };
}

/** Couleur, nom et style propres au profil actif ('' = ceux de Réglages > Apparence) : servent à toute l'interface. */
function appearanceOverride() {
  const p = current();
  return { name: p.name, builtin: Boolean(p.builtin), accent: p.accent || '', appName: p.appName || '', uiStyle: p.uiStyle || '' };
}

// ---------------------------------------------------------------------------
// Configuration Beets générée
// ---------------------------------------------------------------------------

const yamlString = (value) => JSON.stringify(String(value)); // une chaîne JSON est un scalaire YAML valide
// Un format de nommage commence souvent par « % » (%if{…}) ou contient « : », « # », « $ » : on l'écrit toujours entre apostrophes
// (une apostrophe est doublée), ce qui le rend valide quel que soit son contenu.
const yamlQuoted = (value) => `'${String(value).replace(/'/g, "''")}'`;
const unquote = (raw) => {
  const v = String(raw).replace(/\s+#.*$/, '').trim();
  if (v.length >= 2 && v[0] === "'" && v[v.length - 1] === "'") return v.slice(1, -1).replace(/''/g, "'");
  if (v.length >= 2 && v[0] === '"' && v[v.length - 1] === '"') { try { return JSON.parse(v); } catch (err) { return v.slice(1, -1); } }
  return v;
};

/** Début et fin (exclue) du bloc « paths: » dans les lignes d'une configuration ; null s'il n'y en a pas. */
function pathsBlock(lines) {
  const start = lines.findIndex((l) => /^paths:\s*(#.*)?$/.test(l) || /^paths:\s*\S/.test(l));
  if (start < 0) return null;
  let end = start + 1;
  while (end < lines.length && (lines[end].trim() === '' || /^\s/.test(lines[end]) || /^#/.test(lines[end]))) end += 1;
  while (end > start + 1 && lines[end - 1].trim() === '') end -= 1; // les lignes vides finales restent hors du bloc
  return { start, end };
}

/** Formats de nommage du beets-config.yaml de l'application (ceux de Beets si le fichier n'en définit pas ; `onlyDefined` : seulement ceux du fichier). */
function basePaths(onlyDefined = false) {
  const out = onlyDefined ? {} : { ...BEETS_BUILTIN_PATHS };
  try {
    const lines = fs.readFileSync(config.BEETS_CONFIG, 'utf8').split(/\r?\n/);
    const block = pathsBlock(lines);
    if (block) {
      for (const line of lines.slice(block.start + 1, block.end)) {
        const m = /^\s+(default|singleton|comp):\s*(.*)$/.exec(line);
        if (m && unquote(m[2])) out[m[1]] = unquote(m[2]);
      }
    }
  } catch (err) { /* fichier absent : formats de Beets */ }
  return out;
}

/** Écrit les formats choisis dans la configuration (les autres entrées de « paths: » sont conservées). */
function setPaths(text, paths) {
  const wanted = PATH_KEYS.filter((k) => paths && paths[k]);
  if (!wanted.length) return text;
  const lines = text.split('\n');
  const block = pathsBlock(lines);
  const entry = (k) => `  ${k}: ${yamlQuoted(paths[k])}`;
  if (!block) {
    const endsWithNewline = lines.length > 0 && lines[lines.length - 1] === '';
    if (endsWithNewline) lines.pop();
    return [...lines, '', 'paths:', ...wanted.map(entry), ...(endsWithNewline ? [''] : [])].join('\n');
  }
  let body = lines.slice(block.start + 1, block.end);
  if (/^paths:\s*\S/.test(lines[block.start])) {
    throw new ProfileError(i18n.t('server.in_beets_config_yaml_paths_is'));
  }
  const done = new Set();
  body = body.map((line) => {
    const m = /^(\s+)(default|singleton|comp):/.exec(line);
    if (m && wanted.includes(m[2])) { done.add(m[2]); return `${m[1]}${m[2]}: ${yamlQuoted(paths[m[2]])}`; }
    return line;
  });
  wanted.filter((k) => !done.has(k)).forEach((k) => body.unshift(entry(k)));
  return [...lines.slice(0, block.start), 'paths:', ...body, ...lines.slice(block.end)].join('\n');
}

/** Écrit data/beets/<id>/config.yaml d'après beets-config.yaml : directory / library / log, plus les formats de nommage du profil. */
function writeBeetsConfig(profile) {
  let base;
  try {
    base = fs.readFileSync(config.BEETS_CONFIG, 'utf8');
  } catch (err) {
    throw new ProfileError(`${i18n.t('server.beets_config_yaml_not_found_x', config.BEETS_CONFIG)}`);
  }
  const dir = path.join(BEETS_DIR, profile.id);
  const set = (text, key, value) => {
    const re = new RegExp(`^${key}:.*$`, 'm');
    return re.test(text) ? text.replace(re, `${key}: ${yamlString(value)}`) : `${key}: ${yamlString(value)}\n${text}`;
  };
  let out = set(base, 'directory', profile.musicDir);
  out = set(out, 'library', path.join(dir, 'beets.db'));
  if (/^log:/m.test(out)) out = set(out, 'log', path.join(dir, 'beets.log'));
  // Les trois formats sont réécrits entre apostrophes (ceux du fichier de base comme ceux du profil) : un format qui commence par « % »
  // n'est pas du YAML valide sans guillemets, et Beets refuserait alors de lire la configuration.
  out = setPaths(out, { ...basePaths(true), ...(profile.paths || {}) });
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(beetsConfigPath(profile.id), `# Généré par MusicAmp pour le profil « ${profile.name.replace(/[\r\n]/g, ' ')} » : ne pas modifier à la main (régénéré si le profil change).\n${out}`);
}

/**
 * Configuration Beets « sur place » d'un profil : mêmes réglages, mais sans déplacer ni copier les fichiers
 * (sert à enregistrer dans la base des fichiers déjà au bon endroit). Écrite dans data/beets/<id>/inplace.yaml.
 */
function inPlaceConfig(profile, { keepDuplicates = false } = {}) {
  const dir = path.join(BEETS_DIR, profile.id);
  const file = path.join(dir, keepDuplicates ? 'register.yaml' : 'inplace.yaml');
  let text = fs.readFileSync(profile.beetsConfig, 'utf8');
  text = text.replace(/^(\s+)(move|copy|link|hardlink|reflink|write):.*$/gm, '$1$2: no');
  if (!/^import:/m.test(text)) text += '\nimport:\n  move: no\n  copy: no\n  write: no\n';
  // Enregistrer un fichier rangé sans Beets (voir postProcess.registerInBeets) : un « doublon » pour Beets est
  // justement ce fichier-là, qu'il faut enregistrer quand même
  if (keepDuplicates) {
    if (/^\s+duplicate_action:.*$/m.test(text)) text = text.replace(/^(\s+)duplicate_action:.*$/m, '$1duplicate_action: keep');
    else text = text.replace(/^import:\s*$/m, 'import:\n  duplicate_action: keep');
  }
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(file, text);
  return file;
}

// ---------------------------------------------------------------------------
// Validation et modifications
// ---------------------------------------------------------------------------

function clean(input, existingId) {
  const name = String(input.name || '').replace(/\s+/g, ' ').trim();
  if (!name) throw new ProfileError(i18n.t('server.give_the_profile_a_name'));
  if (name.length > NAME_MAX) throw new ProfileError(`${i18n.t('server.name_too_long_x_characters_maximum', NAME_MAX)}`);
  if (list().some((p) => p.id !== existingId && p.name.toLocaleLowerCase('fr') === name.toLocaleLowerCase('fr'))) {
    throw new ProfileError(i18n.t('server.a_profile_already_has_this_name'));
  }

  const server = mediaServer.normalize(input.server);
  const sectionId = mediaServer.cleanLibraryId(server, input.sectionId);
  if (!sectionId) throw new ProfileError(`${i18n.t('server.choose_the_profile_s_x_library', mediaServer.labelOf(server))}`);
  const sectionTitle = String(input.sectionTitle || '').replace(/\s+/g, ' ').trim().slice(0, 120);

  const musicDir = String(input.musicDir || '').trim().replace(/[\\/]+$/, '') || '';
  if (!musicDir || !path.isAbsolute(musicDir)) throw new ProfileError(i18n.t('server.the_folder_must_be_a_full'));
  if (path.resolve(musicDir) === path.resolve(config.DOWNLOADS_DIR)) throw new ProfileError(i18n.t('server.the_folder_cannot_be_the_downloads'));
  let st;
  try { st = fs.statSync(musicDir); } catch (err) {
    throw new ProfileError(i18n.t('server.folder_not_found_for_the_application'));
  }
  if (!st.isDirectory()) throw new ProfileError(i18n.t('server.this_path_is_not_a_folder'));
  try { fs.accessSync(musicDir, fs.constants.W_OK); } catch (err) {
    throw new ProfileError(i18n.t('server.folder_read_only_for_the_application'));
  }
  return { name, server, sectionId, sectionTitle, musicDir, paths: cleanPaths(input.paths) };
}

const DEFAULT_ACCENT = '#e6b6ff';   // comme Réglages > Apparence (settingsStore.js)
const DEFAULT_APP_NAME = 'MusicAmp';

/** Couleur d'accentuation (« #rrggbb ») : null si ce n'est pas une couleur. */
function cleanAccent(value) {
  let hex = String(value == null ? '' : value).trim().replace(/^#/, '').toLowerCase();
  if (/^[0-9a-f]{3}$/.test(hex)) hex = hex.split('').map((c) => c + c).join('');
  return /^[0-9a-f]{6}$/.test(hex) ? `#${hex}` : null;
}

/** Nom de l'application : espaces réduits, 24 caractères au plus ; '' si vide. */
function cleanAppName(value) {
  return Array.from(String(value == null ? '' : value).replace(/[\u0000-\u001f\u007f]/g, '').replace(/\s+/g, ' ').trim()).slice(0, APP_NAME_MAX).join('');
}

const PATH_LABELS = { default: 'Albums', singleton: 'Morceaux hors album', comp: 'Compilations' };

/** Formats de nommage Beets du profil. Vide ou identique à beets-config.yaml = pas de format propre au profil. */
function cleanPaths(input) {
  const given = input && typeof input === 'object' ? input : {};
  const base = basePaths();
  const out = {};
  for (const key of PATH_KEYS) {
    const value = String(given[key] == null ? '' : given[key]).trim();
    if (!value || value === base[key]) continue;
    if (value.length > PATH_MAX) throw new ProfileError(`${i18n.t('server.x_format_too_long_x_characters', PATH_LABELS[key], PATH_MAX)}`);
    if (/[\u0000-\u001f\u007f]/.test(value)) throw new ProfileError(`${i18n.t('server.x_the_format_cannot_contain_a', PATH_LABELS[key])}`);
    if (/^[\\/]/.test(value) || /^[A-Za-z]:/.test(value)) throw new ProfileError(`${i18n.t('server.x_the_format_is_relative_to', PATH_LABELS[key])}`);
    if (value.split(/[\\/]/).some((part) => part.trim() === '..')) throw new ProfileError(`${i18n.t('server.x_is_not_allowed_in_a', PATH_LABELS[key])}`);
    if (!/\$(\{title\}|title\b)/.test(value)) {
      throw new ProfileError(`${i18n.t('server.x_the_format_must_contain_title', PATH_LABELS[key])}`);
    }
    out[key] = value;
  }
  return out;
}

function create(input) {
  if (store.items.length >= MAX_PROFILES) throw new ProfileError(`${i18n.t('server.maximum_x_profiles', MAX_PROFILES)}`);
  const data = clean(input, null);
  // Un nouveau profil démarre avec la couleur et le nom du profil par défaut (Réglages > Apparence) ; il les change ensuite une fois actif
  const general = require('./settingsStore');
  const profile = { id: crypto.randomBytes(5).toString('hex'), ...data, accent: general.getAccent() || '', appName: general.getAppName() !== DEFAULT_APP_NAME ? general.getAppName() : '', uiStyle: general.getUiStyle() };
  writeBeetsConfig(profile); // d'abord : si la configuration Beets ne peut pas être créée, le profil n'existe pas
  store = { ...store, items: [...store.items, profile] };
  writeFile();
  log(`${i18n.t('log.library_profile_created_x_x_x', profile.name, mediaServer.labelOf(profile.server), profile.sectionTitle || profile.sectionId, profile.musicDir)}`);
  return view();
}

function update(id, input) {
  const idx = store.items.findIndex((p) => p.id === id);
  if (idx < 0) throw new ProfileError(id === ENV_ID ? i18n.t('server.the_default_profile_comes_from_the') : i18n.t('server.profile_not_found_2'));
  const old = store.items[idx];
  // couleur et nom : réglés dans Apparence ; options : « Réglages du profil » (voir setOptions)
  const profile = { id, ...clean(input, id), accent: old.accent || '', appName: old.appName || '', ...(old.uiStyle ? { uiStyle: old.uiStyle } : {}), ...(old.options ? { options: old.options } : {}) };
  writeBeetsConfig(profile);
  const items = store.items.slice();
  items[idx] = profile;
  store = { ...store, items };
  writeFile();
  log(`${i18n.t('log.library_profile_changed_x', profile.name)}`);
  return view();
}

/**
 * Couleur, nom et style de l'interface du PROFIL ACTIF (Réglages > Apparence quand un profil autre que « Par défaut » est actif).
 * `null` = rétablit l'orange d'origine / « MusicAmp » / le style par défaut pour ce profil ; `undefined` = inchangé.
 */
function setLook(id, patch) {
  const idx = store.items.findIndex((p) => p.id === id);
  if (idx < 0) throw new ProfileError(i18n.t('server.profile_not_found_2'));
  const next = { ...store.items[idx] };
  if (patch.accent !== undefined) {
    if (patch.accent === null) next.accent = DEFAULT_ACCENT;
    else {
      const hex = cleanAccent(patch.accent);
      if (!hex) throw new ProfileError(i18n.t('server.invalid_color_enter_a_code_like'));
      next.accent = hex;
    }
  }
  if (patch.appName !== undefined) {
    if (patch.appName === null) next.appName = DEFAULT_APP_NAME;
    else {
      const name = cleanAppName(patch.appName);
      if (!name) throw new ProfileError(`${i18n.t('server.invalid_name_enter_between_1_and', APP_NAME_MAX)}`);
      next.appName = name;
    }
  }
  if (patch.uiStyle !== undefined) {
    const { checkUiStyle, DEFAULT_UI_STYLE } = require('./settingsStore');
    if (patch.uiStyle === null) next.uiStyle = DEFAULT_UI_STYLE;
    else {
      const problem = checkUiStyle(patch.uiStyle); // style intégré ou thème installé (dossier themes/)
      if (problem) throw new ProfileError(problem);
      next.uiStyle = patch.uiStyle;
    }
  }
  const items = store.items.slice();
  items[idx] = next;
  store = { ...store, items };
  writeFile();
  log(`${i18n.t('log.profile_x_appearance_changed', next.name)}`);
}

function remove(id) {
  if (id === ENV_ID) throw new ProfileError(i18n.t('server.the_default_profile_cannot_be_deleted'));
  const target = store.items.find((p) => p.id === id);
  if (!target) throw new ProfileError(i18n.t('server.profile_not_found_2'));
  store = { ...store, active: store.active === id ? ENV_ID : store.active, items: store.items.filter((p) => p.id !== id) };
  writeFile();
  try { fs.rmSync(path.join(BEETS_DIR, id), { recursive: true, force: true }); } catch (err) { /* sans importance */ }
  log(`${i18n.t('log.library_profile_deleted_x_the_library', target.name)}`);
  return view();
}

const OPTION_LABELS = { missing: 'compléter les tags manquants', request: 'ranger dans l\'album demandé', off: 'tags inchangés', greater: 'sans perte', exact: 'MP3 320', lower: 'MP3 < 320',
  none: 'aucun', 'lossless-320': 'Lossless → MP3 320', 'lossless-320-lower': 'Lossless → MP3 320 → MP3 < 320', '320-lower': 'MP3 320 → MP3 < 320' };

/**
 * Options d'un profil (formats sans perte, tags, qualité par défaut). Chaque champ est facultatif : les autres sont gardés.
 * @param {string} id profil (ENV_ID compris)
 * @param {{lossless?: string[], tagging?: string, defaultQuality?: string}} patch
 */
function setOptions(id, patch) {
  if (!patch || typeof patch !== 'object') throw new ProfileError(i18n.t('server.invalid_request'));
  const profile = byId(id);
  if (!profile) throw new ProfileError(i18n.t('server.profile_not_found_2'));
  const next = { ...profile.options };
  if (patch.lossless !== undefined) {
    if (!Array.isArray(patch.lossless)) throw new ProfileError(i18n.t('server.invalid_request'));
    const picked = LOSSLESS_FORMATS.filter((f) => patch.lossless.includes(f));
    if (!picked.length) throw new ProfileError(i18n.t('server.check_at_least_one_lossless_format'));
    next.lossless = picked;
  }
  if (patch.tagging !== undefined) {
    if (!TAGGING_MODES.includes(patch.tagging)) throw new ProfileError(i18n.t('server.invalid_request'));
    next.tagging = patch.tagging;
  }
  if (patch.defaultQuality !== undefined) {
    if (!QUALITY_MODES.includes(patch.defaultQuality)) throw new ProfileError(i18n.t('server.invalid_request'));
    next.defaultQuality = patch.defaultQuality;
  }
  if (patch.qualityFallback !== undefined) {
    if (!Object.prototype.hasOwnProperty.call(FALLBACK_CHAINS, patch.qualityFallback)) throw new ProfileError(i18n.t('server.invalid_request'));
    next.qualityFallback = patch.qualityFallback;
  }
  if (patch.qualityFallbackWhen !== undefined) {
    if (!FALLBACK_WHEN.includes(patch.qualityFallbackWhen)) throw new ProfileError(i18n.t('server.invalid_request'));
    next.qualityFallbackWhen = patch.qualityFallbackWhen;
  }
  const genresChanged = patch.autoGenres !== undefined && Boolean(patch.autoGenres) !== Boolean(next.autoGenres);
  if (patch.autoGenres !== undefined) {
    if (typeof patch.autoGenres !== 'boolean') throw new ProfileError(i18n.t('server.invalid_request'));
    next.autoGenres = patch.autoGenres;
  }
  if (id === ENV_ID) {
    store = { ...store, envOptions: next };
  } else {
    const idx = store.items.findIndex((p) => p.id === id);
    const items = store.items.slice();
    items[idx] = { ...items[idx], options: next };
    store = { ...store, items };
  }
  writeFile();
  log(`${i18n.t('log.profile_x_lossless_formats_x_tags', profile.name, next.lossless.map((f) => f.toUpperCase()).join(', '), OPTION_LABELS[next.tagging], OPTION_LABELS[next.defaultQuality], OPTION_LABELS[next.qualityFallback || 'none'], next.qualityFallback && next.qualityFallback !== 'none' ? (next.qualityFallbackWhen === 'retries' ? ` ${i18n.t('server.only_for_retries')}` : ` ${i18n.t('server.from_the_first_download')}`) : '')}`);
  if (genresChanged) log(i18n.t('log.profile_auto_genres_x_x', profile.name, i18n.t(next.autoGenres ? 'common.on_word' : 'common.off_word')));
  return view();
}

/** Options d'une demande : celles de son profil (figé à la demande), sinon du profil actif. */
function optionsFor(profileId) {
  return (byId(profileId) || current()).options;
}

/**
 * Qualités à essayer pour une demande, dans l'ordre : la qualité demandée, puis celles du repli de son profil qui la suivent.
 * Ex. repli « Lossless → 320 → < 320 » : demande en Lossless → [greater, exact, lower] ; demande en 320 → [exact, lower].
 * Qualité demandée absente de la chaîne (ex. Lossless avec le repli « 320 → < 320 ») : pas de repli, [qualité demandée].
 * Repli réglé « seulement pour les relances » : premier téléchargement (retry faux) → [qualité demandée].
 * @param {{retry?: boolean}} [opts] retry : la demande est une relance depuis « Échecs »
 */
function qualityChainFor(profileId, requested, { retry = true } = {}) {
  const options = optionsFor(profileId);
  if (options.qualityFallbackWhen === 'retries' && !retry) return [requested];
  const chain = FALLBACK_CHAINS[options.qualityFallback] || [];
  const at = chain.indexOf(requested);
  return at < 0 ? [requested] : chain.slice(at);
}

/** Formats sans perte acceptés pour une demande. */
function losslessFormatsFor(profileId) {
  return optionsFor(profileId).lossless;
}

function setActive(id) {
  if (!list().some((p) => p.id === id)) throw new ProfileError(i18n.t('server.profile_not_found_2'));
  store = { ...store, active: id };
  writeFile();
  log(`${i18n.t('log.active_library_profile_x', current().name)}`);
  return view();
}

module.exports = { ProfileError, ENV_ID, LOSSLESS_FORMATS, FALLBACK_CHAINS, FALLBACK_WHEN, list, byId, current, ownerOf, inPlaceConfig, allMusicDirs, forPath, view, appearanceOverride, setLook, setOptions, optionsFor, losslessFormatsFor, qualityChainFor, create, update, remove, setActive, _internals: { writeBeetsConfig, BEETS_DIR, setPaths, basePaths, cleanPaths } };
