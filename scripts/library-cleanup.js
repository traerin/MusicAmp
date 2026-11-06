#!/usr/bin/env node
/**
 * Repasse sur les dossiers mal rangés de la bibliothèque :
 *   - dossiers au nom d'un site (« https___djsoundtop.com », « www.electronicfresh.com », « HOUSE-MANIACS FTP - WWW.HOUSEFTP.COM »…) :
 *     le fichier portait l'adresse du site à la place de l'artiste / de l'album ;
 *   - dossiers « compilation » (« Various Artists », « Various », « VA », « V.A_ », « Varios artistas »…), dont des morceaux
 *     n'ont plus de titre ni d'artiste.
 *
 * Trois étapes, volontairement séparées (comme library-audit.js) :
 *
 *   1) node scripts/library-cleanup.js scan [--only "texte"] [--partout] [--no-shazam] [--shazam-tout]
 *        Lit les fichiers, retire les adresses de sites des tags, retrouve artiste et titre (tags, nom du fichier, puis
 *        reconnaissance du son par Shazam pour ceux qui n'ont plus rien), complète l'album, l'année et le numéro de piste avec
 *        Deezer, puis écrit un PLAN (.json) et un RAPPORT lisible (.txt) dans data/library-cleanup/. NE MODIFIE RIEN.
 *
 *   2) node scripts/library-cleanup.js apply [plan.json] [--yes] [--avec-douteux]
 *        Sans --yes : résumé de ce qui serait fait. Avec --yes : pour chaque morceau « sûr » ou « probable » : nouveaux tags,
 *        puis rangement par Beets avec TA configuration (mêmes noms de dossiers et de fichiers qu'un téléchargement), dossiers
 *        devenus vides supprimés, scan Plex. Un JOURNAL garde les anciens chemins et les anciens tags.
 *        Les morceaux « à vérifier » ne sont touchés qu'avec --avec-douteux ; ceux « non identifiés » jamais.
 *
 *   3) node scripts/library-cleanup.js undo [journal.json] [--yes]
 *        Remet les fichiers à leur place et leurs tags comme avant (d'après le journal).
 *
 * Options de scan :
 *   --only "texte"   ne traite que les dossiers dont le nom contient ce texte (pour essayer sur un dossier)
 *   --partout        cherche aussi, dans toute la bibliothèque, les fichiers dont les tags contiennent une adresse de site
 *                    ou qui n'ont ni artiste ni titre (plus long : lit les tags de tous les fichiers)
 *   --no-shazam      pas de reconnaissance du son (les fichiers sans artiste ni titre restent « non identifiés »)
 *   --no-acoustid    pas de second avis AcoustID (sinon utilisé s'il y a une clé : voir plus bas)
 *   --shazam-tout    reconnaissance du son pour tous les fichiers, même ceux qui ont déjà artiste et titre (vérification)
 *   --dir /chemin    autre dossier que celui de la bibliothèque (MUSIC_DIR)
 *
 * AcoustID (facultatif, gratuit pour un usage non commercial) : second avis sur le son quand Shazam ne reconnaît rien ou
 * contredit le fichier, et album / piste quand Deezer ne trouve rien. Empreinte calculée par fpcalc (ou ffmpeg), en mémoire.
 * Clé d'application (acoustid.org) : variable ACOUSTID_API_KEY, ou fichier data/library-cleanup/acoustid.key.
 *
 * Sécurité : rien n'est jamais écrasé ni supprimé (seuls des dossiers VIDES sont retirés) ; un fichier modifié depuis le scan
 * est laissé tel quel ; tout reste dans le dossier de la bibliothèque ; le son n'est lu qu'en mémoire (rien n'est écrit) ;
 * les pochettes et autres fichiers d'un dossier restent où ils sont. À lancer quand aucun téléchargement n'est en cours
 * (Beets n'accepte qu'un import à la fois).
 */
const path = require('path');
const fs = require('fs-extra');
const axios = require('axios');
const fuzz = require('fuzzball');
const { execFile } = require('child_process');
const { promisify } = require('util');

const execFileAsync = promisify(execFile);
process.env.MUSIC_APP_SCRIPT = '1'; // modules de l'application chargés par un script : pas de reprise des analyses en attente, etc.
const config = require('../src/config');
const libraryProfiles = require('../src/libraryProfiles');
const { withoutWatermark } = require('../src/trackTags')._internals;

// =============================================================================
// RÉGLAGES
// =============================================================================

const argValue = (name) => { const i = process.argv.indexOf(name); return i > -1 ? process.argv[i + 1] : null; };
const hasFlag = (name) => process.argv.includes(name);

const ROOT = path.resolve(argValue('--dir') || config.MUSIC_DIR);
const DATA_DIR = path.join(path.dirname(process.env.SETTINGS_FILE || path.join(__dirname, '..', 'data', 'settings.json')), 'library-cleanup');
const AUDIO = /\.(mp3|flac|m4a|aac|ogg|opus|wma|wav|aiff?|alac)$/i;
const VARIOUS = 'Various Artists';
/** Noms de compilation (dossier ou artiste d'album) : « Various Artists », « Various », « VA », « V.A_ », « Varios artistas », « Divers »… */
const VARIOUS_RE = /^(various|varios|v\.\s?a\.?(?=[\s_\-.,]|$)|va(?=[\s_\-.,]|$)|divers(?=[\s_\-.,]|$)|artistes?\s+vari)/i;
/** Dossiers d'un fichier sans artiste : Beets les nomme « _ », « __ » ; d'autres outils « Unknown Artist »… */
const NAMELESS_RE = /^([_\s.\-]*|unknown(\s+artist)?|\[unknown\]|artiste\s+inconnu|sans\s+artiste)$/i;
/** Titres qui n'en sont pas : « Track 3 », « Piste 03 », « Untitled »… */
const GENERIC_TITLE = /^(track|piste|titre|unknown|untitled|inconnu|sans\s+titre|no\s+title|audio\s*track|pista)?\s*\d*$/i;
const SHAZAM_PAUSE_MS = 3000;     // Shazam accepte environ 20 demandes par minute
const DEEZER_PAUSE_MS = 250;
const MIN_TITLE_SCORE = 70;       // ressemblance minimale (0-100) entre le titre du fichier et celui reconnu par Shazam
const MIN_DEEZER_SCORE = 85;      // ressemblance minimale pour accepter un morceau Deezer

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// (octets nuls retirés : certains WAV en ont en fin de titre, et ils font échouer ffmpeg et Beets)
const text = (v) => (typeof v === 'string' ? v.replace(/\u0000/g, '').normalize('NFC').replace(/\s+/g, ' ').trim() : '');
const isVarious = (v) => VARIOUS_RE.test(text(v));
const score = (a, b) => fuzz.token_set_ratio(String(a || ''), String(b || ''));
const stamp = () => new Date().toISOString().replace(/[:T]/g, '-').slice(0, 19);
const rel = (p) => path.relative(ROOT, p) || '.';

function inside(root, target) {
  const r = path.relative(path.resolve(root), path.resolve(target));
  return r && !r.startsWith('..') && !path.isAbsolute(r);
}

// =============================================================================
// PROFIL, CONFIGURATION BEETS ET APERÇU DES CHEMINS
// =============================================================================

const profile = libraryProfiles.forPath(ROOT) || libraryProfiles.current();
const BEETS_CONFIG = profile?.beetsConfig || config.BEETS_CONFIG;
const BUILTIN = { default: '$albumartist/$album%aunique{}/$track $title', singleton: 'Non-Album/$artist/$title', comp: 'Compilations/$album%aunique{}/$track $title' };

/** Formats de nommage de la configuration Beets du profil (bloc « paths: »). */
function readFormats() {
  const out = { ...BUILTIN };
  try {
    const lines = fs.readFileSync(BEETS_CONFIG, 'utf8').split(/\r?\n/);
    const start = lines.findIndex((l) => /^paths:\s*(#.*)?$/.test(l));
    for (let i = start + 1; start >= 0 && i < lines.length && (/^\s/.test(lines[i]) || !lines[i].trim()); i++) {
      const m = /^\s+(default|singleton|comp):\s*(.*?)\s*$/.exec(lines[i]);
      if (!m) continue;
      let v = m[2].replace(/\s+#.*$/, '');
      if (/^'.*'$/.test(v)) v = v.slice(1, -1).replace(/''/g, "'");
      else if (/^".*"$/.test(v)) { try { v = JSON.parse(v); } catch (e) { v = v.slice(1, -1); } }
      if (v) out[m[1]] = v;
    }
  } catch (e) { /* configuration illisible : formats de Beets */ }
  return out;
}

/** Valeur d'un champ comme Beets la met dans un chemin (caractères interdits remplacés). */
function pathValue(v) {
  return String(v ?? '').replace(/[\\/]/g, '_').replace(/[\x00-\x1f]/g, '').replace(/[<>:"?*|]/g, '_');
}

/** Aperçu d'un format Beets ($champ, ${champ}, %if{}, %upper{}, %lower{}, %title{}, %left{}, %right{} ; %aunique{} ignoré). */
function renderFormat(format, fields) {
  let i = 0;
  const s = format;
  function readArgs() { // après « { » : arguments séparés par des virgules au premier niveau, jusqu'à « } »
    const args = []; let cur = ''; let depth = 0;
    while (i < s.length) {
      const c = s[i];
      if (c === '{') depth++;
      if (c === '}') { if (depth === 0) { i++; args.push(cur); return args; } depth--; }
      if (c === ',' && depth === 0) { args.push(cur); cur = ''; i++; continue; }
      cur += c; i++;
    }
    args.push(cur); return args;
  }
  let out = '';
  while (i < s.length) {
    const c = s[i];
    if (c === '$') {
      let m = /^\$\{(\w+)\}/.exec(s.slice(i)) || /^\$(\w+)/.exec(s.slice(i));
      if (m) { out += pathValue(fields[m[1]] ?? ''); i += m[0].length; continue; }
    }
    if (c === '%') {
      const m = /^%(\w+)\{/.exec(s.slice(i));
      if (m) {
        i += m[0].length;
        const args = readArgs().map((a) => renderFormat(a, fields));
        const truthy = (v) => v !== '' && !(String(v).trim() !== '' && Number(v) === 0);
        switch (m[1]) {
          case 'if': out += truthy(args[0]) ? (args[1] ?? '') : (args[2] ?? ''); break;
          case 'upper': out += (args[0] || '').toUpperCase(); break;
          case 'lower': out += (args[0] || '').toLowerCase(); break;
          case 'title': out += (args[0] || '').replace(/\b\w/g, (x) => x.toUpperCase()); break;
          case 'left': out += (args[0] || '').slice(0, Number(args[1]) || 0); break;
          case 'right': out += (args[0] || '').slice(-(Number(args[1]) || 0)); break;
          default: break; // %aunique{}, %ifdef… : sans effet sur l'aperçu
        }
        continue;
      }
    }
    out += c; i++;
  }
  return out;
}

/** Chemin que Beets donnera probablement au fichier (aperçu pour le rapport : à l'application, c'est Beets qui décide). */
function previewPath(t, ext) {
  const formats = readFormats();
  const fields = {
    title: t.title, artist: t.artist, album: t.album, albumartist: t.albumartist || t.artist,
    year: t.year ? String(t.year).padStart(4, '0') : '', track: t.track ? String(t.track).padStart(2, '0') : '00',
    disc: t.disc ? String(t.disc).padStart(2, '0') : '00', comp: t.comp ? '1' : ''
  };
  const fmt = t.comp ? formats.comp : formats.default;
  const parts = renderFormat(fmt, fields).split('/').map((p) => p.replace(/^\./, '_').replace(/\.$/, '_').replace(/\s+$/, '').trim()).filter(Boolean);
  return parts.join('/') + ext.toLowerCase();
}

// =============================================================================
// TAGS
// =============================================================================

let taglib = null;
function tl() { if (!taglib) taglib = require('node-taglib-sharp'); return taglib; }

function readTags(file) {
  const f = tl().File.createFromPath(file);
  try {
    const t = f.tag;
    return {
      title: text(t.title), artist: text((t.performers || [])[0]), album: text(t.album), albumartist: text((t.albumArtists || [])[0]),
      year: t.year || 0, track: t.track || 0, disc: t.disc || 0, comp: Boolean(t.isCompilation),
      duration: Math.round((f.properties?.durationMilliseconds || 0) / 1000)
    };
  } finally { f.dispose(); }
}

/**
 * Écriture et relecture des tags avec mediafile, la bibliothèque de Beets lui-même (présente avec Beets dans le conteneur) :
 * ce qu'elle écrit, Beets le relit à l'identique, quel que soit le format (MP3, FLAC, M4A, WAV, AIFF…).
 */
const MEDIAFILE_PY = `
import json, sys
from mediafile import MediaFile
mode, path = sys.argv[1], sys.argv[2]
f = MediaFile(path)
if mode == 'write':
    t = json.loads(sys.argv[3])
    for k in ('title', 'artist', 'album', 'albumartist'):
        setattr(f, k, t.get(k) or None)
    f.year = int(t.get('year') or 0) or None
    f.track = int(t.get('track') or 0) or None
    f.disc = int(t.get('disc') or 0) or None
    f.comp = bool(t.get('comp'))
    f.save()
    f = MediaFile(path)
print(json.dumps({k: getattr(f, k) for k in ('title', 'artist', 'album', 'albumartist', 'year', 'track', 'disc')}, default=str))
`;
let pythonCmd;
/** Python qui a mediafile : python3, sinon celui de Beets (première ligne de la commande beet). null si aucun. */
async function findPython() {
  if (pythonCmd !== undefined) return pythonCmd;
  const candidates = ['python3'];
  try {
    const beetPath = (await execFileAsync('sh', ['-c', 'command -v beet'])).stdout.trim();
    const m = /^#!\s*(\S+)/.exec((await fs.readFile(beetPath, 'utf8')).split('\n')[0]);
    if (m) candidates.push(m[1]);
  } catch (e) { /* beet introuvable ici : python3 seulement */ }
  pythonCmd = null;
  for (const c of candidates) {
    try { await execFileAsync(c, ['-c', 'import mediafile'], { timeout: 20000 }); pythonCmd = c; break; } catch (e) { /* suivant */ }
  }
  return pythonCmd;
}
async function mediafile(mode, file, t) {
  const py = await findPython();
  if (!py) throw new Error('mediafile (bibliothèque de Beets) introuvable');
  const args = ['-c', MEDIAFILE_PY, mode, file];
  if (t) args.push(JSON.stringify({ ...t, title: text(t.title), artist: text(t.artist), album: text(t.album), albumartist: text(t.albumartist) }));
  const { stdout } = await execFileAsync(py, args, { timeout: 60000 });
  return JSON.parse(stdout.trim().split('\n').pop());
}

/** Les tags relus (comme Beets les lit) correspondent-ils à ceux voulus ? */
function sameTags(read, t) {
  const eq = (a, b) => text(String(a ?? '')) === text(String(b ?? ''));
  return eq(read.title, t.title) && eq(read.artist, t.artist) && eq(read.album, t.album) && (Number(read.track) || 0) === (Number(t.track) || 0);
}

/**
 * Écrit les tags, puis les relit comme Beets pour vérifier. Dans l'ordre : mediafile (bibliothèque de Beets) ;
 * node-taglib-sharp ; ffmpeg (copie SANS réencodage : son et pochette identiques, autres tags gardés), dans un fichier
 * temporaire du même dossier, vérifié avant de remplacer l'original. Un moyen qui échoue ou dont la relecture diffère
 * laisse sa place au suivant.
 */
async function writeTags(file, t) {
  const forced = process.env.REPASSE_TAGS_FFMPEG === '1'; // tests : toujours ffmpeg
  const verify = async (how) => {
    let read;
    try { read = await mediafile('read', file); } catch (e) { return; } // pas de mediafile : vérification déjà faite par le moyen lui-même
    if (!sameTags(read, t)) throw new Error(`${how} : tags relus différents (${read.artist} - ${read.title}, piste ${read.track || 0})`);
  };
  const errors = [];
  if (!forced) {
    try { await mediafile('write', file, t); await verify('mediafile'); return; } catch (err) { errors.push(String(err.stderr || err.message).trim().split('\n').pop()); }
    try { writeTagsTaglib(file, t); await verify('taglib'); return; } catch (err) { errors.push(err.message); }
  }
  if (errors.length) console.log(`   (tags : ${errors.join(' ; ')} → écriture avec ffmpeg)`);
  await writeTagsFfmpeg(file, t);
  await verify('ffmpeg');
}

async function writeTagsFfmpeg(file, t) {
  const ext = path.extname(file);
  const tmp = path.join(path.dirname(file), `.repasse-tags-${process.pid}${ext}`);
  const meta = { title: t.title, artist: t.artist, album: t.album, album_artist: t.albumartist, date: t.year ? String(t.year) : '',
    track: t.track ? String(t.track) : '', disc: t.disc ? String(t.disc) : '', compilation: t.comp ? '1' : '' };
  const args = ['-nostdin', '-hide_banner', '-loglevel', 'error', '-y', '-i', file, '-map', '0', '-c', 'copy', '-map_metadata', '0'];
  for (const [k, v] of Object.entries(meta)) args.push('-metadata', `${k}=${text(String(v || ''))}`);
  if (/\.mp3$/i.test(file)) args.push('-id3v2_version', '4', '-write_id3v1', '1'); // v2.4 : « / » reste un caractère (en v2.3, c'est un séparateur d'artistes)
  if (/\.aiff?$/i.test(file)) args.push('-write_id3v2', '1'); // AIFF : tags ID3 (ceux que Beets lit)
  args.push(tmp);
  try {
    await execFileAsync('ffmpeg', args, { timeout: 120000 });
    // Relu comme Beets le lira (mediafile), sinon avec node-taglib-sharp
    const check = await mediafile('read', tmp).catch(() => readTags(tmp));
    if (!sameTags(check, t)) throw new Error('tags relus différents après écriture');
    const before = (await fs.stat(file)).size;
    const after = (await fs.stat(tmp)).size;
    if (after < before * 0.9) throw new Error('fichier réécrit nettement plus petit : abandon');
    await fs.rename(tmp, file);
  } catch (err) {
    await fs.remove(tmp).catch(() => {});
    throw new Error(`tags impossibles à écrire (${String(err.stderr || err.message).trim().split('\n').pop()})`);
  }
}

function writeTagsTaglib(file, t) {
  const f = tl().File.createFromPath(file);
  try {
    const tag = f.tag;
    tag.title = text(t.title) || undefined;
    tag.performers = text(t.artist) ? [text(t.artist)] : [];
    tag.album = text(t.album) || undefined;
    tag.albumArtists = text(t.albumartist) ? [text(t.albumartist)] : [];
    tag.year = Number(t.year) || 0;
    tag.track = Number(t.track) || 0;
    tag.disc = Number(t.disc) || 0;
    tag.isCompilation = Boolean(t.comp);
    f.save();
  } finally { f.dispose(); }
}

/** Version « par défaut » d'un titre, sans importance pour l'identifier : « (Original Mix) », « (Radio Edit) »… */
const PLAIN_VERSION = /\s*[([](?:original|extended|radio|club|album)\s+(?:mix|edit|version)[)\]]/ig;
/** Restes d'un nom de site une fois l'adresse retirée (« HOUSE-MANIACS FTP », « Exclusive DJ Music ») : pas un artiste ni un album. */
const SITE_WORDS = /\b(ftp|mp3s?|dj\s*music|exclusive|promo(?:s|tional)?|pool|downloads?|free\s*(?:dnb|music|download))\b/i;
/** Tonalité et tempo ajoutés par les logiciels de DJ (Mixed In Key) : « 6A - 133 - Artiste », « Titre 1A 126 - 01A - 126 ». */
const KEY_PREFIX = /^\s*\d{1,2}[AB]\s*-\s*\d{2,3}\s*-\s*/i;
const KEY_SUFFIX = /\s+\d{1,2}[AB]\s+\d{2,3}(?:\s*-\s*\d{1,2}[AB]\s*-\s*\d{2,3})?\s*$/i;
/** Numéros de piste en tête, même répétés (« 08 - 08. Kassem Mosse ») */
const stripNumbering = (v) => { let s = String(v || ''); for (let i = 0; i < 3; i++) s = s.replace(/^\s*(?:[a-d]?\d{1,3}|[a-d]\d)\s*[-._)]\s+|^\s*\d{1,3}\.\s*/i, ''); return s; };

/** Valeur d'un tag sans adresse de site, ni reste de nom de site, ni tonalité / tempo ; séparateurs orphelins resserrés. */
function cleanTag(value) {
  const raw = text(value);
  let v = withoutWatermark(raw);
  if (v !== raw) {
    v = v.replace(/\s*[-_|·]\s*(?:[-_|·]\s*)+/g, ' - ').replace(/^[\s\-_|·]+|[\s\-_|·]+$/g, '').trim(); // « Kinia -  _ 2025 » → « Kinia - 2025 »
    if (SITE_WORDS.test(v) && v.split(/\s+/).length <= 5) v = '';
  }
  return text(v.replace(KEY_PREFIX, '').replace(KEY_SUFFIX, ''));
}

/** « 00 - Artiste - Titre (Original Mix).1.mp3 » → { artist, title } (ce que le nom du fichier laisse deviner). */
function fromFileName(file) {
  let base = path.basename(file, path.extname(file)).replace(/\.\d+$/, ''); // « .1 » : copie ajoutée par Beets
  base = withoutWatermark(base.replace(/_/g, ' '));
  base = stripNumbering(base.replace(/^\s*(?:[a-d]?\d{1,3}|[a-d]\d)\s*[-._)]\s*/i, '')).replace(KEY_PREFIX, '').replace(KEY_SUFFIX, '').trim(); // numéros de piste, tonalité / tempo
  const parts = base.split(/\s+[-–—]\s+/);
  if (parts.length >= 2 && !/^\d+$/.test(parts[0])) return { artist: text(parts[0]), title: text(parts.slice(1).join(' - ')) };
  return { artist: '', title: text(base) };
}

// =============================================================================
// DEEZER (album, année, numéro de piste)
// =============================================================================

/** Premier artiste d'une liste (« A, B, C », « A & B », « A feat. B ») : nom du dossier et recherche Deezer. */
const mainArtistOf = (artist) => text(String(artist || '').split(/\s*(?:,|&|\bfeat\.?|\bft\.?|\bx\b|\/)\s*/i)[0]) || text(artist);

/**
 * Morceau sur Deezer → album, année, piste. Plusieurs essais, du plus précis au plus large, car les fichiers de sites DJ
 * ont souvent un titre avec version (« (Original Mix) », « (Radio Edit) ») et plusieurs artistes (« A, B, C ») que la recherche
 * de Deezer ne retrouve pas tels quels. Le résultat doit ressembler à l'artiste ET au titre (version comprise si elle compte).
 */
async function deezerLookup(artist, title) {
  const clean = (s) => String(s).replace(/"/g, '');
  const mainArtist = mainArtistOf(artist);
  const plainVersion = PLAIN_VERSION;
  const fullTitle = text(title.replace(plainVersion, ''));
  const baseTitle = text(fullTitle.replace(/\s*[([][^)\]]*[)\]]/g, '').replace(/\s+feat\.?\s.*$/i, '')) || fullTitle;
  const queries = [
    `artist:"${clean(mainArtist)}" track:"${clean(fullTitle)}"`,
    `artist:"${clean(mainArtist)}" track:"${clean(baseTitle)}"`,
    `${clean(mainArtist)} ${clean(baseTitle)}`
  ].filter((q, i, all) => all.indexOf(q) === i);
  const VERSION_WORDS = /\b(remix|rmx|dub|rework|bootleg|vip|mix|edit|version|instrumental|acapella|live)\b/i;
  const remix = VERSION_WORDS.test(fullTitle.replace(baseTitle, '')); // version qui compte (remix, dub…), autre que la version par défaut
  try {
    for (const q of queries) {
      await sleep(DEEZER_PAUSE_MS);
      const { data } = await axios.get('https://api.deezer.com/search', { params: { q, limit: 15 }, timeout: 10000 });
      const hits = (data?.data || []).map((d) => {
        const dzTitle = text(String(d.title || '').replace(plainVersion, ''));
        // Remix : le titre Deezer doit contenir la MÊME version (token_sort : un mot en moins compte, contrairement à token_set,
        // qui trouvait « Funktion Generator » identique à « Funktion Generator (Perko & Solid Blake Remix) »).
        // Original : une version remixée sur Deezer n'est pas le bon morceau.
        const dzVersion = text(dzTitle.replace(text(d.title_short || ''), ''));
        const sTitle = remix
          ? fuzz.token_sort_ratio(dzTitle, fullTitle)
          : (VERSION_WORDS.test(dzVersion) ? 0 : Math.max(score(d.title_short || dzTitle, baseTitle), score(dzTitle, fullTitle)));
        return { d, s: Math.min(score(d.artist?.name, mainArtist), sTitle) };
      }).filter((x) => x.s >= MIN_DEEZER_SCORE).sort((a, b) => b.s - a.s);
      if (!hits.length) continue;
      // Parmi les meilleurs résultats : de préférence la sortie de l'artiste lui-même, pas une compilation (« Various Artists »,
      // « … Presents », « 12 Inch Classics »…)
      const { deezerDetails } = require('../src/trackTags')._internals;
      const best = hits.filter((x) => x.s >= hits[0].s - 5).slice(0, 4);
      let fallback = null;
      for (const h of best) {
        const det = await deezerDetails(h.d.id);
        if (!det) continue;
        const compilation = isVarious(det.albumArtist) || score(det.albumArtist, mainArtist) < 80;
        if (!compilation) return { ...det, score: h.s };
        if (!fallback) fallback = { ...det, score: h.s };
      }
      // Seulement trouvé sur une compilation : on ne l'y range pas (un original de l'artiste n'a rien à faire dans
      // « Various Artists ») ; il sera rangé comme un single de l'artiste, et le rapport le dit
      if (fallback) return { compilationOnly: fallback.album };
    }
    return null;
  } catch (e) { return null; }
}

// =============================================================================
// SHAZAM (morceaux sans artiste ni titre)
// =============================================================================

const SHAZAM_CACHE_FILE = path.join(DATA_DIR, 'shazam-cache.json');
let shazamCache = null;
let shazamBlocked = '';
function cacheGet(key) { if (!shazamCache) { try { shazamCache = fs.readJsonSync(SHAZAM_CACHE_FILE); } catch (e) { shazamCache = {}; } } return shazamCache[key]; }
function cacheSet(key, v) { shazamCache[key] = v; try { fs.outputJsonSync(SHAZAM_CACHE_FILE, shazamCache); } catch (e) { /* cache facultatif */ } }

// =============================================================================
// ACOUSTID (second avis, morceaux entiers)
// =============================================================================

const ACOUSTID_KEY_FILE = path.join(DATA_DIR, 'acoustid.key');
let acoustidBlocked = '';
function acoustidKey() {
  if (hasFlag('--no-acoustid')) return '';
  const fromEnv = text(process.env.ACOUSTID_API_KEY || '');
  if (fromEnv) return fromEnv;
  try { return text(fs.readFileSync(ACOUSTID_KEY_FILE, 'utf8')); } catch (e) { return ''; }
}

/** Empreinte Chromaprint des 2 premières minutes (comme la base d'AcoustID) : fpcalc, sinon ffmpeg. Rien n'est écrit. */
async function fingerprintOf(file, duration) {
  try {
    const { stdout } = await execFileAsync('fpcalc', ['-json', '-length', '120', file], { timeout: 60000, maxBuffer: 4 * 1024 * 1024 });
    const j = JSON.parse(stdout);
    if (j.fingerprint) return { fingerprint: j.fingerprint, duration: Math.round(j.duration || duration) };
  } catch (e) { /* pas de fpcalc : ffmpeg */ }
  const { stdout } = await execFileAsync('ffmpeg', ['-nostdin', '-hide_banner', '-loglevel', 'error', '-t', '120', '-i', file, '-vn', '-f', 'chromaprint', '-fp_format', 'base64', '-'],
    { timeout: 60000, maxBuffer: 4 * 1024 * 1024 });
  const fp = stdout.toString().trim();
  if (!fp) throw new Error('empreinte vide');
  return { fingerprint: fp, duration: Math.round(duration) };
}

/** Meilleure correspondance AcoustID → { artist, title, album, albumartist, year, track, score } ; null si inconnu ; undefined si indisponible. */
async function acoustid(file, duration, stat) {
  const key = acoustidKey();
  if (!key || acoustidBlocked || !(duration > 0)) return undefined;
  const cacheKey = `acoustid|${file}|${stat.size}|${Math.round(stat.mtimeMs)}`;
  const cached = cacheGet(cacheKey);
  if (cached !== undefined) return cached;
  let data;
  try {
    const fp = await fingerprintOf(file, duration);
    await sleep(350); // 3 demandes par seconde au plus
    const body = new URLSearchParams({ client: key, duration: String(fp.duration), fingerprint: fp.fingerprint, meta: 'recordings releasegroups releases tracks', format: 'json' });
    ({ data } = await axios.post('https://api.acoustid.org/v2/lookup', body.toString(), { headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, timeout: 20000 }));
  } catch (e) {
    const msg = e.response?.data?.error?.message || e.message;
    if (e.response?.status === 400 && /key|client/i.test(msg)) acoustidBlocked = `clé AcoustID refusée (${msg})`;
    else if (!e.response) acoustidBlocked = `AcoustID injoignable (${msg})`;
    return undefined;
  }
  if (data?.status !== 'ok') { acoustidBlocked = `AcoustID : ${data?.error?.message || 'réponse inattendue'}`; return undefined; }
  const best = (data.results || []).filter((r) => r.score >= 0.85 && (r.recordings || []).some((x) => x.title && x.artists?.length)).sort((a, b) => b.score - a.score)[0];
  if (!best) { cacheSet(cacheKey, null); return null; }
  const rec = best.recordings.find((x) => x.title && x.artists?.length);
  const artist = text(rec.artists.map((a) => `${a.name}${a.joinphrase || ''}`).join(''));
  // Album : la sortie de l'artiste (album, EP, single), pas une compilation ni un mix ; la plus ancienne
  const rank = { Album: 0, EP: 1, Single: 2 };
  const groups = (rec.releasegroups || []).filter((g) => g.type in rank && !(g.secondarytypes || []).some((t) => /compilation|dj-mix|mixtape|live/i.test(t)));
  const yearOf = (g) => Math.min(...(g.releases || []).map((r) => r.date?.year || 9999), 9999);
  groups.sort((a, b) => rank[a.type] - rank[b.type] || yearOf(a) - yearOf(b));
  const g = groups[0];
  let track = 0;
  for (const r of g?.releases || []) for (const m of r.mediums || []) for (const tr of m.tracks || []) if (!track && tr.position) track = tr.position;
  const albumArtist = g?.artists?.length ? text(g.artists.map((a) => `${a.name}${a.joinphrase || ''}`).join('')) : mainArtistOf(artist);
  const out = { artist, title: text(rec.title), album: g ? text(g.title) : '', albumartist: g ? albumArtist : '', year: g && yearOf(g) < 9999 ? yearOf(g) : 0, track, score: Math.round(best.score * 100) };
  cacheSet(cacheKey, out);
  return out;
}

async function shazam(file, duration, stat) {
  const key = `${file}|${stat.size}|${Math.round(stat.mtimeMs)}`;
  const cached = cacheGet(key);
  if (cached !== undefined) return cached;
  if (shazamBlocked) return undefined;
  const { recognizeFile } = require('../src/setRecognition');
  const offsets = duration > 60 ? [Math.round(duration * 0.35), Math.round(duration * 0.65)] : [Math.max(0, Math.round(duration / 3))];
  for (const at of offsets) {
    await sleep(SHAZAM_PAUSE_MS);
    try {
      const m = await recognizeFile(file, at);
      if (m) { const v = { artist: m.artist, title: m.title, album: m.album || '' }; cacheSet(key, v); return v; }
    } catch (e) {
      shazamBlocked = e.message; // limite de Shazam : la suite du scan continue sans reconnaissance (relancer plus tard reprend ici)
      return undefined;
    }
  }
  cacheSet(key, null);
  return null;
}

// =============================================================================
// SCAN
// =============================================================================

async function walk(dir, out = []) {
  let entries = [];
  try { entries = await fs.readdir(dir, { withFileTypes: true }); } catch (e) { return out; }
  for (const e of entries) {
    if (e.name.startsWith('.')) continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) await walk(p, out); else if (e.isFile()) out.push(p);
  }
  return out;
}

/** Dossiers du premier niveau à reprendre : nom de site, ou compilation. */
async function suspectDirs() {
  const only = argValue('--only');
  const dirs = (await fs.readdir(ROOT, { withFileTypes: true })).filter((e) => e.isDirectory() && !e.name.startsWith('.'));
  return dirs.map((e) => e.name).filter((n) => {
    const site = withoutWatermark(n.replace(/_{3}/g, '://')) !== n.replace(/_{3}/g, '://') || /\bftp\b/i.test(n);
    return (site || isVarious(n) || NAMELESS_RE.test(n)) && (!only || n.toLowerCase().includes(only.toLowerCase()));
  }).map((n) => ({ name: n, kind: isVarious(n) ? 'compilation' : NAMELESS_RE.test(n) ? 'sans nom' : 'site' }));
}

async function analyse(file, opts) {
  const stat = await fs.stat(file);
  const entry = { file, size: stat.size, mtimeMs: Math.round(stat.mtimeMs), sources: [], notes: [] };
  let old;
  try { old = readTags(file); } catch (e) { return { ...entry, status: 'illisible', notes: [`tags illisibles (${e.message})`] }; }
  entry.old = old;

  // 1. Tags sans adresse de site
  const t = { ...old };
  for (const k of ['title', 'artist', 'album', 'albumartist']) {
    const v = cleanTag(old[k]);
    if (v !== old[k]) { entry.notes.push(`nettoyé : ${k} « ${old[k]} »${v ? ` → « ${v} »` : ' → vide'}`); t[k] = v; }
  }
  if (isVarious(t.artist)) t.artist = ''; // « Various Artists » comme artiste du morceau : ce n'est pas un artiste
  if (GENERIC_TITLE.test(t.title)) t.title = '';   // « Track 3 » : pas un vrai titre
  // Titre qui contient tout (« Liquid Earth - Liquid Earth - 05 Gummo Hardrive » = artiste - album - piste titre), sans artiste
  const packed = !t.artist && /^(.+?) - (.+) - (\d{1,2})[\s.\-]+(.+)$/.exec(t.title);
  if (packed) {
    t.artist = text(packed[1]); if (!t.album) t.album = text(packed[2]); if (!t.track) t.track = Number(packed[3]); t.title = text(packed[4]);
    entry.notes.push('artiste, album et piste lus dans le titre');
  }
  if (t.artist || t.title) entry.sources.push('tags');

  // 2. Nom du fichier
  const fn = fromFileName(file);
  const fromName = !t.artist && Boolean(fn.artist);
  if (fromName) { t.artist = fn.artist; entry.sources.push('nom du fichier'); }
  if (!t.title && fn.title && fn.artist && !GENERIC_TITLE.test(fn.title)) t.title = fn.title; // titre seul tiré du nom : seulement avec un artiste (sinon « 01 » etc.)

  // 3. Son (Shazam) : pour ce qui n'a toujours pas d'artiste ou de titre
  // Identité tirée du seul nom du fichier : « probable » tant que le son ne l'a pas confirmée (« Titre - Artiste » existe aussi)
  let confidence = t.artist && t.title ? (fromName ? 'probable' : 'sûr') : 'non identifié';
  if (!opts.noShazam && (!t.artist || !t.title || opts.shazamAll || fromName)) {
    const m = await shazam(file, old.duration, stat);
    if (m === undefined) entry.notes.push(`reconnaissance du son non faite (${shazamBlocked || 'interrompue'}) : relance le scan plus tard`);
    else if (m === null) entry.notes.push('son non reconnu par Shazam');
    else {
      entry.shazam = m;
      const known = t.title || (GENERIC_TITLE.test(fn.title) ? '' : fn.title);
      const swapped = fromName && score(t.title, m.artist) >= 70 && score(t.artist, m.title) >= MIN_TITLE_SCORE;
      if (fromName && score(t.artist, m.artist) >= 70 && score(t.title, m.title) >= MIN_TITLE_SCORE) {
        confidence = 'sûr'; // le son confirme le nom du fichier
      } else if (swapped) {
        t.artist = m.artist; t.title = m.title; confidence = 'sûr';
        entry.notes.push('nom du fichier à l\'envers (« Titre - Artiste ») : corrigé d\'après le son');
      } else if (fromName) {
        confidence = 'à vérifier';
        entry.notes.push(`Shazam entend « ${m.artist} - ${m.title} », différent du nom du fichier « ${fn.artist} - ${fn.title} »`);
      } else if (known && score(known, m.title) < MIN_TITLE_SCORE) {
        entry.notes.push(`Shazam entend « ${m.artist} - ${m.title} », différent du titre du fichier « ${known} »`);
        confidence = 'à vérifier';
        // Pas de mélange : soit les infos du fichier (s'il a un titre), soit celles de Shazam en entier
        if (!t.title) { t.artist = m.artist; t.title = m.title; } else if (!t.artist) t.artist = '';
      } else {
        if (!t.artist) t.artist = m.artist;
        if (!t.title) t.title = m.title;
        confidence = known ? 'sûr' : 'probable';
      }
      entry.sources.push('Shazam');
    }
  }
  // AcoustID : second avis quand le son n'a rien donné (Shazam muet) ou contredit le fichier
  if (!t.artist || !t.title || confidence === 'à vérifier') {
    const a = await acoustid(file, old.duration, stat);
    if (a === null) entry.notes.push('AcoustID ne connaît pas ce morceau');
    else if (a) {
      entry.acoustid = a;
      const sh = entry.shazam;
      const agreesFile = t.title && score(a.title, t.title) >= 70 && (!t.artist || score(a.artist, t.artist) >= 70);
      const agreesShazam = sh && score(a.title, sh.title) >= 70 && score(a.artist, sh.artist) >= 70;
      if (agreesFile) {
        if (!t.artist) t.artist = a.artist;
        confidence = 'sûr';
        entry.notes.push(`AcoustID confirme « ${a.artist} - ${a.title} » (${a.score} %)${sh ? ', contre Shazam' : ''}`);
      } else if (agreesShazam) {
        t.artist = sh.artist; t.title = sh.title; confidence = 'sûr';
        entry.notes.push(`AcoustID confirme Shazam : « ${a.artist} - ${a.title} » (${a.score} %)`);
      } else if (!t.title) {
        t.artist = a.artist; t.title = a.title; confidence = 'probable';
        entry.notes.push(`reconnu par AcoustID : « ${a.artist} - ${a.title} » (${a.score} %)`);
      } else {
        entry.notes.push(`AcoustID entend encore autre chose : « ${a.artist} - ${a.title} » (${a.score} %)`);
      }
      entry.sources.push('AcoustID');
    }
  }
  if (!t.artist || !t.title) return { ...entry, status: 'non identifié', proposed: null };

  // Titre qui répète l'artiste (« 08. Kassem Mosse - Untitled A1 », « Theo Parrish - Lost Angel ») : seulement le titre
  const rest = /^(.+?)\s+[-–—]\s+(.+)$/.exec(stripNumbering(t.title));
  if (rest && (score(rest[1], t.artist) >= 90 || score(rest[1], mainArtistOf(t.artist)) >= 90)) { t.title = text(rest[2]); entry.notes.push('artiste retiré du titre'); }
  t.artist = text(stripNumbering(t.artist)) || t.artist;

  // 4. Album, année, piste : album d'origine s'il est réel, sinon Deezer, sinon le morceau est rangé comme un single
  // Piste de compilation : artiste d'album « Various… », dossier « Various… », ou vrai album dans les tags mais aucun artiste
  // (piste « sans nom » d'une compilation, ex. « _/French Touch by Daft Punk/00 -.mp3 ») : elle reste dans son album
  const hadNoArtist = !text(withoutWatermark(old.artist)) && !text(withoutWatermark(old.albumartist)) && !packed;
  const namelessTrackOfAlbum = hadNoArtist && t.album && score(t.album, t.title) < 90;
  const compilationAlbum = t.album && (isVarious(t.albumartist) || isVarious(path.relative(ROOT, file).split(path.sep)[0]) || namelessTrackOfAlbum);
  if (compilationAlbum && entry.shazam && t.year) {
    // Contrôle : un morceau reconnu par Shazam bien plus récent que l'album qui le contient est suspect
    const dz = await deezerLookup(t.artist, t.title);
    if (dz && dz.year && dz.year > t.year + 1) {
      confidence = 'à vérifier';
      entry.notes.push(`Shazam reconnaît un morceau sorti en ${dz.year}, plus récent que l'album « ${t.album} » (${t.year}) : à écouter`);
      const a = entry.acoustid || await acoustid(file, old.duration, stat);
      if (a && !(score(a.title, t.title) >= 70)) {
        if (!a.year || a.year <= t.year + 1) {
          // AcoustID propose un morceau compatible avec l'année de l'album : c'est lui qu'on retient
          t.artist = a.artist; t.title = a.title; confidence = 'probable'; entry.acoustid = a; entry.sources.push('AcoustID');
          entry.notes.push(`AcoustID entend « ${a.artist} - ${a.title} »${a.year ? ` (${a.year})` : ''}, compatible avec l'album : retenu à la place de Shazam`);
        } else entry.notes.push(`AcoustID entend « ${a.artist} - ${a.title} »${a.year ? ` (${a.year})` : ''} : à comparer`);
      }
    }
  }
  if (t.album && !compilationAlbum && t.albumartist) {
    // album complet déjà correct : rien à chercher
  } else if (!compilationAlbum) {
    const dz = await deezerLookup(t.artist, t.title);
    if (dz && dz.album) {
      entry.sources.push('Deezer');
      t.album = dz.album; t.albumartist = dz.albumArtist || t.artist;
      // Même artiste écrit autrement par Deezer (« Farley "Jackmaster" Funk » / « Farley Jackmaster Funk ») : un seul dossier
      const bare = (v) => String(v || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
      const main = mainArtistOf(t.artist);
      if (bare(t.albumartist) === bare(main) || fuzz.ratio(bare(t.albumartist), bare(main)) >= 90) t.albumartist = main;
      t.year = dz.year || t.year || 0; t.track = dz.track || 0; t.disc = dz.disc || 0;
      // Titre de Deezer seulement s'il ne diffère que par la casse ou la ponctuation (jamais si une version disparaît)
      if (dz.title && fuzz.ratio(dz.title.toLowerCase(), t.title.toLowerCase()) >= 92) t.title = dz.title;
    } else if (!t.album && entry.acoustid?.album && score(entry.acoustid.title, t.title) >= 80) {
      // Deezer ne connaît pas ce morceau : album, année et piste de MusicBrainz (via AcoustID)
      const a = entry.acoustid;
      t.album = a.album; t.albumartist = a.albumartist || mainArtistOf(t.artist); t.year = a.year || t.year || 0; t.track = a.track || 0;
      entry.sources.push('MusicBrainz');
    } else if (!t.album) {
      // Single : dossier au nom de l'artiste principal (« Cyberdine Systems Corp. » et non « Cyberdine Systems Corp., Solid
      // Blake, Perko ») ; le tag artiste du morceau garde tous les noms
      t.album = text(t.title.replace(PLAIN_VERSION, '')) || t.title; // « First Bastion », pas « First Bastion (Original Mix) »
      t.albumartist = t.albumartist && !isVarious(t.albumartist) ? t.albumartist : mainArtistOf(t.artist); t.track = 0;
      entry.notes.push(dz && dz.compilationOnly
        ? `trouvé sur Deezer seulement dans la compilation « ${dz.compilationOnly} » : rangé comme un single de l'artiste`
        : 'album inconnu : rangé comme un single (album = titre)');
    }
  }
  // Compilation : variantes (« VA », « V.A_ », « Various »…) réunies sous « Various Artists ». La marque « compilation » n'est
  // pas ajoutée : avec elle, Beets rangerait TOUTES les compilations ailleurs (format « comp »), ce qui n'est pas demandé.
  if (compilationAlbum || isVarious(t.albumartist)) t.albumartist = VARIOUS;
  t.comp = Boolean(old.comp);
  if (!t.albumartist) t.albumartist = t.artist;

  const ext = path.extname(file);
  const proposed = { title: t.title, artist: t.artist, album: t.album, albumartist: t.albumartist, year: Number(t.year) || 0, track: Number(t.track) || 0, disc: Number(t.disc) || 0, comp: t.comp };
  const changed = ['title', 'artist', 'album', 'albumartist', 'year', 'track', 'disc', 'comp'].filter((k) => String(proposed[k] ?? '') !== String(old[k] ?? ''));
  const preview = previewPath(proposed, ext);
  const moves = path.resolve(ROOT, preview) !== path.resolve(file);
  // Même morceau (artiste, titre, album) déjà dans la bibliothèque, ailleurs : doublon, laissé tel quel (à supprimer à la main)
  // (chemins comparés sans tenir compte des majuscules : sur un partage réseau, « VA/x » et « va/x » sont le même fichier ;
  // une ligne de Beets dont le fichier n'existe plus ne compte pas)
  const same = (a, b) => path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();
  const already = changed.length && opts.library ? (opts.library.get(trackKey(proposed.artist, proposed.title, proposed.album)) || [])
    .filter((p) => !same(p, file) && !opts.scannedLower?.has(path.resolve(p).toLowerCase()) && fs.existsSync(p)) : [];
  if (already.length) {
    const fmt = (p) => path.extname(p).slice(1).toUpperCase();
    const formats = fmt(already[0]) !== fmt(file) ? ` (cet exemplaire : ${fmt(file)}, l'autre : ${fmt(already[0])} : garde le meilleur)` : '';
    entry.notes.push(`déjà dans la bibliothèque : ${rel(already[0])}${already.length > 1 ? ` (et ${already.length - 1} autre(s))` : ''} → ce fichier est un doublon, laissé tel quel${formats}`);
    return { ...entry, status: 'doublon', proposed, changed, preview, moves };
  }
  // Tags déjà justes : rien à faire (le chemin ci-dessus n'est qu'un aperçu, Beets l'a déjà rangé d'après ces tags)
  return { ...entry, status: !changed.length ? 'déjà bien' : confidence, proposed, changed, preview, moves };
}

async function scan() {
  const opts = { noShazam: hasFlag('--no-shazam'), shazamAll: hasFlag('--shazam-tout') };
  if (!opts.noShazam) {
    // Reconnaissance du son : demande la version de src/setRecognition.js livrée avec ce script (fonction recognizeFile)
    let ok = false;
    try { ok = typeof require('../src/setRecognition').recognizeFile === 'function'; } catch (e) { ok = false; }
    if (!ok) {
      console.log('❌ src/setRecognition.js n\'est pas à jour : il manque la reconnaissance d\'un fichier de la bibliothèque.');
      console.log('   Copie src/setRecognition.js du pack (puis redémarre l\'application quand aucun téléchargement ne tourne),');
      console.log('   ou lance le scan sans reconnaissance du son : ... library-cleanup.js scan --no-shazam');
      return;
    }
  }
  await fs.ensureDir(DATA_DIR);
  console.log(acoustidKey() ? 'AcoustID : activé (second avis sur le son).' : `AcoustID : pas de clé (${ACOUSTID_KEY_FILE} ou ACOUSTID_API_KEY), non utilisé.`);
  const dirs = await suspectDirs();
  console.log(`Bibliothèque : ${ROOT} (profil « ${profile?.name || '?'} », Beets : ${BEETS_CONFIG})`);
  console.log(`${dirs.length} dossier(s) à reprendre${argValue('--only') ? ` (filtre « ${argValue('--only')} »)` : ''}.`);

  const files = new Set();
  const folders = [];
  for (const d of dirs) {
    const all = await walk(path.join(ROOT, d.name));
    const audio = all.filter((f) => AUDIO.test(f));
    audio.forEach((f) => files.add(f));
    folders.push({ ...d, audio: audio.length, other: all.length - audio.length });
  }
  if (hasFlag('--partout')) {
    console.log('Recherche dans toute la bibliothèque (tags de chaque fichier)…');
    for (const f of (await walk(ROOT)).filter((x) => AUDIO.test(x) && !files.has(x))) {
      try {
        const t = readTags(f);
        const dirty = ['title', 'artist', 'album', 'albumartist'].some((k) => withoutWatermark(t[k]) !== t[k]);
        if (dirty || (!t.artist && !t.title)) files.add(f);
      } catch (e) { /* illisible : ignoré */ }
    }
  }

  const list = [...files].sort();
  folders.forEach((f) => { if (!f.audio && !f.other) f.empty = true; });
  // Ce que la bibliothèque (base de Beets) contient déjà, hors des fichiers repris : pour repérer les doublons
  opts.scanned = new Set(list);
  opts.scannedLower = new Set(list.map((f) => path.resolve(f).toLowerCase()));
  opts.library = await libraryIndex();
  const entries = [];
  let n = 0;
  for (const f of list) {
    n++;
    process.stdout.write(`\r${n}/${list.length} ${rel(f).slice(0, 90).padEnd(90)}`);
    try { entries.push(await analyse(f, opts)); } catch (e) { entries.push({ file: f, status: 'illisible', notes: [e.message] }); }
  }
  process.stdout.write('\n');

  // Même morceau en plusieurs exemplaires (ex. « Titre.mp3 » et « Titre.1.mp3 ») : signalé, rien n'est supprimé
  const byTrack = new Map();
  for (const e of entries) if (e.proposed) { const k = `${e.proposed.artist}|${e.proposed.title}`.toLowerCase(); byTrack.set(k, [...(byTrack.get(k) || []), e]); }
  for (const same of byTrack.values()) if (same.length > 1) same.forEach((e) => e.notes.push(`${same.length} exemplaires de ce morceau (doublon probable : Beets ajoutera « .1 » ; à supprimer à la main si besoin)`));

  const id = stamp();
  const plan = { version: 1, createdAt: new Date().toISOString(), root: ROOT, beetsConfig: BEETS_CONFIG, folders, entries };
  const planFile = path.join(DATA_DIR, `plan-${id}.json`);
  await fs.writeJson(planFile, plan, { spaces: 1 });
  const report = path.join(DATA_DIR, `plan-${id}.txt`);
  await fs.writeFile(report, reportText(plan));
  const count = (s) => entries.filter((e) => e.status === s).length;
  console.log(`\nSûrs : ${count('sûr')} · probables : ${count('probable')} · à vérifier : ${count('à vérifier')} · non identifiés : ${count('non identifié')} · doublons : ${count('doublon')} · déjà bien : ${count('déjà bien')} · illisibles : ${count('illisible')}`);
  if (acoustidBlocked) console.log(`⚠️ AcoustID arrêté en cours de scan : ${acoustidBlocked}.`);
  if (shazamBlocked) console.log(`⚠️ Reconnaissance du son arrêtée : ${shazamBlocked}. Relance le scan plus tard : les morceaux déjà reconnus sont gardés en mémoire.`);
  console.log(`Rapport à relire : ${report}`);
  console.log(`Puis : node scripts/library-cleanup.js apply          (résumé, ne modifie rien)`);
  console.log(`       node scripts/library-cleanup.js apply --yes    (applique)`);
}

function reportText(plan) {
  const L = [];
  const fmt = (t) => (t ? `${t.artist || '?'} - ${t.title || '?'} · album « ${t.album || ''} »${t.year ? ` (${t.year})` : ''}${t.track ? ` · piste ${t.track}` : ''}${t.comp ? ' · compilation' : ''}` : '');
  L.push(`REPASSE DE LA BIBLIOTHÈQUE — ${new Date(plan.createdAt).toLocaleString('fr-FR')}`);
  L.push(`Bibliothèque : ${plan.root}`);
  L.push('Rien n\'a été modifié. Les chemins « → » sont un aperçu : à l\'application, c\'est Beets qui range, avec ta configuration.');
  L.push('Appliqué avec « apply --yes » : « sûr » et « probable ». « à vérifier » : seulement avec --avec-douteux. « doublon » et « non identifié » : jamais (un doublon est à supprimer à la main).');
  L.push('');
  L.push('DOSSIERS REPÉRÉS');
  for (const f of plan.folders) L.push(`  ${String(f.audio).padStart(5)} morceau(x)${f.other ? ` + ${f.other} autre(s) fichier(s)` : ''}  ${f.name}  (${f.kind === 'site' ? 'nom de site' : f.kind}${f.empty ? ', dossier vide : retiré à l\'application' : ''})`);
  const order = ['sûr', 'probable', 'à vérifier', 'doublon', 'non identifié', 'illisible', 'déjà bien'];
  for (const st of order) {
    const list = plan.entries.filter((e) => e.status === st);
    if (!list.length) continue;
    L.push('');
    L.push(`${st.toUpperCase()} (${list.length})`);
    for (const e of list) {
      L.push(`  ${rel(e.file)}`);
      if (e.proposed && st !== 'déjà bien') {
        L.push(`     avant : ${fmt(e.old)}`);
        L.push(`     après : ${fmt(e.proposed)}   [${(e.sources || []).join(' + ')}]`);
        L.push(`     → ${e.preview}`);
      }
      for (const n of e.notes || []) L.push(`     · ${n}`);
    }
  }
  return L.join('\n') + '\n';
}

// =============================================================================
// APPLICATION (Beets range avec la configuration du profil)
// =============================================================================

/**
 * Configuration Beets « sur place » : même bibliothèque, mais import sans déplacer ni copier (avec « move: yes », Beets
 * déplace le fichier même avec -C). Sert à réinscrire un fichier à l'endroit où il est (retour en arrière).
 */
async function inPlaceConfig() {
  const file = path.join(DATA_DIR, 'beets-sur-place.yaml');
  const src = await fs.readFile(BEETS_CONFIG, 'utf8');
  const out = src.replace(/^(\s+)move:.*$/m, '$1move: no').replace(/^(\s+)copy:.*$/m, '$1copy: no').replace(/^(\s+)write:.*$/m, '$1write: no')
    .replace(/^(\s+)duplicate_action:.*$/m, '$1duplicate_action: keep'); // un 2e exemplaire du même morceau est réinscrit aussi
  await fs.outputFile(file, out);
  return file;
}
/**
 * Configuration Beets de la repasse : la tienne, avec « duplicate_action: merge » : un morceau d'un album déjà dans la
 * bibliothèque (piste d'une compilation, par exemple) rejoint cet album au lieu d'être ignoré comme doublon.
 */
async function mergeConfig() {
  const file = path.join(DATA_DIR, 'beets-repasse.yaml');
  const src = await fs.readFile(BEETS_CONFIG, 'utf8');
  const out = /^\s+duplicate_action:.*$/m.test(src)
    ? src.replace(/^(\s+)duplicate_action:.*$/m, '$1duplicate_action: merge')
    : src.replace(/^import:\s*$/m, 'import:\n  duplicate_action: merge');
  await fs.outputFile(file, out);
  return file;
}
const registerInPlace = async (file) => beet(['import', '-q', '-A', '-C', '-W', '-s', file], await inPlaceConfig());

async function beet(args, cfg = BEETS_CONFIG) {
  for (let attempt = 0; ; attempt++) {
    try {
      const { stdout } = await execFileAsync('beet', ['-c', cfg, ...args], { timeout: 10 * 60 * 1000, maxBuffer: 20 * 1024 * 1024 });
      return stdout;
    } catch (e) {
      if (/database is locked/i.test(`${e.stderr || ''}${e.message}`) && attempt < 6) { await sleep(5000); continue; } // import en cours dans l'application
      throw new Error(String(e.stderr || e.message).trim().split('\n').pop());
    }
  }
}

/** Chemins connus de Beets pour un artiste + titre (pour retrouver où il a rangé le fichier). */
async function beetsPathsOf(t) {
  const esc = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  try {
    const out = await beet(['ls', '-f', '$path', `title::^${esc(t.title)}$`, `artist::^${esc(t.artist)}$`]);
    const exact = out.split('\n').map((l) => l.trim()).filter(Boolean);
    if (exact.length) return exact;
    // Rien en exact (accents écrits autrement, caractères spéciaux) : recherche simple sur le titre, puis tri par artiste
    const loose = await beet(['ls', '-f', '$artist\t$path', `title:${t.title}`]);
    return loose.split('\n').map((l) => l.split('\t')).filter(([a, p]) => p && score(a, t.artist) >= 85).map(([, p]) => p.trim());
  } catch (e) { return []; }
}

/** Clé de comparaison : artiste | titre | album, sans casse, accents ni ponctuation. */
const trackKey = (a, ti, al) => [a, ti, al].map((v) => String(v || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '')).join('|');

/** Index de la base de Beets : clé → chemins (vide si Beets ne répond pas : pas de détection de doublons). */
async function libraryIndex() {
  const index = new Map();
  try {
    const out = await beet(['ls', '-f', '$artist\t$title\t$album\t$path']);
    for (const line of out.split('\n')) {
      const [a, ti, al, p] = line.split('\t');
      if (!p) continue;
      const k = trackKey(a, ti, al);
      index.set(k, [...(index.get(k) || []), p.trim()]);
    }
  } catch (e) { console.log(`(base de Beets illisible, pas de détection des doublons : ${e.message})`); }
  return index;
}

async function latest(prefix) {
  const files = (await fs.readdir(DATA_DIR).catch(() => [])).filter((f) => f.startsWith(prefix) && f.endsWith('.json')).sort();
  return files.length ? path.join(DATA_DIR, files[files.length - 1]) : null;
}

async function removeEmptyParents(dir) {
  let d = dir;
  while (inside(ROOT, d)) {
    const left = await fs.readdir(d).catch(() => null);
    if (!left || left.length) return;
    await fs.rmdir(d).catch(() => {});
    d = path.dirname(d);
  }
}

async function apply() {
  const planFile = process.argv[3] && !process.argv[3].startsWith('--') ? path.resolve(process.argv[3]) : await latest('plan-');
  if (!planFile) { console.log('Aucun plan : lance d\'abord « scan ».'); return; }
  const plan = await fs.readJson(planFile);
  if (path.resolve(plan.root) !== ROOT) { console.log(`Ce plan concerne ${plan.root}, pas ${ROOT}.`); return; }
  const wanted = new Set(['sûr', 'probable', ...(hasFlag('--avec-douteux') ? ['à vérifier'] : [])]);
  const todo = plan.entries.filter((e) => wanted.has(e.status) && e.proposed);
  console.log(`Plan : ${planFile}`);
  console.log(`${todo.length} morceau(x) à reprendre (${[...wanted].join(', ')}).`);
  if (!hasFlag('--yes')) {
    for (const e of todo.slice(0, 40)) console.log(`  ${rel(e.file)}\n     → ${e.preview}`);
    if (todo.length > 40) console.log(`  … et ${todo.length - 40} autre(s) : voir le rapport .txt`);
    console.log('\nSimulation seulement. Pour appliquer : node scripts/library-cleanup.js apply --yes');
    return;
  }

  // Beets doit DÉPLACER les fichiers (import: move: yes), sinon chaque morceau serait copié et existerait en double
  const cfgText = await fs.readFile(BEETS_CONFIG, 'utf8').catch(() => '');
  if (!/^\s+move:\s*(yes|true)\s*$/mi.test(cfgText)) {
    console.log(`❌ ${BEETS_CONFIG} : « import: move: yes » introuvable. Sans lui, Beets copierait les fichiers au lieu de les ranger : rien n'a été fait.`);
    return;
  }

  const id = stamp();
  const journalFile = path.join(DATA_DIR, `journal-${id}.json`);
  const journal = { version: 1, createdAt: new Date().toISOString(), root: ROOT, beetsConfig: BEETS_CONFIG, plan: planFile, moves: [] };
  const save = () => fs.writeJson(journalFile, journal, { spaces: 1 });
  const staging = path.join(ROOT, `.repasse-${id}`);
  const parents = new Set();
  let done = 0; let skipped = 0;

  // Un import Beets par album de destination (les morceaux d'un même album arrivent ensemble)
  const groups = new Map();
  for (const e of todo) {
    const k = `${e.proposed.comp ? '1' : '0'}|${e.proposed.albumartist}|${e.proposed.album}`.toLowerCase();
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(e);
  }
  let g = 0;
  for (const list of groups.values()) {
    g++;
    const dir = path.join(staging, String(g));
    const batch = [];
    for (const e of list) {
      const st = await fs.stat(e.file).catch(() => null);
      if (!st || st.size !== e.size || Math.round(st.mtimeMs) !== e.mtimeMs) { console.log(`⏭️  ${rel(e.file)} : absent ou modifié depuis le scan, laissé tel quel.`); skipped++; continue; }
      const before = new Set(await beetsPathsOf(e.proposed));
      const move = { from: e.file, oldTags: e.old, newTags: e.proposed, to: null, inBeetsBefore: false };
      let tagged = false;
      try {
        // Tags d'abord : s'ils ne peuvent pas être écrits, rien d'autre n'est touché (ni le fichier, ni la base de Beets)
        await writeTags(e.file, e.proposed);
        tagged = true;
        const known = (await beet(['ls', '-f', '$path', `path:${e.file}`])).trim();
        if (known) { await beet(['remove', '-f', `path:${e.file}`]); move.inBeetsBefore = true; } // base de Beets seulement (le fichier reste)
        const staged = path.join(dir, path.basename(e.file));
        await fs.move(e.file, staged, { overwrite: false });
        parents.add(path.dirname(e.file));
        move.staged = staged;
        move.stagedSize = (await fs.stat(staged)).size; // pour retrouver CE fichier parmi des exemplaires identiques
        journal.moves.push(move);
        batch.push({ e, move, before });
        await save();
      } catch (err) {
        console.log(`⚠️  ${rel(e.file)} : ${err.message}`);
        // Étape suivante impossible après l'écriture des tags : tags d'origine remis (le fichier n'a pas bougé)
        if (tagged && !move.staged && await fs.pathExists(e.file)) await writeTags(e.file, e.old).catch(() => {});
        skipped++;
      }
    }
    if (!batch.length) continue;
    try { await beet(['import', '-q', '-A', dir], await mergeConfig()); } catch (err) { console.log(`⚠️  Beets : ${err.message}`); }
    const claimed = new Set(); // chemins déjà attribués (deux exemplaires du même morceau : chacun le sien)
    for (const { e, move, before } of batch) {
      if (await fs.pathExists(move.staged)) {
        // Beets ne l'a pas rangé (doublon d'un album déjà dans la bibliothèque, ou import sans déplacement) : retour à sa place
        await fs.move(move.staged, move.from, { overwrite: false }).catch(() => {});
        await writeTags(move.from, e.old).catch(() => {});
        if (move.inBeetsBefore) await registerInPlace(move.from).catch(() => {});
        move.to = move.from; move.note = 'non rangé par Beets (doublon ?) : remis à sa place, tags d\'origine';
        console.log(`↩️  ${rel(move.from)} : ${move.note}.`);
        skipped++;
      } else {
        const now = (await beetsPathsOf(e.proposed)).filter((p) => (!before.has(p) || path.resolve(p).toLowerCase() === path.resolve(move.from).toLowerCase()) && !claimed.has(p) && fs.existsSync(p)); // (revenu à sa place : compte aussi)
        move.to = now.find((p) => fs.statSync(p).size === move.stagedSize) || now[0] || null;
        if (move.to) claimed.add(move.to);
        console.log(`✅ ${rel(move.from)}\n   → ${move.to ? rel(move.to) : '(rangé par Beets)'}`);
        done++;
      }
      await save();
    }
    await removeEmptyParents(dir);
  }
  for (const p of parents) await removeEmptyParents(p);
  for (const f of plan.folders || []) if (f.empty) await removeEmptyParents(path.join(ROOT, f.name)); // dossiers déjà vides au scan
  await removeEmptyParents(staging);
  try { await require('../src/postProcess').triggerPlexScan(profile); } catch (e) { /* Plex facultatif */ }
  console.log(`\n${done} morceau(x) rangé(s), ${skipped} laissé(s) tel(s) quel(s). Journal (pour annuler) : ${journalFile}`);
  console.log('Annuler : node scripts/library-cleanup.js undo --yes');
}

// =============================================================================
// ANNULATION
// =============================================================================

/** Premier élément du chemin (dans la bibliothèque) qui existe mais n'est pas un dossier, sinon null. */
async function blockingFile(dir) {
  let d = path.resolve(dir);
  const chain = [];
  while (inside(ROOT, d)) { chain.unshift(d); d = path.dirname(d); }
  for (const p of chain) {
    const st = await fs.lstat(p).catch(() => null);
    if (!st) return null;              // n'existe pas encore : il sera créé
    if (!st.isDirectory()) return p;   // fichier ou lien à la place du dossier
  }
  return null;
}

async function undo() {
  const file = process.argv[3] && !process.argv[3].startsWith('--') ? path.resolve(process.argv[3]) : await latest('journal-');
  if (!file) { console.log('Aucun journal.'); return; }
  const journal = await fs.readJson(file);
  // À reprendre : déplacés, restés en place (tags seulement), et rangés sans chemin noté (retrouvés d'après leurs nouveaux tags)
  const moves = journal.moves.filter((m) => m.staged || m.to);
  console.log(`Journal : ${file} · ${moves.length} morceau(x) à remettre comme avant.`);
  if (!hasFlag('--yes')) { console.log('Simulation seulement. Pour annuler vraiment : node scripts/library-cleanup.js undo --yes'); return; }
  let ok = 0;
  for (const m of moves.reverse()) {
    try {
      if (!m.to) {
        const found = (await beetsPathsOf(m.newTags)).filter((p) => fs.existsSync(p));
        m.to = found.find((p) => fs.statSync(p).size === m.stagedSize) || found[0] || null;
        if (!m.to) { console.log(`⏭️  ${rel(m.from)} : emplacement actuel introuvable.`); continue; }
      }
      if (path.resolve(m.to).toLowerCase() === path.resolve(m.from).toLowerCase()) {
        // Resté à sa place : seuls les tags avaient changé
        if (!(await fs.pathExists(m.from))) { console.log(`⏭️  ${rel(m.from)} : introuvable.`); continue; }
        await writeTags(m.from, m.oldTags);
        console.log(`↩️  ${rel(m.from)} (tags)`);
        ok++;
        continue;
      }
      if (!(await fs.pathExists(m.to))) { console.log(`⏭️  ${rel(m.to)} : introuvable.`); continue; }
      if (await fs.pathExists(m.from)) { console.log(`⏭️  ${rel(m.from)} : un fichier occupe déjà cette place.`); continue; }
      // Dossier d'origine d'abord : si un FICHIER porte son nom, on le dit clairement et on ne touche à rien
      const blocker = await blockingFile(path.dirname(m.from));
      if (blocker) { console.log(`⏭️  ${rel(m.from)} : « ${rel(blocker)} » est un fichier (ou un lien), pas un dossier : impossible d'y remettre le morceau. Rien n'a été touché.`); continue; }
      await fs.ensureDir(path.dirname(m.from));
      await fs.move(m.to, m.from, { overwrite: false });
      // Puis la base de Beets (l'ancienne ligne pointe vers l'endroit que le fichier vient de quitter), puis les tags
      await beet(['remove', '-f', `path:${m.to}`]).catch(() => {});
      try { await writeTags(m.from, m.oldTags); } catch (err) { console.log(`   ⚠️ tags d'origine non remis : ${err.message}`); }
      if (m.inBeetsBefore) await registerInPlace(m.from).catch(() => {});
      await removeEmptyParents(path.dirname(m.to));
      console.log(`↩️  ${rel(m.from)}`);
      ok++;
    } catch (e) { console.log(`⚠️  ${rel(m.from)} : ${e.message}`); }
  }
  try { await require('../src/postProcess').triggerPlexScan(profile); } catch (e) { /* Plex facultatif */ }
  console.log(`${ok} morceau(x) remis comme avant.`);
}

// =============================================================================

const cmd = process.argv[2];
const run = cmd === 'scan' ? scan : cmd === 'apply' ? apply : cmd === 'undo' ? undo : null;
if (!run) {
  console.log(fs.readFileSync(__filename, 'utf8').split('\n').slice(2, 45).filter((l) => !/^\s\*\/$/.test(l)).join('\n').replace(/^ \*\/?\s?/gm, ''));
  process.exit(0);
}
run().then(() => process.exit(0)).catch((e) => { console.error(`❌ ${e.message}`); process.exit(1); });
