#!/usr/bin/env node
'use strict';
/**
 * Diagnostic de l'API Beatport v4 (jetons automatiques).
 *   docker exec -e BEATPORT_USERNAME=... -e BEATPORT_PASSWORD=... music-automation node scripts/diag-beatport-api.js "daft punk"
 * (ou variables déjà définies dans le conteneur). N'affiche JAMAIS de jeton. Réponses brutes: /tmp/diag-bp-*.json
 */
const fs = require('fs');
const auth = require('../src/beatportAuth');
const q = process.argv.slice(2).join(' ') || 'daft punk';

const short = (v) => v == null ? v : typeof v === 'object' ? (v.name || v.label || JSON.stringify(v).slice(0, 60)) : String(v).slice(0, 80);
async function step(label, file, p, params) {
  try {
    const r = await auth.apiGet(p, params);
    const d = r.data;
    console.log(`\n== ${label}\n   GET ${p} ${JSON.stringify(params)}\n   HTTP ${r.status}`);
    if (typeof d === 'string') { console.log('   (pas du JSON) début:', d.replace(/\s+/g, ' ').slice(0, 160)); return; }
    fs.writeFileSync(`/tmp/diag-bp-${file}.json`, JSON.stringify(d, null, 2));
    console.log('   clés de la réponse:', Object.keys(d || {}).join(', '));
    if (d && d.detail) console.log('   detail:', short(d.detail));
    const list = d && (d.results || d.tracks || d.data);
    const arr = Array.isArray(list) ? list : (list && typeof list === 'object' ? Object.entries(list).map(([k, v]) => ({ _groupe: k, n: Array.isArray(v) ? v.length : '?' })) : []);
    if (d && d.count != null) console.log('   count:', d.count);
    console.log('   éléments:', arr.length);
    const t = Array.isArray(list) ? list[0] : (list && list.tracks && list.tracks[0]);
    if (t) {
      console.log('   1er élément — champs:', Object.keys(t).join(', '));
      console.log('   → name:', short(t.name), '| mix:', short(t.mix_name), '| artistes:', (t.artists || []).map((a) => a.name).join(', '),
        '| bpm:', t.bpm, '| key:', short(t.key), '| genre:', short(t.genre), '| sub_genre:', short(t.sub_genre),
        '| label:', short(t.release && t.release.label || t.label), '| date:', t.publish_date || t.new_release_date);
    } else if (arr.length) console.log('   groupes:', JSON.stringify(arr).slice(0, 300));
  } catch (e) { console.log(`\n== ${label}\n   ERREUR: ${e.message}`); }
}

(async () => {
  console.log('Configuré :', auth.isConfigured() ? 'oui' : 'NON (BEATPORT_USERNAME/PASSWORD ou BEATPORT_REFRESH_TOKEN manquants)');
  try { await auth.getAccessToken(); const s = auth.status(); console.log(`Jeton obtenu via « ${s.source} », valable ~${s.expiresInS} s (valeur masquée)`); }
  catch (e) { console.log('ÉCHEC authentification :', e.message); process.exit(1); }
  await step('Recherche libre', 'search', '/v4/catalog/search/', { q, per_page: 5 });
  await step('Titres par nom', 'tracks-name', '/v4/catalog/tracks/', { name: q, per_page: 5 });
  await step('Filtres électro (BPM 120-128, genre techno, label contient "drumcode")', 'tracks-filters', '/v4/catalog/tracks/',
    { bpm: '120:128', genre_name: 'Techno (Peak Time / Driving)', label_name: 'drumcode', per_page: 5 });
  await step('Rafraîchissement (2e appel, doit réutiliser le jeton)', 'again', '/v4/catalog/search/', { q: 'the', per_page: 1 });
  console.log('\nTerminé. Envoie-moi cette sortie (sans jeton, il n\'y en a pas).');
})();
