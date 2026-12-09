/**
 * Tags d'un morceau seul, juste avant son rangement par Beets (réglage du profil de la demande : Réglages › Bibliothèque ›
 * « Réglages du profil » › Tags des morceaux).
 *
 * Beets est lancé en mode « tel quel » : il range d'après les tags du fichier. Un fichier sans tags est mal rangé
 * (« __/00 -.flac »), et un morceau pris dans une compilation part dans la compilation (ex. « Soundtrack Collection (2018) »
 * au lieu de l'album demandé). Selon le réglage :
 *   - missing (défaut) : complète seulement les tags vides (titre, artiste, album, artiste d'album, année) avec ceux de la demande ;
 *   - request          : impose en plus l'album de la demande (album, artiste d'album, année, numéros de piste et de disque),
 *                        pour que les morceaux d'un même album demandés un par un finissent dans le même dossier ;
 *   - off              : ne touche à rien (comportement d'avant).
 *
 * D'où viennent les infos : la demande (artiste, titre, album, année) ; pour un morceau Deezer, les détails officiels
 * (numéro de piste, disque, artiste de l'album, date) sont lus sur l'API publique de Deezer. Fichier sans aucun tag et demande
 * sans artiste ni titre (recherche en texte libre) : enrichAndTagFile (metadataEnricher.js : nom du fichier + MusicBrainz).
 *
 * Ne lève jamais d'exception : en cas de problème, le fichier est rangé avec ses tags d'origine.
 */
const i18n = require('./i18n');
const axios = require('axios');
const path = require('path');
const { log } = require('./logger');
const libraryProfiles = require('./libraryProfiles');

const DEEZER_TIMEOUT_MS = 6000;
/** Albums « factices » donnés par les catalogues quand l'album est inconnu : jamais écrits dans un fichier. */
const FAKE_ALBUM = /^(single\s*\/\s*inconnu|soundcloud single|inconnu|unknown)$/i;

const text = (v) => (typeof v === 'string' ? v.trim() : '');
const VARIOUS = /^(various(\s+artists)?|va|v\.a\.?|compilation|varios(\s+artistas)?|artistes?\s+divers)$/i;
const words = (s) => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 1 && !['the', 'and', 'feat', 'ft', 'dj', 'mc', 'et', 'de', 'la', 'le', 'les', 'vs'].includes(w));
/** Deux noms d'artistes ont-ils un mot en commun (« Dr. Dre » et « Dr. Dre feat. Eminem ») ? */
const related = (a, b) => { const B = new Set(words(b)); const A = words(a); return !A.length || A.some((w) => B.has(w) || [...B].some((x) => x.length > 3 && (x.includes(w) || w.includes(x)))); };

/**
 * Filigranes de site dans les tags (ex. artiste « https://djsoundtop.com », album « djsoundtop.com », titre « X [www.site.ru] ») :
 * certains sites de téléchargement remplacent ou complètent les vrais tags par leur adresse. Beets range d'après les tags, d'où
 * des dossiers comme « https___djsoundtop.com/djsoundtop.com (2023)/ ». Seule une adresse web est visée (http://, www., ou un
 * nom de domaine collé « nom.com ») : un nom d'artiste avec un point et une espace (« Dr. Dre ») n'en est pas une.
 */
const DOMAIN = '(?:[a-z0-9][a-z0-9-]{0,62}\\.)+(?:com|net|org|info|biz|ru|su|ua|top|xyz|io|me|fm|to|cc|club|pro|online|site|store|eu|fr|de|uk|co|us|tv|pl|cz|nl|in|ws|mobi|link|live|music|audio|vip|one)';
const URLISH = new RegExp(`(?:https?:\\/\\/\\S+|www\\.\\S+|\\b${DOMAIN}\\b(?:\\/\\S*)?)`, 'i');
/**
 * Préfixe de DJ : tonalité (notation Camelot « 9A », ou « Am », « F#m ») et tempo collés devant l'artiste ou le titre par
 * des logiciels de mix (« 9A - 130 - Muster Men », « 128 BPM - Titre », « 11B - Titre »). Fichiers venus de Soulseek.
 */
const DJ_PREFIX = /^\s*(?:(?:(?:1[0-2]|[1-9])[AB]|[A-G][#b]?m?)\s*[-–_|]\s*\d{2,3}(?:[.,]\d+)?\s*(?:bpm)?|\d{2,3}(?:[.,]\d+)?\s*bpm|(?:1[0-2]|[1-9])[AB])\s*[-–_|]\s+(?=\S)/i;
/** Valeur d'un tag sans le filigrane ni préfixe de DJ : « » si le tag n'était que l'adresse d'un site ; inchangée sinon. */
function withoutWatermark(value) {
  let v = text(value);
  if (DJ_PREFIX.test(v)) v = v.replace(DJ_PREFIX, '').trim();
  if (!v || !URLISH.test(v)) return v;
  const urlAll = new RegExp(URLISH.source, 'gi');
  return v
    .replace(new RegExp(`\\s*[\\[({][^\\])}]*${URLISH.source}[^\\])}]*[\\])}]`, 'gi'), '') // « [www.site.com] », « (by site.ru) »
    .replace(urlAll, '')
    .replace(/^[\s\-–—|:·,_/]+|[\s\-–—|:·,_/]+$/g, '') // séparateurs laissés en bord (« X - »)
    .trim();
}
const year4 = (v) => {
  const m = /^(\d{4})/.exec(String(v || ''));
  return m ? Number(m[1]) : null;
};

const albumCache = new Map(); // id d'album Deezer -> { artist, year } (un album demandé morceau par morceau n'est lu qu'une fois)

/** Détails officiels d'un morceau Deezer (null si ce n'est pas un morceau Deezer ou si Deezer ne répond pas). */
async function deezerDetails(id) {
  if (!/^\d{1,15}$/.test(String(id || ''))) return null;
  try {
    const { data: t } = await axios.get(`https://api.deezer.com/track/${id}`, { timeout: DEEZER_TIMEOUT_MS });
    if (!t || t.error || !t.id) return null;
    let albumInfo = t.album?.id ? albumCache.get(t.album.id) : null;
    if (!albumInfo && t.album?.id) {
      try {
        const { data: a } = await axios.get(`https://api.deezer.com/album/${t.album.id}`, { timeout: DEEZER_TIMEOUT_MS });
        if (a && !a.error) albumInfo = { artist: text(a.artist?.name), year: year4(a.release_date) };
      } catch (e) { /* artiste de l'album inconnu : on prendra l'artiste du morceau */ }
      if (albumInfo) albumCache.set(t.album.id, albumInfo);
    }
    return {
      title: text(t.title),
      artist: text(t.artist?.name),
      album: text(t.album?.title),
      albumArtist: albumInfo?.artist || text(t.artist?.name),
      year: albumInfo?.year || year4(t.release_date),
      track: Number.isInteger(t.track_position) && t.track_position > 0 ? t.track_position : null,
      disc: Number.isInteger(t.disk_number) && t.disk_number > 0 ? t.disk_number : null,
      cover: text(t.album?.cover_xl || t.album?.cover_big || '') // pochette officielle (remplace une image publicitaire)
    };
  } catch (e) {
    return null;
  }
}

/** Ce que l'on sait du morceau demandé (demande + Deezer si possible). */
async function requestInfo(tracked) {
  const meta = tracked.meta || {};
  const base = {
    title: text(meta.title),
    artist: text(meta.artist),
    album: FAKE_ALBUM.test(text(meta.album)) ? '' : text(meta.album),
    albumArtist: '',
    year: year4(meta.year),
    track: null,
    disc: null
  };
  const dz = await deezerDetails(meta.id);
  if (!dz) return { ...base, albumArtist: base.album ? base.artist : '' };
  // La demande prime pour titre / artiste (déjà vus par l'utilisateur) ; Deezer complète le reste
  return {
    title: base.title || dz.title,
    artist: base.artist || dz.artist,
    album: dz.album && !FAKE_ALBUM.test(dz.album) ? dz.album : base.album,
    albumArtist: dz.albumArtist || base.artist,
    year: dz.year || base.year,
    track: dz.track,
    disc: dz.disc,
    cover: dz.cover || ''
  };
}

/** Réglage « tags » du profil de la demande (figé au moment de la demande), sinon du profil actif. */
function mode(tracked) {
  return libraryProfiles.optionsFor(tracked.profileId || tracked.albumMetadata?.profileId).tagging;
}

/**
 * Prépare les tags d'un morceau seul avant Beets.
 * @param {string} filePath fichier isolé (voir postProcess.isolateTrack)
 * @param {object} tracked entrée du tracker (meta = la demande)
 * @returns {Promise<{changed: string[]}>} tags modifiés (vide si rien)
 */
async function prepareTrackTags(filePath, tracked) {
  // Piste d'un album (manquante, rangée à part) : les tags de son album, toujours
  const slot = tracked.meta?.albumSlot;
  if (slot && slot.album) {
    const ok = applyAlbumTags(filePath, { ...slot, title: tracked.meta?.title, artist: tracked.meta?.artist });
    if (ok) log(`${i18n.t('log.tags_of_the_album_x_written', slot.album, path.basename(filePath), slot.track)}`);
    return { changed: ok ? ['album'] : [] };
  }
  const m = mode(tracked);
  if (m === 'off') return { changed: [] };
  let taglib;
  try { taglib = require('./taglibFix')(); } catch (e) { log(`${i18n.t('log.tags_node_taglib_sharp_library_missing', e.message)}`); return { changed: [] }; }

  const name = path.basename(filePath);
  let info;
  try { info = await requestInfo(tracked); } catch (e) { info = {}; }

  let file = null;
  const changed = [];
  let untagged = false; let watermarked = false;
  try {
    file = taglib.File.createFromPath(filePath);
    const tag = file.tag;
    const cur = {
      title: text(tag.title),
      artist: text((tag.performers || [])[0]),
      album: text(tag.album),
      albumArtist: text((tag.albumArtists || [])[0])
    };
    const set = (field, apply) => { apply(); changed.push(field); };

    // 0. Filigranes de site (adresse web à la place ou en plus du vrai tag) : retirés, puis complétés comme un tag vide
    const cleaned = [];
    const clean = (field, label, write) => {
      const v = withoutWatermark(cur[field]);
      if (v === cur[field]) return;
      cleaned.push(`${label} « ${cur[field]} »`);
      cur[field] = v;
      set(label, () => write(v));
    };
    clean('title', 'titre', (v) => { tag.title = v || undefined; });
    clean('artist', 'artiste', (v) => { tag.performers = v ? [v, ...(tag.performers || []).slice(1).map(withoutWatermark).filter(Boolean)] : []; });
    clean('album', 'album', (v) => { tag.album = v || undefined; });
    clean('albumArtist', 'artiste de l\'album', (v) => { tag.albumArtists = v ? [v] : []; });
    if (cleaned.length) log(`${i18n.t('log.website_watermark_removed_from_the_tags', name, cleaned.join(', '))}`);
    watermarked = cleaned.length > 0;
    // Artiste d'album sans aucun rapport avec l'artiste du morceau ni avec celui de la demande, et qui est soit le pseudo de
    // la personne qui a partagé le fichier (« Djsegamegadrug »), soit posé sur l'album même de la demande : remplacé par
    // l'artiste de la demande. Compilations et albums d'un autre artiste qui n'est pas la demande (mix d'un DJ…) gardés.
    const flat = (s) => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]/g, '');
    const byUploader = tracked.username && flat(cur.albumArtist) && (flat(cur.albumArtist) === flat(tracked.username) || flat(tracked.username).includes(flat(cur.albumArtist)));
    const sameAlbum = info.album && cur.album && flat(info.album) === flat(cur.album);
    if (info.artist && cur.albumArtist && !VARIOUS.test(cur.albumArtist) && (byUploader || sameAlbum) && !related(cur.albumArtist, `${cur.artist} ${info.artist} ${info.albumArtist || ''}`)) {
      const aa = info.albumArtist || info.artist; const was = cur.albumArtist;
      cur.albumArtist = aa;
      set('artiste de l\'album', () => { tag.albumArtists = [aa]; });
      log(i18n.t('log.album_artist_x_replaced_by_y', name, was, aa));
    }
    untagged = !cur.title && !cur.artist;

    // 1. Tags vides : complétés avec la demande (les deux modes)
    if (!cur.title && info.title) set('titre', () => { tag.title = info.title; });
    // (les étapes suivantes lisent cur : un tag nettoyé y est vide ou raccourci)
    if (!cur.artist && info.artist) set('artiste', () => { tag.performers = [info.artist]; });

    if (m === 'request' && info.album) {
      // 2. Album imposé : celui de la demande, avec son artiste, son année et la place du morceau dans l'album
      if (cur.album !== info.album) set('album', () => { tag.album = info.album; });
      const aa = info.albumArtist || info.artist;
      if (aa && cur.albumArtist !== aa) set('artiste de l\'album', () => { tag.albumArtists = [aa]; });
      if (info.year && tag.year !== info.year) set('année', () => { tag.year = info.year; });
      if (info.track && tag.track !== info.track) set('piste', () => { tag.track = info.track; tag.trackCount = 0; });
      if (info.disc && tag.disc !== info.disc) set('disque', () => { tag.disc = info.disc; tag.discCount = 0; });
      if (tag.isCompilation) set('compilation', () => { tag.isCompilation = false; }); // sinon Beets le range dans « Compilations »
    } else {
      if (!cur.album && info.album) set('album', () => { tag.album = info.album; });
      const aa = info.albumArtist || (info.album ? info.artist : '');
      if (!cur.albumArtist && (cur.album || info.album) && aa) set('artiste de l\'album', () => { tag.albumArtists = [aa]; });
      if (!tag.year && info.year) set('année', () => { tag.year = info.year; });
    }

    // Album qui n'était que le filigrane, sans album dans la demande : le morceau est rangé comme un single (album = son titre),
    // plutôt que dans un dossier d'album vide
    if (cleaned.some((c) => c.startsWith('album ')) && !text(tag.album) && text(tag.title)) {
      set('album', () => { tag.album = text(tag.title); });
      const performer = text((tag.performers || [])[0]);
      if (!text((tag.albumArtists || [])[0]) && performer) set('artiste de l\'album', () => { tag.albumArtists = [performer]; });
    }

    if (changed.length) file.save();
  } catch (err) {
    log(`${i18n.t('log.tags_not_changed_for_x_x', name, err.message)}`);
    return { changed: [] };
  } finally {
    if (file) { try { file.dispose(); } catch (e) { /* déjà libéré */ } }
  }

  // 2 bis. Pochette : image publicitaire d'un site (fichier qui portait l'adresse d'un site, image déjà reconnue ailleurs,
  // ou image qui ne ressemble pas à la pochette officielle de l'album demandé), ou pas de pochette du tout. Remplacée par
  // la pochette officielle (Deezer, Apple Music, Cover Art Archive) ; une image publicitaire sans pochette officielle
  // trouvée est retirée. Voir promoArt.js. Jamais bloquant.
  try {
    const promo = require('./promoArt');
    const pic = promo.pictureData(filePath);
    const hash = pic ? promo.hashOf(pic.data) : null;
    const flagged = Boolean(pic) && (watermarked || promo.isKnown(hash));
    const official = await promo.findCover({ artist: info.albumArtist || info.artist, album: info.album, title: info.title, url: info.cover });
    let why = '';
    if (!pic && official) why = 'missing';
    else if (flagged) why = 'promo';
    else if (pic && official && await promo.looksDifferent(pic.data, official.data) === true) why = 'different';
    if (why) {
      if (watermarked && pic) promo.learn([hash]);
      if (promo.replaceArt(filePath, official)) {
        changed.push(official ? 'pochette' : 'pochette publicitaire retirée');
        log(i18n.t(!official ? 'log.promo_cover_removed_x' : why === 'missing' ? 'log.cover_added_x_x' : why === 'different' ? 'log.cover_differs_replaced_x_x' : 'log.promo_cover_replaced_x', name, official?.source || ''));
      }
    }
  } catch (e) { /* pochette : jamais bloquant */ }

  // 3. Fichier sans aucun tag et demande sans artiste ni titre : nom du fichier + MusicBrainz (metadataEnricher)
  if (untagged && !info.title && !info.artist) {
    try {
      const { enrichAndTagFile } = require('./metadataEnricher');
      if (await enrichAndTagFile(filePath, '', '', '')) changed.push('titre, artiste, album (MusicBrainz)');
    } catch (err) {
      log(`${i18n.t('log.musicbrainz_tags_not_found_for_x', name, err.message)}`);
    }
  }

  const fields = [...new Set(changed)];
  if (fields.length) log(`${i18n.t('log.tags_x_for_x_x', m === 'request' ? i18n.t('server.aligned_with_the_request') : i18n.t('server.completed'), name, fields.join(', '))}`);
  return { changed: fields };
}

/**
 * Tags d'album imposés (album réuni depuis plusieurs sources, ou piste d'un album) : album, artiste de l'album, année, numéro de
 * piste d'après la liste officielle ; disque et marque « compilation » effacés (sinon Beets range les pistes dans plusieurs dossiers).
 * Le titre et l'artiste de la piste ne changent pas (sauf s'ils sont vides).
 * Un fichier dont un cadre ID3v2 est mal formé (ex. UFID sans propriétaire) ne pouvait pas être réécrit : la bibliothèque échoue à
 * l'enregistrement (« Argument null: text was not provided »). On retire alors les cadres illisibles, puis on réessaie.
 * @returns {boolean} true si le fichier a été écrit
 */
function applyAlbumTags(filePath, { album, albumArtist, year, track, trackCount, title, artist }) {
  let taglib;
  try { taglib = require('./taglibFix')(); } catch (e) { log(`${i18n.t('log.tags_node_taglib_sharp_library_missing', e.message)}`); return false; }
  const write = (file) => {
    const tag = file.tag;
    if (album) tag.album = album;
    if (albumArtist) tag.albumArtists = [albumArtist];
    if (Number(year) > 0) tag.year = Number(year);
    if (Number(track) > 0) { tag.track = Number(track); tag.trackCount = Number(trackCount) > 0 ? Number(trackCount) : 0; }
    tag.disc = 0;
    tag.discCount = 0;
    if (tag.isCompilation) tag.isCompilation = false;
    if (!text(tag.title) && title) tag.title = title;
    if (!text((tag.performers || [])[0]) && artist) tag.performers = [artist];
    file.save();
  };
  const name = path.basename(filePath);
  let file = null;
  try {
    file = taglib.File.createFromPath(filePath);
    write(file);
    return true;
  } catch (err) {
    if (file) { try { file.dispose(); } catch (e) { /* déjà libéré */ } file = null; }
    // 2e essai : sans les cadres ID3v2 que la bibliothèque ne sait pas réécrire
    try {
      file = taglib.File.createFromPath(filePath);
      const id3 = typeof file.getTag === 'function' ? file.getTag(taglib.TagTypes.Id3v2, false) : null;
      const dropped = [];
      if (id3 && Array.isArray(id3.frames)) {
        for (const frame of [...id3.frames]) {
          try { frame.render(id3.version); } catch (e) { dropped.push(String(frame.frameId || '?')); id3.removeFrame(frame); }
        }
      }
      if (!dropped.length) throw err;
      write(file);
      log(`${i18n.t('log.album_tags_of_x_x_malformed', name, dropped.length, [...new Set(dropped)].join(', '))}`);
      return true;
    } catch (err2) {
      log(`${i18n.t('log.album_tags_not_written_for_x', name, err.message)}`);
      return false;
    }
  } finally {
    if (file) { try { file.dispose(); } catch (e) { /* déjà libéré */ } }
  }
}

module.exports = { prepareTrackTags, applyAlbumTags, _internals: { requestInfo, deezerDetails, FAKE_ALBUM, withoutWatermark, related, DJ_PREFIX } };
