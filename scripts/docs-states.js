#!/usr/bin/env node
/**
 * Régénère docs/ETATS.md à partir de src/stateMachines.js (ne jamais modifier docs/ETATS.md à la main).
 *   npm run docs:states
 * Avec --check : n'écrit rien, sort en erreur si docs/ETATS.md n'est plus à jour.
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const OUT = path.join(ROOT, 'docs', 'ETATS.md');
const { MACHINES } = require(path.join(ROOT, 'src/stateMachines.js'));

const lines = [];
const out = (...l) => lines.push(...l);

out(
  '# Machines à états',
  '',
  '> Fichier généré par `npm run docs:states` à partir de `src/stateMachines.js` : ne pas le modifier à la main.',
  '',
  'Beaucoup d\'objets de l\'application ont un état (`status`) qui change au fil du temps : une demande en échec attend,',
  'est réessayée, se télécharge… Chaque machine ci-dessous dit quels états existent, ce qu\'ils veulent dire, par où l\'on',
  'passe, et ce que devient un état quand le serveur redémarre.',
  '',
  '**Pour changer un état dans le code** : `transition(\'machine\', objet, \'nouvelÉtat\')` (de `src/stateMachines.js`),',
  'jamais `objet.status = …`. Un passage non déclaré est signalé dans les logs (`[États]`), sans rien bloquer.',
  '',
  '**Pour ajouter ou renommer un état** : le déclarer dans `src/stateMachines.js` (libellé, sens, passages, redémarrage),',
  'mettre à jour les pages listées dans « Affiché dans », puis lancer `npm run check:states` et `npm run docs:states`.',
  '',
  '| Machine | Objet | Enregistré | États |',
  '|---|---|---|---|'
);
for (const [name, m] of Object.entries(MACHINES)) {
  out(`| [${m.title}](#${name.toLowerCase()}) (\`${name}\`) | ${m.entity} | ${m.derived ? 'calculé' : m.stored ? `\`${m.stored}\`` : 'en mémoire'} | ${Object.keys(m.states).map((s) => `\`${s}\``).join(', ')} |`);
}

for (const [name, m] of Object.entries(MACHINES)) {
  out('', `<a id="${name.toLowerCase()}"></a>`, `## ${m.title} — \`${name}\``, '', `${m.entity[0].toUpperCase()}${m.entity.slice(1)}.`, '');
  out(`- **Code** : ${m.files.map((f) => `\`${f}\``).join(', ')}`);
  if (m.shownIn) out(`- **Affiché dans** : ${m.shownIn.map((f) => (f.startsWith('public/') ? `\`${f.split(' ')[0]}\`${f.includes(' ') ? ` ${f.slice(f.indexOf(' ') + 1)}` : ''}` : f)).join(', ')}`);
  out(`- **Enregistré** : ${m.derived ? `non, ${m.derived}` : m.stored ? `\`${m.stored}\` (survit à un redémarrage)` : 'non, en mémoire seulement'}`);
  if (m.onRestart && Object.keys(m.onRestart).length) out(`- **Au redémarrage** : ${Object.entries(m.onRestart).map(([a, b]) => `\`${a}\` devient \`${b}\``).join(' ; ')}`);
  if (m.exit) out(`- **Fin** : ${m.exit}`);
  out('', '| État | Libellé | Sens |', '|---|---|---|');
  for (const [s, info] of Object.entries(m.states)) {
    const tags = [s === m.initial ? 'départ' : '', (m.alsoInitial || []).includes(s) ? 'départ possible' : '', m.final.includes(s) ? 'final' : ''].filter(Boolean);
    out(`| \`${s}\`${tags.length ? ` (${tags.join(', ')})` : ''} | ${info.label} | ${info.meaning} |`);
  }
  out('', '```mermaid', 'stateDiagram-v2');
  out(`  [*] --> ${m.initial}`);
  for (const s of m.alsoInitial || []) out(`  [*] --> ${s}`);
  for (const [from, tos] of Object.entries(m.transitions)) for (const to of tos) out(`  ${from} --> ${to}`);
  for (const [from, to] of Object.entries(m.onRestart || {})) out(`  ${from} --> ${to} : redémarrage`);
  for (const s of m.final) out(`  ${s} --> [*]`);
  out('```');
}
out('');

const text = lines.join('\n');
if (process.argv.includes('--check')) {
  const current = fs.existsSync(OUT) ? fs.readFileSync(OUT, 'utf8') : '';
  if (current !== text) { console.error('✗ docs/ETATS.md n\'est plus à jour : lance npm run docs:states.'); process.exit(1); }
  console.log('✓ docs/ETATS.md est à jour.');
} else {
  fs.writeFileSync(OUT, text);
  console.log(`✓ docs/ETATS.md régénéré (${Object.keys(MACHINES).length} machines).`);
}
