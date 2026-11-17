'use strict';
/**
 * Albums éclatés : disposition d'une réunion selon le dossier gardé.
 *
 * Partagé par la page Outils (aperçu « Si tu réunis ») et scripts/split-albums.js (réunion) : l'aperçu montre
 * exactement ce que fera la réunion.
 *
 *   arrange(g, dir) -> { main, others, duplicates, target }
 *     g   : un groupe du plan (main, others, target…)
 *     dir : dossier gardé choisi (vide : celui de l'analyse). Seuls les dossiers qui contiennent un vrai album Beets
 *           peuvent être gardés : des morceaux téléchargés seuls ne forment pas un album.
 *   choices(g) -> dossiers qui peuvent être gardés (ordre : celui de l'analyse d'abord)
 *   withEdits(target, edits) -> informations appliquées, après les modifications faites dans la page
 */

const norm = (t) => String(t || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '')
  .replace(/&/g, ' and ').replace(/['’`]/g, '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
/** Titre comparé pour repérer un morceau en double : sans « feat. … » ; les versions (Remix, Live…) restent distinctes. */
const titleKey = (t) => norm(String(t || '').replace(/[([]\s*(feat|ft|featuring)\b[^)\]]*[)\]]/gi, ' ').replace(/\s+(feat|ft|featuring)\.?\s.*$/i, ''));

const partsOf = (g) => [g.main, ...g.others];

/** Dossiers qui peuvent être gardés : ceux qui contiennent un album Beets (le dossier de l'analyse toujours en premier). */
function choices(g) {
  const dirs = [g.main.dir];
  for (const p of g.others) if (p.albumId && !dirs.includes(p.dir)) dirs.push(p.dir);
  return dirs;
}

/** Partie gardée dans un dossier : l'album Beets qui a le plus de morceaux. */
function mainIn(g, dir) {
  if (!dir || dir === g.main.dir) return g.main;
  const cands = partsOf(g).filter((p) => p.dir === dir && p.albumId).sort((a, b) => b.count - a.count);
  return cands[0] || null;
}

function arrange(g, dir) {
  const main = mainIn(g, dir);
  if (!main) return null;
  if (main === g.main) return { main, others: g.others, duplicates: g.duplicates || [], target: g.target };
  const others = partsOf(g).filter((p) => p !== main);
  // Morceaux en double : le premier exemplaire (partie gardée d'abord) reste, les suivants ne bougent pas
  const seen = new Map();
  const duplicates = [];
  // (une entrée sans fichier n'est pas un exemplaire)
  [main, ...others].forEach((p, pi) => p.items.filter((it) => !it.missing).forEach((it) => {
    const k = titleKey(it.title);
    if (seen.has(k) && seen.get(k) !== pi) duplicates.push(it.id);
    else if (!seen.has(k)) seen.set(k, pi);
  }));
  return { main, others, duplicates,
    target: { dir: main.dir, album: main.album, albumartist: main.albumartist, year: main.year, mb_albumid: main.mb_albumid, comp: main.comp } };
}

/** Informations appliquées : celles de la partie gardée, remplacées par ce que la personne a modifié. */
function withEdits(target, edits = {}) {
  const t = { ...target };
  const album = String(edits.album ?? '').trim();
  const albumartist = String(edits.albumartist ?? '').trim();
  const year = String(edits.year ?? '').trim();
  if (album) t.album = album;
  if (albumartist) t.albumartist = albumartist;
  if (edits.year !== undefined && edits.year !== null) {
    if (year === '') t.year = 0;
    else if (/^\d{4}$/.test(year)) t.year = Number(year);
  }
  return t;
}

/** La partie gardée doit-elle elle-même changer d'informations ? */
const mainChanges = (main, t) => main.album !== t.album || (main.albumartist || '') !== (t.albumartist || '') || Number(main.year || 0) !== Number(t.year || 0);

module.exports = { arrange, choices, withEdits, mainChanges, titleKey };
