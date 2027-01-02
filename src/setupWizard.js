/**
 * Assistant d'installation (première ouverture du site).
 *
 * Tant que l'installation n'est pas terminée (settingsStore.isSetupDone) :
 *   - toute page renvoie vers /setup, et l'API (hors /api/setup/…) répond 503 ;
 *   - un CODE D'INSTALLATION à usage unique est écrit dans les logs du conteneur (docker logs musicamp) :
 *     seul quelqu'un qui a accès au serveur peut donc configurer le site (le site n'a pas encore de mot de passe) ;
 *   - le code échange contre un jeton de session d'installation (2 h), exigé par toutes les autres routes /api/setup/….
 * Une fois terminé, /setup renvoie vers l'accueil et les routes de l'assistant ne répondent plus (sauf /api/setup/status).
 *
 * Les installations existantes configurées par le docker-compose (SLSKD_API_KEY défini) ne voient jamais l'assistant. Une installation NEUVE réglée ainsi, sans
 * AUTH_USER / AUTH_PASSWORD, n'y voit que l'étape du compte (settings.setupAccountOnly) : elle s'ouvrait avant à tous, sans rien demander.
 * Installation « gérée » (installer.sh, MUSICAMP_MANAGED=1 ; MUSIC_APP_MANAGED=1 avant la 2.0) : slskd et les dossiers sont déjà reliés par le docker-compose
 * généré ; l'assistant demande seulement le compte Soulseek, qu'il écrit dans slskd.yml (rechargé à chaud par slskd).
 */
const i18n = require('./i18n');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const axios = require('axios');
const config = require('./config');
const settings = require('./settingsStore');
const { log } = require('./logger');

const SETUP_PAGE = path.join(config.PUBLIC_DIR, 'setup.html');
const TOKEN_TTL_MS = 2 * 60 * 60 * 1000;
const MAX_CODE_FAILURES = 10;
const LOCK_MS = 15 * 60 * 1000;

// Installation « gérée » (installer.sh) : slskd tourne à côté, sa configuration (slskd.yml) est accessible et sa clé d'API
// est déjà fournie ; les dossiers sont fixés par le docker-compose généré. L'assistant demande alors seulement le compte Soulseek.
const MANAGED = process.env.MUSICAMP_MANAGED === '1' || process.env.MUSIC_APP_MANAGED === '1'; // ancien nom : installations d'avant la 2.0
const SLSKD_CONFIG_FILE = process.env.SLSKD_CONFIG_FILE || '';
const pending = { soulseekUser: '' };

let setupCode = null;
const tokens = new Map();      // jeton -> expiration
const codeFailures = new Map(); // ip -> { count, until }

// -----------------------------------------------------------------------------
// Code d'installation
// -----------------------------------------------------------------------------

function newCode() {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // sans 0/O ni 1/I : facile à recopier
  const pick = () => alphabet[crypto.randomInt(alphabet.length)];
  return `${Array.from({ length: 4 }, pick).join('')}-${Array.from({ length: 4 }, pick).join('')}`;
}

function logCode() {
  if (!setupCode) setupCode = newCode();
  const line = '='.repeat(62);
  log(line);
  log(i18n.t('log.installation_open_the_site_in_your'));
  log(`${i18n.t('log.installation_code_x', setupCode)}`);
  log(`   ${i18n.t('log.to_enter_on_the_installation_page')}`);
  log(line);
}

/** Au démarrage : affiche le code si l'installation reste à faire. */
function start() {
  if (!settings.isSetupDone()) logCode();
}

// -----------------------------------------------------------------------------
// Filtre de toutes les requêtes HTTP (placé avant l'authentification)
// -----------------------------------------------------------------------------

const PUBLIC_ASSET = /^\/(css|js|fonts|vendor|assets|themes)\//; // themes/ : police du thème par défaut, pour la page d'installation

function gate(req, res, next) {
  const p = req.path;
  if (settings.isSetupDone()) {
    if (p === '/setup' || p === '/setup.html') return res.redirect('/');
    // Installation déjà faite : les routes d'installation n'ont plus lieu d'être (410), plutôt que de tomber sur le mur d'authentification (401)
    if (p.startsWith('/api/setup/')) return res.status(410).json({ error: 'L\'installation est déjà terminée.' });
    return next();
  }
  if (p === '/setup' || p === '/setup.html') { if (!require('./staticGzip').sendHtml(req, res, SETUP_PAGE)) res.sendFile(SETUP_PAGE); return undefined; } // dans la langue choisie
  if (p.startsWith('/api/setup/') || PUBLIC_ASSET.test(p) || p === '/favicon.ico' || p === '/i18n.js') return next(); // /i18n.js : langue de la page d'installation
  // Icônes dans la couleur par défaut (logo de la page d'installation) : cette couleur seulement, pas n'importe laquelle
  if (p.startsWith(`/api/icons/${settings.getAccent().slice(1)}/`)) return next();
  res.setHeader('Cache-Control', 'no-store'); // un refus d'installation ne doit pas être resservi une fois l'installation faite
  if (p.startsWith('/api/')) return res.status(503).json({ error: 'Installation à terminer : ouvre le site pour la faire.', setupRequired: true });
  return res.redirect('/setup');
}

// -----------------------------------------------------------------------------
// Validation
// -----------------------------------------------------------------------------

class SetupError extends Error {}

const text = (v, max = 500) => String(v ?? '').replace(/[\r\n\0]/g, '').trim().slice(0, max);

function httpUrl(value, label) {
  const v = text(value).replace(/\/+$/, '');
  if (!v) return '';
  let u;
  try { u = new URL(v); } catch (e) { throw new SetupError(`${i18n.t('server.x_invalid_address_e_g_http', label)}`); }
  if (!['http:', 'https:'].includes(u.protocol)) throw new SetupError(`${i18n.t('server.x_the_address_must_start_with', label)}`);
  return v;
}

function absDir(value, label) {
  const raw = text(value);
  if (!raw || !raw.startsWith('/')) throw new SetupError(`${i18n.t('setup.x_absolute_path_expected_e_g', label)}`);
  const v = path.posix.normalize(raw).replace(/\/+$/, '') || '/';
  if (v.split('/').includes('..')) throw new SetupError(`${i18n.t('setup.x_not_allowed', label)}`);
  return v;
}

/** Erreur réseau lisible. */
function netError(err) {
  if (err.response) return `HTTP ${err.response.status}${err.response.status === 401 || err.response.status === 403 ? ' (clé ou jeton refusé)' : ''}`;
  if (err.code === 'ECONNREFUSED') return 'connexion refusée (adresse ou port faux, ou service arrêté)';
  if (err.code === 'ENOTFOUND' || err.code === 'EAI_AGAIN') return 'nom d\'hôte introuvable';
  if (err.code === 'ECONNABORTED' || /timeout/i.test(err.message)) return 'pas de réponse (délai dépassé)';
  return err.message;
}

// -----------------------------------------------------------------------------
// Tests (boutons « Tester » de l'assistant)
// -----------------------------------------------------------------------------

async function testSlskd({ url, apiKey }) {
  const base = httpUrl(url, 'Adresse de slskd');
  const key = text(apiKey, 255);
  if (!base) throw new SetupError(i18n.t('setup.slskd_address_missing'));
  if (key.length < 16) throw new SetupError(i18n.t('setup.api_key_too_short_16_characters'));
  try {
    const { data } = await axios.get(`${base}/api/v0/options`, { headers: { 'X-API-KEY': key, Accept: 'application/json' }, timeout: 8000 });
    const username = data?.soulseek?.username || '';
    const downloads = data?.directories?.downloads || '';
    return { ok: true, username, instance: data?.instanceName || '', downloads };
  } catch (err) {
    if (err.response && err.response.status === 403) throw new SetupError(i18n.t('setup.slskd_key_read_only')); // slskd 0.26.2 : une clé sans rôle est en lecture seule
    throw new SetupError(`${i18n.t('setup.slskd_isn_t_answering_correctly_x', netError(err))}`);
  }
}

/**
 * slskd dépose-t-il ses fichiers dans CE dossier ? Les deux conteneurs peuvent le nommer autrement (/app/downloads chez slskd, /downloads
 * ici) : comparer les chemins ne suffit pas. On y pose un petit fichier et on demande à slskd la liste de son dossier.
 * @returns {Promise<boolean|null>} null : impossible à dire (slskd trop ancien, dossier non inscriptible)
 */
async function sharedDownloads({ url, apiKey, dir }) {
  const name = `musicamp-check-${crypto.randomBytes(6).toString('hex')}.txt`; const probe = path.join(dir, name);
  try { fs.writeFileSync(probe, 'MusicAmp'); } catch (e) { return null; }
  try {
    const { data } = await axios.get(`${String(url).replace(/\/+$/, '')}/api/v0/files/downloads/directories`, { headers: { 'X-API-KEY': apiKey, Accept: 'application/json' }, timeout: 8000 });
    return Array.isArray(data && data.files) ? data.files.some((f) => f && f.name === name) : null;
  } catch (e) { return null; } finally { try { fs.unlinkSync(probe); } catch (e) { /* déjà parti */ } }
}

function dirStatus(dir) {
  const out = { path: dir, exists: false, writable: false };
  try {
    out.exists = fs.statSync(dir).isDirectory();
    if (out.exists) {
      const probe = path.join(dir, `.musicamp-test-${process.pid}`);
      fs.writeFileSync(probe, 'ok');
      fs.unlinkSync(probe);
      out.writable = true;
    }
  } catch (e) { /* inexistant ou non inscriptible */ }
  return out;
}

function beetsStatus(musicDir) {
  const file = config.BEETS_CONFIG;
  let exists = false;
  let directory = '';
  try {
    const body = fs.readFileSync(file, 'utf8');
    exists = true;
    directory = ((body.match(/^directory:\s*(.+)$/m) || [])[1] || '').trim().replace(/^['"]|['"]$/g, '');
  } catch (e) { /* absent */ }
  return { file, exists, directory, action: !exists ? 'create' : (directory === musicDir ? 'keep' : 'update') };
}

async function testDirs({ downloadsDir, musicDir, create, slskd }) {
  const d = absDir(downloadsDir, 'Dossier des téléchargements');
  const m = absDir(musicDir, 'Bibliothèque musicale');
  if (create) {
    for (const dir of [d, m]) { try { fs.mkdirSync(dir, { recursive: true }); } catch (e) { /* signalé ci-dessous */ } }
  }
  const downloads = dirStatus(d);
  const base = slskd && httpUrl(slskd.url, 'Adresse de slskd'); const key = text(slskd && slskd.apiKey, 255);
  const shared = base && key && downloads.writable ? await sharedDownloads({ url: base, apiKey: key, dir: d }) : null;
  return { ok: true, downloads, music: dirStatus(m), beets: beetsStatus(m), shared };
}

async function testPlex({ url, token }) {
  const base = httpUrl(url, 'Adresse de Plex');
  const t = text(token, 200);
  if (!base || !t) throw new SetupError(i18n.t('setup.plex_address_and_token_required'));
  try {
    const { data } = await axios.get(`${base}/library/sections`, { params: { 'X-Plex-Token': t }, headers: { Accept: 'application/json' }, timeout: 8000 });
    const dirs = data?.MediaContainer?.Directory || [];
    const sections = dirs.map((x) => ({ id: String(x.key), title: x.title, type: x.type })).filter((x) => x.id);
    return { ok: true, sections, music: sections.filter((x) => x.type === 'artist') };
  } catch (err) {
    throw new SetupError(`${i18n.t('setup.plex_isn_t_answering_correctly_x', netError(err))}`);
  }
}

async function testJellyfin({ url, apiKey }) {
  const base = httpUrl(url, 'Adresse de Jellyfin');
  const key = text(apiKey, 200);
  if (!base || !key) throw new SetupError(i18n.t('setup.jellyfin_address_and_api_key_required'));
  try {
    const r = await require('./jellyfin').testConnection({ url: base, apiKey: key });
    return { ok: true, ...r };
  } catch (err) {
    throw new SetupError(err.refused || /refusé/.test(err.message) ? `${err.message}.` : `${i18n.t('setup.jellyfin_isn_t_answering_correctly_x', err.message)}`);
  }
}

/** Emby : même test que Jellyfin (même API, src/mediaBrowser.js). */
async function testEmby({ url, apiKey }) {
  const base = httpUrl(url, i18n.t('setup.emby_address'));
  const key = text(apiKey, 200);
  if (!base || !key) throw new SetupError(i18n.t('setup.emby_address_and_api_key_required'));
  try {
    const r = await require('./emby').testConnection({ url: base, apiKey: key });
    return { ok: true, ...r };
  } catch (err) {
    throw new SetupError(err.refused ? `${err.message}.` : `${i18n.t('setup.emby_isn_t_answering_correctly_x', err.message)}`);
  }
}

async function testNavidrome({ url, user, password }) {
  const base = httpUrl(url, 'Adresse de Navidrome');
  const u = text(user, 100);
  const pass = String(password ?? '').slice(0, 200);
  if (!base || !u || !pass) throw new SetupError(i18n.t('setup.navidrome_address_username_and_password_required'));
  try {
    const r = await require('./navidrome').testConnection({ url: base, user: u, password: pass });
    return { ok: true, ...r };
  } catch (err) {
    throw new SetupError(err.refused || /refusé/.test(err.message) ? `${err.message}.` : `${i18n.t('setup.navidrome_isn_t_answering_correctly_x', err.message)}`);
  }
}

async function testTelegram({ token }) {
  const t = text(token, 200);
  if (!/^\d+:[\w-]{20,}$/.test(t)) throw new SetupError(i18n.t('setup.invalid_telegram_token_expected_form_123456789'));
  try {
    const { data } = await axios.get(`https://api.telegram.org/bot${t}/getMe`, { timeout: 8000 });
    return { ok: true, username: data?.result?.username || '' };
  } catch (err) {
    throw new SetupError(`${i18n.t('setup.telegram_refuses_this_token_x', netError(err))}`);
  }
}

// -----------------------------------------------------------------------------
// Mode géré : compte Soulseek écrit dans slskd.yml (slskd recharge ce fichier tout seul)
// -----------------------------------------------------------------------------

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const yq = (v) => JSON.stringify(String(v)); // chaîne YAML entre guillemets doubles (mêmes échappements que JSON)
const slskdHttp = () => axios.create({ baseURL: config.SLSKD_URL, headers: { 'X-API-KEY': config.SLSKD_API_KEY, 'Content-Type': 'application/json' }, timeout: 8000 });

function slskdYaml({ username, password }) {
  const web = crypto.randomBytes(18).toString('base64url'); // interface web de slskd (non publiée) : mot de passe aléatoire
  const port = Number(process.env.SLSKD_LISTEN_PORT) || 50300;
  return `# Généré par MusicAmp (assistant d'installation). Une copie de l'ancien fichier est gardée en slskd.yml.bak.
web:
  authentication:
    username: slskd
    password: ${yq(web)}
    api_keys:
      musicamp:
        key: ${yq(config.SLSKD_API_KEY)}
        role: administrator
directories:
  downloads: ${yq(config.DOWNLOADS_DIR)}
soulseek:
  username: ${yq(username)}
  password: ${yq(password)}
  listen_port: ${port}
`;
}

/** Pseudo Soulseek déjà inscrit dans slskd.yml (pour pré-remplir), sinon ''. */
function currentSoulseekUser() {
  try {
    const body = fs.readFileSync(SLSKD_CONFIG_FILE, 'utf8');
    const block = body.split(/^soulseek:\s*$/m)[1] || '';
    const m = block.match(/^\s+username:\s*(.+)$/m);
    return m ? m[1].trim().replace(/^"(.*)"$/, '$1') : '';
  } catch (e) { return ''; }
}

async function soulseekState() {
  const { data } = await slskdHttp().get('/api/v0/server');
  const state = String(data?.state || '');
  return {
    connected: typeof data?.isConnected === 'boolean' ? data.isConnected : /\bConnected\b/.test(state),
    loggedIn: typeof data?.isLoggedIn === 'boolean' ? data.isLoggedIn : /LoggedIn/.test(state),
    state
  };
}

async function connectSoulseek({ username, password }) {
  if (!MANAGED || !SLSKD_CONFIG_FILE) throw new SetupError(i18n.t('setup.setting_reserved_for_the_automatic_install'));
  const user = text(username, 30);
  const pass = String(password ?? '');
  if (!user) throw new SetupError(i18n.t('setup.soulseek_nickname_missing'));
  if (!pass || pass.length > 100 || /[\r\n\0]/.test(pass)) throw new SetupError(i18n.t('setup.soulseek_password_missing_or_invalid'));
  // « /server » : ouvert à toutes les clés (« /options » refuse une clé sans rôle depuis slskd 0.26.2 ; le fichier écrit ci-dessous donne le rôle)
  try { await slskdHttp().get('/api/v0/server'); } catch (err) {
    throw new SetupError(`${i18n.t('setup.slskd_isn_t_answering_x_check', netError(err))}`);
  }
  try { if (fs.existsSync(SLSKD_CONFIG_FILE)) fs.copyFileSync(SLSKD_CONFIG_FILE, `${SLSKD_CONFIG_FILE}.bak`); } catch (e) { /* copie facultative */ }
  fs.writeFileSync(SLSKD_CONFIG_FILE, slskdYaml({ username: user, password: pass }));
  await sleep(Number(process.env.SETUP_SLSKD_RELOAD_MS) || 3000); // slskd relit son fichier tout seul
  const http = slskdHttp();
  try { await http.delete('/api/v0/server', { data: JSON.stringify('Nouveau compte (assistant d\'installation)') }); } catch (e) { /* déjà déconnecté */ }
  await sleep(1000);
  try { await http.put('/api/v0/server'); } catch (e) { /* l'état ci-dessous dira si ça a marché */ }
  const deadline = Date.now() + (Number(process.env.SETUP_SOULSEEK_WAIT_MS) || 25000);
  let last = null;
  while (Date.now() < deadline) {
    try { last = await soulseekState(); } catch (e) { last = null; }
    if (last && last.connected && last.loggedIn) { pending.soulseekUser = user; return { ok: true, username: user }; }
    await sleep(1500);
  }
  throw new SetupError(`${i18n.t('setup.slskd_can_t_connect_to_soulseek', last?.state ? ` ${i18n.t('setup.status_x', last.state)}` : '')}`);
}

// -----------------------------------------------------------------------------
// Fin de l'installation
// -----------------------------------------------------------------------------

const BEETS_TEMPLATE = (musicDir, dir = path.dirname(config.BEETS_CONFIG)) => `directory: ${musicDir}
library: ${dir}/beets.db

import:
  move: yes
  copy: no
  write: yes
  autotag: yes
  timid: no
  quiet: yes
  resume: yes
  incremental: no
  quiet_fallback: asis
  none_rec_action: asis
  duplicate_action: skip
  log: ${dir}/beets.log

plugins: fetchart embedart scrub

fetchart:
  auto: yes
  minwidth: 500
  sources: filesystem coverart albumart

embedart:
  auto: yes

paths:
  default: '%if{$albumartist,$albumartist,$artist}/$album%if{$year, ($year)}/$track - $title'
  singleton: 'Non-Album/$artist - $title'
  comp: 'Compilations/$album%if{$year, ($year)}/$track - $title'
`;

/** Crée beets-config.yaml s'il manque, ou met à jour sa seule ligne « directory » (le reste du fichier est conservé). */
function writeBeets(musicDir) {
  const status = beetsStatus(musicDir);
  if (status.action === 'keep') return status;
  if (status.action === 'create') {
    fs.mkdirSync(path.dirname(status.file), { recursive: true });
    fs.writeFileSync(status.file, BEETS_TEMPLATE(musicDir));
  } else {
    const body = fs.readFileSync(status.file, 'utf8');
    fs.copyFileSync(status.file, `${status.file}.avant-installation`);
    fs.writeFileSync(status.file, body.replace(/^directory:.*$/m, `directory: ${musicDir}`));
  }
  return status;
}

/**
 * Vérifie TOUT avant d'écrire quoi que ce soit, puis enregistre et applique.
 * @returns {{ ok: true, summary: string[] }}
 */
async function finish(body) {
  const b = body || {};
  // 1. Compte administrateur (ou choix explicite de ne pas en mettre)
  const admin = b.admin || {};
  let authPatch = null;
  if (admin.skip === true && config.AUTH_REQUIRED) throw new SetupError(i18n.t('server.auth_required_cannot_turn_off'));
  if (admin.skip === true) authPatch = { enabled: false };
  else {
    const user = text(admin.user, 64);
    const password = String(admin.password ?? '');
    if (!user) throw new SetupError(i18n.t('setup.administrator_account_username_missing'));
    if (password.length < 8) throw new SetupError(i18n.t('setup.administrator_account_password_of_8_characters'));
    authPatch = { user, password };
  }
  if (settings.setupAccountOnly()) { // tout le reste vient du docker-compose
    const patch = { auth: authPatch }; if (b.language && require('./i18n').has(String(b.language))) patch.language = String(b.language);
    settings.update(patch); settings.markSetupDone(); tokens.clear(); setupCode = null;
    const summary = [authPatch.enabled === false ? i18n.t('setup.summary_no_password') : i18n.t('setup.summary_account_x', authPatch.user)];
    log(`${i18n.t('log.installation_finished_from_the_wizard_x', summary[0])}`);
    return { ok: true, summary, auth: authPatch.enabled !== false };
  }
  // 2. slskd (testé de nouveau) ; mode géré : le compte Soulseek doit être connecté
  let slskd;
  if (MANAGED) {
    let st = null;
    try { st = await soulseekState(); } catch (err) { throw new SetupError(`${i18n.t('setup.slskd_isn_t_answering_x', netError(err))}`); }
    if (!(st.connected && st.loggedIn)) throw new SetupError(i18n.t('setup.first_connect_your_soulseek_account_soulseek'));
    slskd = { username: pending.soulseekUser || currentSoulseekUser() };
  } else {
    slskd = await testSlskd(b.slskd || {});
  }
  // 3. Dossiers (mode géré : fixés par le docker-compose généré)
  const dirs = await testDirs(MANAGED ? { downloadsDir: config.DOWNLOADS_DIR, musicDir: config.MUSIC_DIR, create: true } : { ...(b.dirs || {}), create: true });
  if (!dirs.downloads.writable) throw new SetupError(`${i18n.t('setup.downloads_folder_not_writable_x', dirs.downloads.path)}`);
  if (!dirs.music.writable) throw new SetupError(`${i18n.t('setup.music_library_not_writable_x', dirs.music.path)}`);
  // 4. Serveur multimédia (facultatif) : Plex, Jellyfin, Emby ou Navidrome
  const wantsJellyfin = b.mediaServer === 'jellyfin';
  const wantsEmby = b.mediaServer === 'emby';
  const wantsNavidrome = b.mediaServer === 'navidrome';
  const plexIn = wantsJellyfin || wantsEmby || wantsNavidrome ? {} : (b.plex || {});
  const ndIn = wantsNavidrome ? (b.navidrome || {}) : {};
  let nd = null;
  if (text(ndIn.url) || text(ndIn.user) || ndIn.password) {
    const tested = await testNavidrome(ndIn);
    const sectionId = require('./navidrome').normId(ndIn.sectionId);
    const section = tested.music.find((x) => x.id === sectionId);
    if (!section) throw new SetupError(i18n.t('setup.navidrome_choose_the_music_library'));
    nd = { url: httpUrl(ndIn.url, 'Adresse de Navidrome'), user: text(ndIn.user, 100), password: String(ndIn.password).slice(0, 200), sectionId, title: section.title };
  }
  let plex = null;
  const jfIn = wantsJellyfin ? (b.jellyfin || {}) : {};
  let jf = null;
  if (text(jfIn.url) || text(jfIn.apiKey)) {
    const tested = await testJellyfin(jfIn);
    const sectionId = require('./jellyfin').normId(jfIn.sectionId);
    if (!sectionId || !tested.music.some((x) => x.id === sectionId)) throw new SetupError(i18n.t('setup.jellyfin_choose_the_music_library'));
    const userId = require('./jellyfin').normId(jfIn.userId);
    jf = { url: httpUrl(jfIn.url, 'Adresse de Jellyfin'), apiKey: text(jfIn.apiKey, 200), sectionId, title: tested.music.find((x) => x.id === sectionId).title,
      userId: userId && (tested.users || []).some((u) => u.id === userId) ? userId : '' };
  }
  const emIn = wantsEmby ? (b.emby || {}) : {};
  let em = null;
  if (text(emIn.url) || text(emIn.apiKey)) {
    const tested = await testEmby(emIn);
    const E = require('./emby');
    const sectionId = E.normId(emIn.sectionId);
    if (!sectionId || !tested.music.some((x) => x.id === sectionId)) throw new SetupError(i18n.t('setup.emby_choose_the_music_library'));
    const userId = E.normId(emIn.userId);
    em = { url: httpUrl(emIn.url, i18n.t('setup.emby_address')), apiKey: text(emIn.apiKey, 200), sectionId, title: tested.music.find((x) => x.id === sectionId).title,
      userId: userId && (tested.users || []).some((u) => u.id === userId) ? userId : '' };
  }
  if (text(plexIn.url) || text(plexIn.token)) {
    const tested = await testPlex(plexIn);
    const sectionId = text(plexIn.sectionId, 12);
    if (!/^\d+$/.test(sectionId) || !tested.sections.some((x) => x.id === sectionId)) throw new SetupError(i18n.t('setup.plex_choose_the_music_library'));
    plex = { url: httpUrl(plexIn.url, 'Adresse de Plex'), token: text(plexIn.token, 200), sectionId };
  }
  // 5. Options
  const opt = b.options || {};
  const telegramToken = text(opt.telegramToken, 200);
  if (telegramToken) await testTelegram({ token: telegramToken });
  const chatIds = text(opt.telegramChatIds, 500);
  const beatportUsername = text(opt.beatportUsername, 200);
  const beatportPassword = String(opt.beatportPassword ?? '').slice(0, 200);
  if (Boolean(beatportUsername) !== Boolean(beatportPassword)) throw new SetupError(i18n.t('setup.beatport_username_and_password_or_neither'));
  const braveKey = text(opt.braveKey, 200);

  // --- Tout est valide : on enregistre ---
  const patch = { auth: authPatch };
  if (chatIds) patch.telegramChatIds = chatIds;
  if (braveKey) patch.braveSearchKey = braveKey;
  if (b.language && require('./i18n').has(String(b.language))) patch.language = String(b.language); // langue choisie à la première étape
  // Taille maximale des fichiers envoyés depuis l'ordinateur (étape « Dossiers ») : une des valeurs proposées, sinon rien
  if (settings.UPLOAD_MAX_CHOICES.includes(Number(b.uploadMaxMb))) patch.uploadMaxMb = Number(b.uploadMaxMb);
  settings.update(patch); // valide aussi (identifiant, liste Telegram, clé Brave) : une erreur ici n'a encore rien écrit d'autre
  settings.setCore({
    ...(MANAGED ? {} : {
      slskdUrl: httpUrl(b.slskd.url, 'Adresse de slskd'),
      slskdApiKey: text(b.slskd.apiKey, 255),
      downloadsDir: dirs.downloads.path,
      musicDir: dirs.music.path
    }),
    ...(plex ? { plexUrl: plex.url, plexToken: plex.token, plexSectionId: plex.sectionId, mediaServer: 'plex' } : {}),
    ...(jf ? { jellyfinUrl: jf.url, jellyfinApiKey: jf.apiKey, jellyfinLibraryId: jf.sectionId, jellyfinUserId: jf.userId, mediaServer: 'jellyfin' } : {}),
    ...(em ? { embyUrl: em.url, embyApiKey: em.apiKey, embyLibraryId: em.sectionId, embyUserId: em.userId, mediaServer: 'emby' } : {}),
    ...(nd ? { navidromeUrl: nd.url, navidromeUser: nd.user, navidromePassword: nd.password, navidromeLibraryId: nd.sectionId, mediaServer: 'navidrome' } : {}),
    ...(telegramToken ? { telegramToken } : {}),
    ...(beatportUsername ? { beatportUsername, beatportPassword } : {})
  });
  const beets = writeBeets(dirs.music.path);
  settings.markSetupDone();
  tokens.clear();
  setupCode = null;

  // Services relancés avec les nouveaux réglages
  try { await require('./downloader').checkSlskdConnection(); } catch (e) { /* journalisé par la fonction */ }
  if (telegramToken) { try { await require('./telegramBot').restartTelegramBot(); } catch (e) { log(`${i18n.t('log.telegram_bot_x', e.message)}`); } }
  if (nd) require('./navidrome').checkRealPath().catch(() => {}); // résultat gardé pour Réglages › Bibliothèque

  const summary = [
    authPatch.enabled === false ? 'Site sans mot de passe' : `Compte administrateur « ${authPatch.user} »`,
    `slskd connecté${slskd.username ? ` (compte Soulseek ${slskd.username})` : ''}`,
    MANAGED && process.env.MUSIC_HOST_PATH ? `Bibliothèque : ${process.env.MUSIC_HOST_PATH} (sur le serveur)` : `Téléchargements : ${dirs.downloads.path} · Bibliothèque : ${dirs.music.path}`,
    `Beets : ${beets.action === 'create' ? 'configuration créée' : beets.action === 'update' ? 'dossier de la bibliothèque mis à jour' : 'configuration conservée'}`,
    nd ? `Navidrome : bibliothèque « ${nd.title} »` : jf ? `Jellyfin : bibliothèque « ${jf.title} »` : em ? `Emby : bibliothèque « ${em.title} »` : plex ? `Plex : bibliothèque n° ${plex.sectionId}` : 'Plex / Jellyfin / Emby / Navidrome : non configuré',
    telegramToken ? 'Bot Telegram activé' : 'Bot Telegram : non configuré'
  ];
  log(`${i18n.t('log.installation_finished_from_the_wizard_x', summary.join(' · '))}`);
  return { ok: true, summary, auth: authPatch.enabled !== false };
}

// -----------------------------------------------------------------------------
// Routes
// -----------------------------------------------------------------------------

function ipOf(req) { return req.ip || req.socket?.remoteAddress || '?'; }

const validToken = (req) => (tokens.get(String(req.headers['x-setup-token'] || '')) || 0) > Date.now();
function requireToken(req, res) {
  if (!validToken(req)) {
    res.status(401).json({ error: 'Session d\'installation expirée : saisis de nouveau le code.', needCode: true });
    return false;
  }
  return true;
}

function registerSetupRoutes(app) {
  /** État : l'installation est-elle à faire ? + valeurs proposées par défaut (jamais les secrets). */
  app.get('/api/setup/status', (req, res) => {
    const done = settings.isSetupDone();
    if (done) return res.json({ done: true });
    const open = { done: false, managed: MANAGED, accountOnly: settings.setupAccountOnly(), loginRequired: config.AUTH_REQUIRED };
    if (!validToken(req)) return res.json(open); // adresses internes, dossiers et comptes : après le code seulement
    const core = settings.getCoreView();
    return res.json({
      ...open,
      musicHostPath: MANAGED ? (process.env.MUSIC_HOST_PATH || '') : '',
      soulseekUser: MANAGED ? currentSoulseekUser() : '',
      uploads: { ...settings.getUploadMaxMb(), choices: settings.UPLOAD_MAX_CHOICES }, // taille maximale des envois (étape « Dossiers »)
      defaults: {
        slskdUrl: core.slskdUrl.value || 'http://172.17.0.1:5030',
        downloadsDir: core.downloadsDir.value ? path.posix.normalize(core.downloadsDir.value) : '/NAS/downloads',
        musicDir: core.musicDir.value ? path.posix.normalize(core.musicDir.value) : '/NAS/Musique',
        plexUrl: core.plexUrl.value || '',
        plexSectionId: core.plexSectionId.value || '',
        mediaServer: ['jellyfin', 'emby', 'navidrome'].includes(core.mediaServer.value) ? core.mediaServer.value : 'plex',
        jellyfinUrl: core.jellyfinUrl.value || '',
        embyUrl: core.embyUrl.value || '',
        navidromeUrl: core.navidromeUrl.value || '',
        navidromeUser: core.navidromeUser.value || ''
      },
      beetsFile: config.BEETS_CONFIG
    });
  });

  const guarded = (handler) => async (req, res) => {
    if (settings.isSetupDone()) return res.status(410).json({ error: 'L\'installation est déjà terminée.' });
    if (!requireToken(req, res)) return;
    try {
      res.json(await handler(req.body || {}));
    } catch (err) {
      if (err instanceof SetupError || err instanceof settings.SettingsError) return res.status(400).json({ error: err.message });
      log(`${i18n.t('log.setup_wizard_x', err.message)}`);
      res.status(500).json({ error: 'Erreur interne, réessaie.' });
    }
  };

  /** Code d'installation -> jeton de session. */
  app.post('/api/setup/unlock', (req, res) => {
    if (settings.isSetupDone()) return res.status(410).json({ error: 'L\'installation est déjà terminée.' });
    const ip = ipOf(req);
    const f = codeFailures.get(ip);
    if (f && f.until > Date.now()) return res.status(429).json({ error: 'Trop d\'essais : réessaie dans 15 minutes.' });
    const given = String(req.body?.code || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
    const expected = String(setupCode || '').replace(/-/g, '');
    const ok = expected && given.length === expected.length && crypto.timingSafeEqual(Buffer.from(given), Buffer.from(expected));
    if (!ok) {
      const count = (f && f.until > Date.now() ? 0 : (f?.count || 0)) + 1;
      codeFailures.set(ip, { count, until: count >= MAX_CODE_FAILURES ? Date.now() + LOCK_MS : 0 });
      log(`${i18n.t('log.setup_wizard_wrong_code_from_x', ip)}`);
      return res.status(403).json({ error: 'Code incorrect. Il est dans les logs du conteneur : docker logs musicamp' });
    }
    codeFailures.delete(ip);
    const token = crypto.randomBytes(24).toString('hex');
    tokens.set(token, Date.now() + TOKEN_TTL_MS);
    res.json({ ok: true, token });
  });

  app.post('/api/setup/test/slskd', guarded((b) => testSlskd(b)));
  app.post('/api/setup/soulseek', guarded((b) => connectSoulseek(b)));
  app.post('/api/setup/test/dirs', guarded((b) => testDirs({ ...b, create: b.create === true })));
  app.post('/api/setup/test/plex', guarded((b) => testPlex(b)));
  app.post('/api/setup/test/jellyfin', guarded((b) => testJellyfin(b)));
  app.post('/api/setup/test/emby', guarded((b) => testEmby(b)));
  app.post('/api/setup/test/navidrome', guarded((b) => testNavidrome(b)));
  app.post('/api/setup/test/telegram', guarded((b) => testTelegram(b)));
  app.post('/api/setup/finish', guarded((b) => finish(b)));
}

module.exports = { start, gate, registerSetupRoutes, testSlskd, sharedDownloads, dirStatus, MANAGED, _internals: { beetsStatus, writeBeets, newCode, BEETS_TEMPLATE, slskdYaml, currentSoulseekUser } };
