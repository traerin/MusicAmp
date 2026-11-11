#!/usr/bin/env node
/**
 * Vérifie les machines à états (src/stateMachines.js) et leur usage dans le code.
 *   npm run check:states
 *
 * 1. Le fichier des machines est cohérent : passages, état de départ, états finaux et redémarrage n'utilisent que des
 *    états déclarés ; un état final n'a pas de passage sortant ; chaque fichier listé existe.
 * 2. Chaque appel transition('machine', …, 'état') du code vise une machine et un état déclarés.
 * 3. Dans les fichiers d'une machine, chaque valeur écrite ou comparée à `status` (status: 'x', status = 'x',
 *    status === 'x', status !== 'x') est un état d'une de leurs machines.
 * 4. Dans ces fichiers, plus aucun `xxx.status = 'x'` direct : on passe par transition().
 * Sortie : 0 si tout va bien, 1 sinon (avec la liste des problèmes).
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const { MACHINES } = require(path.join(ROOT, 'src/stateMachines.js'));
const problems = [];

// 1. Cohérence du fichier des machines
const filesToMachines = new Map();
for (const [name, m] of Object.entries(MACHINES)) {
  const known = (s) => Object.prototype.hasOwnProperty.call(m.states, s);
  if (!known(m.initial)) problems.push(`${name} : état de départ « ${m.initial} » non déclaré.`);
  for (const s of m.final) {
    if (!known(s)) problems.push(`${name} : état final « ${s} » non déclaré.`);
    if ((m.transitions[s] || []).length) problems.push(`${name} : l'état final « ${s} » a des passages sortants.`);
  }
  for (const [from, tos] of Object.entries(m.transitions)) {
    if (!known(from)) problems.push(`${name} : passage depuis « ${from} », état non déclaré.`);
    for (const to of tos) if (!known(to)) problems.push(`${name} : passage ${from} → « ${to} », état non déclaré.`);
  }
  for (const [from, to] of Object.entries(m.onRestart || {})) {
    if (!known(from) || !known(to)) problems.push(`${name} : redémarrage ${from} → ${to} : état non déclaré.`);
  }
  for (const s of Object.keys(m.states)) {
    const reachable = s === m.initial || (m.alsoInitial || []).includes(s) || Object.values(m.transitions).some((tos) => tos.includes(s)) || Object.values(m.onRestart || {}).includes(s);
    if (!reachable) problems.push(`${name} : l'état « ${s} » n'est jamais atteint (ni départ, ni passage, ni redémarrage).`);
  }
  for (const f of m.files) {
    if (!fs.existsSync(path.join(ROOT, f))) problems.push(`${name} : fichier « ${f} » introuvable.`);
    if (!filesToMachines.has(f)) filesToMachines.set(f, []);
    filesToMachines.get(f).push(name);
  }
}

// 2. Appels transition() dans tout src/
const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((d) => (d.isDirectory() ? walk(path.join(dir, d.name)) : d.name.endsWith('.js') ? [path.join(dir, d.name)] : []));
const lineOf = (text, index) => text.slice(0, index).split('\n').length;
for (const file of walk(path.join(ROOT, 'src'))) {
  const rel = path.relative(ROOT, file).replace(/\\/g, '/');
  if (rel === 'src/stateMachines.js') continue;
  const text = fs.readFileSync(file, 'utf8');
  for (const m of text.matchAll(/transition\('(\w+)',\s*[^,]+,\s*([^)]*)\)/g)) {
    const machine = MACHINES[m[1]];
    if (!machine) { problems.push(`${rel}:${lineOf(text, m.index)} : machine « ${m[1]} » inconnue.`); continue; }
    for (const s of m[2].matchAll(/'(\w+)'/g)) {
      if (!machine.states[s[1]]) problems.push(`${rel}:${lineOf(text, m.index)} : « ${s[1]} » n'est pas un état de ${m[1]}.`);
    }
    if (!filesToMachines.get(rel)?.includes(m[1])) problems.push(`${rel}:${lineOf(text, m.index)} : ce fichier change « ${m[1]} » sans être dans sa liste « files ».`);
  }
}

// 3 et 4. Valeurs de `status` dans les fichiers de chaque machine
for (const [rel, names] of filesToMachines) {
  if (!fs.existsSync(path.join(ROOT, rel))) continue;
  const text = fs.readFileSync(path.join(ROOT, rel), 'utf8');
  const allowed = new Set(names.flatMap((n) => Object.keys(MACHINES[n].states)));
  for (const m of text.matchAll(/\bstatus\s*(?::|===|!==|=)\s*'(\w+)'/g)) {
    if (!allowed.has(m[1])) problems.push(`${rel}:${lineOf(text, m.index)} : « ${m[1]} » n'est un état d'aucune machine de ce fichier (${names.join(', ')}).`);
  }
  if (!MACHINES[names[0]].derived) {
    for (const m of text.matchAll(/[\w\]]\.status\s*=\s*'(\w+)'/g)) problems.push(`${rel}:${lineOf(text, m.index)} : affectation directe de « ${m[1]} » : utilise transition().`);
  }
}

if (problems.length) {
  console.error(`✗ Machines à états : ${problems.length} problème(s)\n- ${problems.join('\n- ')}`);
  process.exit(1);
}
console.log(`✓ Machines à états : ${Object.keys(MACHINES).length} machines, tout est cohérent.`);
