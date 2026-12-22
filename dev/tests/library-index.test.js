/** Index local de la bibliothèque : à jour ou rien (npm run test:index). Sans serveur. */
const fs = require('fs'); const os = require('os'); const path = require('path'); const assert = require('assert');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'index-')); process.env.SETTINGS_FILE = path.join(dir, 'settings.json');
const wait = (ms) => new Promise((r) => setTimeout(r, ms)); let now = Date.now(); const real = Date.now; Date.now = () => now + (real() - t0); const t0 = real();
const { slot, background, wake } = require('../../src/serverGate'); let L = require('../../src/libraryIndex');
const tr = [{ id: '1', title: "L'école du micro", artist: 'IAM feat. X', albumArtist: 'IAM', album: 'A', albumId: 'a', artistId: 'z' }, { id: '2', title: '東京 Night', artist: 'Björk', albumArtist: 'Björk', album: 'B', albumId: 'b', artistId: 'y' }];
const al = [{ id: 'a', title: 'A', artist: 'IAM', artistId: 'z' }, { id: 'b', title: 'B', artist: 'Björk', artistId: 'y' }]; const ar = [{ id: 'y', name: 'Björk' }, { id: 'z', name: 'IAM' }];
let reads = 0; let soft = 1; const pg = (l) => async (s, n) => { reads++; return { items: l.slice(s, s + n), total: l.length }; };
const src = { key: 'k', stamp: async () => `${tr.length}##${soft}`, tracks: pg(tr), albums: pg(al), artists: pg(ar) };
(async () => {
  assert.strictEqual(await L.get(src), null, 'pas encore lu : le serveur'); await wait(50);
  let d = await L.get(src); assert(d && d.tracks.length === 2);
  const s = (q) => { const r = L.search(d, q); return r && r.tracks.map((x) => x.id).join(); };
  assert.strictEqual(s('ecole'), '1'); assert.strictEqual(s('iam micro'), '1'); assert.strictEqual(s('bjork'), '2'); assert.strictEqual(s('東京'), '2'); assert.strictEqual(L.search(d, 'zzz'), null);
  assert.deepStrictEqual(L.search(d, 'iam micro inconnu ecole'), { tracks: [], albums: [], artists: [ar[1]], found: 0 });
  tr.push({ ...tr[0], id: '3', title: 'Nouveau' }); // ajouté ailleurs
  now += 11 * 60e3; assert.strictEqual(await L.get(src), null, 'plus de 10 min : vérifié avant de répondre'); await wait(3300);
  d = await L.get(src); assert.strictEqual(d.tracks.length, 3, 'relu');
  L.changed(); assert.strictEqual(await L.get(src), null, 'changé par MusicAmp : le serveur, tout de suite');
  for (const e of L._all.values()) clearTimeout(e.timer), e.timer = null; await L.get(src); await wait(3300); d = await L.get(src); assert(d, 'relu après le changement');
  soft = 2; now += 11 * 60e3; assert(await L.get(src), 'seules les dates ont bougé : sert encore'); await wait(60); assert.strictEqual(await (async () => [...L._all.values()][0].stamp)(), '3##2', 'et relu derrière');
  delete require.cache[require.resolve('../../src/libraryIndex')]; L = require('../../src/libraryIndex'); reads = 0; await wait(50); d = await L.get(src); assert(d && d.tracks.length === 3 && !reads, 'redémarrage : repris du disque');
  tr.pop(); delete require.cache[require.resolve('../../src/libraryIndex')]; L = require('../../src/libraryIndex'); assert.strictEqual(await L.get(src), null, 'redémarrage, bibliothèque changée entre-temps : le serveur');
  // Priorités : le fond attend la personne, sauf si quelqu'un attend ce résultat
  const f = await slot(); const order = []; const tok = { bg: true }; const b1 = background(async () => { const x = await slot(); order.push('fond'); x(); }, tok); await wait(20); assert.deepStrictEqual(order, []);
  const u = await slot(); order.push('page'); u(); await wait(5); assert.deepStrictEqual(order, ['page']); tok.bg = false; wake(); await b1; assert.deepStrictEqual(order, ['page', 'fond']); f();
  fs.rmSync(dir, { recursive: true, force: true }); console.log("✓ Index local : à jour ou rien, reprise après redémarrage, priorités."); process.exit(0);
})().catch((e) => { console.error(`✗ ${e.stack}`); process.exit(1); });
