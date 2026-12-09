/**
 * Pistes d'un album déjà présentes dans la bibliothèque, avant de le télécharger.
 *
 * Cas visé : un morceau d'un album a été téléchargé seul, puis on demande l'album entier. Sans ce module, ce morceau serait
 * téléchargé une seconde fois (doublon), et Beets risquerait même d'ignorer tout l'album comme « déjà présent ».
 * Avec : seules les pistes absentes sont téléchargées ; celles déjà présentes rejoignent l'album (voir downloads/albumJobs.js,
 * finalizeJob) : déplacées avec les autres pistes, puis rangées par Beets avec l'album (aucun doublon).
 *
 * Une piste n'est reprise que si tout concorde :
 *   - même artiste (artiste du morceau ou de l'album) et même titre, version comprise (« Titre » ≠ « Titre (Remix) ») ;
 *   - elle n'appartient pas à un AUTRE album (même album, single ou sans album) : un morceau qui fait partie d'une compilation
 *     ou d'un autre disque n'en est pas retiré ;
 *   - sa qualité suffit pour la demande (Lossless demandé : fichier sans perte) ; sinon l'album est téléchargé en entier et
 *     l'ancien exemplaire reste (le log le signale) ;
 *   - le fichier existe et se trouve dans le dossier de la bibliothèque du profil.
 * Lecture seule : rien n'est modifié ici. Si Beets ne répond pas, rien n'est repris (l'album est téléchargé comme avant).
 */
const i18n = require('./i18n');
const path = require('path');
const fs = require('fs-extra');
const fuzz = require('fuzzball');
const { execFile } = require('child_process');
const { promisify } = require('util');
const { log } = require('./logger');
const { norm } = require('./trackNames');

const execFileAsync = promisify(execFile);
const LOSSLESS = /\.(flac|alac|wav|aiff?|ape|wv)$/i;
/** Version « par défaut » sans importance pour comparer deux titres. */
const PLAIN_VERSION = /\s*[([](?:original|album|radio|single)\s+(?:mix|edit|version)[)\]]/ig;

const sameTitle = (a, b) => {
  const x = norm(String(a || '').replace(PLAIN_VERSION, ''));
  const y = norm(String(b || '').replace(PLAIN_VERSION, ''));
  return Boolean(x) && (x === y || (Math.min(x.length, y.length) > 8 && fuzz.ratio(x, y) >= 95));
};
const sameArtist = (a, b) => {
  const x = norm(a); const y = norm(b);
  if (!x || !y) return false;
  return x === y || fuzz.token_set_ratio(x, y) >= 90;
};

/**
 * @param {{ artist: string, album: string, tracks: {title: string}[], qualityMode: string, profile: { beetsConfig: string, musicDir: string } }} req
 * @returns {Promise<{ found: Map<number, string>, weaker: string[] }>} found : n° de piste dans la liste -> chemin ; weaker : pistes
 *   présentes mais dans une qualité inférieure à celle demandée (titres, pour le log)
 */
async function albumTracksInLibrary({ artist, album, tracks, qualityMode, profile }) {
  const found = new Map();
  const weaker = [];
  if (!artist || !Array.isArray(tracks) || !tracks.length || !profile?.beetsConfig || !profile?.musicDir) return { found, weaker };
  let out = '';
  try {
    // Artiste du morceau OU de l'album (« , » sépare deux requêtes dans Beets)
    ({ stdout: out } = await execFileAsync('beet', ['-c', profile.beetsConfig, 'ls', '-f', '$path\t$artist\t$albumartist\t$title\t$album',
      `artist:${artist}`, ',', `albumartist:${artist}`], { timeout: 30000, maxBuffer: 20 * 1024 * 1024 }));
  } catch (err) {
    log(`${i18n.t('log.tracks_already_in_the_library_can', String(err.stderr || err.message).trim().split('\n').pop())}`);
    return { found, weaker };
  }
  const root = path.resolve(profile.musicDir) + path.sep;
  const items = out.split('\n').map((l) => l.split('\t')).filter((c) => c.length >= 5 && c[0])
    .map(([p, a, aa, t, al]) => ({ path: p.trim(), artist: a, albumartist: aa, title: t, album: al }));
  const used = new Set();
  tracks.forEach((track, i) => {
    const candidates = items.filter((it) => !used.has(it.path)
      && (sameArtist(it.artist, artist) || sameArtist(it.albumartist, artist))
      && sameTitle(it.title, track.title)
      // Même album, single (album = titre) ou sans album : jamais retiré d'un autre disque
      && (!norm(it.album) || fuzz.token_set_ratio(norm(it.album), norm(album)) >= 85 || sameTitle(it.album, it.title))
      && path.resolve(it.path).startsWith(root) && fs.existsSync(it.path));
    if (!candidates.length) return;
    const ok = candidates.find((it) => qualityMode !== 'greater' || LOSSLESS.test(it.path));
    if (!ok) { weaker.push(track.title); return; }
    found.set(i, ok.path);
    used.add(ok.path);
  });
  return { found, weaker };
}

/**
 * Retire de la base de Beets les lignes de ces fichiers (les fichiers restent sur le disque) : sans ça, Beets prendrait
 * l'album qu'ils rejoignent pour un doublon et refuserait de le ranger.
 */
async function forgetInBeets(paths, profile) {
  for (const p of paths) {
    try { await execFileAsync('beet', ['-c', profile.beetsConfig, 'remove', '-f', `path:${p}`], { timeout: 60000 }); }
    catch (err) { log(`${i18n.t('log.beets_x_s_row_not_removed', p, String(err.stderr || err.message).trim().split('\n').pop())}`); }
  }
}

/**
 * Après l'album rangé : le dossier que la piste a quitté est retiré s'il ne contient plus de musique (seulement une pochette,
 * un .nfo…), puis ses dossiers parents vides. Jamais au-delà du dossier de la bibliothèque.
 */
async function cleanupOldFolder(file, profile) {
  const root = path.resolve(profile.musicDir);
  let dir = path.dirname(path.resolve(file));
  while (dir.startsWith(root + path.sep)) {
    const entries = await fs.readdir(dir).catch(() => null);
    if (!entries) return;
    const keepable = entries.filter((n) => !/\.(jpe?g|png|webp|gif|nfo|m3u8?|txt|log|cue|sfv|db)$/i.test(n) && !n.startsWith('.'));
    if (keepable.length) return; // encore de la musique (ou autre chose) : on n'y touche pas
    await fs.remove(dir);
    log(`${i18n.t('log.emptied_folder_removed_x', dir)}`);
    dir = path.dirname(dir);
  }
}

module.exports = { albumTracksInLibrary, forgetInBeets, cleanupOldFolder, _test: { sameTitle, sameArtist } };
