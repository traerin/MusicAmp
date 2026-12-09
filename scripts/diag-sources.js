#!/usr/bin/env node
const i18n = require('../src/i18n');
/**
 * Diagnostic des sources « Bandcamp » et « Beatport » : fait la même requête que l'application, puis dit ce qui se passe
 * (réponse du site, page reconnue ou non, résultats lus). Ne modifie rien.
 *
 * Usage (depuis le dossier du projet, ou dans le conteneur) :
 *   node scripts/diag-sources.js "daft punk"
 *   docker exec musicamp node scripts/diag-sources.js "daft punk"
 *
 * Les pages reçues sont enregistrées dans /tmp (diag-bandcamp.html, diag-beatport.html) pour pouvoir les examiner :
 *   docker cp musicamp:/tmp/diag-bandcamp.html .
 * Option --file <page.html> bandcamp|beatport : analyse une page déjà enregistrée au lieu de la télécharger.
 */
const fs = require('fs');
const path = require('path');
const axios = require('axios');
const config = require('../src/config');
const { parseBandcampSearch } = require('../src/bandcamp');
const { parseBeatportSearch } = require('../src/beatport');

const HEADERS = {
  'User-Agent': `${config.BROWSER_USER_AGENT} AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36`,
  'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
  'Accept-Language': 'en-US,en;q=0.9,fr;q=0.8'
};

const SOURCES = {
  bandcamp: { url: 'https://bandcamp.com/search', params: (q) => ({ q, item_type: 't' }), parse: (html) => { const r = parseBandcampSearch(html); return { items: r.items, detail: `${r.rows} résultat(s) dans la page (tous types), ${r.items.length} morceau(x) lu(s)` }; } },
  beatport: { url: 'https://www.beatport.com/search/tracks', params: (q) => ({ q }), parse: (html) => { const r = parseBeatportSearch(html); return { items: r.items, detail: r.hasData ? `bloc de données présent, ${r.found} morceau(x) reconnu(s), ${r.items.length} lu(s)` : 'bloc de données (__NEXT_DATA__) ABSENT' }; } }
};

const clean = (s) => String(s || '').replace(/\s+/g, ' ').trim();

function report(name, html) {
  const title = clean((html.match(/<title[^>]*>([\s\S]*?)<\/title>/i) || [])[1]).slice(0, 120);
  const flags = [
    /captcha|are you a human|verify you are|cf-chl|challenge-platform|just a moment|access denied|attention required/i.test(html) && 'ressemble à une vérification anti-robot / un blocage',
    /id=["']__NEXT_DATA__["']/.test(html) && 'contient __NEXT_DATA__',
    /searchresult/.test(html) && 'contient « searchresult »'
  ].filter(Boolean);
  console.log(`  ${i18n.t('tools.page_size_x_bytes_title_x', html.length, title || '(aucun)')}`);
  if (flags.length) console.log(`  ${i18n.t('tools.markers_x', flags.join(' ; '))}`);
  const { items, detail } = SOURCES[name].parse(html);
  console.log(`  ${i18n.t('tools.analysis_x', detail)}`);
  items.slice(0, 3).forEach((it, i) => console.log(`   ${i + 1}. ${it.artist} — ${it.title}${it.album ? ` (${it.album})` : ''}`));
  if (!items.length) console.log(`  ${i18n.t('tools.start_of_the_page_text_x', clean(html.replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>|<[^>]+>/g, ' ')).slice(0, 300) || i18n.t('setup.empty'))}`);
}

async function main() {
  const args = process.argv.slice(2);
  const fileIdx = args.indexOf('--file');
  if (fileIdx >= 0) {
    const [file, name] = [args[fileIdx + 1], args[fileIdx + 2]];
    if (!file || !SOURCES[name]) { console.log(i18n.t('tools.usage_file_page_html_bandcamp_beatport')); process.exit(1); }
    console.log(`${i18n.t('tools.analysis_of_x_x', file, name)}`);
    report(name, fs.readFileSync(file, 'utf8'));
    return;
  }
  const q = clean(args.join(' ')) || 'daft punk';
  console.log(`${i18n.t('tools.test_search_x', q)}
`);
  for (const name of Object.keys(SOURCES)) {
    console.log(`== ${name} ==`);
    try {
      const res = await axios.get(SOURCES[name].url, {
        params: SOURCES[name].params(q), headers: HEADERS, timeout: 10000, responseType: 'text',
        transformResponse: (b) => b, maxContentLength: 5 * 1024 * 1024, validateStatus: () => true
      });
      const html = typeof res.data === 'string' ? res.data : '';
      console.log(`  ${i18n.t('setup.http_x_x', res.status, res.status >= 400 ? `  ${i18n.t('tools.the_site_refuses_the_request')}` : '')}`);
      const out = path.join('/tmp', `diag-${name}.html`);
      try { fs.writeFileSync(out, html); console.log(`  ${i18n.t('tools.page_saved_x', out)}`); } catch (e) { /* écriture impossible : sans importance */ }
      report(name, html);
    } catch (err) {
      console.log(`  ${i18n.t('tools.failure_before_any_response_x_x', err.code || '', err.message)}`);
      console.log(`  ${i18n.t('tools.no_connection_to_this_site_from')}`);
    }
    console.log('');
  }
}
main().catch((e) => { console.error(e); process.exit(1); });
