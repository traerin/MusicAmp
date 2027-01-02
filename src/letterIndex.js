/**
 * Barre # A … Z de la Bibliothèque (titres, albums, artistes) : à quelle position de la liste triée commence chaque lettre.
 * Les lettres d'autres écritures (東, Д…) viennent après Z dans une liste triée : comptées à part (`after`), pour ne pas décaler A … Z.
 */
const LETTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ'.split('');
const LATIN = { Ø: 'O', Œ: 'O', Æ: 'A', Ł: 'L', Đ: 'D', Ð: 'D', Þ: 'T', ẞ: 'S', ß: 'S', Ħ: 'H', İ: 'I', ı: 'I' };
const ARTICLES = /^(the|el|la|los|las|le|les|os|as|o|a)\s+(?=\S)/i; // articles que Navidrome ignore pour trier

const empty = () => Object.fromEntries(['#', ...LETTERS, 'after'].map((l) => [l, 0]));
/** Case d'un texte : 'A' … 'Z', '#' (chiffre, signe, vide) ou 'after' (autre écriture). */
function bucket(text) {
  const c = [...String(text || '').trim().normalize('NFD').replace(/[\u0300-\u036f]/g, '')][0] || '';
  const up = (LATIN[c] || c).toUpperCase(); const k = LATIN[up] || up[0];
  return LETTERS.includes(k) ? k : /\p{L}/u.test(c) ? 'after' : '#';
}
/** Comptage d'une liste de noms ; `articles` : « The Beatles » est rangé à B. */
function countNames(names, { articles = false } = {}) {
  const counts = empty();
  for (const n of names) counts[bucket(articles ? String(n || '').trim().replace(ARTICLES, '') : n)]++;
  return counts;
}
/** -> [{ letter, offset, count }] dans l'ordre de la liste : # A … Z, ou Z … A # (`desc`). */
function layout(counts, desc = false) {
  const order = desc ? [...LETTERS].reverse().concat('#') : ['#', ...LETTERS];
  let offset = desc ? counts.after || 0 : 0;
  return order.map((l) => { const item = { letter: l, offset, count: counts[l] || 0 }; offset += item.count; return item; });
}
module.exports = { LETTERS, empty, bucket, countNames, layout };
