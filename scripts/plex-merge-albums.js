#!/usr/bin/env node
const i18n = require('../src/i18n');
/**
 * Repère (et fusionne) les albums en double dans la bibliothèque musique de Plex.
 *
 * Deux albums sont considérés comme doublons quand ils ont le même titre (comparé sans accents, casse,
 * ponctuation) et le même artiste. Le script :
 *   - SANS option : liste simplement les doublons trouvés (rien n'est modifié) ;
 *   - avec --apply : fusionne, dans Plex, chaque groupe de doublons ayant EXACTEMENT le même artiste Plex
 *     (même action que « Fusionner » dans l'interface) ; l'album gardé est celui qui a le plus de pistes.
 * Les groupes dont les doublons dépendent d'artistes Plex différents (ex. « Eminem » et « Eminem feat. … »)
 * sont listés à part : une fusion automatique serait risquée, il faut d'abord fusionner les artistes.
 *
 * Variables lues (déjà présentes dans le conteneur) : PLEX_URL, PLEX_TOKEN, PLEX_SECTION_ID.
 *
 * Usage (dans le conteneur) :
 *   node /app/scripts/plex-merge-albums.js                     # liste des doublons
 *   node /app/scripts/plex-merge-albums.js --artist Eminem     # idem, pour un artiste
 *   node /app/scripts/plex-merge-albums.js --apply             # fusionne
 *
 * Une fusion peut être annulée dans Plex (album > « Séparer » / Split Apart).
 */
const axios = require('axios');
const path = require('path');

const PLEX_URL = (process.env.PLEX_URL || '').replace(/\/+$/, '');
const PLEX_TOKEN = process.env.PLEX_TOKEN || '';
const SECTION = process.env.PLEX_SECTION_ID || '4';
const APPLY = process.argv.includes('--apply');
const artistArg = process.argv.indexOf('--artist');
const ONLY_ARTIST = artistArg > -1 ? process.argv[artistArg + 1] : null;

if (!PLEX_URL || !PLEX_TOKEN) {
  console.error('PLEX_URL et PLEX_TOKEN doivent être définis (lance le script dans le conteneur musicamp).');
  process.exit(1);
}

const api = axios.create({
  baseURL: PLEX_URL,
  headers: { Accept: 'application/json', 'X-Plex-Token': PLEX_TOKEN },
  timeout: 30000
});

const FEAT_RE = /\s+(?:feat\.?|ft\.?|featuring)\s+.*$/i;
/** Comparaison tolérante : sans accents, casse ni ponctuation. */
// Lettres et chiffres de TOUS les alphabets (cyrillique, japonais, grec…) : avec [a-z0-9] seulement, « ТУЧА – Токсік » et
// « 高田渡 – ごあいさつ » devenaient un nom vide et tombaient dans le même faux groupe.
const norm = (s) => (s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');

/** Tous les albums de la section (pagination Plex). */
async function fetchAlbums() {
  const albums = [];
  const size = 200;
  for (let start = 0; ; start += size) {
    const { data } = await api.get(`/library/sections/${SECTION}/all`, {
      params: { type: 9, 'X-Plex-Container-Start': start, 'X-Plex-Container-Size': size }
    });
    const container = data.MediaContainer;
    albums.push(...(container.Metadata || []));
    if (start + size >= (container.totalSize ?? container.size)) break;
  }
  return albums;
}

/** Dossier du premier morceau d'un album (pour comprendre d'où viennent les doublons). */
async function folderOf(ratingKey) {
  try {
    const { data } = await api.get(`/library/metadata/${ratingKey}/children`);
    const file = data.MediaContainer.Metadata?.[0]?.Media?.[0]?.Part?.[0]?.file;
    return file ? path.dirname(file) : '?';
  } catch {
    return '?';
  }
}

async function main() {
  console.log(`${i18n.t('tools.x_plex_library_no_x', APPLY ? 'FUSION' : i18n.t('tools.list_no_change'), SECTION)}
`);
  let albums = await fetchAlbums();
  console.log(`${i18n.t('tools.x_albums_read', albums.length)}`);
  if (ONLY_ARTIST) albums = albums.filter((a) => norm(a.parentTitle) === norm(ONLY_ARTIST) || norm(a.parentTitle).startsWith(norm(ONLY_ARTIST)));

  // Groupes par titre + artiste (sans « feat. … »)
  const groups = new Map();
  for (const a of albums) {
    const title = norm(a.title);
    if (!title) continue; // titre vide une fois nettoyé (que de la ponctuation) : jamais regroupé
    const key = `${title}|${norm((a.parentTitle || '').replace(FEAT_RE, ''))}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(a);
  }
  const dupes = [...groups.values()].filter((g) => g.length > 1);
  console.log(`${i18n.t('tools.x_duplicate_group_s', dupes.length)}
`);

  let merged = 0;
  const manual = [];
  for (const group of dupes.sort((a, b) => a[0].parentTitle.localeCompare(b[0].parentTitle))) {
    group.sort((a, b) => (b.leafCount || 0) - (a.leafCount || 0));
    const sameArtist = new Set(group.map((a) => a.parentRatingKey)).size === 1;
    console.log(`${group[0].parentTitle} – ${group[0].title}`);
    for (const a of group) {
      console.log(`   ${i18n.t('tools.x_x_track_s_artist_x', a.ratingKey, String(a.leafCount ?? '?').padStart(3), a.parentTitle, a.parentRatingKey, await folderOf(a.ratingKey))}`);
    }

    if (!sameArtist) {
      manual.push(`${group[0].parentTitle} – ${group[0].title}`);
      console.log(`   ${i18n.t('tools.different_plex_artists_not_merged_automatically')}
`);
      continue;
    }
    if (!APPLY) { console.log(`   ${i18n.t('tools.would_be_merged')}
`); continue; }

    const [keep, ...others] = group;
    try {
      await api.put(`/library/metadata/${keep.ratingKey}/merge`, null, { params: { ids: others.map((o) => o.ratingKey).join(',') } });
      merged += others.length;
      console.log(`   ${i18n.t('tools.merged_into_x', keep.ratingKey)}
`);
    } catch (err) {
      console.log(`   ${i18n.t('tools.failure_x_x', err.response?.status || '', err.message)}
`);
    }
  }

  console.log(APPLY ? `${merged} album(s) fusionné(s).` : i18n.t('tools.nothing_was_changed_run_again_with'));
  if (manual.length) {
    console.log(`
${i18n.t('tools.x_group_s_to_handle_differently', manual.length)}`);
    manual.slice(0, 40).forEach((m) => console.log(`  - ${m}`));
  }
}

main().catch((err) => {
  console.error('Erreur :', err.response ? `${err.response.status} ${err.response.statusText}` : err.message);
  process.exit(1);
});