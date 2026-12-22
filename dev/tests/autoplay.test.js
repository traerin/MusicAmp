/** Lecture automatique : variété de la suite (npm run test:autoplay). Sans serveur : données inventées ; demande npm install. */
const fs = require('fs'); const os = require('os'); const path = require('path'); const assert = require('assert');
const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'autoplay-')), 'features.json');
process.env.TRACK_FEATURES_FILE = file;
const N = Number(process.env.TRACKS) || 3000; const styles = [['rap', 'french'], ['techno'], ['rock'], ['jazz']]; const data = {}; const tracks = [];
for (let i = 0; i < N; i++) { const a = Math.floor(i / 30); const ar = a === 0 ? ['Médine', 'Médine feat. Soolking', 'Médine x Booba'][i % 3] : `Artiste ${a}`;
  data[`plex:${i}`] = { g: styles[a % 4], b: 80 + (i * 7) % 60, k: '', y: 2000 + a % 20, v: 2, at: Date.now(), al: 1, ar }; tracks.push({ id: String(i), albumId: `al${Math.floor(i / 10)}`, artist: ar }); }
fs.writeFileSync(file, JSON.stringify(data));
const F = require('../../src/trackFeatures');
for (const [a, b] of [['Médine feat. Soolking', 'medine'], ['Médine x Booba', 'medine'], ['Jedi Mind Tricks (ft. Eamon)', 'jedi mind tricks'], ['Lil Nas X', 'lil nas x'], ['AC/DC', 'ac/dc'], ['Daft Punk', 'daft punk'], ['Various Artists', '']]) assert.strictEqual(F.mainArtist(a), b, a);
(async () => {
  const t0 = Date.now(); const near = F.nearInLibrary('plex', '0', { count: 60 }); const ms = Date.now() - t0;
  assert(near.length >= 20 && near.every((id) => Math.floor(id / 30) % 4 === 0 && Number(id) >= 30), 'même style, autres artistes');
  const own = tracks.slice(1, 30); const list = [...own, ...near.map((id) => tracks[id])].map((x) => ({ id: x.id, artist: F.mainArtist(x.artist), albumId: x.albumId, bonus: 0 }));
  const feats = await F.featuresOf([tracks[0], ...list.map((x) => tracks[x.id])], { server: 'plex' }, 0);
  const by = new Map(list.map((x) => [x.id, x]));
  for (let k = 0; k < 50; k++) {
    const out = F.variedFollowers('0', list, feats, 10, ['medine']).map((id) => by.get(id)); const n = (f) => Math.max(...Object.values(out.reduce((o, x) => { o[x[f]] = (o[x[f]] || 0) + 1; return o; }, {})));
    assert(out.length === 10 && new Set(out).size === 10); assert(n('artist') <= 2 && n('albumId') <= 1, 'au plus 2 par artiste, 1 par album');
    out.forEach((x, i) => assert(!out.slice(Math.max(0, i - 2), i).some((y) => y.artist === x.artist), 'même artiste trop proche')); assert(!out.slice(0, 2).some((x) => x.artist === 'medine'), 'artiste du titre en cours trop tôt');
  }
  const only = F.variedFollowers('0', list.slice(0, 29), feats, 10, ['medine']); assert.strictEqual(only.length, 10, 'un seul artiste en bibliothèque : la musique continue');
  console.log(`✓ Lecture automatique : variété respectée (${N} titres, recherche ${ms} ms).`); process.exit(0);
})().catch((e) => { console.error(`✗ ${e.message}`); process.exit(1); });
