/**
 * Résultats des analyses de la page Outils, prêts à afficher : pour chaque problème trouvé, en clair, ce qui ne va pas,
 * pourquoi l'outil le juge sûr ou à vérifier, ce qui se passera si on répare, et les boutons pour le faire.
 *
 * Lit les fichiers écrits par les scripts (rien n'est recalculé ici) :
 *   - albums éclatés       : data/split-albums/plan-*.json (dernier plan de la bibliothèque)
 *   - santé de la biblio.  : data/library-health/<vérif>.json
 *
 * Forme renvoyée (utilisée par views/tools.html et lite/outils.html) :
 *   { title, createdAt, summary, explain: [texte], legend: [{ level, label, text }], filters: [{ id, label, count }],
 *     bulk: [{ tool, action, label, confirm }], empty, items: [{
 *       id, filter, title, badge: { level, text }, sections: [{ label, text | list }], parts: [{ title, meta, kept, tracks }],
 *       actions: [{ tool, action, fields, label, confirm, kind }], done }] }
 */
const path = require('path');
const fs = require('fs-extra');
const { arrange, choices } = require('./splitMerge');

const ROOT_DIR = path.join(__dirname, '..');
const SPLIT_DIR = path.join(ROOT_DIR, 'data', 'split-albums');
const HEALTH_DIR = process.env.LIBRARY_HEALTH_DIR || path.join(ROOT_DIR, 'data', 'library-health');

const plural = (n, one, many) => `${n} ${n > 1 ? many : one}`;
const quote = (s) => `«\u00a0${s}\u00a0»`; // espaces insécables : les guillemets ne restent pas seuls en bout de ligne

/** Chemin montré à la personne : relatif à la bibliothèque. */
function relTo(root) {
  return (p) => {
    const r = path.relative(root || '/', p || '');
    return !r || r.startsWith('..') ? (p || '') : r;
  };
}

async function latestSplitPlan(profileId) {
  if (!await fs.pathExists(SPLIT_DIR)) return null;
  const files = (await fs.readdir(SPLIT_DIR)).filter((n) => n.startsWith('plan-') && n.endsWith('.json')).sort().reverse();
  for (const f of files) {
    try {
      const plan = await fs.readJson(path.join(SPLIT_DIR, f));
      if (!plan.profile || plan.profile === profileId) return plan;
    } catch (e) { /* suivant */ }
  }
  return null;
}

const norm = (t) => String(t || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/['’`]/g, '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const titleKey = (t) => norm(String(t || '').replace(/[([]\s*(feat|ft|featuring)\b[^)\]]*[)\]]/gi, ' ').replace(/\s+(feat|ft|featuring)\.?\s.*$/i, ''));

/**
 * Noms qui s'affichent pareil mais ne sont pas les mêmes (apostrophe ’ ou ', accent encodé autrement, espace insécable,
 * caractère invisible…) : pour chacun, ce qui le distingue des autres. Sinon, deux dossiers semblent identiques.
 */
const LOOK = (t) => String(t).normalize('NFC').replace(/[’‘ʼ`´]/g, '\'').replace(/[\s\u00a0\u200b-\u200d\ufeff]+/g, ' ').trim().toLowerCase();
function charName(c) {
  if (c === undefined) return 'nom plus court';
  if (c === '\'') return 'apostrophe droite \'';
  if (/[’‘ʼ]/.test(c)) return `apostrophe courbe ${c}`;
  if (c === ' ') return 'espace normale';
  if (c === '\u00a0') return 'espace insécable';
  if (/[\u200b-\u200d\ufeff]/.test(c)) return 'caractère invisible';
  if (/[\u0300-\u036f]/.test(c)) return 'accent écrit à part (lettre + accent)';
  if (c.normalize('NFD') !== c) return `lettre accentuée « ${c} » d'un seul tenant`;
  return `« ${c} » (U+${c.codePointAt(0).toString(16).toUpperCase().padStart(4, '0')})`;
}
function lookAlikes(names) {
  const hints = new Map();
  const groups = new Map();
  for (const n of new Set(names)) { const k = LOOK(n); if (!groups.has(k)) groups.set(k, []); groups.get(k).push(n); }
  for (const same of groups.values()) {
    if (same.length < 2) continue;
    for (const n of same) {
      const other = same.find((o) => o !== n);
      const a = [...n]; const b = [...other];
      let i = 0; while (i < a.length && a[i] === b[i]) i++;
      hints.set(n, charName(a[i]));
    }
  }
  return hints;
}

// =============================================================================
// Albums éclatés
// =============================================================================
async function splitAlbums(profileId) {
  const plan = await latestSplitPlan(profileId);
  if (!plan) return null;
  const rel = relTo(plan.root);
  const items = plan.groups.map((g) => {
    const parts = [g.main, ...g.others];
    const sameDir = parts.every((p) => p.dir === g.main.dir);
    const dirs = new Set(parts.map((p) => p.dir)).size;
    const moving = g.others.reduce((n, o) => n + o.items.filter((it) => !g.duplicates.includes(it.id)).length, 0);

    // Ce qui ne va pas
    // Dossiers qui contiennent plusieurs parties (Beets y compte plusieurs albums)
    const perDir = new Map(); parts.forEach((p) => perDir.set(p.dir, (perDir.get(p.dir) || 0) + 1));
    const crowded = [...perDir.values()].filter((n) => n > 1);
    const what = sameDir
      ? `Ses morceaux sont dans un seul dossier, mais Beets les compte comme ${parts.length} albums.`
      : `Ses morceaux sont rangés dans ${plural(dirs, 'dossier', 'dossiers')}${crowded.length ? `, et Beets compte ${crowded.length > 1 ? 'plusieurs albums dans certains d\'entre eux' : `${crowded[0]} albums dans l'un d'eux`}` : ''}.`;
    const causes = [];
    const years = [...new Set(parts.map((p) => p.year).filter(Boolean))];
    if (years.length > 1) causes.push(`l'année n'est pas la même (${years.join(', ')})`);
    const artists = [...new Set(parts.map((p) => p.albumartist).filter(Boolean))];
    if (new Set(artists.map(norm)).size > 1) causes.push(`l'artiste de l'album est écrit différemment (${artists.map(quote).join(', ')})`);
    const spellings = [...new Set(parts.map((p) => p.album))];
    if (spellings.length > 1) causes.push(`le nom de l'album est écrit différemment (${spellings.map(quote).join(', ')})`);
    const singles = parts.filter((p) => p.single).reduce((n, p) => n + p.count, 0);
    if (singles) causes.push(`${plural(singles, 'morceau a été téléchargé seul et rangé', 'morceaux ont été téléchargés seuls et rangés')} à part`);
    if (new Set(parts.map((p) => p.mb_albumid).filter(Boolean)).size > 1) causes.push('MusicBrainz les rattache à deux sorties différentes');
    if (new Set(parts.map((p) => Boolean(p.comp))).size > 1) causes.push('une partie est marquée « compilation », l\'autre non');

    // Outil pour les doublons laissés : même nom d'album -> « Doublons de qualité » ; deux éditions -> « Doublons de morceaux »
    const dupTool = new Set(parts.map((p) => norm(p.album))).size > 1 ? '« Doublons de morceaux » (deux éditions)' : '« Doublons de qualité »';
    // Sûr ou à vérifier : pourquoi
    const dupTitles = [];
    const conflicts = [];
    const seenTitle = new Map(); const seenNum = new Map();
    parts.forEach((p, pi) => p.items.filter((it) => !it.missing).forEach((it) => {
      const tk = titleKey(it.title);
      if (seenTitle.has(tk) && seenTitle.get(tk) !== pi && !dupTitles.includes(it.title)) dupTitles.push(it.title);
      if (!seenTitle.has(tk)) seenTitle.set(tk, pi);
      if (it.track) {
        const nk = `${it.disc || 1}-${it.track}`;
        const prev = seenNum.get(nk);
        if (prev && prev.pi !== pi && titleKey(prev.title) !== tk) conflicts.push({ n: it.track, a: prev.title, b: it.title });
        else if (!prev) seenNum.set(nk, { pi, title: it.title });
      }
    }));
    const sameCover = g.cover === 'même pochette' || /^même pochette/.test(g.cover);
    const why = [];
    if (g.status === 'sûr') {
      why.push(`Aucun morceau en double, aucun numéro de piste pris deux fois${sameCover ? ', même pochette' : ''} : c'est un seul album, il suffit de le réunir.`);
      if (years.length > 1) why.push('L\'année diffère, mais la pochette est la même : c\'est la même sortie, avec une année mal renseignée.');
    } else {
      for (const c of conflicts.slice(0, 3)) why.push(`Le numéro ${c.n} est pris par ${quote(c.a)} d'un côté et par ${quote(c.b)} de l'autre : sans doute deux albums différents du même nom. Dans ce cas, ne les réunis pas.`);
      if (dupTitles.length) why.push(`${dupTitles.slice(0, 3).map(quote).join(', ')}${dupTitles.length > 3 ? '…' : ''} ${dupTitles.length > 1 ? 'sont' : 'est'} en double. La réunion laisse le doublon à sa place : mets-le de côté ensuite avec ${dupTool}.`);
      const editions = [...new Set(parts.map((p) => p.album))];
      if (new Set(editions.map(norm)).size > 1) why.push(`Les noms diffèrent par une mention d'édition ou une abréviation (${editions.map(quote).join(', ')}) : vérifie que ce sont les mêmes morceaux avant de réunir. Le nom gardé se change au crayon.`);
      if (years.length > 1 && !sameCover) why.push(`Années différentes (${years.join(', ')}) sans pochette commune : ce peut être une réédition, à garder à part.`);
    }

    // Si on réunit : structuré (dossier gardé, ce qui bouge dossier par dossier, informations appliquées)
    const target = g.target;
    const hintOf = lookAlikes(parts.map((p) => rel(p.dir) || '(racine)'));
    const withHint = (label) => (hintOf.has(label) ? `${label} [${hintOf.get(label)}]` : label);
    // Une version de la réunion par dossier qui peut être gardé (la page bascule de l'une à l'autre)
    const mergeFor = (dir) => {
      const a = arrange(g, dir);
      const byDir = new Map(); // dossier -> nombre de morceaux qui rejoignent l'album
      for (const o of a.others) {
        const n = o.items.filter((it) => !a.duplicates.includes(it.id)).length;
        if (n) byDir.set(o.dir, (byDir.get(o.dir) || 0) + n);
      }
      return {
        dir, label: rel(dir) || '(racine)', hint: hintOf.get(rel(dir) || '(racine)') || '',
        moves: [...byDir].map(([d, count]) => ({ count, dir: d === a.main.dir ? null : withHint(rel(d)),
          text: d === a.main.dir ? (count > 1 ? 'déjà dans ce dossier : rattachés à l\'album' : 'déjà dans ce dossier : rattaché à l\'album')
            : (count > 1 ? 'déplacés dans le dossier gardé' : 'déplacé dans le dossier gardé') })),
        dupes: a.others.reduce((n, o) => n + o.items.filter((it) => a.duplicates.includes(it.id)).length, 0),
        info: { album: a.target.album || '', albumartist: a.target.albumartist || '', year: a.target.year ? String(a.target.year) : '' }
      };
    };
    const merge = {
      key: g.key,
      keptDir: g.main.dir,
      choices: choices(g).map(mergeFor),
      notes: ['Beets renomme les fichiers selon ta règle de nommage.', 'Les dossiers vidés sont retirés.', 'Le serveur est scanné.', 'Annulable.']
    };
    const kept = merge.choices[0];
    const after = kept.moves.length
      ? `${plural(moving, 'morceau rejoint', 'morceaux rejoignent')} l'album gardé ${quote(kept.label)}.`
      : 'Rien à déplacer : les seuls morceaux à part sont en double.';

    // Déjà réuni et revenu : pourquoi (doublons laissés, même album dans plusieurs dossiers, autre)
    let again = null;
    if (g.again && !g.done) {
      const when = new Date(g.again).toLocaleString('fr-FR', { dateStyle: 'short', timeStyle: 'short' });
      const sameAlbum = parts.some((p) => p.albumId) && new Set(parts.map((p) => p.albumId).filter(Boolean)).size === 1 && parts.every((p) => p.albumId);
      const ghostsHere = parts.reduce((n, p) => n + p.items.filter((it) => it.missing).length, 0);
      again = ghostsHere
        ? `Déjà réuni le ${when}. Il reste ${ghostsHere > 1 ? 'des entrées' : 'une entrée'} Beets sans fichier : réunis-le de nouveau, puis lance « Entrées fantômes ».`
        : g.duplicates.length
          ? `Déjà réuni le ${when}. ${plural(g.duplicates.length, 'morceau en double est resté', 'morceaux en double sont restés')} à part : lance ${dupTool}, puis relance cette analyse.`
          : sameAlbum
            ? `Déjà réuni le ${when}, mais un fichier est resté dans un autre dossier. Réunis-le de nouveau.`
            : `Déjà réuni le ${when}. Réunis-le de nouveau ; s'il revient encore, le journal de la réunion (console, « Précédents… ») dit ce qui a échoué.`;
    }
    const ghosts = parts.reduce((n, p) => n + p.items.filter((it) => it.missing).length, 0);
    const trackList = (p) => p.items.slice().sort((a, b) => (a.disc - b.disc) || (a.track - b.track)).map((it) => `${it.track ? String(it.track).padStart(2, '0') : '–'}  ${it.title}${it.missing ? '   (sans fichier)' : g.duplicates.includes(it.id) ? '   (en double, ne bouge pas)' : ''}`);
    const safe = g.status === 'sûr';
    return {
      id: g.key, filter: g.done ? 'done' : safe ? 'safe' : 'check', again: Boolean(again),
      title: `${g.artist} — ${g.album}${g.year ? ` (${g.year})` : ''}`,
      badge: g.done ? { level: 'done', text: 'Réuni' } : safe ? { level: 'ok', text: 'Prêt à réunir' } : { level: 'warn', text: 'À vérifier' },
      sections: [
        ...(again ? [{ label: 'Déjà réuni', text: again }] : []),
        { label: 'Ce qui ne va pas', text: what + (causes.length ? ` En cause : ${causes.join(' ; ')}.` : '') + (ghosts ? ` ${plural(ghosts, 'entrée Beets n\'a', 'entrées Beets n\'ont')} plus de fichier : « Entrées fantômes » ${ghosts > 1 ? 'les retirera' : 'la retirera'} après la réunion.` : '') },
        { label: safe ? 'Pourquoi c\'est sûr' : 'Pourquoi le vérifier', list: why },
        ...(g.done ? [] : [{ label: 'Si tu réunis', merge }])
      ],
      // Une ligne par DOSSIER (plusieurs parties dans un même dossier sont regroupées)
      parts: [...perDir.keys()].map((dir) => {
        const inDir = parts.filter((p) => p.dir === dir);
        const count = inDir.reduce((n, p) => n + p.count, 0);
        const years = [...new Set(inDir.map((p) => p.year).filter(Boolean))];
        const artistsHere = [...new Set(inDir.map((p) => p.albumartist).filter((a) => a && a !== target.albumartist))];
        return {
          dir, title: rel(dir) || '(racine)', hint: hintOf.get(rel(dir) || '(racine)') || '',
          meta: [plural(count, 'morceau', 'morceaux'), inDir.length > 1 ? `comptés par Beets comme ${inDir.length} albums` : null, inDir.some((p) => p.single) ? 'téléchargés seuls' : null,
            years.join(', ') || null, artistsHere.length ? `artiste : ${artistsHere.join(', ')}` : null, inDir.some((p) => p.cover) ? 'pochette' : 'sans pochette'].filter(Boolean).join(' · '),
          kept: dir === g.main.dir,
          tracks: inDir.flatMap((p) => trackList(p)).sort()
        };
      }),
      selectable: !g.done, // case à cocher (réunir plusieurs albums d'un coup)
      actions: g.done ? [] : [{
        tool: 'split-albums', action: 'apply-group', fields: { group: g.key }, kind: 'write',
        label: safe ? 'Réunir cet album' : 'Réunir quand même',
        confirm: safe ? `Réunir ${quote(`${g.artist} — ${g.album}`)} ? ${after}` : `Cet album est « à vérifier ». Réunir quand même ${quote(`${g.artist} — ${g.album}`)} ? ${after}`
      }],
      done: Boolean(g.done)
    };
  });
  const count = (f) => items.filter((i) => i.filter === f).length;
  return {
    title: 'Albums éclatés', createdAt: plan.createdAt,
    summary: items.length ? `${plural(items.length, 'album apparaît', 'albums apparaissent')} plusieurs fois dans ta bibliothèque.` : 'Aucun album éclaté : chaque album est rangé en un seul endroit.',
    explain: ['Un album éclaté est rangé en plusieurs parties : deux dossiers, deux albums dans Beets, ou des morceaux téléchargés seuls. Ton lecteur l\'affiche alors plusieurs fois.',
      'Réunir rattache tous ses morceaux à l\'album du dossier marqué « gardé », avec les mêmes informations (album, artiste, année). Le crayon permet de changer le dossier ou les informations. Rien n\'est supprimé, et la dernière réunion s\'annule.'],
    legend: [
      { level: 'ok', label: 'Prêt à réunir', text: 'aucun morceau en double, aucun numéro de piste pris deux fois.' },
      { level: 'warn', label: 'À vérifier', text: 'ce sont peut-être deux albums ou deux éditions différents. Lis le « pourquoi » avant de réunir.' }
    ],
    filters: [{ id: 'all', label: 'Tous', count: items.length }, { id: 'safe', label: 'Prêts à réunir', count: count('safe') }, { id: 'check', label: 'À vérifier', count: count('check') },
      ...(items.some((i) => i.again) ? [{ id: 'again', label: 'Déjà réunis, revenus', count: items.filter((i) => i.again).length }] : []),
      ...(count('done') ? [{ id: 'done', label: 'Réunis', count: count('done') }] : [])],
    // Albums cochés : réunis d'un coup (« Réunir les N albums cochés »)
    selection: { tool: 'split-albums', action: 'apply-groups', field: 'groups', one: 'album', many: 'albums', verb: 'Réunir',
      plan: ['Chaque album coché est réuni dans son dossier gardé, avec les informations affichées.', 'Les autres albums ne sont pas touchés.', 'Rien n\'est supprimé, et la réunion s\'annule.'] },
    bulk: [],
    empty: 'Aucun album éclaté.',
    items
  };
}

// =============================================================================
// Santé de la bibliothèque
// =============================================================================
async function healthFile(check, profileId) {
  const file = path.join(HEALTH_DIR, `${check}.json`);
  if (!await fs.pathExists(file)) return null;
  const data = await fs.readJson(file).catch(() => null);
  return data && (!data.profile || data.profile === profileId) ? data : null;
}

const HEALTH = {
  async untracked(d, rel) {
    return {
      title: 'Fichiers hors Beets',
      summary: d.files ? `${plural(d.files, 'fichier', 'fichiers')} de musique dans ${plural(d.dirs.length, 'dossier', 'dossiers')} ne ${d.files > 1 ? 'sont' : 'est'} pas connu${d.files > 1 ? 's' : ''} de Beets.` : 'Tous les fichiers de musique sont connus de Beets.',
      explain: ['L\'outil ne voit que ce que Beets connaît : ces fichiers lui sont invisibles, et il pourrait les retélécharger.',
        'Importer sur place les fait connaître à Beets tels quels, sans les déplacer ni les renommer. Un fichier vide ou illisible n\'est pas importé : passe d\'abord « Fichiers vides ».'],
      bulk: d.dirs.length ? [{ tool: 'health-untracked', action: 'apply', label: d.dirs.length > 1 ? `Importer les ${d.dirs.length} dossiers dans Beets` : 'Importer le dossier dans Beets', confirm: 'Importer ces dossiers dans Beets, sur place (ni déplacés, ni renommés, tags inchangés) ?',
        plan: [`${plural(d.dirs.length, 'dossier est importé', 'dossiers sont importés')} dans Beets tel${d.dirs.length > 1 ? 's' : ''} qu'${d.dirs.length > 1 ? 'ils sont' : 'il est'}.`, 'Rien n\'est déplacé ni renommé, et les tags ne sont pas modifiés.'] }] : [],
      items: d.dirs.map((x) => ({ id: x.dir, title: rel(x.dir), badge: { level: 'warn', text: plural(x.count, 'fichier', 'fichiers') },
        actions: [{ tool: 'beet-import', action: 'apply', fields: { dir: x.dir }, kind: 'write', label: 'Importer ce dossier', confirm: `Importer ${quote(rel(x.dir))} dans Beets, sur place ?` }] }))
    };
  },
  async ghosts(d, rel) {
    const kept = d.items.filter((it) => it.inTrash).length;
    const removable = d.items.length - kept;
    return {
      title: 'Entrées fantômes',
      summary: d.items.length ? `${plural(d.items.length, 'morceau est connu', 'morceaux sont connus')} de Beets, mais ${d.items.length > 1 ? 'leurs fichiers n\'existent' : 'son fichier n\'existe'} plus.` : 'Aucune entrée fantôme.',
      explain: ['Le fichier a été supprimé ou déplacé sans passer par Beets. L\'outil croit encore l\'avoir et ne le retéléchargera pas.', 'Retirer de Beets efface seulement ces lignes de la base. Aucun fichier n\'est touché.'],
      bulk: removable ? [{ tool: 'health-ghosts', action: 'apply', label: removable > 1 ? `Retirer les ${removable} entrées de Beets` : 'Retirer l\'entrée de Beets', confirm: 'Retirer ces entrées de la base Beets ? Aucun fichier n\'est touché.',
        plan: [`${plural(removable, 'entrée sans fichier est retirée', 'entrées sans fichier sont retirées')} de la base Beets.`, ...(kept ? [`${plural(kept, 'entrée est gardée', 'entrées sont gardées')} : ${kept > 1 ? 'leur fichier est' : 'son fichier est'} dans « .a-supprimer ».`] : []), 'Aucun fichier n\'est touché.'] }] : [],
      items: d.items.map((it) => ({ id: String(it.id), title: `${it.artist || '?'} — ${it.title || '?'}`,
        ...(it.inTrash ? { badge: { level: 'info', text: 'Dans « .a-supprimer »' } } : {}),
        sections: [{ text: it.inTrash ? `Ce fichier a été mis de côté dans « .a-supprimer ». L'entrée est gardée : « Doublons de qualité » le remettra en place si c'était le seul exemplaire. (${rel(it.path)})` : `Fichier attendu : ${rel(it.path)}` }] }))
    };
  },
  async dupes(d, rel) {
    const q = (it) => `${it.format}${Number(it.bitrate) ? ` ${Math.round(it.bitrate / 1000)}k` : ''}`;
    const groups = d.groups.map((g) => ({ extraRows: [], ghosts: [], restore: [], ...g }));
    const n = groups.reduce((s, g) => s + g.drop.length, 0);
    const r = groups.reduce((s, g) => s + g.restore.length, 0);
    const rows = groups.reduce((s, g) => s + g.extraRows.length + g.ghosts.length, 0);
    const what = [n && plural(n, 'exemplaire en trop', 'exemplaires en trop'), r && plural(r, 'fichier à remettre en place', 'fichiers à remettre en place'), rows && plural(rows, 'entrée Beets à nettoyer', 'entrées Beets à nettoyer')].filter(Boolean);
    return {
      title: 'Doublons de qualité',
      summary: what.length ? `${what.join(', ')}.` : 'Aucun morceau en double.',
      explain: ['Même artiste, même album, même titre, en plusieurs fichiers (souvent MP3 et FLAC). Le meilleur reste ; les autres partent dans « .a-supprimer » et sont retirés de Beets. Rien n\'est effacé tant que tu ne vides pas « .a-supprimer ».',
        ...(r ? ['« À remettre en place » : une ancienne version de l\'outil a mis de côté le seul exemplaire du morceau. Il retourne à sa place.'] : []),
        ...(rows ? ['« Entrées Beets à nettoyer » : Beets compte ce fichier plusieurs fois, ou un fichier qui n\'existe plus. Seules ces lignes sont retirées, aucun fichier n\'est touché.'] : [])],
      bulk: what.length ? [{
        tool: 'health-dupes', action: 'apply',
        label: n && !r && !rows ? `Mettre de côté ${n > 1 ? `les ${n} exemplaires` : 'l\'exemplaire'} en trop` : rows && !n && !r ? `Retirer ${rows > 1 ? `les ${rows} entrées` : 'l\'entrée'} en trop de Beets` : r && !n && !rows ? `Remettre ${r > 1 ? `les ${r} fichiers` : 'le fichier'} en place` : `Traiter ces ${groups.length} doublons`,
        confirm: 'Lancer la réparation décrite ? Rien n\'est effacé.',
        plan: [
          ...(n ? [`${plural(n, 'exemplaire de moins bonne qualité part', 'exemplaires de moins bonne qualité partent')} dans « .a-supprimer » ; le meilleur exemplaire de chaque morceau reste à sa place.`] : []),
          ...(r ? [`${plural(r, 'fichier mis de côté par erreur revient', 'fichiers mis de côté par erreur reviennent')} à sa place.`] : []),
          ...(rows ? [`${plural(rows, 'entrée en trop est retirée', 'entrées en trop sont retirées')} de la base Beets, sans toucher aux fichiers.`] : []),
          'Rien n\'est effacé.'
        ]
      }] : [],
      items: groups.map((g) => {
        const ref = g.keep || g.restore[0] || g.ghosts[0];
        const list = [
          ...(g.keep ? [`Gardé : ${q(g.keep)} · ${rel(g.keep.path)}`] : []),
          ...g.drop.map((x) => `Mis de côté : ${q(x)} · ${rel(x.path)}`),
          ...g.restore.map((x) => `Remis en place : ${rel(x.path)}`),
          ...(g.extraRows.length ? [`${plural(g.extraRows.length, 'entrée Beets en trop', 'entrées Beets en trop')} pour le même fichier (retirée${g.extraRows.length > 1 ? 's' : ''}, fichier intact)`] : []),
          ...g.ghosts.map((x) => `Entrée Beets sans fichier, retirée : ${rel(x.path)}`)
        ];
        const badge = g.restore.length ? { level: 'warn', text: 'À remettre en place' } : g.drop.length ? { level: 'warn', text: `${g.drop.length + 1} exemplaires` } : { level: 'info', text: 'Entrées Beets à nettoyer' };
        return { id: (g.keep || ref).path, title: `${ref.albumartist || ref.artist} — ${ref.title}`, badge, sections: [{ list }] };
      })
    };
  },
  async songs(d, rel) {
    const KIND = { album: 'Album', single: 'Single', compilation: 'Compilation', outside: 'Hors Beets' };
    const dur = (n) => (n ? `${Math.floor(n / 60)}:${String(Math.round(n % 60)).padStart(2, '0')}` : '');
    const quality = (c) => `${c.format || '?'}${c.bitrate ? ` ${Math.round(c.bitrate / 1000)}k` : ''}`;
    const items = d.groups.map((g) => {
      const hasOutside = g.copies.some((c) => c.kind === 'outside');
      const hasComp = g.copies.some((c) => c.kind === 'compilation');
      return {
        id: g.key, filter: hasOutside ? 'outside' : hasComp ? 'comp' : 'all',
        title: `${g.artist || '?'} — ${g.title}`,
        badge: { level: 'warn', text: `${g.copies.length} exemplaires` },
        sections: g.lengthGap > 20 ? [{ text: `Attention : les durées diffèrent de ${g.lengthGap} s. Écoute avant de choisir : ce n'est peut-être pas la même version.` }] : [],
        copies: g.copies.map((c) => ({
          kind: c.kind, kindLabel: KIND[c.kind],
          album: c.kind === 'outside' ? '' : c.album, year: c.year || '',
          quality: quality(c), length: dur(c.length),
          dir: rel(path.dirname(c.path)), file: path.basename(c.path),
          note: c.kind === 'compilation' ? 'Le mettre de côté rend la compilation incomplète.' : c.kind === 'outside' ? 'Inconnu de Beets.' : ''
        })),
        selectable: true,
        actions: [{ tool: 'health-songs', action: 'apply-groups', kind: 'write', label: 'Mettre de côté les exemplaires non gardés', needsChoice: true }]
      };
    });
    const n = (f) => items.filter((i) => i.filter === f).length;
    return {
      title: 'Doublons de morceaux',
      summary: items.length ? `${plural(items.length, 'morceau est', 'morceaux sont')} dans ta bibliothèque en plusieurs exemplaires.` : 'Aucun morceau en plusieurs exemplaires.',
      explain: ['Même titre et au moins un artiste en commun, dans des albums, singles ou compilations différents. « Original Mix », « Album Version » et « Remastered » sont ignorés ; un remix, un edit ou une version live reste un autre morceau.',
        'Coche « Garder » sur l\'exemplaire à conserver. Les autres partent dans « .a-supprimer » et sont retirés de Beets. Rien n\'est effacé tant que tu ne vides pas « .a-supprimer ».'],
      legend: [
        { level: 'info', label: 'Album', text: 'piste d\'un album.' },
        { level: 'info', label: 'Single', text: 'morceau seul, ou sortie qui porte le nom du morceau.' },
        { level: 'info', label: 'Compilation', text: 'best of, « Various Artists », bande originale. La mettre de côté la rend incomplète.' },
        { level: 'warn', label: 'Hors Beets', text: 'fichier que Beets ne connaît pas.' }
      ],
      filters: items.length ? [{ id: 'all', label: 'Tous', count: items.length }, ...(n('outside') ? [{ id: 'outside', label: 'Avec un fichier hors Beets', count: n('outside') }] : []), ...(n('comp') ? [{ id: 'comp', label: 'Avec une compilation', count: n('comp') }] : [])] : [],
      selection: { tool: 'health-songs', action: 'apply-groups', field: 'groups', one: 'morceau', many: 'morceaux', verb: 'Appliquer tes choix pour', copies: true,
        plan: ['Les exemplaires que tu n\'as pas gardés partent dans « .a-supprimer » et sont retirés de Beets.', 'Les exemplaires gardés et les autres morceaux ne bougent pas.', 'Rien n\'est effacé.'] },
      bulk: [],
      items
    };
  },
  async tags(d, rel) {
    const labels = { artiste: 'Sans artiste', titre: 'Sans titre', 'titre générique': 'Titre du genre « Piste 03 »', album: 'Sans album', numéro: 'Sans numéro de piste', année: 'Sans année' };
    const entries = Object.entries(d.problems).filter(([, l]) => l.length);
    return {
      title: 'Tags incomplets',
      summary: entries.length ? entries.map(([k, l]) => `${labels[k]} : ${l.length}`).join(' · ') : 'Tous les morceaux ont artiste, titre, album, numéro et année.',
      explain: ['Sans artiste ou sans vrai titre, un morceau est mal rangé et mal reconnu. Les autres manques (album, numéro, année) gênent surtout l\'affichage.', 'Pour corriger : « Nettoyage des tags », « Audit des albums (MusicBrainz) », ou « Modifier des morceaux » dans l\'onglet Beets.'],
      bulk: [],
      items: entries.map(([k, l]) => ({ id: k, title: labels[k], badge: { level: ['artiste', 'titre', 'titre générique'].includes(k) ? 'warn' : 'info', text: plural(l.length, 'morceau', 'morceaux') },
        sections: [{ list: [...l.slice(0, 50).map((it) => rel(it.path)), ...(l.length > 50 ? [`… et ${l.length - 50} autres`] : [])] }] }))
    };
  },
  async covers(d, rel) {
    return {
      title: 'Albums sans pochette',
      summary: d.albums.length ? `${plural(d.albums.length, 'album n\'a', 'albums n\'ont')} pas de pochette.` : 'Tous les albums ont une pochette.',
      explain: ['Ni Beets ni le dossier de l\'album n\'ont d\'image de pochette.', 'Chercher les pochettes interroge les sources de Beets. Certaines restent introuvables : relance l\'analyse ensuite pour voir ce qui manque encore.'],
      bulk: d.albums.length ? [{ tool: 'health-covers', action: 'apply', label: d.albums.length > 1 ? `Chercher les ${d.albums.length} pochettes` : 'Chercher la pochette', confirm: 'Chercher les pochettes manquantes (beet fetchart) ?',
        plan: [`Beets cherche une pochette pour ${plural(d.albums.length, 'album', 'albums')}.`, 'Les morceaux et leurs tags ne changent pas.'] }] : [],
      items: d.albums.map((a) => ({ id: String(a.id), title: `${a.artist} — ${a.album}`, sections: [{ text: rel(a.dir) }] }))
    };
  },
  async incomplete(d, rel) {
    const st = d.stats || {};
    const tracks = d.albums.reduce((n, a) => n + a.missing.length, 0);
    const pos = (a, m) => (a.discs > 1 ? `${m.disc}-${m.pos}` : String(m.pos));
    const items = d.albums.map((a) => ({
      id: String(a.key),
      title: `${a.artist} — ${a.album}${a.year && !/^0+$/.test(a.year) ? ` (${a.year})` : ''}`,
      filter: a.missing.length <= 2 ? 'few' : 'many',
      badge: { level: 'warn', text: `${a.missing.length} manquant${a.missing.length > 1 ? 's' : ''} sur ${a.total}` },
      sections: [{ text: `Tu en as ${a.have} · liste ${a.source === 'deezer' ? 'Deezer' : 'MusicBrainz'} · ${rel(a.dir)}` }],
      // Morceaux manquants, à cocher un par un (ou tous avec la case de l'album)
      tracks: a.missing.map((m) => ({ label: `${pos(a, m)}. ${m.title}`, artist: a.artist, title: m.title, album: a.album })),
      selectable: true
    }));
    const n = (f) => items.filter((i) => i.filter === f).length;
    const notes = [st.notfound && `${plural(st.notfound, 'album n\'a pas été trouvé', 'albums n\'ont pas été trouvés')} dans Deezer ni MusicBrainz`,
      st.unsure && `${plural(st.unsure, 'album a été laissé de côté', 'albums ont été laissés de côté')} : la liste trouvée ne correspondait pas à tes morceaux (autre édition, autre album du même nom)`,
      st.comp && plural(st.comp, 'compilation n\'est pas vérifiée', 'compilations ne sont pas vérifiées'),
      st.errors && `${plural(st.errors, 'album n\'a pas pu être vérifié', 'albums n\'ont pas pu être vérifiés')} (pas de réponse : relance l'analyse)`].filter(Boolean);
    return {
      title: 'Albums incomplets',
      summary: items.length ? `${plural(items.length, 'album est incomplet', 'albums sont incomplets')} : ${plural(tracks, 'morceau manque', 'morceaux manquent')}.` : 'Aucun album incomplet.',
      explain: ['Chaque album est comparé à sa liste officielle : MusicBrainz quand Beets a son identifiant, sinon Deezer ou MusicBrainz d\'après l\'artiste et le titre. Les albums dont les tags disent « piste n sur N » et qui ont toutes leurs pistes ne sont pas redemandés.',
        'Coche les morceaux à récupérer, puis envoie-les à l\'Import par lot : c\'est lui qui les cherche et les télécharge, et c\'est dans sa page (Import) que tu suis leur avancement.',
        ...(notes.length ? [`${notes.join('. ')}.`] : [])],
      legend: [],
      filters: items.length ? [{ id: 'all', label: 'Tous', count: items.length }, ...(n('few') && n('many') ? [{ id: 'few', label: '1 ou 2 manquants', count: n('few') }, { id: 'many', label: '3 manquants ou plus', count: n('many') }] : [])] : [],
      selection: { tracks: true, download: true, one: 'morceau', many: 'morceaux', verb: 'Envoyer à l\'Import par lot' },
      bulk: [],
      items
    };
  },
  async zerofiles(d, rel) {
    const n = d.files.length;
    return {
      title: 'Fichiers vides',
      summary: n ? `${plural(n, 'fichier audio est vide', 'fichiers audio sont vides')} : aucun son dedans.` : 'Aucun fichier vide.',
      explain: ['Un fichier de 0 octet ou rempli de zéros vient d\'un téléchargement ou d\'une copie interrompus. Il n\'a pas de son, et Beets ne sait pas le lire.',
        'Mettre de côté le déplace dans « .a-supprimer » et retire son entrée de Beets. Retélécharge ensuite les morceaux que tu veux.'],
      bulk: n ? [{ tool: 'health-zerofiles', action: 'apply', label: n > 1 ? `Mettre de côté les ${n} fichiers vides` : 'Mettre de côté le fichier vide', confirm: 'Mettre ces fichiers vides dans « .a-supprimer » et les retirer de Beets ? Rien n\'est effacé.',
        plan: [`${plural(n, 'fichier vide part', 'fichiers vides partent')} dans « .a-supprimer », et leurs entrées Beets sont retirées.`, 'Un fichier retéléchargé entre-temps est laissé.', 'Rien n\'est effacé.'] }] : [],
      items: d.files.map((x) => ({ id: x.path, title: rel(x.path), badge: { level: 'warn', text: x.reason.startsWith('vide') ? '0 octet' : 'Zéros' },
        sections: [{ text: `${x.reason[0].toUpperCase()}${x.reason.slice(1)}${x.ids.length ? ' · connu de Beets (entrée retirée)' : ' · inconnu de Beets'}.` }] }))
    };
  },
  async serverdupes(d) {
    const label = d.label || 'le serveur';
    const plexy = d.server === 'plex';
    return {
      title: `Albums en double dans ${label}`, serverLabel: label,
      summary: d.groups.length ? `${plural(d.groups.length, 'album apparaît', 'albums apparaissent')} plusieurs fois dans ${label}.` : `Aucun album en double dans ${label}.`,
      explain: [`${label} affiche ces albums en plusieurs fiches. Le plus souvent, l'album est éclaté dans ta bibliothèque : une fois réuni, ${label} suit après son scan.`,
        'Pour chaque album, la cause trouvée et le bouton qui corrige.'],
      bulk: [],
      items: d.groups.map((g) => {
        const empty = g.fiches.filter((f) => !f.tracks).length;
        const artists = [...new Set(g.fiches.map((f) => f.artist).filter(Boolean))];
        const diffArtists = new Set(artists.map(norm)).size > 1;
        const allDirs = g.fiches.flatMap((f) => f.dirs || []);
        const sameDir = allDirs.length > 1 && new Set(allDirs).size < allDirs.length;
        // Artiste proposé en premier : celui du nom du dossier (« Artiste/Album (année) »), sinon celui qui a le plus de morceaux
        const folderArtist = allDirs.length ? path.basename(path.dirname(allDirs[0])) : '';
        const ranked = artists.slice().sort((x, y) => (norm(y) === norm(folderArtist)) - (norm(x) === norm(folderArtist))
          || g.fiches.filter((f) => f.artist === y).reduce((n, f) => n + f.tracks, 0) - g.fiches.filter((f) => f.artist === x).reduce((n, f) => n + f.tracks, 0));
        // Même artiste, nom d'album écrit autrement (« "LIES" » et « LIES », casse, ponctuation…)
        const titles = [...new Set(g.fiches.map((f) => f.album).filter(Boolean))];
        let what; let todo; let actions;
        let pick = null;
        if (!diffArtists && titles.length > 1) {
          what = `Le nom de l'album n'est pas écrit pareil d'un morceau à l'autre (${titles.map(quote).join(' et ')}) : ${label} en fait plusieurs albums.`;
          if (g.beets && g.beets.length) {
            todo = `« Choisir et réunir… » montre les albums trouvés dans Beets : tu choisis l'album de destination (son dossier et ses références sont gardés), puis le nom, l'année, l'artiste d'album et la pochette. Les morceaux sont réunis dans cet album, rangés dans son dossier, puis ${label} est rescanné${plexy ? ' et ses fiches réunies' : ''}.`;
            pick = { artist: artists[0] || g.artist, titles, beets: g.beets, orphans: g.orphans || [], fiches: g.fiches.map((f) => ({ id: f.id, album: f.album, year: f.year || null, tracks: f.tracks || 0 })) };
            actions = [{ tool: 'server-doublons', action: 'reunir', kind: 'write', pick: true, label: 'Choisir et réunir' }];
          } else {
            todo = g.beetsError ? `Lecture des albums dans Beets impossible : ${g.beetsError}`
              : g.beets ? 'Beets ne connaît pas ces albums sous ces noms : lance « Fichiers hors Beets » (onglet Bibliothèque), puis relance cette analyse.'
              : 'Relance l\'analyse : ce résultat date d\'une version qui ne lisait pas encore les albums de Beets.';
            actions = [];
          }
        } else if (diffArtists) {
          what = `Les morceaux n'ont pas tous le même artiste d'album (${artists.map(quote).join(' et ')}) : ${label} en fait plusieurs albums.`;
          todo = `Choisis l'artiste à garder. Le bouton le met sur tous les morceaux de l'album, puis relance le scan${plexy ? ' et réunit les fiches de Plex' : ''}.`;
          actions = ranked.map((keep) => ({ tool: 'server-doublons', action: 'harmoniser', kind: 'write', fields: { album: g.album, keep, others: artists.filter((x) => x !== keep).join('|||') },
            label: `Garder « ${keep} »`, confirm: `Tous les morceaux de « ${g.album} » prendront l'artiste d'album « ${keep} ». Beets réécrit leurs tags et les range d'après eux, puis ${label} est rescanné${plexy ? ' et ses fiches réunies' : ''}. Continuer ?` }));
        } else if (sameDir) {
          what = 'Les fiches pointent vers le même dossier : les tags des fichiers diffèrent d\'un morceau à l\'autre.';
          todo = '« Réécrire les tags de l\'album » les remet d\'accord avec Beets, puis relance le scan.';
          actions = [{ tool: 'server-doublons', action: 'reecrire', kind: 'write', fields: { album: g.album }, label: 'Réécrire les tags de l\'album', confirm: `Réécrire les tags des fichiers de « ${g.album} » d'après Beets, puis rescanner ${label} ?` }];
        } else if (plexy && empty === g.fiches.length) {
          what = 'Les fiches n\'ont plus de morceau : ce sont des restes d\'anciens fichiers.';
          todo = 'Vide la corbeille de Plex. Si elles restent, lance aussi « Nettoyer les fichiers inutiles ».';
          actions = [{ tool: 'server-entretien', action: 'run', fields: { task: 'corbeille' }, kind: 'write', label: 'Vider la corbeille de Plex', confirm: 'Vider la corbeille de Plex ? Les fiches sans fichier sont retirées, aucun fichier n\'est touché.' },
            { tool: 'server-entretien', action: 'run', fields: { task: 'nettoyer' }, kind: 'write', label: 'Nettoyer les fichiers inutiles', confirm: 'Lancer le nettoyage des fichiers inutiles de Plex ? Aucun fichier de musique n\'est touché.' }];
        } else {
          what = `Les fiches sont dans des dossiers différents${empty ? ` (${empty > 1 ? `${empty} n'ont` : 'une n\'a'} plus de morceau)` : ''}.`;
          todo = plexy ? 'Analyse d\'abord les albums éclatés de cet artiste et réunis l\'album. S\'il n\'y a rien, fusionne les fiches dans Plex.' : `Analyse les albums éclatés de cet artiste et réunis l'album, puis relance un scan de ${label}.`;
          actions = [{ tool: 'split-albums', action: 'scan', fields: { only: g.artist }, kind: 'read', label: 'Analyser les albums éclatés de cet artiste', confirm: `Analyser les albums éclatés de « ${g.artist} » ? Rien n'est modifié.` },
            ...(plexy ? [{ tool: 'plex-merge', action: 'apply-artist', fields: { artist: g.artist }, kind: 'write', label: 'Fusionner ces fiches dans Plex', confirm: `Fusionner dans Plex les fiches en double de « ${g.artist} » ? Aucun fichier n'est touché.` }] : []),
            ...(plexy && empty ? [{ tool: 'server-entretien', action: 'run', fields: { task: 'corbeille' }, kind: 'write', label: 'Vider la corbeille de Plex', confirm: 'Vider la corbeille de Plex ? Les fiches sans fichier sont retirées, aucun fichier n\'est touché.' }] : [])];
        }
        return {
          id: `${g.artist}|${g.album}`, title: `${g.artist} — ${g.album}`, badge: { level: 'warn', text: `${g.fiches.length} fiches` },
          sections: [
            { label: 'Les fiches', list: g.fiches.map((f, i) => `Fiche ${i + 1}${f.album ? ` · ${quote(f.album)}` : ''}${f.year ? ` (${f.year})` : ''}${f.artist ? ` · « ${f.artist} »` : ''} · ${f.tracks ? plural(f.tracks, 'morceau', 'morceaux') : 'aucun morceau'}${f.dirs && f.dirs.length ? ` · ${f.dirs.join(' ; ')}` : ''}`) },
            { label: 'Ce qui se passe', text: what },
            { label: 'Que faire', text: todo }
          ],
          actions,
          ...(pick ? { pick } : {})
        };
      })
    };
  },
  async emptydirs(d, rel) {
    return {
      title: 'Dossiers sans musique',
      summary: d.dirs.length ? `${plural(d.dirs.length, 'dossier ne contient', 'dossiers ne contiennent')} plus de musique.` : 'Aucun dossier sans musique.',
      explain: ['Souvent ce qui reste d\'un album déplacé ou supprimé : un dossier vide, ou une pochette seule.', 'Mettre de côté les déplace dans « .a-supprimer ». Rien n\'est effacé.'],
      bulk: d.dirs.length ? [{ tool: 'health-emptydirs', action: 'apply', label: d.dirs.length > 1 ? `Mettre de côté les ${d.dirs.length} dossiers` : 'Mettre de côté le dossier', confirm: 'Mettre ces dossiers dans « .a-supprimer » ? Rien n\'est effacé.',
        plan: [`${plural(d.dirs.length, 'dossier part', 'dossiers partent')} dans « .a-supprimer ».`, 'Rien n\'est effacé.'] }] : [],
      items: d.dirs.map((x) => ({ id: x.dir, title: rel(x.dir), sections: [{ text: x.files.length ? `Contient : ${x.files.slice(0, 5).join(', ')}${x.files.length > 5 ? '…' : ''}` : 'Dossier vide' }] }))
    };
  }
};

async function health(check, profileId) {
  const d = await healthFile(check, profileId);
  if (!d) return null;
  const res = await HEALTH[check](d, relTo(d.root));
  const items = res.items.map((i) => ({ filter: 'all', sections: [], parts: [], actions: [], ...i }));
  return { createdAt: d.createdAt, explain: [], legend: [], filters: [], empty: res.summary, ...res, items };
}

/** Résultat d'un outil, ou null (outil sans résultat détaillé, ou pas encore lancé sur cette bibliothèque). */
async function resultsFor(toolId, profileId) {
  if (toolId === 'split-albums') return splitAlbums(profileId);
  if (toolId === 'server-doublons') return health('serverdupes', profileId);
  const m = toolId.match(/^health-(\w+)$/);
  if (m && HEALTH[m[1]]) return health(m[1], profileId);
  return null;
}

const HAS_RESULTS = new Set(['split-albums', 'server-doublons', ...Object.keys(HEALTH).filter((k) => k !== 'serverdupes').map((k) => `health-${k}`)]);

module.exports = { resultsFor, HAS_RESULTS };
