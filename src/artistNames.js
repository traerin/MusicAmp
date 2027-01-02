'use strict';
/**
 * Noms d'artistes tels qu'ils sont écrits sur les titres. Un serveur multimédia range un album de plusieurs artistes sous « Various Artists » : le vrai nom
 * n'est alors que sur le titre, et l'artiste n'a pas de fiche. Ces fonctions servent à retrouver ses titres (src/playerLibrary.js, artistByName).
 */
const { isVarious, mainName } = require('./outOfCompilation');

const fold = (x) => String(x || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[’‘`´]/g, "'").replace(/\s+/g, ' ').trim();
const SEPARATORS = /\s*[,;/+&×()[\]]\s*|\s+(?:x|vs\.?|feat\.?|ft\.?|featuring|with|avec|and|et|pres\.?|presents)\s+/i;
/** Artistes cités sur un titre : « A & B feat. C » → a, b, c. */
const people = (credit) => String(credit || '').split(SEPARATORS).map((x) => fold(x).replace(/^(?:feat|ft|featuring)\b\.?\s*/, '')).filter(Boolean);
/**
 * Ce titre est-il crédité à cet artiste ? Nom entier (« Air » ne prend pas « Airbourne », « Prince » pas « Prince Paul »), seul ou parmi d'autres. Un nom qui
 * contient lui-même un séparateur (« Simon & Garfunkel », « Tyler, The Creator ») est cherché en entier.
 */
function credited(credit, name) {
  const f = fold(name); const c = fold(credit); if (!f || !c) return false; if (c === f || people(credit).includes(f)) return true;
  const at = people(name).length > 1 ? c.indexOf(f) : -1; const edge = (ch) => !ch || !/[\p{L}\p{N}]/u.test(ch); return at >= 0 && edge(c[at - 1]) && edge(c[at + f.length]);
}

module.exports = { isVarious, mainName, people, credited, fold };
