/** Barre # A … Z de la Bibliothèque : chaque lettre à sa vraie position dans la liste (npm run test:letters). Sans serveur. */
const assert = require('assert'); const { bucket, countNames, layout } = require('../../src/letterIndex');
for (const [t, k] of [['Aaliyah', 'A'], ['école', 'E'], ['Øfdream', 'O'], ['ßeta', 'S'], ['2Pac', '#'], ['(intro)', '#'], ['', '#'], ['#', '#'], [null, '#'], ['東京事変', 'after'], ['Кино', 'after'], ['  Björk', 'B']]) assert.strictEqual(bucket(t), k, `« ${t} » → ${k}`);
const list = ['2Pac', '50 Cent', 'Aaliyah', 'Air', 'The Beatles', 'Björk', 'Zapp', '東京事変'];
const counts = countNames(list, { articles: true }); const at = (l, desc) => layout(counts, desc).find((x) => x.letter === l);
assert.deepStrictEqual(['#', 'A', 'B', 'Z'].map((l) => at(l).offset), [0, 2, 4, 6]);
const back = [...list].reverse(); assert.deepStrictEqual(['Z', 'B', 'A', '#'].map((l) => at(l, true).offset), [1, 2, 4, 6]); assert.strictEqual(back[1], 'Zapp');
assert.strictEqual(at('C').count, 0); assert.strictEqual(countNames(['The Beatles']).T, 1); assert.strictEqual(countNames(['The'], { articles: true }).T, 1);
console.log('✅ barre des lettres');
