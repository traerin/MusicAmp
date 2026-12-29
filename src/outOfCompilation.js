/**
 * Sortir un morceau d'une compilation (lecteur, menu « … » d'un morceau).
 *
 * Il devient un single de son artiste (album au nom du titre, son propre dossier), ou rejoint l'album de l'artiste dont il fait partie
 * quand cet album est dans la bibliothèque et que le morceau y manque (voir playerLibrary.compilationPlan, qui décide).
 *
 * Sans risque pour le fichier d'origine : on travaille sur une copie. Les nouvelles informations sont écrites dans la copie, Beets la range,
 * et ce n'est qu'une fois ce nouveau fichier vérifié dans la bibliothèque que l'ancien est mis de côté dans « .a-supprimer » (rien n'est
 * effacé). Au moindre échec avant cela, la compilation n'a pas changé.
 */
const path = require('path');
const fs = require('fs-extra');
const crypto = require('crypto');
const { execFile } = require('child_process');
const { promisify } = require('util');
const i18n = require('./i18n');
const config = require('./config');
const { log } = require('./logger');
const { HttpError } = require('./helpers');

const execFileAsync = promisify(execFile);
const VARIOUS = /^(various( artists)?|va|v\.a\.|divers|artistes divers|artistes vari[ée]s|compilations?)$/i;
const isVarious = (name) => VARIOUS.test(String(name || '').trim());

/** Artiste principal, écrit comme dans le fichier : « A feat. B » → « A ». Les duos (« A & B ») sont gardés entiers. */
const mainName = (artist) => String(artist || '').split(/\s*[([]?\s*\b(?:feat|ft|featuring)\b\.?/i)[0].split(/\s*;\s*/)[0].trim() || String(artist || '').trim();

const tl = () => require('./taglibFix')();
/** Informations du fichier : { title, artist, album, albumArtist, compilation, duration, year }, ou null s'il est illisible. */
function readFile(file) {
  let f = null;
  try {
    f = tl().File.createFromPath(file); const t = f.tag;
    return { title: t.title || '', artist: (t.performers || []).join(', '), album: t.album || '', albumArtist: (t.albumArtists || [])[0] || '', compilation: Boolean(t.isCompilation), duration: Math.round((f.properties?.durationMilliseconds || 0) / 1000), year: t.year || 0 };
  } catch (e) { return null; } finally { try { if (f) f.dispose(); } catch (e) { /* déjà fermé */ } }
}

// Beets écrit la même information sous plusieurs noms (TRACK et TRACKNUMBER, « ALBUM ARTIST » et ALBUMARTIST…) et relit le premier trouvé :
// les autres noms sont retirés de la copie, sinon l'ancienne piste ou « Various Artists » reviendrait à l'import.
const TWINS = /^(track|disc|comp|tcmp|trackc|totaltracks|tracktotal|discc|totaldiscs|disctotal|album[ _]artist|albumartists?([ _]?(sort|credit))?|musicbrainz[ _](album ?id|albumids?|releasegroupid|albumartistids?|releasetrackid|album ?type|album ?status)|releasetype|releasestatus)$/i;
function dropTwins(f) {
  const T = tl();
  const xiph = f.getTag(T.TagTypes.Xiph, false);
  if (xiph) for (const name of [...(xiph.fieldNames || [])]) if (TWINS.test(name)) xiph.removeField(name);
  const id3 = f.getTag(T.TagTypes.Id3v2, false);
  if (id3) for (const fr of [...id3.frames]) if (String(fr.frameId) === 'TXXX' && TWINS.test(String(fr.description || ''))) id3.removeFrame(fr);
}
/** Écrit les informations du nouvel album dans la copie, et vide ce qui désignait la compilation (identifiants MusicBrainz, noms de tri). */
function writeTags(file, to) {
  const f = tl().File.createFromPath(file);
  try {
    dropTwins(f);
    const t = f.tag;
    t.album = to.album; t.albumArtists = [to.albumArtist]; t.albumArtistsSort = []; t.albumSort = undefined;
    t.isCompilation = false;
    t.track = Number(to.track) || 1; t.trackCount = 0; t.disc = Number(to.disc) || 0; t.discCount = 0;
    if (Number(to.year) > 0) t.year = Number(to.year);
    t.musicBrainzReleaseId = undefined; t.musicBrainzReleaseGroupId = undefined; t.musicBrainzReleaseArtistId = undefined; t.musicBrainzReleaseType = undefined;
    f.save();
  } finally { f.dispose(); }
}

/**
 * @param {object} o
 * @param {string} o.file     fichier dans la compilation (chemin vu par MusicAmp)
 * @param {object} o.to       { kind: 'single'|'album', title, album, albumArtist, year?, track?, disc?, dir?, artFrom? }
 * @param {object} o.profile  profil de bibliothèque
 * @returns {Promise<{file: string}>} le nouveau fichier
 */
async function moveOut({ file, to, profile }) {
  const post = require('./postProcess'); const locator = require('./fileLocator'); const promo = require('./promoArt');
  if (!(await fs.pathExists(file))) throw new HttpError(404, i18n.t('player.wrong_track_outside_library'));
  const dir = path.join(config.DOWNLOADS_DIR, post.STAGING_DIR, `${Date.now()}-${crypto.randomBytes(4).toString('hex')}`);
  const copy = path.join(dir, path.basename(file));
  const refused = (why) => { log(i18n.t('log.comp_out_failed_x_x', file, why)); return new HttpError(409, i18n.t('player.comp_out_failed')); };
  try {
    await fs.ensureDir(dir); await fs.copy(file, copy);
    try { writeTags(copy, to); } catch (e) { throw refused(e.message); }
    // Pochette : celle de l'album rejoint, ou l'officielle du single ; rien de trouvé : celle du fichier est gardée
    const near = to.artFrom ? promo.pictureData(to.artFrom) : null;
    const cover = near ? { data: near.data, type: near.type || 'image/jpeg' } : await promo.findCover({ artist: to.albumArtist, album: to.album }).catch(() => null);
    if (cover) promo.replaceArt(copy, cover);

    const placed = await post.runBeetsExclusive(async () => {
      if (to.kind === 'album') {
        const dest = await post.placeInAlbumFolder(copy, { albumDir: to.dir, track: to.track }, to.title);
        if (!dest) throw refused('placeInAlbumFolder');
        await post.registerInBeets(profile, dest, { single: true });
        return dest;
      }
      const before = new Set(((await locator.rows(profile.beetsConfig)) || []).map((r) => r.id));
      await execFileAsync('beet', ['-c', profile.beetsConfig, 'import', '-q', '-A', dir], { timeout: 15 * 60 * 1000 }).catch((e) => { throw refused(String(e.stderr || e.message).trim().split('\n').pop()); });
      const added = ((await locator.rows(profile.beetsConfig)) || []).filter((r) => !before.has(r.id) && fs.existsSync(r.path));
      const hit = added.find((r) => !path.resolve(r.path).startsWith(path.resolve(dir) + path.sep));
      if (!hit) throw refused(i18n.t('log.comp_out_not_filed')); // doublon pour Beets, ou import sans déplacement
      return hit.path;
    });
    const check = readFile(placed);
    if (!check || check.compilation || isVarious(check.albumArtist) || path.resolve(placed) === path.resolve(file)) throw refused('?');

    // Le nouveau fichier est en place : playlists et historique le suivent, puis l'ancien est mis de côté
    const follow = require('./playlistFollow');
    const noted = await follow.snapshot([file], { profileId: profile.id }).catch(() => new Map());
    await require('./wrongTrack').setAside(file, { quiet: true });
    if (noted.has(file)) follow.remember([{ from: file, to: placed, memberships: noted.get(file) }]);
    require('./downloadHistory').followMoves(new Map([[path.resolve(file), path.resolve(placed)]]));
    log(i18n.t('log.comp_out_x_x', file, placed));
    return { file: placed };
  } finally { await fs.remove(dir).catch(() => {}); }
}

module.exports = { moveOut, readFile, isVarious, mainName };
