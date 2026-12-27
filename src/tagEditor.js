/**
 * Modifier les informations d'un morceau ou d'un album depuis le lecteur (menu « … » › Informations › Modifier).
 *
 * Les fichiers sont retrouvés comme pour la suppression (chemins donnés par le serveur multimédia, ramenés au dossier de
 * musique de MusicAmp), puis modifiés par Beets (`beet modify`) : il réécrit les tags dans les fichiers, met à jour sa base
 * et range les fichiers selon la règle de nommage (un album dont l'artiste change change de dossier). Le serveur
 * multimédia est ensuite rescanné.
 *
 * Seuls les fichiers connus de Beets sont modifiés (sinon sa base et les fichiers ne correspondraient plus) : un fichier
 * hors Beets est signalé, à importer d'abord (Outils).
 */
const path = require('path');
const { execFile } = require('child_process');
const { promisify } = require('util');
const i18n = require('./i18n');
const { log } = require('./logger');
const { HttpError } = require('./helpers');

const execFileAsync = promisify(execFile);
const BEETS_TIMEOUT_MS = 5 * 60 * 1000;

/** Champs modifiables : nom côté lecteur → champ Beets, et contrôle de la valeur. */
const text = (max) => (v) => String(v ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
const int = (min, max) => (v) => {
  if (v === '' || v === null || v === undefined) return '';
  const n = Number(v);
  if (!Number.isInteger(n) || n < min || n > max) throw new HttpError(400, i18n.t('server.invalid_request'));
  return String(n);
};
const FIELDS = {
  title: { beet: 'title', check: text(300), track: true },
  artist: { beet: 'artist', check: text(200), track: true },
  album: { beet: 'album', check: text(300), track: true, album: true },
  albumArtist: { beet: 'albumartist', check: text(200), track: true, album: true },
  year: { beet: 'year', check: int(0, 2100), track: true, album: true },
  trackNo: { beet: 'track', check: int(0, 999), track: true },
  discNo: { beet: 'disc', check: int(0, 99), track: true },
  genre: { beet: 'genre', check: text(200), track: true, album: true }
};

/** « champ=valeur » pour Beets ; un titre ou un artiste ne peut pas être vidé. */
function assignments(kind, changes) {
  const out = [];
  for (const [key, raw] of Object.entries(changes || {})) {
    const f = FIELDS[key];
    if (!f || !(kind === 'album' ? f.album : f.track)) continue;
    const v = f.check(raw);
    if (!v && ['title', 'artist', 'album'].includes(key)) throw new HttpError(400, i18n.t('player.tag_required_x', i18n.t(`player.tag_${key}`)));
    out.push(`${f.beet}=${f.beet === 'year' && !v ? '0' : v}`);
  }
  if (!out.length) throw new HttpError(400, i18n.t('player.tag_nothing_to_change'));
  return out;
}

const beet = (cfg, args) => execFileAsync('beet', ['-c', cfg, ...args], { timeout: BEETS_TIMEOUT_MS, maxBuffer: 8 * 1024 * 1024 });

/**
 * @param {object} o
 * @param {'track'|'album'} o.kind
 * @param {string[]} o.files     fichiers (chemins vus par MusicAmp) du morceau ou de l'album
 * @param {object} o.changes     { title, artist, album, albumArtist, year, trackNo, discNo, genre } (seulement ce qui change)
 * @param {object} o.profile     profil de bibliothèque (beetsConfig)
 */
async function edit({ kind, files, changes, profile }) {
  const set = assignments(kind, changes);
  const cfg = profile.beetsConfig;
  const { runBeetsExclusive } = require('./postProcess');
  return runBeetsExclusive(() => require('./fileLocator').follow(cfg, async () => {
    // Ce que Beets connaît de ces fichiers (requête par chemin exact). La sortie est lue ligne par ligne avec un
    // marqueur : un message d'extension ou un avertissement de Beets ne doit pas passer pour un morceau trouvé.
    // Ensuite on travaille par identifiant Beets (id:…, album_id:…) plutôt que par chemin.
    const lookup = async (f) => {
      const { stdout } = await beet(cfg, ['ls', '-f', '@@MA@@$id@@$album_id@@$path', `path:${f}`]).catch(() => ({ stdout: '' }));
      const want = path.resolve(f).normalize('NFC');
      for (const line of String(stdout).split('\n')) {
        const m = /^@@MA@@(\d+)@@(\d*)@@(.+)$/.exec(line.trim());
        if (m && path.resolve(m[3]).normalize('NFC') === want) return { file: f, id: m[1], albumId: m[2] };
      }
      return null;
    };
    const lookAll = async () => { const out = []; for (const f of files) { const k = await lookup(f); if (k) out.push(k); } return out; };
    let known = await lookAll();
    // Fichiers rangés sans Beets (anciennes versions de MusicAmp, ajout à la main…) : on les enregistre dans la base
    // tels quels (ni déplacés ni retaggés), puis on les cherche à nouveau
    const missing = files.filter((f) => !known.some((k) => k.file === f));
    if (missing.length) {
      const { registerInBeets } = require('./postProcess');
      if (kind === 'album') { for (const d of new Set(missing.map((f) => path.dirname(f)))) await registerInBeets(profile, d, { single: false }); }
      else { for (const f of missing) await registerInBeets(profile, f, { single: true }); }
      known = await lookAll();
    }
    if (!known.length) {
      log(i18n.t('log.tags_edit_not_in_beets_x', files.slice(0, 3).join(' · ')));
      throw new HttpError(409, i18n.t('player.tag_not_in_beets'));
    }
    // « write » d'abord : un fichier en retard sur la base Beets est remis d'accord avec elle. Puis « modify -w » :
    // les tags sont toujours écrits dans les fichiers, quelle que soit la config, sinon le serveur multimédia ne
    // verrait rien.
    const run = async (writeQuery, modifyArgs, list = set) => {
      if (!list.length) return;
      await beet(cfg, ['write', writeQuery]).catch(() => {});
      const { stdout, stderr } = await beet(cfg, ['modify', '-y', '-w', ...modifyArgs, ...list]);
      if (/no matching/i.test(`${stdout}\n${stderr}`)) throw new HttpError(409, i18n.t('player.tag_not_in_beets'));
    };
    if (kind === 'album') {
      // Niveau album : Beets modifie l'album et tous ses morceaux. Morceaux sans album Beets : un par un.
      const albums = [...new Set(known.map((k) => k.albumId).filter(Boolean))];
      for (const a of albums) await run(`album_id:${a}`, ['-a', `id:${a}`]);
      for (const k of known.filter((x) => !x.albumId)) await run(`id:${k.id}`, ['-M', `id:${k.id}`]);
    } else {
      // Morceau isolé pour Beets (hors album) : tags écrits mais fichier laissé où il est, plutôt que de partir dans
      // le dossier des morceaux isolés de la règle de nommage
      // Morceau seul dans son album Beets (morceau téléchargé à l'unité) : les champs d'album (album, artiste de
      // l'album, année, genre) sont changés au niveau de l'album. Beets range les fichiers d'après l'album : modifiés
      // sur le seul morceau, ils seraient écrits dans les tags mais le dossier ne suivrait pas.
      const albumBeets = new Set(Object.values(FIELDS).filter((f) => f.album).map((f) => f.beet));
      const atAlbum = set.filter((a) => albumBeets.has(a.slice(0, a.indexOf('='))));
      const atItem = set.filter((a) => !atAlbum.includes(a));
      for (const k of known) {
        if (!k.albumId) { await run(`id:${k.id}`, ['-M', `id:${k.id}`]); continue; }
        const { stdout } = await beet(cfg, ['ls', '-f', '@@MA@@$id', `album_id:${k.albumId}`]).catch(() => ({ stdout: '' }));
        const alone = (String(stdout).match(/^@@MA@@\d+$/gm) || []).length === 1;
        if (alone && atAlbum.length) {
          await run(`album_id:${k.albumId}`, ['-a', `id:${k.albumId}`], atAlbum);
          await run(`id:${k.id}`, [`id:${k.id}`], atItem);
        } else {
          await run(`id:${k.id}`, [`id:${k.id}`]);
        }
      }
    }
    // Où sont les fichiers maintenant (Beets a pu les déplacer selon la règle de nommage) : pour le journal
    for (const k of known) {
      const { stdout } = await beet(cfg, ['ls', '-f', '$path', `id:${k.id}`]).catch(() => ({ stdout: '' }));
      const now = String(stdout).trim().split('\n').pop();
      if (now && now !== k.file) log(i18n.t('log.tags_edit_moved_x_x', k.file, now));
    }
    log(i18n.t('log.tags_edited_from_player_x_x', known.length, set.join(' · ')));
    return { changed: known.length, skipped: files.length - known.length };
  }));
}

module.exports = { edit, FIELDS };
