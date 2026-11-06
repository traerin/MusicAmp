#!/usr/bin/env node
/**
 * Teste la lecture d'un lien de l'onglet « Playlists et sets » (bêta) depuis le serveur, sans passer par la page.
 *   docker exec music-automation node scripts/test-import-sources.js <lien ou identifiant de profil Deezer>
 *   docker exec music-automation node scripts/test-import-sources.js deezer:playlist:123456     (une liste d'un profil)
 * Affiche ce qui a été trouvé (type, titre, nombre de morceaux, 10 premiers) ou l'erreur. Ne modifie rien.
 */
const sources = require('../src/importSources');

(async () => {
  const input = process.argv[2];
  if (!input) { console.log('Usage : node scripts/test-import-sources.js <lien>'); process.exit(1); }
  try {
    const r = /^(deezer|soundcloud):/.test(input) ? await sources.open(input) : await sources.inspect(input);
    console.log(`Type : ${r.kind} · ${r.service} · « ${r.title} »${r.subtitle ? ` (${r.subtitle})` : ''}`);
    if (r.kind === 'profile') {
      console.log(`${r.lists.length} liste(s) :`);
      r.lists.forEach((l) => console.log(`  [${l.group}] ${l.title} — ${l.count} morceau(x) — ${l.ref}`));
    } else {
      if (r.kind === 'set') console.log(`Tracklist trouvée dans : ${r.source || 'aucune'}${r.note ? ` (${r.note})` : ''}`);
      console.log(`${r.tracks.length} morceau(x)${r.warning ? ` — ${r.warning}` : ''} :`);
      r.tracks.slice(0, 10).forEach((t, i) => console.log(`  ${String(i + 1).padStart(2)}. ${t.time ? `[${t.time}] ` : ''}${t.artist || '?'} - ${t.title}${t.unknown ? ' (ID)' : ''}`));
      if (r.tracks.length > 10) console.log(`  … et ${r.tracks.length - 10} autre(s)`);
    }
  } catch (err) {
    console.log(`Erreur : ${err.message}`);
    process.exitCode = 1;
  }
})();
