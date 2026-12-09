// Extraction des textes français d'un ensemble de fichiers (JS et HTML) → clés de traduction normalisées
// Usage : node extract.js fichier... > keys.json
const fs = require('fs');
const acorn = require('acorn');
const walk = require('acorn-walk');

const norm = (s) => s.replace(/\s+/g, ' ').trim();
const SKIP_CALLS = new Set(['$', '$$', 'querySelector', 'querySelectorAll', 'getElementById', 'closest', 'matches', 'addEventListener',
  'removeEventListener', 'add', 'remove', 'toggle', 'contains', 'get', 'set', 'getItem', 'setItem', 'removeItem', 'getAttribute',
  'setAttribute', 'removeAttribute', 'hasAttribute', 'api', 'fetch', 'require', 'createElement', 'dispatchEvent', 'CustomEvent', 'Event',
  'matchMedia', 'startsWith', 'endsWith', 'includes', 'indexOf', 'split', 'replace', 'test', 'join', 'getPropertyValue', 'go', 'navigate',
  'pushState', 'replaceState', 'URLSearchParams', 'has', 'delete', 'append', 'emit', 'on', 'log', 'warn', 'error', 'postMessage', 'URL',
  'RegExp', 'toLocaleDateString', 'toLocaleString', 'toLocaleTimeString', 'Intl', 'NumberFormat', 'DateTimeFormat', 'insertAdjacentHTML_pos',
  'scrollIntoView', 'animate', 'focus', 'removeProperty', 'setProperty', 'open', 'item', 'Prefs', 'fold']);

const looksText = (s) => {
  const t = norm(s.replace(/\{\d+\}/g, ' ').replace(/&nbsp;/g, ' '));
  if (!/[A-Za-zÀ-ÿ]{2,}/.test(t)) return false;
  if (/^[#./]|^[a-z-]+:\s|=>|^\w+\(|[{};]$|^--|^data-|^aria-|^fa-|^https?:/.test(t)) return false;
  if (/:\/\//.test(t) && !/\s/.test(t.replace(/\S*:\/\/\S*/g, '').trim())) return false; // une adresse seule (une phrase qui en contient une reste du texte)
  if (/^[a-z][a-zA-Z0-9_]*$/.test(t)) return false; // identifiant
  if (/^[A-Z0-9_]+$/.test(t) && t.length > 1 && !/^[A-Z]{2,}$/.test(t)) return false;
  const words = t.split(' ');
  if (words.every((w) => /^[a-z0-9-]+$/.test(w)) && words.some((w) => /[-0-9]/.test(w))) return false; // classes CSS
  if (/^[\w-]+(\s[\w-]+)*$/.test(t) && words.length > 1 && words.every((w) => /^[a-z][\w-]*$/.test(w)) && !/[à-ÿ]/.test(t) && words.length < 3) return false;
  if (/^(GET|POST|PUT|DELETE|PATCH|HEAD)$/.test(t)) return false;
  if (/^(?:\d+\s*)?(px|ms|s|em|rem|%)$/.test(t)) return false;
  return true;
};

const keys = new Map(); // clé → fichiers
const add = (raw, file) => {
  let k = norm(raw.replace(/&nbsp;/g, ' '));
  k = k.replace(/^[\s·•:,;.–—-]+|[\s·:,;–—-]+$/g, (m) => (/[:]/.test(m) && m.trim() === ':' ? m : '')).trim();
  if (!k || !looksText(k)) return;
  if (!keys.has(k)) keys.set(k, new Set());
  keys.get(k).add(file);
};

const ATTRS = /\b(title|aria-label|placeholder|alt|data-tip|label)="([^"]*)"/g;
// Texte possiblement HTML (placeholders déjà mis) : morceaux entre balises + attributs
function fromHtmlish(s, file) {
  let m;
  ATTRS.lastIndex = 0;
  while ((m = ATTRS.exec(s))) add(m[2], file);
  for (const run of s.split(/<[^>]*>/)) add(run, file);
}

function fromJs(code, file, offset = 0) {
  let ast;
  try { ast = acorn.parse(code, { ecmaVersion: 'latest', sourceType: 'script', allowReturnOutsideFunction: true, allowHashBang: true }); } catch (e) {
    try { ast = acorn.parse(code, { ecmaVersion: 'latest', sourceType: 'module' }); } catch (e2) { console.error('analyse impossible', file, e.message); return; }
  }
  const skip = new Set();
  walk.full(ast, (node) => {
    if (node.type === 'CallExpression' || node.type === 'NewExpression') {
      const c = node.callee; const name = c.type === 'Identifier' ? c.name : c.type === 'MemberExpression' && !c.computed ? c.property.name : '';
      if (SKIP_CALLS.has(name) && node.arguments[0]) skip.add(node.arguments[0]);
      if (name === 'setAttribute' && node.arguments[0]) skip.add(node.arguments[0]);
    }
    if (node.type === 'Property' && node.key && (node.key.type === 'Literal')) skip.add(node.key);
    if (node.type === 'BinaryExpression' && ['===', '!==', '==', '!='].includes(node.operator)) { skip.add(node.left); skip.add(node.right); }
    if (node.type === 'SwitchCase' && node.test) skip.add(node.test);
    if (node.type === 'ImportDeclaration' || node.type === 'ExportAllDeclaration') skip.add(node.source);
  });
  walk.full(ast, (node) => {
    if (skip.has(node)) return;
    if (node.type === 'Literal' && typeof node.value === 'string') fromHtmlish(node.value, file);
    else if (node.type === 'TemplateLiteral') {
      // ${…} → {0}, {1}… ; une expression qui est elle-même un gabarit est extraite à part (walk.full y passe aussi)
      let s = '';
      node.quasis.forEach((q, i) => { s += q.value.cooked == null ? q.value.raw : q.value.cooked; if (i < node.expressions.length) s += `{${i}}`; });
      // les {n} sont renumérotés par morceau (chaque morceau de texte a ses propres paramètres)
      const runs = [];
      let m; ATTRS.lastIndex = 0;
      while ((m = ATTRS.exec(s))) runs.push(m[2]);
      for (const r of s.split(/<[^>]*>/)) runs.push(r);
      for (const r of runs) { let n = 0; const map = {}; add(r.replace(/\{(\d+)\}/g, (_, d) => `{${map[d] ?? (map[d] = n++)}}`), file); }
    }
  });
}

function fromHtml(src, file) {
  // scripts en ligne : analysés comme du JS ; le reste : texte et attributs
  const scripts = [];
  const rest = src.replace(/<script\b[^>]*>([\s\S]*?)<\/script>/gi, (_, js) => { scripts.push(js); return ' '; }).replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ').replace(/<!--[\s\S]*?-->/g, ' ');
  scripts.forEach((js) => fromJs(js, file));
  fromHtmlish(rest, file);
  const t = /<title>([^<]*)<\/title>/i.exec(src); if (t) add(t[1], file);
}

for (const f of process.argv.slice(2)) {
  const src = fs.readFileSync(f, 'utf8');
  if (f.endsWith('.html')) fromHtml(src, f); else fromJs(src, f);
}
const out = {};
for (const [k, files] of [...keys].sort((a, b) => a[0].localeCompare(b[0], 'fr'))) out[k] = [...files].map((x) => x.split('/').pop());
process.stdout.write(JSON.stringify(out, null, 1));
