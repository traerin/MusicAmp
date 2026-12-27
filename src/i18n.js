/**
 * Langues de l'interface.
 *
 * Chaque texte a une clé (« player.recently_played »). Une langue est un fichier JSON du dossier lang/ (à côté de
 * l'application, comme themes/) : { "_meta": { "name": "English", "locale": "en-US" }, "player.recently_played": "Recently played", … }.
 * lang/fr.json et lang/en.json sont livrés ; tous les fichiers ont les mêmes clés. Les valeurs insérées s'écrivent
 * {0}, {1}… (« {0} titres » → « {0} tracks »). Clé absente d'une langue : sa valeur anglaise, sinon française.
 * Fichiers ajoutés ou modifiés : repris sans redémarrer. Vérification des fichiers : npm run langues.
 *
 * Dans le code :
 *   - JavaScript (serveur et navigateur) : t('player.recently_played'), t('player.x_tracks', 12) ;
 *   - pages HTML : {{player.recently_played}}, remplacé par le serveur avant l'envoi de la page (htmlOf).
 * Transition : un texte français pas encore remplacé par sa clé est encore reconnu (t('Texte français') et traduction
 * des pages dans le navigateur), de même que les messages enregistrés en français (historique des téléchargements).
 *
 * La langue vaut pour toute l'installation (Réglages › Apparence, ou première étape de l'installation) ; une nouvelle
 * installation part en anglais, une installation existante (faite avant les langues) reste en français.
 * Navigateur : GET /i18n.js (dictionnaire de la langue + public/js/i18n-runtime.js), chargé en tête de chaque page.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const LANG_DIR = process.env.LANG_DIR || path.join(__dirname, '..', 'lang');
const RUNTIME = path.join(__dirname, '..', 'public', 'js', 'i18n-runtime.js');
const CODE = /^[a-z]{2,3}(?:-[A-Z]{2})?$/;
const KEY = /^[a-z][a-z0-9]*\.[a-z0-9_.]+$/;
const SOURCE = { code: 'fr', name: 'Français', locale: 'fr-FR' }; // langue de secours ultime (celle des textes d'origine)

let cache = { at: 0, sig: '', langs: new Map() }; // code → { code, name, locale, dict, problem }
const CHECK_MS = 5000;

/** Relit lang/ si un fichier a changé (vérifié au plus toutes les 5 s). */
function langs() {
  if (Date.now() - cache.at < CHECK_MS) return cache.langs;
  cache.at = Date.now();
  let files = [];
  try { files = fs.readdirSync(LANG_DIR).filter((f) => f.endsWith('.json')); } catch (e) { files = []; }
  const sig = files.map((f) => { try { const s = fs.statSync(path.join(LANG_DIR, f)); return `${f}:${s.size}:${s.mtimeMs}`; } catch (e) { return f; } }).join('|');
  if (sig === cache.sig) return cache.langs;
  const next = new Map();
  for (const f of files) {
    const code = f.slice(0, -5);
    if (!CODE.test(code)) continue;
    try {
      const raw = JSON.parse(fs.readFileSync(path.join(LANG_DIR, f), 'utf8'));
      const meta = raw && typeof raw._meta === 'object' ? raw._meta : {};
      const dict = {};
      for (const [k, v] of Object.entries(raw || {})) if (k !== '_meta' && typeof v === 'string' && v.trim()) dict[k] = v;
      next.set(code, { code, name: String(meta.name || code).slice(0, 40), locale: CODE.test(String(meta.locale || '')) ? meta.locale : code, dict });
    } catch (e) {
      next.set(code, { code, name: code, locale: code, dict: {}, problem: `fichier illisible (${e.message})` });
    }
  }
  if (!next.has(SOURCE.code)) next.set(SOURCE.code, { ...SOURCE, dict: {} });
  cache = { at: Date.now(), sig, langs: next };
  derived.clear();
  return next;
}

const has = (code) => langs().has(code);
/** Langues disponibles (fichiers du dossier lang/), le français en premier. */
function list() {
  const all = [...langs().values()].sort((a, b) => (a.code === SOURCE.code ? -1 : b.code === SOURCE.code ? 1 : a.name.localeCompare(b.name)));
  return all.map((l) => ({ code: l.code, name: l.name, locale: l.locale, count: Object.keys(l.dict).length, problem: l.problem || undefined }));
}

/** Langue de l'installation (réglage), valable seulement si son fichier est encore présent. */
// Langue choisie pendant l'installation (cookie « mlang ») : suit la requête jusqu'à ses messages d'erreur (voir middleware)
const { AsyncLocalStorage } = require('async_hooks');
const requestLang = new AsyncLocalStorage();
function current() {
  const asked = requestLang.getStore();
  if (asked && has(asked)) return asked;
  let code = SOURCE.code;
  try { code = require('./settingsStore').getLanguage(); } catch (e) { /* réglages pas encore chargés */ }
  return has(code) ? code : (has('en') ? 'en' : SOURCE.code);
}
function localeOf(code) { return (langs().get(code) || {}).locale || (code === SOURCE.code ? SOURCE.locale : code); }

// Données calculées par langue (gardées jusqu'au prochain changement de fichier)
const derived = new Map();
function cached(name, code, build) {
  const k = `${name}:${code}`;
  if (!derived.has(k)) derived.set(k, build());
  return derived.get(k);
}
/** Dictionnaire complet d'une langue : clé → texte, manques remplis par l'anglais puis le français. */
function dictOf(code) {
  return cached('dict', code, () => {
    const l = langs();
    const dictOfCode = (c) => (l.get(c) || {}).dict || {};
    return { ...dictOfCode(SOURCE.code), ...dictOfCode('en'), ...dictOfCode(code) };
  });
}
/** Transition : texte français (valeur de fr.json) → clé. */
function keyOfFrench() {
  return cached('fr2key', '', () => {
    const out = new Map();
    for (const [k, v] of Object.entries((langs().get(SOURCE.code) || {}).dict || {})) if (!out.has(v)) out.set(v, k);
    return out;
  });
}
/** Toutes les valeurs d'une clé (ou d'un texte français), dans toutes les langues : « Titres aimés », « Liked tracks »… */
function allValues(keyOrFrench) {
  const key = KEY.test(keyOrFrench) ? keyOrFrench : keyOfFrench().get(keyOrFrench);
  const out = new Set([keyOrFrench]);
  if (key) for (const l of langs().values()) if (l.dict[key]) out.add(l.dict[key]);
  return [...out].filter((x) => !KEY.test(x));
}

function fill(text, args) {
  return args.length ? text.replace(/\{(\d+)\}/g, (m, i) => (args[i] !== undefined ? String(args[i]) : m)) : text;
}
/** Texte d'une clé dans la langue de l'installation : t('player.x_tracks', 12). Accepte encore un texte français (transition). */
/** Dernières lignes de log traduites : le journal retrouve ainsi la clé d'une ligne, donc son type (src/logKinds.js). */
const recentLogs = [];
/** Clé de la plus longue traduction contenue dans `line` ('' si aucune), puis la liste est vidée. */
function logKeyOf(line) {
  let best = { key: '', text: '' };
  for (const x of recentLogs) if (x.text.trim() && x.text.length > best.text.length && line.includes(x.text)) best = x;
  recentLogs.length = 0;
  return best.key;
}
function t(keyOrFrench, ...args) {
  const d = dictOf(current());
  if (Object.prototype.hasOwnProperty.call(d, keyOrFrench)) {
    const text = fill(d[keyOrFrench], args);
    if (keyOrFrench.startsWith('log.')) { recentLogs.push({ key: keyOrFrench, text }); if (recentLogs.length > 12) recentLogs.shift(); }
    return text;
  }
  const key = keyOfFrench().get(keyOrFrench);
  return fill(key && d[key] ? d[key] : keyOrFrench, args);
}

/** Nombre + mot accordé selon la langue : n('common.count_tracks', 3) (clés « .one », « .other »…, Intl.PluralRules). */
function n(key, count, ...rest) {
  const code = current(); const d = dictOf(code);
  let cat = 'other';
  try { cat = new Intl.PluralRules(localeOf(code)).select(Number(count) || 0); } catch (e) { cat = Number(count) > 1 ? 'other' : 'one'; }
  return t(d[`${key}.${cat}`] !== undefined ? `${key}.${cat}` : `${key}.other`, count, ...rest);
}

// --- Transition : traduction d'un texte français déjà composé (« 12 titres envoyés », lignes de log, messages
// enregistrés), par les modèles « {0} titres » de fr.json ; même méthode que dans le navigateur (i18n-runtime.js) ---
function compile(code) {
  return cached('legacy', code, () => {
    const target = dictOf(code); const exact = new Map(); const byWord = new Map();
    const esc = (x) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    for (const [k, frText] of Object.entries((langs().get(SOURCE.code) || {}).dict || {})) {
      const to = target[k]; if (!to) continue;
      if (!/\{\d+\}/.test(frText)) { if (!exact.has(frText)) exact.set(frText, to); continue; }
      const order = [];
      const re = new RegExp(`^${frText.split(/(\{\d+\})/).map((part) => { const m = /^\{(\d+)\}$/.exec(part); if (m) { order.push(Number(m[1])); return '([\\s\\S]*?)'; } return esc(part); }).join('')}$`);
      const words = frText.replace(/\{\d+\}/g, ' ').toLowerCase().split(/[^a-zà-ÿœ']+/).filter((w) => w.length > 1);
      if (!words.length) continue;
      const anchor = words.sort((a, b) => b.length - a.length)[0];
      if (!byWord.has(anchor)) byWord.set(anchor, []);
      byWord.get(anchor).push({ re, order, to, weight: frText.replace(/\{\d+\}/g, '').length, open: /^\{\d+\}/.test(frText) && /\{\d+\}$/.test(frText) });
    }
    return { exact, byWord };
  });
}
/** Texte français déjà composé → langue de l'installation ; inchangé s'il n'est pas connu. */
function tr(text) {
  const code = current();
  if (code === SOURCE.code || !text) return text;
  const { exact, byWord } = compile(code);
  const one = (n) => {
    if (exact.has(n)) return exact.get(n);
    let best = null; let bestM = null; const seen = new Set();
    for (const w of n.toLowerCase().split(/[^a-zà-ÿœ']+/)) {
      if (w.length < 2 || seen.has(w)) continue;
      seen.add(w);
      for (const p of byWord.get(w) || []) {
        if (best && p.weight <= best.weight) continue;
        let m = p.re.exec(n);
        if (m && p.open && p.weight < 10 && m.slice(1).some((x) => (x.match(/ /g) || []).length >= 2)) m = null;
        if (m) { best = p; bestM = m; }
      }
    }
    // Les valeurs insérées (noms de fichiers, titres, erreurs…) restent telles quelles
    return best ? best.to.replace(/\{(\d+)\}/g, (x, i) => { const k = best.order.indexOf(Number(i)); return k >= 0 ? bestM[k + 1] : x; }) : null;
  };
  const raw = String(text);
  if (raw.indexOf('\n') >= 0) return raw.split('\n').map((l) => tr(l)).join('\n'); // plusieurs lignes : une par une
  const lead = /^\s*/.exec(raw)[0];
  const n = raw.replace(/\s+/g, ' ').trim();
  if (!n) return raw;
  const whole = one(n);
  if (whole != null) return lead + whole;
  // Préfixe d'émoji ou de marque (« ⚠️ », « [Plex] ») hors du dictionnaire : traduit sans lui
  const m = /^((?:[^\p{L}\p{N}[«"]+|\[[^\]]{1,20}\]\s*)+)([\s\S]+)$/u.exec(n);
  if (m) { const rest = one(m[2]); if (rest != null) return lead + m[1] + rest; }
  return raw;
}

// --- Pages HTML : {{clé}} remplacé avant l'envoi (hors <script> et <style>, où le code appelle t()) ---
const escHtml = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
function htmlOf(html, code = current()) {
  if (html.indexOf('{{') < 0) return html;
  // {{=lang}} : code de la langue de la page (aussi dans <script src>) : /i18n.js?lang= devient propre à la langue,
  // et le service worker du lecteur peut garder une copie par langue sans jamais en montrer une autre
  html = html.replace(/\{\{=lang\}\}/g, code);
  const d = dictOf(code);
  return html.split(/(<script\b[\s\S]*?<\/script>|<style\b[\s\S]*?<\/style>)/i).map((part, i) => (i % 2 ? part
    : part.replace(/\{\{([a-z][a-z0-9]*\.[a-z0-9_.]+)\}\}/g, (m, k) => (d[k] !== undefined ? escHtml(d[k]) : m)))).join('');
}

/** Empreinte de ce que /i18n.js renvoie pour une langue (change avec les fichiers ou le moteur). */
function version(code) {
  return cached('version', code, () => {
    let rt = '';
    try { rt = `${fs.statSync(RUNTIME).mtimeMs}|${fs.statSync(path.join(__dirname, '..', 'public', 'js', 'date-format.js')).mtimeMs}`; } catch (e) { /* absent */ }
    return crypto.createHash('sha1').update(code + rt + cache.sig).digest('hex').slice(0, 12);
  });
}

/** Code de la langue d'une requête : ?lang=, sinon (installation en cours) le cookie « mlang », sinon l'installation. */
function langOfRequest(req) {
  let asked = String((req.query && req.query.lang) || '');
  if (!asked) { try { if (!require('./settingsStore').isSetupDone()) asked = (/(?:^|;\s*)mlang=([a-zA-Z-]{2,6})/.exec(req.headers.cookie || '') || [])[1] || ''; } catch (e) { /* réglages indisponibles */ } }
  return CODE.test(asked) && has(asked) ? asked : current();
}

/** Pendant l'installation, les textes produits pour une requête (erreurs, messages) suivent la langue choisie à l'écran. */
function middleware(req, res, next) {
  let code = '';
  try { if (!require('./settingsStore').isSetupDone()) code = langOfRequest(req); } catch (e) { /* réglages indisponibles */ }
  if (code) requestLang.enterWith(code);
  next();
}

// --- Dates : format choisi dans les Réglages (public/js/date-format.js, le même code que dans les pages) ---
const DATES = path.join(__dirname, '..', 'public', 'js', 'date-format.js');
const dates = require('../public/js/date-format');
function dateFormat() { try { return require('./settingsStore').getDateFormat(); } catch (e) { return 'auto'; } }
const date = (d, opts) => dates.format(dateFormat(), localeOf(current()), d, opts, false);
const dateTime = (d, opts) => dates.format(dateFormat(), localeOf(current()), d, opts, true);

function registerI18nRoutes(app) {
  // Dictionnaire + moteur, pour toutes les pages (connexion et installation comprises : rien de privé)
  app.get('/i18n.js', (req, res) => {
    const code = langOfRequest(req);
    const etag = `W/"i18n-${version(code)}-${dateFormat()}"`;
    res.set({ 'Cache-Control': 'no-cache', ETag: etag, Vary: 'Cookie' });
    if (req.headers['if-none-match'] === etag) return res.status(304).end();
    let runtime = '';
    try { runtime = `${fs.readFileSync(DATES, 'utf8')}\n${fs.readFileSync(RUNTIME, 'utf8')}`; } catch (e) { runtime = 'window.t=function(s){return s};'; }
    // dict : clé → texte ; fr : clé → texte français (transition : reconnaître un texte français dans la page)
    const data = { lang: code, dateFormat: dateFormat(), locale: localeOf(code), dict: dictOf(code), fr: code === SOURCE.code ? undefined : (langs().get(SOURCE.code) || {}).dict, langs: list().map(({ code: c, name }) => ({ code: c, name })) };
    res.type('application/javascript').send(`window.__I18N=${JSON.stringify(data).replace(/</g, '\\u003c')};\n${runtime}`);
  });
  // Même contenu en JSON, pour une langue donnée : changement de langue du lecteur sans recharger la page (I18N.switchTo)
  app.get('/i18n.json', (req, res) => {
    const code = has(String(req.query.lang || '')) ? String(req.query.lang) : langOfRequest(req);
    res.set({ 'Cache-Control': 'no-cache' });
    res.json({ lang: code, dateFormat: dateFormat(), locale: localeOf(code), dict: dictOf(code), fr: code === SOURCE.code ? undefined : (langs().get(SOURCE.code) || {}).dict, langs: list().map(({ code: c, name }) => ({ code: c, name })) });
  });
  app.get('/api/languages', (req, res) => res.json({ ok: true, current: current(), languages: list(), dir: LANG_DIR }));
}

module.exports = { date, dateTime, logKeyOf, versionOf: version, middleware, t, n, tr, htmlOf, allValues, list, has, current, localeOf, dictOf, langOfRequest, registerI18nRoutes, SOURCE, LANG_DIR, CODE, KEY };
