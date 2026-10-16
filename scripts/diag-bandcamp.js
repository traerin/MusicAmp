#!/usr/bin/env node
'use strict';
/**
 * Diagnostic de la recherche Bandcamp : teste, depuis le conteneur, la page de résultats ET l'API JSON de Bandcamp.
 *   docker exec music-automation node scripts/diag-bandcamp.js "daft punk"
 * Écrit les réponses brutes dans /tmp/diag-bc-page.html et /tmp/diag-bc-api.json (à envoyer si ça ne marche toujours pas).
 */
const fs = require('fs');
const axios = require('axios');
const cheerio = require('cheerio');
const bandcamp = require('../src/bandcamp');
const q = process.argv.slice(2).join(' ') || 'daft punk';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

async function main() {
  console.log(`Recherche : « ${q} »\n`);

  console.log('== 1. Page de résultats (https://bandcamp.com/search)');
  try {
    const r = await axios.get('https://bandcamp.com/search', { params: { q, item_type: 't' }, headers: { 'User-Agent': UA, 'Accept-Language': 'en-US,en;q=0.9' }, timeout: 10000, responseType: 'text', transformResponse: (b) => b, validateStatus: () => true });
    const html = String(r.data || '');
    fs.writeFileSync('/tmp/diag-bc-page.html', html);
    const $ = cheerio.load(html);
    console.log(`   HTTP ${r.status}, ${html.length} octets, titre de page : ${$('title').first().text().trim().slice(0, 80) || '(aucun)'}`);
    console.log(`   résultats « li.searchresult » : ${$('li.searchresult').length}`);
    const parsed = bandcamp.parseBandcampSearch(html);
    console.log(`   morceaux reconnus par l'appli : ${parsed.items.length}`);
    if (/captcha|cloudflare|just a moment|verify you are human/i.test(html)) console.log('   ⚠️ la page ressemble à une vérification anti-robot.');
    const first = $('li.searchresult').first();
    if (first.length) console.log('   1er résultat — classes internes :', first.find('*').map((_, e) => $(e).attr('class')).get().filter(Boolean).slice(0, 12).join(' | '));
    else console.log('   début de la page :', html.replace(/\s+/g, ' ').slice(0, 200));
  } catch (err) { console.log('   ERREUR :', err.message); }

  console.log('\n== 2. API JSON (https://bandcamp.com/api/bcsearch_public_api/1/autocomplete_elastic)');
  try {
    const r = await axios.post('https://bandcamp.com/api/bcsearch_public_api/1/autocomplete_elastic', { search_text: q, search_filter: 't', full_page: true, fan_id: null }, { headers: { 'User-Agent': UA, 'Content-Type': 'application/json', Accept: 'application/json' }, timeout: 10000, validateStatus: () => true });
    fs.writeFileSync('/tmp/diag-bc-api.json', JSON.stringify(r.data, null, 2));
    console.log(`   HTTP ${r.status}`);
    const results = r.data && r.data.auto && r.data.auto.results;
    console.log(`   résultats : ${Array.isArray(results) ? results.length : '(format inattendu)'}`);
    if (Array.isArray(results) && results[0]) console.log('   1er résultat — champs :', Object.keys(results[0]).join(', '), '\n   →', results[0].type, '|', results[0].name, '|', results[0].band_name, '|', results[0].album_name, '|', results[0].item_url_path);
    const items = bandcamp.parseApiResults ? bandcamp.parseApiResults(r.data) : [];
    console.log(`   morceaux reconnus par l'appli : ${items.length}`);
  } catch (err) { console.log('   ERREUR :', err.message); }

  console.log('\n== 3. Ce que renvoie la fonction de l\'appli');
  try {
    const items = await bandcamp.searchBandcamp(q);
    console.log(`   ${items.length} morceau(x)`, items.slice(0, 3).map((i) => `\n   - ${i.artist} — ${i.title} (${i.album}) ${i.sourceUrl}`).join(''));
  } catch (err) { console.log('   ERREUR :', err.message); }
}
async function uaTest() {
  console.log('\n== 4. Même page de résultats avec trois identifications différentes (pour savoir ce qui déclenche la vérification)');
  const variants = [
    ['identification par défaut d\'axios', undefined],
    ['identification honnête de l\'appli', 'music-automation/1.0 (+usage personnel)'],
    ['identification « navigateur » actuelle de l\'appli', UA]
  ];
  for (const [label, ua] of variants) {
    try {
      const headers = ua ? { 'User-Agent': ua } : {};
      const r = await axios.get('https://bandcamp.com/search', { params: { q, item_type: 't' }, headers, timeout: 10000, responseType: 'text', transformResponse: (b) => b, validateStatus: () => true });
      const html = String(r.data || '');
      const cheerio2 = cheerio.load(html);
      console.log(`   ${label} : HTTP ${r.status}, ${html.length} octets, ${/client challenge/i.test(html) ? 'VÉRIFICATION ANTI-ROBOT' : `${cheerio2('li.searchresult').length} résultat(s)`}`);
    } catch (err) { console.log(`   ${label} : ERREUR ${err.message}`); }
  }
  console.log('\n== 5. Page d\'accueil (https://bandcamp.com/)');
  try {
    const r = await axios.get('https://bandcamp.com/', { timeout: 10000, responseType: 'text', transformResponse: (b) => b, validateStatus: () => true });
    console.log(`   HTTP ${r.status}, ${/client challenge/i.test(String(r.data)) ? 'VÉRIFICATION ANTI-ROBOT' : 'page normale'}`);
  } catch (err) { console.log('   ERREUR', err.message); }
}
async function braveTest() {
  const key = require('../src/settingsStore').getBraveSearchKey();
  console.log('\n== 6. Brave Search (clé : ' + (key ? 'présente' : 'AUCUNE — Réglages > Sources de recherche ou BRAVE_SEARCH_API_KEY') + ')');
  if (!key) return;
  try {
    const r = await axios.get('https://api.search.brave.com/res/v1/web/search', { params: { q: `${q} site:bandcamp.com`, count: 20 }, headers: { Accept: 'application/json', 'X-Subscription-Token': key }, timeout: 10000, validateStatus: () => true });
    fs.writeFileSync('/tmp/diag-bc-brave.json', JSON.stringify(r.data, null, 2));
    const results = (r.data && r.data.web && r.data.web.results) || [];
    console.log(`   HTTP ${r.status}, ${results.length} résultat(s) web`);
    results.slice(0, 5).forEach((x) => console.log(`   - ${String(x.title).replace(/<[^>]+>/g, '')}  ${x.url}`));
    const items = bandcamp.parseBraveResults(r.data);
    console.log(`   morceaux reconnus par l'appli : ${items.length}`);
    items.slice(0, 5).forEach((i) => console.log(`   → ${i.artist} — ${i.title} (${i.album}${i.year ? `, ${i.year}` : ''})`));
  } catch (err) { console.log('   ERREUR :', err.message); }
}
main().then(uaTest).then(braveTest);
