#!/usr/bin/env node
/**
 * Teste la reconnaissance à l'écoute d'un set SoundCloud (bêta) depuis le serveur, sans passer par la page.
 *   docker exec music-automation node scripts/test-set-recognition.js <lien du set SoundCloud>          (set entier)
 *   docker exec music-automation node scripts/test-set-recognition.js <lien du set SoundCloud> 5        (5 premiers extraits : test rapide)
 *   … ajouter « rapide » à la fin : sans l'écoute approfondie (pas de nouvel essai en compensant la vitesse du DJ), pour comparer
 *   … ajouter « mesures » à la fin : sans sauts (chaque extrait est écouté), et à la fin, pour chaque extrait reconnu, sa position
 *     dans le morceau et la durée du morceau (Deezer, via le code ISRC) sont enregistrées dans data/set-mesures.json : de quoi
 *     simuler d'autres règles de sauts sur un vrai set. Fichier sans données personnelles (titres et horaires seulement).
 * Affiche l'avancement puis les morceaux reconnus. Rien n'est enregistré ni téléchargé. Ctrl+C pour arrêter.
 * Demande la bibliothèque shazamio-core : docker exec music-automation npm install shazamio-core
 */
const sources = require('../src/importSources');
const recognition = require('../src/setRecognition');

(async () => {
  const link = process.argv[2];
  const limit = Number(process.argv[3]) || 0;
  const deep = !process.argv.slice(3).includes('rapide');
  const measures = process.argv.slice(3).includes('mesures');
  if (!link) { console.log('Usage : node scripts/test-set-recognition.js <lien du set SoundCloud> [nombre d\'extraits]'); process.exit(1); }
  try {
    const set = await sources.inspect(link);
    if (set.kind !== 'set' || !set.audio) throw new Error('ce lien n\'est pas un set SoundCloud (un morceau seul, pas une playlist ni un profil).');
    console.log(`Set : « ${set.title} » (${set.subtitle}) · tracklist écrite : ${set.tracks.length ? `${set.tracks.length} morceau(x)` : 'aucune'}`);
    let job = await recognition.start(set.audio, { again: true, limit, deep, noSkip: measures });
    console.log(`Analyse de ${job.total} extrait(s) de 12 s (un toutes les 45 s)${deep ? ', écoute approfondie' : ''}${measures ? ', sans sauts (mesures)' : ''}…`);
    let last = '';
    while (job.status === 'running') {
      await new Promise((r) => setTimeout(r, 2000));
      job = recognition.status(job.id);
      const left = job.remaining == null ? '' : ` · environ ${Math.max(1, Math.round(job.remaining / 60))} min restante(s)`;
      const line = `  ${job.done} / ${job.total} extraits · ${job.found} morceau(x) reconnu(s)${left}${job.waiting ? ` · ${job.waiting}` : ''}`;
      if (line !== last) { console.log(line); last = line; }
    }
    if (job.error) console.log(`Analyse arrêtée : ${job.error}`);
    if (job.warning) console.log(job.warning);
    console.log(`Résultat (${job.status}) : ${job.found} morceau(x) reconnu(s), dont ${job.found - job.sure} à vérifier ; ${job.skipped} extrait(s) sauté(s) (morceau déjà reconnu)${deep ? ` ; ${job.recovered} extrait(s) reconnu(s) grâce à l'écoute approfondie` : ''}`);
    job.tracks.forEach((t, i) => console.log(`  ${String(i + 1).padStart(2)}. [${t.time}] ${t.artist} - ${t.title}${t.unknown ? '' : `  (${t.hits} extrait${t.hits > 1 ? 's' : ''}${t.doubtful ? ', à vérifier' : ''})`}`));
    if (measures) await saveMeasures(job.id);
    process.exit(job.status === 'done' ? 0 : 1);
  } catch (err) {
    console.log(`Erreur : ${err.message}`);
    process.exit(1);
  }
})();

/** Mesures pour simuler d'autres règles de sauts : chaque extrait (heure dans le set, morceau, position dans le morceau) + durées. */
async function saveMeasures(id) {
  const fs = require('fs');
  const path = require('path');
  const axios = require('axios');
  const job = recognition._test.jobs.get(String(id));
  if (!job) return;
  const durations = {};
  const keys = new Map();
  for (const w of job.windows) if (w.match && !keys.has(w.match.key)) keys.set(w.match.key, w.match);
  console.log(`Durées des ${keys.size} morceaux (Deezer)…`);
  for (const [key, m] of keys) {
    let duration = null;
    try {
      if (m.isrc) duration = (await axios.get(`https://api.deezer.com/track/isrc:${encodeURIComponent(m.isrc)}`, { timeout: 10000 })).data?.duration || null;
      if (!duration) {
        const q = `artist:"${m.artist}" track:"${m.title}"`;
        duration = (await axios.get('https://api.deezer.com/search', { params: { q, limit: 1 }, timeout: 10000 })).data?.data?.[0]?.duration || null;
      }
    } catch (e) { /* durée inconnue */ }
    durations[key] = duration;
    await new Promise((r) => setTimeout(r, 150)); // Deezer : pas plus de quelques demandes par seconde
  }
  const out = {
    title: job.title, duration: job.duration, step: 45, deep: job.deep,
    windows: job.windows.slice().sort((a, b) => a.seconds - b.seconds).map((w) => (w.match
      ? { s: w.seconds, key: w.match.key, artist: w.match.artist, title: w.match.title, offset: w.match.offset, speed: w.match.speed || 1, trackDuration: durations[w.match.key] }
      : { s: w.seconds }))
  };
  const file = path.join(__dirname, '..', 'data', 'set-mesures.json');
  fs.writeFileSync(file, JSON.stringify(out, null, 1));
  const known = Object.values(durations).filter(Boolean).length;
  console.log(`Mesures enregistrées : ${file} (${out.windows.length} extraits, durée connue pour ${known} morceaux sur ${keys.size}).`);
}

