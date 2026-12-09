'use strict';
const i18n = require('./i18n');
/**
 * « Nouveautés de tes artistes » : les sorties récentes au catalogue (Deezer) de TOUS les artistes de la bibliothèque.
 *
 * Une bibliothèque peut avoir des milliers d'artistes : on les vérifie en arrière-plan, un par un (environ 3 par seconde,
 * sous la limite de Deezer), et on garde le résultat dans data/new-releases.json. Un artiste est revérifié au bout de
 * 24 h ; une sortie est gardée 2 ans. Pendant la vérification, la liste se complète au fur et à mesure.
 * Chaque sortie est comparée aux albums de l'artiste dans la bibliothèque (même titre principal) : libId si on l'a.
 * Avec un compte Beatport configuré, les sorties Beatport de l'artiste s'ajoutent (musique électronique) ; une sortie
 * présente sur les deux (même artiste, même titre principal, à 4 mois près) n'apparaît qu'une fois : celle de Deezer,
 * avec le lien et le label Beatport en plus.
 */
const fs = require('fs');
const path = require('path');

const FILE = process.env.NEW_RELEASES_FILE || path.join(path.dirname(process.env.SETTINGS_FILE || path.join(__dirname, '..', 'data', 'settings.json')), 'new-releases.json');
const DAY = 24 * 3600 * 1000;
const KEEP_DAYS = 731;       // sorties gardées : 2 ans
const RECHECK = DAY;         // un artiste est revérifié au bout de 24 h
const PAUSE = 300;           // ms entre deux artistes (2 requêtes au plus chacun) quand quelqu'un attend la page
const PAUSE_SLOW = 2500;     // vérification de nuit : sans presse (≈ 1 000 artistes en 45 min, une requête par seconde au plus)

let state = null;
const load = () => { if (!state) { try { state = JSON.parse(fs.readFileSync(FILE, 'utf8')); } catch (e) { state = {}; } } return state; };
let saveTimer = null;
function save(now) {
  clearTimeout(saveTimer);
  const write = () => { try { fs.mkdirSync(path.dirname(FILE), { recursive: true }); fs.writeFileSync(`${FILE}.tmp`, JSON.stringify(state)); fs.renameSync(`${FILE}.tmp`, FILE); } catch (e) { /* réessayé au prochain enregistrement */ } };
  if (now) write(); else saveTimer = setTimeout(write, 5000);
}
const albumKey = (x) => String(x || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[’'`]/g, '')
  .split(/\s*(?:[([:]|\s[-–—]\s)/)[0].replace(/[^a-z0-9]+/g, '');
const skipName = (n) => !n || /^(various|divers|va|artistes? divers|multi-?interpr[eè]tes)\b/i.test(n);

const scans = new Map(); // profil -> { total, done, running }

/**
 * Lance (ou laisse tourner) la vérification des artistes d'un profil. `lib` : { listArtists(), artistAlbums(id) },
 * `catalog` : module catalog (getArtistReleases).
 */
function ensureScan(key, lib, catalog, log, { slow = false } = {}) {
  const cur = scans.get(key);
  if (cur && cur.running) { if (!slow) cur.pause = PAUSE; return cur; } // quelqu'un ouvre la page : la vérification de nuit accélère
  const st = load(); const mine = st[key] || (st[key] = { artists: {} });
  const bpDone = (e) => e.bp && Array.isArray(e.bpStyles); // Beatport a répondu et les styles habituels sont calculés
  const bpMissing = catalog.beatport && Object.values(mine.artists).some((e) => e.checkedAt && !bpDone(e));
  const since = Date.now() - (mine.finishedAt || 0);
  // Passage récent : rien à faire. Des artistes encore sans réponse Beatport : nouvel essai au bout de 30 min (pas à chaque ouverture)
  if (cur && !cur.running && since < (bpMissing ? 30 * 60 * 1000 : RECHECK / 4)) return cur;
  const scan = { total: Object.keys(mine.artists).length, done: 0, running: true, pause: slow ? PAUSE_SLOW : PAUSE };
  scans.set(key, scan);
  (async () => {
    try {
      const artists = (await lib.listArtists()).filter((a) => a && a.id && !skipName(a.name));
      scan.total = artists.length;
      const known = new Set(artists.map((a) => String(a.id)));
      for (const id of Object.keys(mine.artists)) if (!known.has(id)) delete mine.artists[id]; // artiste parti de la bibliothèque
      // D'abord ceux jamais vérifiés, puis les plus anciennement vérifiés
      const due = (a) => { const e = mine.artists[a.id] || {}; return catalog.beatport && e.checkedAt && !bpDone(e) ? 0 : (e.checkedAt || 0); };
      artists.sort((a, b) => due(a) - due(b));
      for (const a of artists) {
        const entry = mine.artists[a.id] || (mine.artists[a.id] = { name: a.name });
        // Vérifié il y a moins de 24 h : on passe, sauf si Beatport est configuré et n'a pas encore répondu pour cet artiste
        // (vérification faite avant l'arrivée de Beatport, ou Beatport en panne à ce moment-là)
        if (entry.checkedAt && Date.now() - entry.checkedAt < RECHECK && (!catalog.beatport || bpDone(entry))) { scan.done++; continue; }
        try {
          const limit = Date.now() - KEEP_DAYS * DAY;
          const isRecent = (al) => { const d = Date.parse(al.release_date || ''); return d && d >= limit && d <= Date.now() + DAY; };
          const r = await catalog.getArtistReleases(a.name, entry.dz || null);
          entry.dz = r ? r.id : null;
          let bp = null;
          if (catalog.beatport) {
            bp = await catalog.beatport.artistReleases(a.name).catch(() => null);
            entry.bp = Boolean(bp); // Beatport a répondu (même sans sortie pour cet artiste)
            if (bp) {
              // Styles habituels de l'artiste : tous les genres / sous-genres de ses sorties Beatport (pas seulement les
              // récentes), du plus fréquent au moins fréquent. Servent aux sorties sans style précis (seulement sur Deezer).
              const count = new Map();
              for (const al of bp.albums) if (al.genre) { const k = `${al.genre}|${al.subGenre || ''}`; count.set(k, (count.get(k) || 0) + 1); }
              entry.bpStyles = [...count].sort((x, y) => y[1] - x[1]).slice(0, 8).map(([k, n]) => { const [genre, subGenre] = k.split('|'); return { genre, ...(subGenre ? { subGenre } : {}), n }; });
            }
          }
          const dz = r ? r.albums.filter(isRecent) : [];
          const bps = bp ? bp.albums.filter(isRecent) : [];
          let owned = [];
          if (dz.length || bps.length) owned = await lib.artistAlbums(a.id).catch(() => []);
          const item = (al, source) => {
            const own = owned.find((x) => albumKey(x.title) && albumKey(x.title) === albumKey(al.title));
            return { catalogId: al.id, title: al.title, artist: a.name, date: al.release_date, cover: al.cover || '', type: al.type || 'album', genreId: al.genreId || null, sources: [source],
              ...(al.label ? { label: al.label } : {}), ...(al.genre ? { genre: al.genre } : {}), ...(al.subGenre ? { subGenre: al.subGenre } : {}), ...(al.bpUrl ? { bpUrl: al.bpUrl } : {}), ...(al.bpmMin ? { bpmMin: al.bpmMin, bpmMax: al.bpmMax } : {}), ...(own ? { libId: String(own.id), art: own.art || String(own.id) } : {}) };
          };
          const list = dz.map((al) => item(al, 'deezer'));
          for (const al of bps) { // dédoublonnage Deezer / Beatport : même titre principal, à 4 mois près
            const twin = list.find((x) => x.sources.includes('deezer') && albumKey(x.title) && albumKey(x.title) === albumKey(al.title) && Math.abs(Date.parse(x.date) - Date.parse(al.release_date)) <= 122 * DAY);
            if (twin) { twin.sources.push('beatport'); twin.bpUrl = al.bpUrl || twin.bpUrl; twin.label = twin.label || al.label; twin.genre = twin.genre || al.genre; twin.subGenre = twin.subGenre || al.subGenre; if (al.bpmMin) { twin.bpmMin = al.bpmMin; twin.bpmMax = al.bpmMax; } } else list.push(item(al, 'beatport'));
          }
          entry.releases = list;
          entry.name = a.name; entry.checkedAt = Date.now();
        } catch (err) {
          if (err && err.response && err.response.status === 429) await new Promise((res) => setTimeout(res, 10000)); // trop vite : on souffle
        }
        scan.done++;
        if (scan.done % 25 === 0) save();
        await new Promise((res) => setTimeout(res, scan.pause));
      }
      mine.finishedAt = Date.now();
    } catch (err) {
      if (log) log(`${i18n.t('log.artists_new_releases_x', err.message)}`);
    } finally {
      scan.running = false; save(true);
    }
  })();
  return scan;
}

/** Sorties connues d'un profil (les plus récentes d'abord) et l'état de la vérification. */
function list(key) {
  const mine = load()[key] || { artists: {} };
  const limit = Date.now() - KEEP_DAYS * DAY;
  const seen = new Set(); const albums = [];
  for (const a of Object.values(mine.artists)) {
    for (const r of a.releases || []) {
      if (seen.has(r.catalogId) || !(Date.parse(r.date) >= limit)) continue;
      seen.add(r.catalogId);
      albums.push(!r.genre && a.bpStyles && a.bpStyles.length ? { ...r, usualStyles: a.bpStyles } : r); // sans style précis : ceux de l'artiste
    }
  }
  albums.sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));
  const scan = scans.get(key) || { total: Object.keys(mine.artists).length, done: Object.keys(mine.artists).length, running: false };
  const vals = Object.values(mine.artists);
  return { albums, artists: scan.total, checked: vals.filter((a) => a.checkedAt).length, bpChecked: vals.filter((a) => a.bp).length, scanning: scan.running, done: scan.done };
}

module.exports = { ensureScan, list };
