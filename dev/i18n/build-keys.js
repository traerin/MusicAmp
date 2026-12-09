/*
 * Étape 1 de la migration vers les clés : génère lang/fr.json et lang/en.json à clés (« player.recently_played »)
 * depuis les textes du code (par zone, dev/i18n/areas.json) et l'ancien lang/en.json (texte français → anglais).
 * Un texte présent dans plusieurs zones : clé « common.* ». Entrées de l'ancien fichier absentes du code (messages
 * enregistrés dans l'historique…) : « stored.* », pour traduire encore ce qui a été écrit en français.
 * Usage (une fois) : NODE_PATH=… node dev/i18n/build-keys.js ancien-en.json
 */
const fs = require('fs'); const path = require('path'); const { execFileSync } = require('child_process');
const ROOT = path.join(__dirname, '..', '..');
const old = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
const areas = JSON.parse(fs.readFileSync(path.join(__dirname, 'areas.json'), 'utf8'));
const where = new Map(); // texte → Set(zones)
for (const [area, files] of Object.entries(areas)) {
  const out = JSON.parse(execFileSync('node', [path.join(__dirname, 'extract.js'), ...files.map((f) => path.join(ROOT, f))], { maxBuffer: 1 << 26 }).toString());
  for (const k of Object.keys(out)) { if (!where.has(k)) where.set(k, new Set()); where.get(k).add(area); }
}
// Logs du serveur (appels log(…)) : zone « log »
const logs = JSON.parse(execFileSync('node', [path.join(__dirname, 'extract-log.js'), ...fs.readdirSync(path.join(ROOT, 'src')).filter((f) => f.endsWith('.js')).map((f) => path.join(ROOT, 'src', f)), ...fs.readdirSync(path.join(ROOT, 'src', 'downloads')).filter((f) => f.endsWith('.js')).map((f) => path.join(ROOT, 'src', 'downloads', f))], { maxBuffer: 1 << 26 }).toString());
for (const k of Object.keys(logs)) { if (!where.has(k)) where.set(k, new Set()); where.get(k).add('log'); }

const fold = (s) => s.normalize('NFD').replace(/[̀-ͯ]/g, '');
const slug = (s) => fold(String(s)).replace(/\{\d+\}/g, ' x ').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim().split(' ').filter(Boolean).slice(0, 6).join('_').slice(0, 48) || 'text';
const fr = { _meta: { name: 'Français', locale: 'fr-FR' } }; const en = { _meta: { name: 'English', locale: 'en-US' } };
const used = new Set(); const byText = {};
const keyFor = (prefix, text) => {
  let base = `${prefix}.${slug(old[text] || text)}`; let k = base; let i = 2;
  while (used.has(k)) k = `${base}_${i++}`;
  used.add(k); return k;
};
// Seuls les textes traduits dans l'ancien fichier sont repris (les autres étaient du bruit de l'extraction : classes, codes…)
const texts = [...where.keys()].filter((t) => old[t] !== undefined).sort((a, b) => a.localeCompare(b, 'fr'));
for (const t of texts) {
  const z = [...where.get(t)];
  const k = keyFor(z.length > 1 ? 'common' : z[0], t);
  fr[k] = t; en[k] = old[t]; byText[t] = k;
}
for (const [t, v] of Object.entries(old)) {
  if (t === '_meta' || byText[t]) continue;
  const k = keyFor('stored', t); fr[k] = t; en[k] = v; byText[t] = k;
}
const sortObj = (o) => { const { _meta, ...rest } = o; return { _meta, ...Object.fromEntries(Object.keys(rest).sort().map((k) => [k, rest[k]])) }; };
fs.writeFileSync(path.join(ROOT, 'lang', 'fr.json'), JSON.stringify(sortObj(fr), null, 1) + '\n');
fs.writeFileSync(path.join(ROOT, 'lang', 'en.json'), JSON.stringify(sortObj(en), null, 1) + '\n');
fs.writeFileSync(path.join(__dirname, 'text-to-key.json'), JSON.stringify(byText, null, 1) + '\n');
const count = {}; for (const k of Object.keys(fr)) if (k !== '_meta') { const p = k.split('.')[0]; count[p] = (count[p] || 0) + 1; }
console.log(Object.keys(fr).length - 1, 'clés', JSON.stringify(count));
