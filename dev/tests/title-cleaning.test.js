#!/usr/bin/env node
/**
 * Tests de non-régression du nettoyage des titres (src/trackNames.js).
 * Lancer : npm run test:titles   (ou node dev/tests/title-cleaning.test.js)
 * Chaque cas : [titre brut, titre attendu après stripNoise].
 * Règle : un groupe entre crochets (de toute forme) qui n'est qu'un label, une chaîne ou de la promo est retiré ;
 * une version (remix, edit, extended, live…) ou un invité (feat) est gardé.
 */
const assert = require('assert');
const path = require('path');
const { stripNoise, cleanOddBrackets, cleanVideoNames, normalizeBrackets } = require(path.join(__dirname, '../../src/trackNames'));
const VIDEO_CASES = require('./video-title-cases');

const STRIP = [
  // Le cas d'origine : crochets lenticulaires pleins U+3010 / U+3011 autour d'un label
  ['Wildest Word【useless seconds】', 'Wildest Word'],
  ['marino2 - Wildest Word【useless seconds】', 'marino2 - Wildest Word'],
  // Autres crochets CJK / pleine largeur
  ['Song「MV」', 'Song'],
  ['Song 『Official Video』', 'Song'],
  ['A - B《Some Records》', 'A - B'],
  ['Song〔Label〕', 'Song'],
  ['Song〖Label〗', 'Song'],
  ['Song［Label］', 'Song'],
  // Versions et invités gardés, quelle que soit la forme des crochets
  ['Song【Extended Mix】', 'Song [Extended Mix]'],
  ['Song【Joe Remix】【Label】', 'Song [Joe Remix]'],
  ['Song（feat. Joe）', 'Song (feat. Joe)'],
  ['Song【Radio Edit】', 'Song [Radio Edit]'],
  ['Song【Live】', 'Song [Live]'],
  // « Original Mix » : retiré, comme avec ( ) aujourd'hui
  ['Song【Original Mix】', 'Song'],
  // Comportement existant inchangé
  ['Song (Club Edit) [Label]', 'Song (Club Edit)'],
  ['Artist - Title (Official Video)', 'Artist - Title'],
  ['Title [Live]', 'Title [Live]'],
  ['Title (Interlude)', 'Title (Interlude)'],
  ['Normal Title', 'Normal Title'],
  ['01 - Track', 'Track'],
  // Crochet non refermé : laissé tel quel
  ['Song【open', 'Song【open']
];

let failed = 0;
const check = (name, fn) => {
  try { fn(); } catch (e) { failed++; console.error(`✗ ${name}\n  ${e.message}`); }
};

for (const [input, expected] of STRIP) {
  check(`stripNoise(${JSON.stringify(input)})`, () => assert.strictEqual(stripNoise(input), expected));
}

check('cleanOddBrackets laisse les titres sans crochets exotiques intacts', () => {
  for (const t of ['Song (Club Edit) [Label]', 'Normal Title', 'Title (Official Video)']) assert.strictEqual(cleanOddBrackets(t), t);
});
check('cleanOddBrackets retire le label du cas marino2', () => assert.strictEqual(cleanOddBrackets('Wildest Word【useless seconds】'), 'Wildest Word'));
check('normalizeBrackets ramène 【】 à [ ]', () => assert.strictEqual(normalizeBrackets('A【b】'), 'A [b]'));
check('cleanVideoNames : artiste + titre du cas marino2', () => {
  const r = cleanVideoNames('marino2 - Wildest Word【useless seconds】');
  assert.strictEqual(r.artist, 'marino2');
  assert.strictEqual(r.title, 'Wildest Word');
});

// Titres de vidéos : crochets, parenthèses et guillemets de toutes formes (CJK, pleine largeur, ornementaux…)
for (const [raw, channel, artist, title] of VIDEO_CASES) {
  check(`cleanVideoNames(${JSON.stringify(raw)}, ${JSON.stringify(channel)})`, () => {
    const r = cleanVideoNames(raw, channel);
    assert.deepStrictEqual([r.artist || null, r.title], [artist, title]);
  });
}

if (failed) { console.error(`\n${failed} test(s) en échec.`); process.exit(1); }
console.log(`✓ Nettoyage des titres : ${STRIP.length + 4 + VIDEO_CASES.length} cas, tout est bon.`);
