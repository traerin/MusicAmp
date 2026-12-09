/*
 * Migration vers les clés : remplace dans le code chaque texte français connu (dev/i18n/text-to-key.json) par sa clé.
 *   - JavaScript (fichiers .js, <script> des pages) : I18N.t('clé', valeurs…) — I18N.ta(…) dans un attribut HTML écrit
 *     par le code (texte échappé) ; côté serveur (src/, scripts/) : i18n.t('clé', …), avec require('./i18n') ajouté.
 *   - HTML hors <script> : {{clé}} (remplacé par le serveur avant l'envoi de la page).
 * Ne touche ni aux sélecteurs, ni aux comparaisons, ni aux clés d'objets (mêmes règles que extract.js).
 * Usage : NODE_PATH=… node dev/i18n/migrate.js [--server] fichier… (affiche ce qui a été remplacé)
 */
const fs = require('fs'); const path = require('path');
const acorn = require('acorn'); const walk = require('acorn-walk');
const args = process.argv.slice(2);
// Texte français → clé, d'après lang/fr.json tel qu'il est ; un texte présent sous plusieurs clés : celle de la zone
// migrée (--zone=settings), sinon « common », sinon une autre (les « stored.* » en dernier)
const AREA = ((args.find((a) => a.startsWith('--zone=')) || '').split('=')[1]) || '';
const FR = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'lang', 'fr.json'), 'utf8'));
const rank = (k) => (AREA && k.startsWith(`${AREA}.`) ? 0 : k.startsWith('common.') ? 1 : k.startsWith('stored.') ? 3 : 2);
const MAP = {};
for (const [k, v0] of Object.entries(FR)) { if (k === '_meta' || typeof v0 !== 'string') continue; const v = v0.replace(/\s+/g, ' ').trim(); if (!MAP[v] || rank(k) < rank(MAP[v])) MAP[v] = k; }
const SERVER = args.includes('--server');
// --calls=log,say,… : seulement les textes passés à ces fonctions (sorties pures) ; un texte gardé ailleurs (valeur
// enregistrée, comparée plus loin) reste en français et est traduit à l'affichage
const CALLS = ((args.find((a) => a.startsWith('--calls=')) || '').split('=')[1] || '').split(',').filter(Boolean);
const multiline = [];
const files = args.filter((a) => !a.startsWith('--'));
const FN = SERVER ? 'i18n.t' : 'I18N.t';
const FNA = SERVER ? 'i18n.t' : 'I18N.ta';

const norm = (s) => s.replace(/\s+/g, ' ').trim();
// Même normalisation que extract.js : espaces, ponctuation de bord ôtée (sauf « : » final seul)
function keyText(raw) {
  let k = norm(raw.replace(/&nbsp;/g, '\u00a0'));
  k = k.replace(/^[\s·•:,;.–—-]+|[\s·:,;–—-]+$/g, (m) => (/[:]/.test(m) && m.trim() === ':' ? m : '')).trim();
  return k;
}
const q = (s) => `'${s.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;
let stats = { files: 0, replaced: 0, keys: new Set() };

/** Un morceau de texte (entre deux balises) → { out, hit } : lead + appel + trail, ou tel quel. exprs : sources des ${…}. */
function runOut(run, exprs, mode) {
  // mode : 'tpl' (dans un gabarit `…`, sortie ${…}), 'html' (page : {{clé}}), 'attr-tpl' (attribut dans un gabarit)
  if (!/[A-Za-zÀ-ÿ]/.test(run.replace(/\{\d+\}/g, ''))) return { out: null };
  // Paramètres renumérotés dans l'ordre d'apparition (comme extract.js)
  const order = []; const map = {};
  const renum = run.replace(/\{(\d+)\}/g, (m, d) => { if (map[d] === undefined) { map[d] = order.length; order.push(Number(d)); } return `{${map[d]}}`; });
  const k = keyText(renum);
  const key = MAP[k];
  if (!key) return { out: null };
  if (mode === 'html' && order.length) return { out: null }; // pas de valeur dans une page statique
  const n0 = norm(renum); const idx = n0.indexOf(k);
  if (idx < 0) return { out: null };
  const leadP = n0.slice(0, idx); const trailP = n0.slice(idx + k.length);
  const ws0 = /^\s*/.exec(run)[0]; const ws1 = /\s*$/.exec(run)[0];
  // ponctuation de bord : réécrite avec ses éventuelles valeurs ({n} hors de la clé : impossible ici, l'extraction les garde dedans)
  const call = mode === 'html' ? `{{${key}}}` : `\${${mode === 'attr-tpl' ? FNA : FN}(${[q(key), ...order.map((i) => exprs[i])].join(', ')})}`;
  stats.replaced++; stats.keys.add(key);
  return { out: ws0 + leadP + call + trailP + ws1 };
}

const ATTRS = /(\b(?:title|aria-label|placeholder|alt|data-tip|label)=")([^"]*)(")/g;
/** Texte possiblement HTML (placeholders {n} = expressions) → texte réécrit, ou null si rien n'a changé. */
function rewriteHtmlish(s, exprs, inTemplate) {
  let changed = false;
  const parts = s.split(/(<[^>]*>)/);
  const out = parts.map((part, i) => {
    if (i % 2) { // balise : attributs
      return part.replace(ATTRS, (m, a, v, z) => {
        const r = runOut(v, exprs, inTemplate ? 'attr-tpl' : 'html');
        if (r.out == null) return m;
        changed = true; return a + r.out + z;
      });
    }
    const r = runOut(part, exprs, inTemplate ? 'tpl' : 'html');
    if (r.out == null) return part;
    changed = true; return r.out;
  }).join('');
  return changed ? out : null;
}

// Gabarit : texte brut avec {i} à la place des ${…} (les « { » du texte sont protégés le temps du travail)
const OPEN = '\u0001'; const CLOSE = '\u0002';
function jsRewrite(code, offset, edits) {
  let ast;
  try { ast = acorn.parse(code, { ecmaVersion: 'latest', sourceType: 'script', allowReturnOutsideFunction: true, allowHashBang: true, ranges: true }); } catch (e) {
    try { ast = acorn.parse(code, { ecmaVersion: 'latest', sourceType: 'module', ranges: true }); } catch (e2) { console.error('  analyse impossible :', e.message); return; }
  }
  const skip = new Set(); const allowed = [];
  const SKIP_CALLS = new Set(['$', '$$', 'querySelector', 'querySelectorAll', 'getElementById', 'closest', 'matches', 'addEventListener', 'removeEventListener', 'add', 'remove', 'toggle', 'contains', 'get', 'set', 'getItem', 'setItem', 'removeItem', 'getAttribute', 'setAttribute', 'removeAttribute', 'hasAttribute', 'api', 'fetch', 'require', 'createElement', 'dispatchEvent', 'CustomEvent', 'Event', 'matchMedia', 'startsWith', 'endsWith', 'includes', 'indexOf', 'split', 'replace', 'test', 'join', 'getPropertyValue', 'go', 'navigate', 'pushState', 'replaceState', 'URLSearchParams', 'has', 'delete', 'append', 'emit', 'on', 'postMessage', 'URL', 'RegExp', 'toLocaleDateString', 'toLocaleString', 'toLocaleTimeString', 'NumberFormat', 'DateTimeFormat', 'scrollIntoView', 'animate', 'focus', 'removeProperty', 'setProperty', 'open', 'item', 'fold', 't', 'tx', 'tr']);
  walk.full(ast, (node) => {
    if (node.type === 'CallExpression' || node.type === 'NewExpression') {
      const c = node.callee; const name = c.type === 'Identifier' ? c.name : c.type === 'MemberExpression' && !c.computed ? c.property.name : '';
      if (SKIP_CALLS.has(name) && node.arguments[0]) skip.add(node.arguments[0]);
      if (CALLS.length && (CALLS.includes(name) || (c.type === 'MemberExpression' && !c.computed && c.object.type === 'Identifier' && CALLS.includes(`${c.object.name}.${name}`)))) for (const a of node.arguments) allowed.push([a.start, a.end]);
      // Appel déjà traduit avec un texte français (t('Texte'), tx('Texte'), i18n.t('Texte')) : le texte devient sa clé
      const a0 = node.arguments[0];
      if (['t', 'tx'].includes(name) && a0 && a0.type === 'Literal' && typeof a0.value === 'string' && MAP[a0.value]) {
        edits.push([offset + a0.start, offset + a0.end, q(MAP[a0.value])]); stats.replaced++; stats.keys.add(MAP[a0.value]);
      }
    }
    if (node.type === 'Property' && node.key) skip.add(node.key);
    if (node.type === 'BinaryExpression' && ['===', '!==', '==', '!='].includes(node.operator)) { skip.add(node.left); skip.add(node.right); }
    if (node.type === 'SwitchCase' && node.test) skip.add(node.test);
    if (node.type === 'ImportDeclaration') skip.add(node.source);
  });
  // Les gabarits imbriqués sont traités du plus profond au plus large : on ne réécrit qu'un niveau (les ${…} gardent leur source)
  const inAllowed = (node) => !CALLS.length || allowed.some(([a, b]) => node.start >= a && node.end <= b);
  walk.full(ast, (node) => {
    if (skip.has(node) || !inAllowed(node)) return;
    if ((node.type === 'Literal' && typeof node.value === 'string' && /\n/.test(node.value)) || (node.type === 'TemplateLiteral' && node.quasis.some((qq) => /\n/.test(qq.value.cooked || '')))) multiline.push(code.slice(node.start, Math.min(node.end, node.start + 140)));
    if (node.type === 'Literal' && typeof node.value === 'string') {
      const v = node.value;
      const r = rewriteHtmlish(v.replace(/\{/g, OPEN).replace(/\}/g, CLOSE), [], true);
      if (r == null) return;
      // Texte seul → I18N.t('clé') ; avec du HTML autour → gabarit
      const back = r.replace(/\u0001/g, '{').replace(/\u0002/g, '}');
      const whole = /^\$\{([\s\S]*)\}$/.exec(back);
      const out = whole && !/\$\{/.test(whole[1]) ? whole[1] : `\`${back.replace(/\\/g, '\\\\').replace(/`/g, '\\`').replace(/\$\{(?!(I18N\.t|I18N\.ta|i18n\.t)\()/g, '\\${')}\``;
      edits.push([offset + node.start, offset + node.end, out]);
    } else if (node.type === 'TemplateLiteral') {
      const exprs = node.expressions.map((e) => code.slice(e.start, e.end));
      let s = '';
      node.quasis.forEach((qq, i) => { s += qq.value.raw.replace(/(?<!\\)\\n/g, '\n').replace(/\{/g, OPEN).replace(/\}/g, CLOSE); if (i < node.expressions.length) s += `{${i}}`; });
      const r = rewriteHtmlish(s, exprs, true);
      if (r == null) return;
      // Les {i} restants redeviennent ${expression}
      const back = r.replace(/\{(\d+)\}/g, (m, i) => `\${${exprs[i]}}`).replace(/\u0001/g, '{').replace(/\u0002/g, '}');
      edits.push([offset + node.start, offset + node.end, `\`${back}\``]);
    }
  });
}

function applyEdits(src, edits) {
  // Un gabarit contenant un autre gabarit réécrit : on garde l'extérieur (ses ${…} ont la source d'origine) et on retire
  // l'intérieur ; l'intérieur sera traité au passage suivant
  edits.sort((a, b) => a[0] - b[0] || b[1] - a[1]);
  const kept = [];
  for (const e of edits) { if (kept.length && e[0] < kept[kept.length - 1][1]) continue; kept.push(e); }
  let out = ''; let pos = 0;
  for (const [s, e, txt] of kept) { out += src.slice(pos, s) + txt; pos = e; }
  return { out: out + src.slice(pos), nested: edits.length - kept.length };
}

for (const f of files) {
  let src = fs.readFileSync(f, 'utf8'); const before = stats.replaced; let passes = 0;
  for (;;) { // jusqu'à ce que plus rien ne change (gabarits imbriqués : un niveau par passage)
    const edits = [];
    if (f.endsWith('.html')) {
      // Scripts : JavaScript ; reste : {{clé}}
      const re = /(<script\b[^>]*>)([\s\S]*?)(<\/script>)/gi; let m; const spans = [];
      while ((m = re.exec(src))) { const start = m.index + m[1].length; jsRewrite(m[2], start, edits); spans.push([start, start + m[2].length]); }
      if (!passes) {
        // HTML statique, morceau par morceau entre les scripts et styles
        let pos = 0; const pieces = [];
        const block = /<script\b[\s\S]*?<\/script>|<style\b[\s\S]*?<\/style>|<!--[\s\S]*?-->/gi; let b;
        while ((b = block.exec(src))) { pieces.push([pos, b.index]); pos = b.index + b[0].length; }
        pieces.push([pos, src.length]);
        for (const [s, e] of pieces) {
          const chunk = src.slice(s, e);
          const r = rewriteHtmlish(chunk.replace(/\{\{/g, '\u0003').replace(/\{/g, OPEN).replace(/\}/g, CLOSE).replace(/\u0003/g, '{{'), [], false);
          if (r != null) edits.push([s, e, r.replace(/\u0001/g, '{').replace(/\u0002/g, '}')]);
        }
        // <title>
      }
    } else jsRewrite(src, 0, edits);
    if (!edits.length) break;
    const { out } = applyEdits(src, edits);
    if (out === src) break;
    src = out; passes++;
    if (passes > 6) break;
  }
  if (SERVER && stats.replaced > before && !/require\(['"]\.{1,2}\/(?:\.\.\/)?i18n['"]\)/.test(src.slice(0, 4000)) && !/\bconst i18n = /.test(src)) {
    // require('./i18n') en tête (après 'use strict' ou le premier commentaire)
    const rel = path.relative(path.dirname(f), path.join(__dirname, '..', '..', 'src', 'i18n')).replace(/\\/g, '/');
    const req = `const i18n = require('${rel.startsWith('.') ? rel : `./${rel}`}');\n`;
    const m = /^(#![^\n]*\n)?(\s*\/\*[\s\S]*?\*\/\s*)?('use strict';\s*)?/.exec(src);
    src = src.slice(0, m[0].length) + req + src.slice(m[0].length);
  }
  if (stats.replaced > before) { fs.writeFileSync(f, src); stats.files++; }
  console.log(`${path.relative(process.cwd(), f)} : ${stats.replaced - before} texte(s), ${passes} passage(s)`);
}
if (multiline.length) console.log(`Textes sur plusieurs lignes (vérifier le résultat) :\n  ${multiline.join('\n  ')}`);
console.log(`Total : ${stats.replaced} remplacements, ${stats.keys.size} clés, ${stats.files} fichier(s) modifié(s).`);
