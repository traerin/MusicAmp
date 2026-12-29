/**
 * Thèmes installés : le dossier themes/ de l'application (à côté de src/ et public/).
 *
 * Deux formes acceptées :
 *   themes/nuit-violette.css            un fichier : le thème simple (couleurs, arrondis, verre…)
 *   themes/vinyle-retro/theme.css       un dossier : le thème et ses propres polices / images (fonts/…, grain.png…)
 * Le nom du fichier (ou du dossier) sert d'identifiant : minuscules, chiffres et tirets (ex. « nuit-violette »).
 * Ce qui commence par « _ » ou « . » est ignoré (ex. le modèle _exemple.css).
 *
 * En tête du CSS, un commentaire décrit le thème (tout est facultatif sauf le CSS lui-même) :
 *   @name nom affiché   @author auteur   @description une ligne   @base apple | classic (style de départ, apple par défaut)
 *
 * Choix enregistré (Réglages, par profil) : « theme:<identifiant> ». Le style de départ (@base) est posé sur <html data-style>,
 * l'identifiant sur <html data-ui-theme> et le CSS du thème est chargé après celui de l'application (voir index.html).
 * Le dossier est relu à chaque demande (rapide : quelques fichiers) : un thème ajouté apparaît sans redémarrer.
 *
 * Servi : GET /themes/<identifiant>/theme.css, et pour un dossier ses polices et images (liste fermée d'extensions,
 * jamais de HTML ni de JavaScript, impossible de sortir du dossier du thème). Derrière la connexion du site, comme tout le reste.
 */
const fs = require('fs');
const path = require('path');

const THEMES_DIR = process.env.THEMES_DIR || path.join(__dirname, '..', 'themes');
const PREFIX = 'theme:';
const SLUG = /^[a-z0-9][a-z0-9-]{0,47}$/;
const BASES = ['apple', 'classic'];
const MAX_CSS_BYTES = 512 * 1024;       // un thème raisonnable fait quelques Ko
const MAX_ASSET_BYTES = 8 * 1024 * 1024; // une police ou une image
const ASSET_TYPES = {
  '.woff2': 'font/woff2', '.woff': 'font/woff', '.ttf': 'font/ttf', '.otf': 'font/otf',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif', '.avif': 'image/avif',
  '.svg': 'image/svg+xml'
};

/** « theme:nuit-violette » -> « nuit-violette » ; null si ce n'est pas un choix de thème installé valide. */
function slugOf(value) {
  const text = String(value || '');
  if (!text.startsWith(PREFIX)) return null;
  const slug = text.slice(PREFIX.length);
  return SLUG.test(slug) ? slug : null;
}

/** Fichier CSS d'un thème (forme fichier ou dossier) ; null s'il n'existe pas. */
function cssPath(slug) {
  if (!SLUG.test(slug)) return null;
  const folder = path.join(THEMES_DIR, slug, 'theme.css');
  const single = path.join(THEMES_DIR, `${slug}.css`);
  for (const file of [folder, single]) {
    try { if (fs.statSync(file).isFile()) return file; } catch (e) { /* absent */ }
  }
  return null;
}

/** Commentaire d'en-tête : { name, author, description, base }. */
function readHeader(css) {
  const out = {};
  const match = css.match(/^\s*\/\*([\s\S]*?)\*\//);
  if (!match) return out;
  for (const line of match[1].split('\n')) {
    const m = line.match(/@(name|author|description|base)\s+(.+?)\s*$/);
    if (m && !out[m[1]]) out[m[1]] = m[2].replace(/\s*\*+$/, '').trim().slice(0, 160);
  }
  return out;
}

/** Un thème : ses informations, ou { problem } s'il ne peut pas être utilisé. */
function inspect(slug, file, kind) {
  let stat;
  try { stat = fs.statSync(file); } catch (e) { return { problem: 'fichier illisible' }; }
  if (stat.size > MAX_CSS_BYTES) return { problem: `fichier trop gros (plus de ${MAX_CSS_BYTES / 1024} Ko)` };
  let css;
  try { css = fs.readFileSync(file, 'utf8'); } catch (e) { return { problem: 'fichier illisible' }; }
  const h = readHeader(css);
  const base = BASES.includes(String(h.base || '').toLowerCase()) ? String(h.base).toLowerCase() : 'apple';
  return {
    id: PREFIX + slug,
    slug,
    kind,
    label: h.name || slug,
    author: h.author || '',
    description: h.description || '',
    base,
    baseProblem: h.base && !BASES.includes(String(h.base).toLowerCase()) ? `@base « ${h.base} » inconnu : apple utilisé` : '',
    href: `/themes/${slug}/theme.css?v=${Math.round(stat.mtimeMs)}`
  };
}

/**
 * Thèmes du dossier : { themes: [...], problems: [{ name, reason }], dir }.
 * Les entrées ignorées volontairement (« _… », « .… », autres fichiers) ne sont pas des problèmes.
 */
function scan() {
  const themes = [];
  const problems = [];
  let entries = [];
  try { entries = fs.readdirSync(THEMES_DIR, { withFileTypes: true }); } catch (e) { return { themes, problems, dir: THEMES_DIR, missingDir: true }; }
  // Dossiers d'abord : si un dossier et un fichier portent le même nom, c'est le dossier qui compte (comme cssPath)
  entries.sort((a, b) => (b.isDirectory() ? 1 : 0) - (a.isDirectory() ? 1 : 0) || a.name.localeCompare(b.name));
  for (const entry of entries) {
    const name = entry.name;
    if (name.startsWith('_') || name.startsWith('.')) continue;
    let slug = null; let file = null; let kind = null;
    if (entry.isDirectory()) {
      slug = name; file = path.join(THEMES_DIR, name, 'theme.css'); kind = 'folder';
      if (!fs.existsSync(file)) { problems.push({ name: `${name}/`, reason: 'pas de fichier theme.css dans ce dossier' }); continue; }
    } else if (entry.isFile() && name.toLowerCase().endsWith('.css')) {
      slug = name.slice(0, -4); file = path.join(THEMES_DIR, name); kind = 'file';
    } else continue; // LISEZMOI, images… : pas des thèmes
    if (!SLUG.test(slug)) { problems.push({ name: kind === 'folder' ? `${name}/` : name, reason: 'nom invalide : minuscules, chiffres et tirets seulement (ex. nuit-violette)' }); continue; }
    if (themes.some((t) => t.slug === slug)) { problems.push({ name, reason: `un dossier et un fichier portent le même nom : le dossier ${slug}/ est utilisé` }); continue; }
    const info = inspect(slug, file, kind);
    if (info.problem) problems.push({ name, reason: info.problem });
    else themes.push(info);
  }
  themes.sort((a, b) => a.label.localeCompare(b.label, 'fr', { sensitivity: 'base' }));
  return { themes, problems, dir: THEMES_DIR };
}

/** Le thème installé `slug` (informations), ou null s'il n'existe pas / n'est pas utilisable. */
function find(slug) {
  const file = cssPath(slug);
  if (!file) return null;
  const info = inspect(slug, file, file.endsWith(`${path.sep}theme.css`) ? 'folder' : 'file');
  return info.problem ? null : info;
}

/**
 * Choix enregistré -> ce qu'il faut appliquer : { style: 'apple'|'classic', theme: { slug, label, href } | null, missing }.
 * Thème disparu (fichier retiré ou renommé) : style Apple, et `missing` pour le signaler dans les Réglages.
 */
function resolve(value) {
  if (BASES.includes(value)) return { style: value, theme: null, missing: false };
  const slug = slugOf(value);
  if (!slug) return { style: 'apple', theme: null, missing: false };
  const t = find(slug);
  if (!t) return { style: 'apple', theme: null, missing: true, missingSlug: slug };
  return { style: t.base, theme: { slug: t.slug, label: t.label, href: t.href }, missing: false };
}

// --- Service des fichiers ---

function send(res, file, type) {
  res.set('Content-Type', type);
  res.set('Cache-Control', 'no-cache'); // revalidé à chaque fois : une modification du thème se voit au rechargement
  res.set('X-Content-Type-Options', 'nosniff');
  res.sendFile(file, { dotfiles: 'allow' }, (err) => { if (err && !res.headersSent) res.status(404).end(); });
}

function registerThemeRoutes(app) {
  app.get('/lite/theme.css', (req, res) => {
    const settings = require('./settingsStore'); const own = require('./libraryProfiles').appearanceOverride();
    res.set('Cache-Control', 'no-cache').type('text/css; charset=utf-8').send(liteCss(own.uiStyle || settings.getUiStyle()));
  });
  app.get(/^\/themes\/([a-z0-9][a-z0-9-]{0,47})\/(.+)$/, (req, res) => {
    const slug = req.params[0];
    let rel;
    try { rel = decodeURIComponent(req.params[1]); } catch (e) { return res.status(400).end(); }
    if (rel === 'theme.css') {
      const file = cssPath(slug);
      if (!file) return res.status(404).type('text/plain').send('Thème introuvable.');
      return send(res, file, 'text/css; charset=utf-8');
    }
    // Polices et images d'un thème en dossier
    const root = path.join(THEMES_DIR, slug);
    const file = path.resolve(root, rel);
    const type = ASSET_TYPES[path.extname(file).toLowerCase()];
    if (!type || !file.startsWith(root + path.sep) || rel.split(/[\\/]/).some((part) => part.startsWith('.'))) {
      return res.status(404).type('text/plain').send('Fichier introuvable.');
    }
    let stat;
    try { stat = fs.statSync(file); } catch (e) { return res.status(404).type('text/plain').send('Fichier introuvable.'); }
    if (!stat.isFile() || stat.size > MAX_ASSET_BYTES) return res.status(404).type('text/plain').send('Fichier introuvable.');
    // SVG : affiché comme image seulement (pas de script possible si on l'ouvre directement)
    if (type === 'image/svg+xml') res.set('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; sandbox");
    return send(res, file, type);
  });
}

/**
 * Version light (/lite) : les couleurs du thème du site, et rien d'autre (ni polices, ni images, ni décors) : une feuille
 * d'environ 1 Ko. Lues dans css/theme.css puis dans le thème installé : seules les variables de couleur des règles « :root ».
 */
const LITE_VARS = /^--(n-(?:400|700|900|950)|fg|acc-(?:400|600)|onacc|(?:red|amber|green)-400)$/;
function colorsOf(css, out) {
  for (const [, selectors, body] of css.replace(/\/\*[\s\S]*?\*\//g, '').replace(/@media[^{]*\{(?:[^{}]*\{[^{}]*\})*\s*\}/g, '').matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const modes = new Set();
    for (const one of selectors.split(',').map((x) => x.trim())) {
      if (!/^(html)?:root(:not\(\[data-theme="light"\]\)|\[data-ui-theme\]|\[data-theme="(light|dark)"\])*$/.test(one)) continue; // la page entière seulement
      if (/:not\(\[data-theme="light"\]\)|\[data-theme="dark"\]/.test(one)) modes.add('dark'); else if (/\[data-theme="light"\]/.test(one)) modes.add('light'); else { modes.add('dark'); modes.add('light'); }
    }
    if (!modes.size) continue;
    for (const line of body.split(';')) {
      const i = line.indexOf(':'); const name = line.slice(0, i).trim(); const value = line.slice(i + 1).trim();
      if (LITE_VARS.test(name) && /^\d{1,3} \d{1,3} \d{1,3}$/.test(value)) for (const m of modes) out[m][name] = value;
    }
  }
}
function liteCss(style) {
  const out = { dark: {}, light: {} };
  const read = (f) => { try { colorsOf(fs.readFileSync(f, 'utf8'), out); } catch (e) { /* illisible : couleurs d'avant */ } };
  read(path.join(require('./config').PUBLIC_DIR, 'css', 'theme.css'));
  const slug = slugOf(style); if (slug && cssPath(slug)) read(cssPath(slug));
  const block = (v) => { const c = (n) => `rgb(${v[n]})`; return `--bg:${c('--n-950')};--fg:${c('--fg')};--muted:${c('--n-400')};--line:${c('--n-700')};--box:${c('--n-900')};--link:${c('--acc-400')};--acc:${c('--acc-600')};--onacc:${c('--onacc')};--ok:${c('--green-400')};--warn:${c('--amber-400')};--err:${c('--red-400')}`; };
  return `:root{${block(out.light)};color-scheme:light}\n:root[data-theme="dark"]{${block(out.dark)};color-scheme:dark}\n@media (prefers-color-scheme:dark){:root:not([data-theme]){${block(out.dark)};color-scheme:dark}}\n`;
}

module.exports = { liteCss, THEMES_DIR, PREFIX, BASES, slugOf, scan, find, resolve, registerThemeRoutes };
