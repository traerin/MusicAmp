#!/usr/bin/env node
'use strict';
/**
 * Titres « likés » sur Deezer qui ne sont PAS dans la bibliothèque -> fichier JSON pour la page « Import par lot ».
 *
 *   docker exec music-automation node scripts/deezer-missing.js <id_deezer> [options]
 *
 * <id_deezer> : le nombre de l'adresse de ton profil Deezer (https://www.deezer.com/fr/profile/123456789 -> 123456789).
 * Les favoris doivent être visibles par l'API publique (profil public), sinon : --token <access_token Deezer>.
 *
 * Options :
 *   --source plex|beets|both   où lire la bibliothèque (défaut : both = Plex + Beets, tout ce qui est trouvé d'un côté compte)
 *   --quality flac|320|lower   qualité inscrite dans le JSON (défaut : aucune -> celle choisie dans la page d'import)
 *   --out <fichier>            fichier de sortie (défaut : data/deezer-manquants.json)
 *   --details                  affiche aussi les titres retrouvés et la raison des correspondances approchantes
 *   --urls auto|all|none       liens Deezer dans le JSON (défaut : auto = seulement pour les titres encore disponibles sur Deezer ;
 *                              les titres retirés n'ont que artiste + titre, leur lien serait mort). all = toujours, none = jamais
 *
 * Comparaison : sans accents ni ponctuation ; « feat. … », « (Remastered) », « (Radio Edit) »… ignorés ; une version
 * (Remix, Live, Acoustic, Extended Mix…) doit correspondre. L'artiste doit avoir au moins un nom en commun.
 * Lecture seule : rien n'est modifié, ni dans Deezer, ni dans Plex, ni dans Beets.
 */
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const axios = require('axios');

const ROOT = path.join(__dirname, '..');
const config = require('../src/config');

// ---------------------------------------------------------------------------
// Normalisation et comparaison
// ---------------------------------------------------------------------------

const norm = (v) => String(v || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase()
  .replace(/&/g, ' and ').replace(/['’`]/g, '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

// Mots qui font une VERSION différente (un remix n'est pas l'original)
const VERSION_RE = /\b(remix(?:es)?|rmx|mix|edit|dub|vip|bootleg|rework|refix|flip|live|acoustic|unplugged|instrumental|acapella|a cappella|extended|club|session|cover|demo|reprise|orchestral|piano)\b/g;
// …sauf ces formules, qui désignent la version « normale »
const NEUTRAL_RE = /\b(original mix|original version|album version|radio edit|radio version|single version|remaster(?:ed)?(?: \d{4})?|\d{4} remaster(?:ed)?|mono|stereo|explicit|clean|bonus track|deluxe(?: edition)?)\b/g;

/** « Titre (feat. X) [Remastered 2011] - Extended Mix » -> { base: "titre", version: "extended mix" } */
function splitTitle(raw) {
  let t = String(raw || '');
  t = t.replace(/[([]\s*(?:feat|ft|featuring|with)\b[^)\]]*[)\]]/gi, ' ').replace(/\s(?:feat|ft|featuring)\.?\s.*$/i, ' ');
  const extras = [];
  t = t.replace(/[([]([^)\]]*)[)\]]/g, (_, inner) => { extras.push(inner); return ' '; });
  const dash = t.match(/^(.*?)\s+[-–—]\s+(.+)$/);
  if (dash) { t = dash[1]; extras.push(dash[2]); }
  const version = extras.map((e) => norm(e).replace(NEUTRAL_RE, ' ')).map((e) => (e.match(VERSION_RE) ? e.replace(/\s+/g, ' ').trim() : ''))
    .filter(Boolean).sort().join(' | ');
  return { base: norm(t), version };
}

/** « Booba feat. GIMS & Damso » -> ["booba", "gims", "damso"] */
function artistNames(...values) {
  const out = new Set();
  for (const v of values) {
    String(v || '').split(/\s*(?:,|;|\/|&|\+|\bx\b|\bfeat\.?|\bft\.?|\bfeaturing\b|\bvs\.?|\bwith\b|\bet\b|\band\b)\s*/i)
      .map(norm).filter(Boolean).forEach((n) => out.add(n.replace(/^the /, '')));
  }
  return out;
}

const sameArtist = (a, b) => {
  for (const x of a) for (const y of b) if (x === y || (x.length > 3 && y.includes(x)) || (y.length > 3 && x.includes(y))) return true;
  return false;
};

/** Index de la bibliothèque : titre de base -> [{ version, artists, label }] */
function buildIndex(tracks) {
  const index = new Map();
  for (const t of tracks) {
    const { base, version } = splitTitle(t.title);
    if (!base) continue;
    const entry = { version, artists: artistNames(t.artist, t.albumArtist), label: `${t.artist || t.albumArtist} — ${t.title}` };
    if (!index.has(base)) index.set(base, []);
    index.get(base).push(entry);
  }
  return index;
}

/** Le titre Deezer est-il dans la bibliothèque ? -> l'entrée trouvée ou null */
function findInLibrary(index, liked) {
  const { base, version } = splitTitle(liked.title);
  const artists = artistNames(liked.artist);
  const candidates = [...(index.get(base) || [])];
  if (liked.titleShort) { // Deezer donne aussi un titre court (sans la version) : utile si le titre long est atypique
    const short = splitTitle(liked.titleShort);
    if (short.base !== base) candidates.push(...(index.get(short.base) || []));
  }
  return candidates.find((c) => c.version === version && sameArtist(c.artists, artists)) || null;
}

// ---------------------------------------------------------------------------
// Sources
// ---------------------------------------------------------------------------

async function deezerFavorites(userId, token) {
  const out = [];
  let url = `https://api.deezer.com/user/${encodeURIComponent(userId)}/tracks`;
  let params = { limit: 100, index: 0, ...(token ? { access_token: token } : {}) };
  for (let page = 0; url && page < 200; page += 1) {
    const { data } = await axios.get(url, { params, timeout: 15000 });
    if (data && data.error) throw new Error(`Deezer : ${data.error.message || data.error.type} (code ${data.error.code}). Profil privé ? Rends tes favoris publics ou utilise --token.`);
    for (const t of (data && data.data) || []) {
      out.push({ id: t.id, readable: t.readable !== false, title: t.title, titleShort: t.title_short, artist: t.artist && t.artist.name, album: t.album && t.album.title, link: t.link || `https://www.deezer.com/track/${t.id}` });
    }
    url = data && data.next ? data.next : null;
    params = undefined; // « next » contient déjà les paramètres
  }
  return out;
}

const plexConfigured = () => Boolean(config.PLEX_URL && config.PLEX_TOKEN);

async function plexTracks(sectionIds) {
  const out = [];
  for (const id of sectionIds) {
    for (let start = 0; ; start += 1000) {
      const { data } = await axios.get(`${config.PLEX_URL.replace(/\/$/, '')}/library/sections/${id}/all`, {
        params: { type: 10, 'X-Plex-Token': config.PLEX_TOKEN, 'X-Plex-Container-Start': start, 'X-Plex-Container-Size': 1000 },
        headers: { Accept: 'application/json' }, timeout: 60000
      });
      const mc = data && data.MediaContainer;
      const items = (mc && mc.Metadata) || [];
      items.forEach((m) => out.push({ title: m.title, artist: m.originalTitle || m.grandparentTitle, albumArtist: m.grandparentTitle }));
      if (items.length < 1000) break;
    }
  }
  return out;
}

function beetsTracks(configPath) {
  return new Promise((resolve) => {
    if (!configPath || !fs.existsSync(configPath)) return resolve([]);
    execFile('beet', ['-c', configPath, 'ls', '-f', '$artist\u001f$albumartist\u001f$title'], { maxBuffer: 256 * 1024 * 1024, timeout: 300000 }, (err, stdout) => {
      if (err) { console.log(`   ⚠️ Beets (${configPath}) : ${err.message.split('\n')[0]}`); return resolve([]); }
      resolve(stdout.split('\n').filter(Boolean).map((l) => { const [artist, albumArtist, title] = l.split('\u001f'); return { artist, albumArtist, title }; }));
    });
  });
}

function libraryProfiles() {
  try { return require('../src/libraryProfiles').list(); } catch (e) { return [{ name: 'Par défaut', sectionId: config.PLEX_SECTION_ID, beetsConfig: config.BEETS_CONFIG }]; }
}

// ---------------------------------------------------------------------------

function parseArgs(argv) {
  const opts = { source: 'both', quality: '', out: path.join(ROOT, 'data', 'deezer-manquants.json'), details: false, urls: 'auto', token: '', user: '' };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--source') opts.source = argv[++i];
    else if (a === '--quality') opts.quality = argv[++i];
    else if (a === '--out') opts.out = argv[++i];
    else if (a === '--token') opts.token = argv[++i];
    else if (a === '--details') opts.details = true;
    else if (a === '--urls') opts.urls = argv[++i];
    else if (a === '--with-url') opts.urls = 'all';
    else if (!opts.user) opts.user = a;
  }
  return opts;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (!/^\d+$/.test(opts.user || '')) {
    console.log('Usage : node scripts/deezer-missing.js <id_deezer> [--source plex|beets|both] [--quality flac|320|lower] [--out fichier.json] [--details] [--urls auto|all|none]');
    console.log("L'identifiant est le nombre dans l'adresse de ton profil Deezer : https://www.deezer.com/fr/profile/123456789");
    process.exit(1);
  }
  if (!['plex', 'beets', 'both'].includes(opts.source)) throw new Error('--source : plex, beets ou both');
  if (!['auto', 'all', 'none'].includes(opts.urls)) throw new Error('--urls : auto, all ou none');
  if (opts.quality && !['flac', '320', 'lower'].includes(opts.quality)) throw new Error('--quality : flac, 320 ou lower');

  console.log(`1. Titres likés sur Deezer (profil ${opts.user})…`);
  const liked = await deezerFavorites(opts.user, opts.token);
  console.log(`   ${liked.length} titre(s).`);
  if (!liked.length) console.log('   (aucun : profil privé ou favoris vides ? Vérifie que tes favoris sont publics, ou utilise --token)');

  console.log('2. Bibliothèque…');
  const profiles = libraryProfiles();
  let library = [];
  if (opts.source !== 'beets') {
    if (plexConfigured()) {
      const sections = [...new Set(profiles.map((p) => String(p.sectionId || '')).filter(Boolean))];
      try {
        const t = await plexTracks(sections);
        console.log(`   Plex (bibliothèque${sections.length > 1 ? 's' : ''} ${sections.join(', ')}) : ${t.length} morceau(x).`);
        library = library.concat(t);
      } catch (err) {
        console.log(`   ⚠️ Plex injoignable (${err.message}).`);
        if (opts.source === 'plex') throw err;
      }
    } else if (opts.source === 'plex') throw new Error('Plex non configuré (PLEX_URL / PLEX_TOKEN).');
    else console.log('   Plex non configuré : lecture de Beets uniquement.');
  }
  if (opts.source !== 'plex') {
    const configs = [...new Set(profiles.map((p) => p.beetsConfig).filter(Boolean))];
    for (const c of configs) {
      const t = await beetsTracks(c);
      console.log(`   Beets (${c}) : ${t.length} morceau(x).`);
      library = library.concat(t);
    }
  }
  if (!library.length) throw new Error('Bibliothèque vide ou illisible : rien à comparer (vérifie Plex / Beets).');

  console.log('3. Comparaison…');
  const index = buildIndex(library);
  const missing = [];
  let found = 0;
  for (const t of liked) {
    const hit = findInLibrary(index, t);
    if (hit) { found += 1; if (opts.details) console.log(`   ✓ ${t.artist} — ${t.title}   ≈ ${hit.label}`); }
    else missing.push(t);
  }

  // Lien Deezer seulement pour les titres encore disponibles (« readable ») : celui d'un titre retiré mène à une page 404.
  // Toujours artiste + titre, pour que l'import par lot puisse chercher par nom.
  const withUrl = (t) => opts.urls === 'all' || (opts.urls === 'auto' && t.readable);
  const json = missing.map((t) => ({ artist: t.artist, title: t.title, ...(withUrl(t) ? { url: t.link } : {}), ...(opts.quality ? { quality: opts.quality } : {}) }));
  const removed = missing.filter((t) => !t.readable).length;
  fs.mkdirSync(path.dirname(opts.out), { recursive: true });
  fs.writeFileSync(opts.out, `${JSON.stringify(json, null, 2)}\n`);

  console.log(`\n✅ ${liked.length} titres likés : ${found} déjà dans la bibliothèque, ${missing.length} manquant(s).`);
  missing.slice(0, 15).forEach((t) => console.log(`   - ${t.artist} — ${t.title}`));
  if (missing.length > 15) console.log(`   … et ${missing.length - 15} autre(s).`);
  console.log(`\nFichier : ${opts.out}`);
  if (removed) console.log(`${removed} titre(s) manquant(s) ne sont plus disponibles sur Deezer : ${opts.urls === 'all' ? 'leur lien est mort' : 'ils seront cherchés par artiste + titre'}.`);
  console.log('À charger dans la page « Import par lot ».');
}

if (require.main === module) {
  main().catch((err) => { console.error(`\n❌ ${err.message}`); process.exit(1); });
}

module.exports = { splitTitle, artistNames, buildIndex, findInLibrary, sameArtist };
