/** Artistes cités sur un titre : retrouver ceux qui ne sont que sur des compilations, sans mélanger les noms proches (npm run test:artists). Sans serveur. */
const assert = require('assert'); const { credited, mainName, isVarious } = require('../../src/artistNames');
const yes = [['Larry Heard', 'Larry Heard'], ['LARRY HEARD', 'Larry Heard'], ['Larry Heard feat. Robert Owens', 'Larry Heard'], ['Larry Heard feat. Robert Owens', 'Robert Owens'], ['Kerri Chandler & Larry Heard', 'Larry Heard'],
  ['Björk', 'Bjork'], ['Simon & Garfunkel', 'Simon & Garfunkel'], ['Tyler, The Creator feat. Kali Uchis', 'Tyler, The Creator'], ['Médine x Booba', 'Booba'], ['DJ A vs. DJ B', 'DJ B'], ['東京事変', '東京事変'], ['Guns N’ Roses', "Guns N' Roses"], ['A (feat. B)', 'B']];
const no = [['Airbourne', 'Air'], ['Prince Paul', 'Prince'], ['Chase & Status', 'Chase & Stat'], ['Various Artists', 'Larry Heard'], ['', 'Air'], ['Air', ''], ['The Orb', 'Orb'], ['Simon & Garfunkel Tribute', 'Garfunkel']];
for (const [c, n] of yes) assert(credited(c, n), `« ${c} » est bien de ${n}`); for (const [c, n] of no) assert(!credited(c, n), `« ${c} » n'est pas de ${n}`);
assert.strictEqual(mainName('Larry Heard feat. Robert Owens'), 'Larry Heard'); assert.strictEqual(mainName('Chase & Status'), 'Chase & Status'); for (const n of ['Various Artists', 'various', 'VA', 'Artistes divers']) assert(isVarious(n)); assert(!isVarious('Various Production'));
console.log(`✅ artistes des titres : ${yes.length + no.length} cas`);
