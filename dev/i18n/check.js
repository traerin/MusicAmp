/*
 * Vérification des langues (npm run langues) :
 *   - clés utilisées dans le code mais absentes de lang/fr.json (texte qui s'afficherait sous forme de clé) ;
 *   - pour chaque fichier de langue : clés non traduites (affichées en anglais, puis en français) et clés en trop ;
 *   - valeurs {0}, {1}… différentes d'une langue à l'autre ;
 *   - clés de fr.json qui ne servent plus nulle part (hors « stored.* », messages déjà enregistrés en français) ;
 *   - avec --texte : texte français encore écrit en dur dans le code (nécessite acorn : npm i --no-save acorn acorn-walk).
 * Code de sortie 1 s'il manque des clés utilisées (à corriger avant de livrer).
 */
const fs = require('fs'); const path = require('path');
const ROOT = path.join(__dirname, '..', '..');
const LANG = path.join(ROOT, 'lang');
const read = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));
const strip = (o) => { const { _meta, ...rest } = o; return rest; };

const langs = fs.readdirSync(LANG).filter((f) => f.endsWith('.json')).map((f) => ({ code: f.slice(0, -5), dict: strip(read(path.join(LANG, f))) }));
const fr = (langs.find((l) => l.code === 'fr') || { dict: {} }).dict;

// Fichiers de code
const files = [];
const walkDir = (d) => { for (const f of fs.readdirSync(d)) { const p = path.join(d, f); const st = fs.statSync(p); if (st.isDirectory()) { if (!/node_modules|\.git|cache|data|ai-runtime|vendor/.test(f)) walkDir(p); } else if (/\.(js|html)$/.test(f) && !/\.min\.js$|i18n-runtime\.js$/.test(f)) files.push(p); } };
['src', 'public', 'scripts'].forEach((d) => { if (fs.existsSync(path.join(ROOT, d))) walkDir(path.join(ROOT, d)); });

const used = new Map(); // clé → premier fichier
const USE = /(?:\bI18N\.ta?|\bi18n\.t|\btx|\bt)\(\s*'([a-z][a-z0-9]*\.[a-z0-9_.]+)'|\{\{([a-z][a-z0-9]*\.[a-z0-9_.]+)\}\}|(?:\bI18N|\bi18n)\.n\(\s*'([a-z][a-z0-9]*\.[a-z0-9_.]+)'/g;
for (const f of files) {
  const s = fs.readFileSync(f, 'utf8'); let m;
  while ((m = USE.exec(s))) { const ks = m[3] ? [`${m[3]}.one`, `${m[3]}.other`] : [m[1] || m[2]]; for (const k of ks) if (!used.has(k)) used.set(k, path.relative(ROOT, f)); }
}

let errors = 0;
// Appels de traduction avec un texte au lieu d'une clé (t('Texte français')) : à remplacer par une clé
const RAW = /(?:\bI18N\.ta?|\bi18n\.t|\btx|(?<![.\w])t)\(\s*(['`])((?:(?!\1).){2,}?)\1/g;
const raws = [];
for (const f of files.filter((x) => !/src[\\/]i18n\.js$/.test(x))) {
  const s = fs.readFileSync(f, 'utf8'); let m;
  while ((m = RAW.exec(s))) { const v = m[2]; if (!/^[a-z][a-z0-9]*\.[a-z0-9_.${}]+$/.test(v) && /[A-Za-zÀ-ÿ]{2,}\s|[À-ÿ]/.test(v)) raws.push(`${path.relative(ROOT, f)} : ${v.slice(0, 80)}`); }
}
if (raws.length) { console.log(`\n⚠️ ${raws.length} appel(s) de traduction avec un texte au lieu d'une clé :`); raws.slice(0, 30).forEach((x) => console.log(`   ${x}`)); }
const missing = [...used].filter(([k]) => fr[k] === undefined);
console.log(`Clés utilisées dans le code : ${used.size}`);
if (missing.length) { errors += missing.length; console.log(`\n❌ ${missing.length} clé(s) utilisée(s) mais absente(s) de lang/fr.json :`); missing.slice(0, 50).forEach(([k, f]) => console.log(`   ${k}   (${f})`)); }

const ph = (s) => (String(s).match(/\{\d+\}/g) || []).sort().join(',');
for (const l of langs) {
  if (l.code === 'fr') continue;
  const todo = Object.keys(fr).filter((k) => l.dict[k] === undefined);
  // Formes de pluriel propres à une langue (« .few », « .many »… : Intl.PluralRules) : admises si la clé a son « .other »
  const pluralOk = (k) => /\.(zero|two|few|many)$/.test(k) && fr[k.replace(/\.(zero|two|few|many)$/, '.other')] !== undefined;
  const extra = Object.keys(l.dict).filter((k) => fr[k] === undefined && !pluralOk(k));
  const badPh = Object.keys(l.dict).filter((k) => fr[k] !== undefined && ph(l.dict[k]).split(',').some((x) => x && !ph(fr[k]).split(',').includes(x)));
  console.log(`\nlang/${l.code}.json : ${Object.keys(l.dict).length} textes`);
  if (todo.length) { console.log(`   ⚠️ ${todo.length} non traduit(s) (affichés en anglais, puis en français) :`); todo.slice(0, 30).forEach((k) => console.log(`      ${k} = ${fr[k]}`)); if (todo.length > 30) console.log(`      … et ${todo.length - 30} autres`); }
  if (extra.length) { console.log(`   ℹ️ ${extra.length} clé(s) en trop (absentes de fr.json) :`); extra.slice(0, 20).forEach((k) => console.log(`      ${k}`)); }
  if (badPh.length) { console.log(`   ⚠️ ${badPh.length} valeur(s) {n} inconnue(s) du texte français :`); badPh.slice(0, 20).forEach((k) => console.log(`      ${k}`)); }
  if (!todo.length && !extra.length && !badPh.length) console.log('   ✅ complet');
}

const unused = Object.keys(fr).filter((k) => !used.has(k) && !k.startsWith('stored.'));
if (unused.length) { console.log(`\nℹ️ ${unused.length} clé(s) de fr.json non utilisée(s) dans le code${process.argv.includes('--tout') ? '' : ' (--tout pour la liste)'}`); if (process.argv.includes('--tout')) unused.forEach((k) => console.log(`   ${k} = ${fr[k]}`)); }

if (process.argv.includes('--texte')) {
  let extract;
  try { require.resolve('acorn'); extract = true; } catch (e) { console.log('\n(--texte : installe acorn et acorn-walk : npm i --no-save acorn acorn-walk)'); }
  if (extract) {
    const { execFileSync } = require('child_process');
    const out = JSON.parse(execFileSync('node', [path.join(__dirname, 'extract.js'), ...files.filter((f) => !/scripts\//.test(f) || process.argv.includes('--scripts'))], { maxBuffer: 1 << 26 }).toString());
    const french = Object.entries(out).filter(([k]) => /[éèêàùçôîœ]|\b(le|la|les|des|du|une|un|pour|avec|dans|sur|pas|aucun|ton|ta|tes)\b/i.test(k) && !/[a-z]\.[a-z0-9_]+$/.test(k));
    console.log(`\n✍️ ${french.length} texte(s) français encore écrit(s) dans le code :`);
    french.slice(0, process.argv.includes('--tout') ? 1e6 : 40).forEach(([k, f]) => console.log(`   ${k.slice(0, 110)}   (${f.join(', ')})`));
  }
}
process.exit(errors ? 1 : 0);
