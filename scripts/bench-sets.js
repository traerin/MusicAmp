#!/usr/bin/env node
/**
 * Mesure de la reconnaissance à l'écoute des sets (Import › Playlists et sets), pour suivre ses progrès.
 *
 * Lit les analyses enregistrées (data/set-recognition.json) et tes avis « Juste » / « Faux » (data/set-recognition-verdicts.json).
 * Ne modifie rien, n'écoute rien : il faut d'abord analyser les sets dans la page, puis vérifier les morceaux trouvés.
 *
 *   node scripts/bench-sets.js                  état de chaque set analysé (morceaux trouvés, justes, faux, à vérifier…)
 *   node scripts/bench-sets.js snapshot avant   enregistre cet état sous le nom « avant » (data/set-bench/avant.json)
 *   node scripts/bench-sets.js compare avant    compare l'état actuel à « avant » (après une amélioration et une nouvelle analyse)
 *
 * Dans le conteneur : docker exec music-automation node scripts/bench-sets.js
 *
 * Ce que veulent dire les colonnes :
 *   trouvés    morceaux reconnus (hors « ID »)          sûrs     entendus sur au moins 2 extraits
 *   ID         passages non reconnus                      /h       morceaux trouvés par heure de set
 *   justes     confirmés par toi (✓)                      faux     marqués faux par toi (✗)
 *   précision  justes / (justes + faux) : la part de bons résultats parmi ceux que tu as vérifiés
 * Le nombre de morceaux RATÉS est inconnu (personne ne connaît la vraie tracklist) : on suit plutôt « trouvés » et « justes »
 * qui montent, « faux » qui baisse.
 */
const fs = require('fs');
const path = require('path');

const DATA = path.dirname(process.env.SETTINGS_FILE || path.join(__dirname, '..', 'data', 'settings.json'));
const JOBS_FILE = path.join(DATA, 'set-recognition.json');
const VERDICTS_FILE = path.join(DATA, 'set-recognition-verdicts.json');
const BENCH_DIR = path.join(DATA, 'set-bench');

const norm = (v) => String(v || '').normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
const key = (artist, title) => `${norm(artist)}|${norm(title)}`;
const readJson = (file, fallback) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { return fallback; } };
const clock = (s) => { s = Math.round(s || 0); const h = Math.floor(s / 3600); const m = Math.floor((s % 3600) / 60); return h ? `${h} h ${String(m).padStart(2, '0')}` : `${m} min`; };
const pad = (v, n, right = false) => { const t = String(v); return right ? t.padStart(n) : (t.length > n ? t.slice(0, n - 1) + '…' : t.padEnd(n)); };

/** État actuel : un résumé par set analysé (le plus récent si un set a été analysé plusieurs fois). */
function currentState() {
  const jobs = (readJson(JOBS_FILE, {}).jobs || []).filter((j) => j && ['done', 'error', 'interrupted'].includes(j.status));
  const verdicts = readJson(VERDICTS_FILE, {});
  const sets = {};
  for (const j of jobs) {
    const mine = verdicts[j.id] || {};
    // Les avis sont enregistrés avec la normalisation de l'application (trackNames.norm) : on compare sur artiste et titre normalisés ici
    const verdictOf = (t) => { const v = Object.values(mine).find((x) => key(x.artist, x.title) === key(t.artist, t.title)); return v ? v.verdict : null; };
    const tracks = (j.tracks || []).filter((t) => !t.unknown);
    const s = {
      id: j.id, title: j.title || j.id, duration: j.duration || 0, status: j.status,
      windows: j.total || 0, found: tracks.length, sure: tracks.filter((t) => !t.doubtful).length,
      ids: (j.tracks || []).filter((t) => t.unknown).length,
      ok: tracks.filter((t) => verdictOf(t) === 'ok').length, wrong: tracks.filter((t) => verdictOf(t) === 'wrong').length,
      analysisMs: j.startedAt && j.endedAt ? j.endedAt - j.startedAt - (j.waitMs || 0) : 0,
      endedAt: j.endedAt || 0,
      foundKeys: tracks.map((t) => key(t.artist, t.title)),
      confirmedKeys: Object.values(mine).filter((v) => v.verdict === 'ok').map((v) => key(v.artist, v.title)),
      wrongKeys: Object.values(mine).filter((v) => v.verdict === 'wrong').map((v) => key(v.artist, v.title))
    };
    if (!sets[j.id] || sets[j.id].endedAt < s.endedAt) sets[j.id] = s;
  }
  return sets;
}

function printTable(sets) {
  const list = Object.values(sets).sort((a, b) => b.endedAt - a.endedAt);
  if (!list.length) { console.log('Aucune analyse terminée. Lance une analyse dans Import › Playlists et sets, puis relance ce script.'); return; }
  console.log(`${pad('Set', 38)} ${pad('durée', 8, true)} ${pad('trouvés', 8, true)} ${pad('sûrs', 5, true)} ${pad('ID', 4, true)} ${pad('/h', 5, true)} ${pad('justes', 7, true)} ${pad('faux', 5, true)} ${pad('à vérif.', 9, true)} ${pad('précision', 10, true)}`);
  const tot = { duration: 0, found: 0, sure: 0, ids: 0, ok: 0, wrong: 0 };
  for (const s of list) {
    const perHour = s.duration ? (s.found / (s.duration / 3600)).toFixed(1) : '-';
    const prec = s.ok + s.wrong ? `${Math.round((s.ok / (s.ok + s.wrong)) * 100)} %` : '-';
    console.log(`${pad(s.title, 38)} ${pad(clock(s.duration), 8, true)} ${pad(s.found, 8, true)} ${pad(s.sure, 5, true)} ${pad(s.ids, 4, true)} ${pad(perHour, 5, true)} ${pad(s.ok, 7, true)} ${pad(s.wrong, 5, true)} ${pad(s.found - s.ok - s.wrong, 9, true)} ${pad(prec, 10, true)}`);
    for (const k of Object.keys(tot)) tot[k] += s[k];
  }
  const prec = tot.ok + tot.wrong ? `${Math.round((tot.ok / (tot.ok + tot.wrong)) * 100)} %` : '-';
  console.log(`${pad('TOTAL', 38)} ${pad(clock(tot.duration), 8, true)} ${pad(tot.found, 8, true)} ${pad(tot.sure, 5, true)} ${pad(tot.ids, 4, true)} ${pad(tot.duration ? (tot.found / (tot.duration / 3600)).toFixed(1) : '-', 5, true)} ${pad(tot.ok, 7, true)} ${pad(tot.wrong, 5, true)} ${pad(tot.found - tot.ok - tot.wrong, 9, true)} ${pad(prec, 10, true)}`);
}

function compare(name) {
  const before = readJson(path.join(BENCH_DIR, `${name}.json`), null);
  if (!before) { console.error(`Aucune mesure « ${name} » (data/set-bench/${name}.json). Fais d'abord : node scripts/bench-sets.js snapshot ${name}`); process.exit(1); }
  const now = currentState();
  const common = Object.keys(now).filter((id) => before.sets[id]);
  if (!common.length) { console.log('Aucun set en commun entre les deux mesures.'); return; }
  console.log(`Comparaison avec « ${name} » (${new Date(before.at).toLocaleString('fr-FR')}) : ${common.length} set(s)\n`);
  for (const id of common) {
    const a = before.sets[id]; const b = now[id];
    const sign = (n) => (n > 0 ? `+${n}` : String(n));
    // Avis connus maintenant (y compris donnés après la première mesure) : appliqués aux deux analyses
    const confirmed = new Set([...a.confirmedKeys, ...b.confirmedKeys]);
    const wrongs = new Set([...a.wrongKeys, ...b.wrongKeys]);
    const hits = (s) => s.foundKeys.filter((k) => confirmed.has(k)).length;
    const errs = (s) => s.foundKeys.filter((k) => wrongs.has(k)).length;
    const newOnes = b.foundKeys.filter((k) => !a.foundKeys.includes(k) && !confirmed.has(k) && !wrongs.has(k)).length;
    console.log(`• ${b.title}`);
    console.log(`  trouvés ${a.found} → ${b.found} (${sign(b.found - a.found)}) · justes retrouvés ${hits(a)} → ${hits(b)} · faux ${errs(a)} → ${errs(b)} · ID ${a.ids} → ${b.ids}`);
    if (newOnes) console.log(`  ${newOnes} nouveau(x) morceau(x) jamais vérifié(s) : à vérifier dans la page`);
    if (a.analysisMs && b.analysisMs) console.log(`  durée d'analyse ${clock(a.analysisMs / 1000)} → ${clock(b.analysisMs / 1000)}`);
  }
}

const [cmd, name] = process.argv.slice(2);
if (cmd === 'snapshot') {
  if (!name || !/^[\w.-]{1,40}$/.test(name)) { console.error('Donne un nom simple : node scripts/bench-sets.js snapshot avant'); process.exit(1); }
  fs.mkdirSync(BENCH_DIR, { recursive: true });
  fs.writeFileSync(path.join(BENCH_DIR, `${name}.json`), JSON.stringify({ at: Date.now(), sets: currentState() }, null, 1));
  printTable(currentState());
  console.log(`\nMesure enregistrée sous « ${name} ». Après une amélioration et une nouvelle analyse : node scripts/bench-sets.js compare ${name}`);
} else if (cmd === 'compare') {
  if (!name) { console.error('Donne le nom de la mesure : node scripts/bench-sets.js compare avant'); process.exit(1); }
  compare(name);
} else {
  printTable(currentState());
}
