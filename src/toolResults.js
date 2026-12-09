/**
 * Résultats des analyses de la page Outils, prêts à afficher : pour chaque problème trouvé, en clair, ce qui ne va pas,
 * pourquoi l'outil le juge sûr ou à vérifier, ce qui se passera si on répare, et les boutons pour le faire.
 *
 * Lit les fichiers écrits par les scripts (rien n'est recalculé ici) :
 *   - albums éclatés       : data/split-albums/plan-*.json (dernier plan de la bibliothèque)
 *   - santé de la biblio.  : data/library-health/<vérif>.json
 *
 * Forme renvoyée (utilisée par views/tools.html et lite/tools.html) :
 *   { title, createdAt, summary, explain: [texte], legend: [{ level, label, text }], filters: [{ id, label, count }],
 *     bulk: [{ tool, action, label, confirm }], empty, items: [{
 *       id, filter, title, badge: { level, text }, sections: [{ label, text | list }], parts: [{ title, meta, kept, tracks }],
 *       actions: [{ tool, action, fields, label, confirm, kind }], done }] }
 */
const i18n = require('./i18n');
/** Noms affichés d'une sélection (« album », « albums », « l'album »), dans la langue du site. */
const selNames = (kind) => ({ one: i18n.t(`tools.sel_${kind}_one`), many: i18n.t(`tools.sel_${kind}_many`), theOne: i18n.t(`tools.sel_${kind}_the`) });
const path = require('path');
const fs = require('fs-extra');
const { arrange, choices } = require('./splitMerge');

const ROOT_DIR = path.join(__dirname, '..');
const SPLIT_DIR = path.join(ROOT_DIR, 'data', 'split-albums');
const HEALTH_DIR = process.env.LIBRARY_HEALTH_DIR || path.join(ROOT_DIR, 'data', 'library-health');

/** Texte entre guillemets, à la manière de la langue (« … » avec espaces insécables, “…”). */
const quote = (s) => i18n.t('results.quote_x', s);
/** Textes de la vue « Résultats » (clés results.*) ; N : avec pluriel (.one / .other). */
const T = (k, ...a) => i18n.t(`results.${k}`, ...a);
const N = (k, n, ...a) => i18n.n(`results.${k}`, n, ...a);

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
  if (c === undefined) return T('ch_shorter');
  if (c === '\'') return T('ch_straight_apos');
  if (/[’‘ʼ]/.test(c)) return T('ch_curly_apos_x', c);
  if (c === ' ') return T('ch_space');
  if (c === '\u00a0') return T('ch_nbsp');
  if (/[\u200b-\u200d\ufeff]/.test(c)) return T('ch_invisible');
  if (/[\u0300-\u036f]/.test(c)) return T('ch_combining');
  if (c.normalize('NFD') !== c) return T('ch_precomposed_x', c);
  return T('ch_code_x_x', c, c.codePointAt(0).toString(16).toUpperCase().padStart(4, '0'));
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
    const what = sameDir ? T('sp_what_one_dir_x', parts.length)
      : !crowded.length ? N('sp_what_dirs', dirs) : crowded.length > 1 ? N('sp_what_dirs_crowded_many', dirs) : N('sp_what_dirs_crowded_one', dirs, crowded[0]);
    const causes = [];
    const years = [...new Set(parts.map((p) => p.year).filter(Boolean))];
    if (years.length > 1) causes.push(T('sp_cause_year_x', years.join(', ')));
    const artists = [...new Set(parts.map((p) => p.albumartist).filter(Boolean))];
    if (new Set(artists.map(norm)).size > 1) causes.push(T('sp_cause_artist_x', artists.map(quote).join(', ')));
    const spellings = [...new Set(parts.map((p) => p.album))];
    if (spellings.length > 1) causes.push(T('sp_cause_name_x', spellings.map(quote).join(', ')));
    const singles = parts.filter((p) => p.single).reduce((n, p) => n + p.count, 0);
    if (singles) causes.push(N('sp_cause_singles', singles));
    if (new Set(parts.map((p) => p.mb_albumid).filter(Boolean)).size > 1) causes.push(T('sp_cause_mb'));
    if (new Set(parts.map((p) => Boolean(p.comp))).size > 1) causes.push(T('sp_cause_comp'));

    // Outil pour les doublons laissés : même nom d'album -> « Doublons de qualité » ; deux éditions -> « Doublons de morceaux »
    const dupTool = new Set(parts.map((p) => norm(p.album))).size > 1 ? T('sp_duptool_songs') : T('sp_duptool_quality');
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
      why.push(T(sameCover ? 'sp_why_safe_cover' : 'sp_why_safe'));
      if (years.length > 1) why.push(T('sp_why_year_same_cover'));
    } else {
      for (const c of conflicts.slice(0, 3)) why.push(T('sp_why_conflict_x_x_x', c.n, quote(c.a), quote(c.b)));
      if (dupTitles.length) why.push(N('sp_why_dup_titles', dupTitles.length, `${dupTitles.slice(0, 3).map(quote).join(', ')}${dupTitles.length > 3 ? '…' : ''}`, dupTool));
      const editions = [...new Set(parts.map((p) => p.album))];
      if (new Set(editions.map(norm)).size > 1) why.push(T('sp_why_editions_x', editions.map(quote).join(', ')));
      if (years.length > 1 && !sameCover) why.push(T('sp_why_years_x', years.join(', ')));
    }

    // Si on réunit : structuré (dossier gardé, ce qui bouge dossier par dossier, informations appliquées)
    const target = g.target;
    const hintOf = lookAlikes(parts.map((p) => rel(p.dir) || T('sp_root')));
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
        dir, label: rel(dir) || T('sp_root'), hint: hintOf.get(rel(dir) || T('sp_root')) || '',
        moves: [...byDir].map(([d, count]) => ({ count, dir: d === a.main.dir ? null : withHint(rel(d)),
          text: d === a.main.dir ? N('sp_move_here', count) : N('sp_move_there', count) })),
        dupes: a.others.reduce((n, o) => n + o.items.filter((it) => a.duplicates.includes(it.id)).length, 0),
        info: { album: a.target.album || '', albumartist: a.target.albumartist || '', year: a.target.year ? String(a.target.year) : '' }
      };
    };
    const merge = {
      key: g.key,
      keptDir: g.main.dir,
      choices: choices(g).map(mergeFor),
      notes: [T('sp_note_rename'), T('sp_note_emptied'), T('sp_note_scan'), T('sp_note_undo')]
    };
    const kept = merge.choices[0];
    const after = kept.moves.length
      ? N('sp_after_moving', moving, quote(kept.label))
      : T('sp_after_nothing');

    // Déjà réuni et revenu : pourquoi (doublons laissés, même album dans plusieurs dossiers, autre)
    let again = null;
    if (g.again && !g.done) {
      const when = new Date(g.again).toLocaleString(i18n.localeOf(i18n.current()), { dateStyle: 'short', timeStyle: 'short' });
      const sameAlbum = parts.some((p) => p.albumId) && new Set(parts.map((p) => p.albumId).filter(Boolean)).size === 1 && parts.every((p) => p.albumId);
      const ghostsHere = parts.reduce((n, p) => n + p.items.filter((it) => it.missing).length, 0);
      again = ghostsHere ? N('sp_again_ghosts', ghostsHere, when)
        : g.duplicates.length ? N('sp_again_dupes', g.duplicates.length, when, dupTool)
          : sameAlbum ? T('sp_again_samealbum_x', when) : T('sp_again_other_x', when);
    }
    const ghosts = parts.reduce((n, p) => n + p.items.filter((it) => it.missing).length, 0);
    const trackList = (p) => p.items.slice().sort((a, b) => (a.disc - b.disc) || (a.track - b.track)).map((it) => `${it.track ? String(it.track).padStart(2, '0') : '–'}  ${it.title}${it.missing ? `   ${T('sp_track_no_file')}` : g.duplicates.includes(it.id) ? `   ${T('sp_track_dupe')}` : ''}`);
    const safe = g.status === 'sûr';
    return {
      id: g.key, filter: g.done ? 'done' : safe ? 'safe' : 'check', again: Boolean(again),
      title: `${g.artist} — ${g.album}${g.year ? ` (${g.year})` : ''}`,
      badge: g.done ? { level: 'done', text: T('sp_badge_done') } : safe ? { level: 'ok', text: T('sp_badge_safe') } : { level: 'warn', text: T('sp_badge_check') },
      sections: [
        ...(again ? [{ label: T('sp_label_again'), text: again }] : []),
        { label: T('sp_label_what'), text: [what, causes.length ? T('sp_causes_x', causes.join(T('sp_causes_sep'))) : '', ghosts ? N('sp_ghosts', ghosts) : ''].filter(Boolean).join(' ') },
        { label: T(safe ? 'sp_label_why_safe' : 'sp_label_why_check'), list: why },
        ...(g.done ? [] : [{ label: T('sp_label_if_merge'), merge }])
      ],
      // Une ligne par DOSSIER (plusieurs parties dans un même dossier sont regroupées)
      parts: [...perDir.keys()].map((dir) => {
        const inDir = parts.filter((p) => p.dir === dir);
        const count = inDir.reduce((n, p) => n + p.count, 0);
        const years = [...new Set(inDir.map((p) => p.year).filter(Boolean))];
        const artistsHere = [...new Set(inDir.map((p) => p.albumartist).filter((a) => a && a !== target.albumartist))];
        return {
          dir, title: rel(dir) || T('sp_root'), hint: hintOf.get(rel(dir) || T('sp_root')) || '',
          meta: [N('h_tracks', count), inDir.length > 1 ? T('sp_meta_counted_x', inDir.length) : null, inDir.some((p) => p.single) ? T('sp_meta_singles') : null,
            years.join(', ') || null, artistsHere.length ? T('sp_meta_artist_x', artistsHere.join(', ')) : null, T(inDir.some((p) => p.cover) ? 'sp_meta_cover' : 'sp_meta_no_cover')].filter(Boolean).join(' · '),
          kept: dir === g.main.dir,
          tracks: inDir.flatMap((p) => trackList(p)).sort()
        };
      }),
      selectable: !g.done, // case à cocher (réunir plusieurs albums d'un coup)
      actions: g.done ? [] : [{
        tool: 'split-albums', action: 'apply-group', fields: { group: g.key }, kind: 'write',
        label: T(safe ? 'sp_merge' : 'sp_merge_anyway'), warn: !safe, // warn : bouton d'avertissement (couleur), quelle que soit la langue
        confirm: T(safe ? 'sp_merge_confirm_x_x' : 'sp_merge_anyway_confirm_x_x', quote(`${g.artist} — ${g.album}`), after)
      }],
      done: Boolean(g.done)
    };
  });
  const count = (f) => items.filter((i) => i.filter === f).length;
  return {
    title: T('sp_title'), createdAt: plan.createdAt,
    summary: items.length ? N('sp_summary', items.length) : T('sp_none'),
    explain: [T('sp_explain_1'), T('sp_explain_2')],
    legend: [
      { level: 'ok', label: T('sp_badge_safe'), text: T('sp_legend_safe') },
      { level: 'warn', label: T('sp_badge_check'), text: T('sp_legend_check') }
    ],
    filters: [{ id: 'all', label: T('filter_all'), count: items.length }, { id: 'safe', label: T('sp_filter_safe'), count: count('safe') }, { id: 'check', label: T('sp_badge_check'), count: count('check') },
      ...(items.some((i) => i.again) ? [{ id: 'again', label: T('sp_filter_again'), count: items.filter((i) => i.again).length }] : []),
      ...(count('done') ? [{ id: 'done', label: T('sp_filter_done'), count: count('done') }] : [])],
    // Albums cochés : réunis d'un coup (« Réunir les N albums cochés »)
    selection: { tool: 'split-albums', action: 'apply-groups', field: 'groups', ...selNames('album'), verb: i18n.t('tools.sel_verb_merge'),
      plan: [T('sp_plan_1'), T('sp_plan_2'), T('sp_plan_3')] },
    bulk: [],
    empty: T('sp_empty'),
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
    const nd = d.dirs.length;
    return {
      title: T('h_untracked_title'),
      summary: d.files ? N('h_untracked_summary', d.files, N('h_in_x_folders', nd)) : T('h_untracked_none'),
      explain: [T('h_untracked_explain_1'), T('h_untracked_explain_2')],
      bulk: nd ? [{ tool: 'health-untracked', action: 'apply', label: N('h_untracked_bulk', nd), confirm: T('h_untracked_bulk_confirm'),
        plan: [N('h_untracked_plan_1', nd), T('h_untracked_plan_2')] }] : [],
      items: d.dirs.map((x) => ({ id: x.dir, title: rel(x.dir), badge: { level: 'warn', text: N('h_files', x.count) },
        actions: [{ tool: 'beet-import', action: 'apply', fields: { dir: x.dir }, kind: 'write', label: T('h_untracked_import_one'), confirm: T('h_untracked_import_one_confirm', rel(x.dir)) }] }))
    };
  },
  async ghosts(d, rel) {
    const kept = d.items.filter((it) => it.inTrash).length;
    const removable = d.items.length - kept;
    return {
      title: T('h_ghosts_title'),
      summary: d.items.length ? N('h_ghosts_summary', d.items.length) : T('h_ghosts_none'),
      explain: [T('h_ghosts_explain_1'), T('h_ghosts_explain_2')],
      bulk: removable ? [{ tool: 'health-ghosts', action: 'apply', label: N('h_ghosts_bulk', removable), confirm: T('h_ghosts_bulk_confirm'),
        plan: [N('h_ghosts_plan_1', removable), ...(kept ? [N('h_ghosts_plan_kept', kept)] : []), T('h_no_file_touched')] }] : [],
      items: d.items.map((it) => ({ id: String(it.id), title: `${it.artist || '?'} — ${it.title || '?'}`,
        ...(it.inTrash ? { badge: { level: 'info', text: T('h_in_trash') } } : {}),
        sections: [{ text: it.inTrash ? T('h_ghost_in_trash_x', rel(it.path)) : T('h_ghost_expected_x', rel(it.path)) }] }))
    };
  },
  async dupes(d, rel) {
    const q = (it) => `${it.format}${Number(it.bitrate) ? ` ${Math.round(it.bitrate / 1000)}k` : ''}`;
    const groups = d.groups.map((g) => ({ extraRows: [], ghosts: [], restore: [], ...g }));
    const n = groups.reduce((s, g) => s + g.drop.length, 0);
    const r = groups.reduce((s, g) => s + g.restore.length, 0);
    const rows = groups.reduce((s, g) => s + g.extraRows.length + g.ghosts.length, 0);
    const what = [n && N('h_dupes_extra_copies', n), r && N('h_dupes_to_restore', r), rows && N('h_dupes_rows', rows)].filter(Boolean);
    return {
      title: T('h_dupes_title'),
      summary: what.length ? T('h_sentence_x', what.join(T('h_list_sep'))) : T('h_dupes_none'),
      explain: [T('h_dupes_explain_1'), ...(r ? [T('h_dupes_explain_restore')] : []), ...(rows ? [T('h_dupes_explain_rows')] : [])],
      bulk: what.length ? [{
        tool: 'health-dupes', action: 'apply',
        label: n && !r && !rows ? N('h_dupes_bulk_aside', n) : rows && !n && !r ? N('h_dupes_bulk_rows', rows) : r && !n && !rows ? N('h_dupes_bulk_restore', r) : N('h_dupes_bulk_all', groups.length),
        confirm: T('h_dupes_bulk_confirm'),
        plan: [...(n ? [N('h_dupes_plan_aside', n)] : []), ...(r ? [N('h_dupes_plan_restore', r)] : []), ...(rows ? [N('h_dupes_plan_rows', rows)] : []), T('h_nothing_deleted')]
      }] : [],
      items: groups.map((g) => {
        const ref = g.keep || g.restore[0] || g.ghosts[0];
        const list = [
          ...(g.keep ? [T('h_dupes_kept_x_x', q(g.keep), rel(g.keep.path))] : []),
          ...g.drop.map((x) => T('h_dupes_aside_x_x', q(x), rel(x.path))),
          ...g.restore.map((x) => T('h_dupes_restored_x', rel(x.path))),
          ...(g.extraRows.length ? [N('h_dupes_extra_rows', g.extraRows.length)] : []),
          ...g.ghosts.map((x) => T('h_dupes_ghost_x', rel(x.path)))
        ];
        const badge = g.restore.length ? { level: 'warn', text: T('h_dupes_badge_restore') } : g.drop.length ? { level: 'warn', text: N('h_copies', g.drop.length + 1) } : { level: 'info', text: T('h_dupes_badge_rows') };
        return { id: (g.keep || ref).path, title: `${ref.albumartist || ref.artist} — ${ref.title}`, badge, sections: [{ list }] };
      })
    };
  },
  async songs(d, rel) {
    const KIND = { album: T('h_kind_album'), single: T('h_kind_single'), compilation: T('h_kind_compilation'), outside: T('h_kind_outside') };
    const dur = (n) => (n ? `${Math.floor(n / 60)}:${String(Math.round(n % 60)).padStart(2, '0')}` : '');
    const quality = (c) => `${c.format || '?'}${c.bitrate ? ` ${Math.round(c.bitrate / 1000)}k` : ''}`;
    const items = d.groups.map((g) => {
      const hasOutside = g.copies.some((c) => c.kind === 'outside');
      const hasComp = g.copies.some((c) => c.kind === 'compilation');
      return {
        id: g.key, filter: hasOutside ? 'outside' : hasComp ? 'comp' : 'all',
        title: `${g.artist || '?'} — ${g.title}`,
        badge: { level: 'warn', text: N('h_copies', g.copies.length) },
        sections: g.lengthGap > 20 ? [{ text: T('h_songs_length_gap_x', g.lengthGap) }] : [],
        copies: g.copies.map((c) => ({
          kind: c.kind, kindLabel: KIND[c.kind],
          album: c.kind === 'outside' ? '' : c.album, year: c.year || '',
          quality: quality(c), length: dur(c.length),
          dir: rel(path.dirname(c.path)), file: path.basename(c.path),
          note: c.kind === 'compilation' ? T('h_songs_note_comp') : c.kind === 'outside' ? T('h_songs_note_outside') : ''
        })),
        selectable: true,
        actions: [{ tool: 'health-songs', action: 'apply-groups', kind: 'write', label: T('h_songs_apply'), needsChoice: true }]
      };
    });
    const n = (f) => items.filter((i) => i.filter === f).length;
    return {
      title: T('h_songs_title'),
      summary: items.length ? N('h_songs_summary', items.length) : T('h_songs_none'),
      explain: [T('h_songs_explain_1'), T('h_songs_explain_2')],
      legend: [
        { level: 'info', label: KIND.album, text: T('h_songs_legend_album') },
        { level: 'info', label: KIND.single, text: T('h_songs_legend_single') },
        { level: 'info', label: KIND.compilation, text: T('h_songs_legend_comp') },
        { level: 'warn', label: KIND.outside, text: T('h_songs_legend_outside') }
      ],
      filters: items.length ? [{ id: 'all', label: T('filter_all'), count: items.length }, ...(n('outside') ? [{ id: 'outside', label: T('h_songs_filter_outside'), count: n('outside') }] : []), ...(n('comp') ? [{ id: 'comp', label: T('h_songs_filter_comp'), count: n('comp') }] : [])] : [],
      selection: { tool: 'health-songs', action: 'apply-groups', field: 'groups', ...selNames('track'), verb: i18n.t('tools.sel_verb_apply_choices'), copies: true,
        plan: [T('h_songs_plan_1'), T('h_songs_plan_2'), T('h_nothing_deleted')] },
      bulk: [],
      items
    };
  },
  async tags(d, rel) {
    // Un morceau par carte (au plus MAX_TAG_CARDS), champs pré-remplis : corrigé ici (beet modify), ou ignoré
    const KINDS = { artiste: 'artist', titre: 'title', 'titre générique': 'generic', album: 'album', numéro: 'track', année: 'year' };
    const byId = new Map();
    for (const [k, list] of Object.entries(d.problems || {})) for (const it of list) {
      const id = String(it.id);
      if (!byId.has(id)) byId.set(id, { it, kinds: [] });
      byId.get(id).kinds.push(KINDS[k] || k);
    }
    const fixed = new Set((d.fixed || []).map(String)); const skipped = new Set((d.skipped || []).map(String));
    const serious = (k) => ['artist', 'title', 'generic'].includes(k);
    const all = [...byId.values()].sort((a, b) => Number(b.kinds.some(serious)) - Number(a.kinds.some(serious)) || String(a.it.path).localeCompare(String(b.it.path)));
    const MAX_TAG_CARDS = 300;
    const items = all.slice(0, MAX_TAG_CARDS).map(({ it, kinds }) => {
      const id = String(it.id); const done = fixed.has(id); const left = skipped.has(id);
      const value = (f) => (f === 'title' && kinds.includes('generic') ? it.title : (it[f] && !/^0+$/.test(String(it[f])) ? it[f] : ''));
      return {
        id, filter: done ? 'done' : left ? 'kept' : kinds.some(serious) ? 'serious' : 'minor',
        title: rel(it.path),
        badge: done ? { level: 'done', text: i18n.t('results.tag_badge_applied') } : left ? { level: 'done', text: i18n.t('results.tag_badge_skipped') }
          : { level: kinds.some(serious) ? 'warn' : 'info', text: kinds.map((k) => i18n.t(`results.tags_missing_${k}`)).join(' · ') },
        sections: done || left ? [] : [
          { label: i18n.t('results.tags_fill_here'), form: ['artist', 'title', 'album', 'albumartist', 'track', 'year'].map((f) => ({ name: f, label: i18n.t(`results.tag_${f}`), value: value(f) })) }
        ],
        parts: [], selectable: false, done: done || left,
        actions: done || left ? [] : [
          { tool: 'health-tags', action: 'fix-tags', kind: 'write', form: true, label: i18n.t('results.tag_apply_typed'), confirm: i18n.t('results.tags_confirm_fix') },
          { tool: 'health-tags', action: 'skip-tags', fields: { groups: JSON.stringify([id]) }, kind: 'write', label: i18n.t('results.tag_skip'), confirm: i18n.t('results.tag_confirm_skip_x', rel(it.path)) }
        ]
      };
    });
    const count = (f) => items.filter((i) => i.filter === f).length;
    const counts = Object.entries(d.problems || {}).filter(([, l]) => l.length).map(([k, l]) => i18n.t('results.label_value_x_x', i18n.t(`results.tags_missing_${KINDS[k] || k}`), l.length));
    return {
      title: i18n.t('results.tags_title'),
      summary: counts.length ? counts.join(' · ') : i18n.t('results.tags_all_good'),
      explain: [i18n.t('results.tags_explain_1'), i18n.t('results.tags_explain_2'), ...(all.length > MAX_TAG_CARDS ? [i18n.t('results.tags_only_first_x', MAX_TAG_CARDS, all.length)] : [])],
      legend: [{ level: 'warn', label: i18n.t('results.tags_serious'), text: i18n.t('results.tags_serious_text') }, { level: 'info', label: i18n.t('results.tags_minor'), text: i18n.t('results.tags_minor_text') }],
      filters: [{ id: 'all', label: i18n.t('results.filter_all'), count: items.length }, { id: 'serious', label: i18n.t('results.tags_serious'), count: count('serious') }, { id: 'minor', label: i18n.t('results.tags_minor'), count: count('minor') },
        ...(count('done') ? [{ id: 'done', label: i18n.t('results.tag_badge_applied'), count: count('done') }] : []),
        ...(count('kept') ? [{ id: 'kept', label: i18n.t('results.tag_badge_skipped'), count: count('kept') }] : [])],
      bulk: (d.fixed || []).length ? [{ tool: 'health-tags', action: 'undo-tags', label: i18n.t('tools.act_undo_tags'), confirm: i18n.t('tools.confirm_undo_tags') }] : [],
      empty: i18n.t('results.tags_all_good'),
      items
    };
  },
  async covers(d, rel) {
    const na = d.albums.length;
    return {
      title: T('h_covers_title'),
      summary: na ? N('h_covers_summary', na) : T('h_covers_none'),
      explain: [T('h_covers_explain_1'), T('h_covers_explain_2')],
      bulk: na ? [{ tool: 'health-covers', action: 'apply', label: N('h_covers_bulk', na), confirm: T('h_covers_bulk_confirm'),
        plan: [N('h_covers_plan_1', na), T('h_covers_plan_2')] }] : [],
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
      badge: { level: 'warn', text: N('h_inc_missing_x_of_x', a.missing.length, a.total) },
      sections: [{ text: T('h_inc_have_x_x_x', a.have, a.source === 'deezer' ? 'Deezer' : 'MusicBrainz', rel(a.dir)) }],
      // Morceaux manquants, à cocher un par un (ou tous avec la case de l'album)
      tracks: a.missing.map((m) => ({ label: `${pos(a, m)}. ${m.title}`, artist: a.artist, title: m.title, album: a.album })),
      selectable: true
    }));
    const n = (f) => items.filter((i) => i.filter === f).length;
    const notes = [st.notfound && N('h_inc_notfound', st.notfound), st.unsure && N('h_inc_unsure', st.unsure),
      st.comp && N('h_inc_comp', st.comp), st.errors && N('h_inc_errors', st.errors)].filter(Boolean);
    return {
      title: T('h_inc_title'),
      summary: items.length ? T('h_inc_summary_x_x', N('h_inc_albums', items.length), N('h_inc_tracks', tracks)) : T('h_inc_none'),
      explain: [T('h_inc_explain_1'), T('h_inc_explain_2'), ...(notes.length ? [T('h_sentence_x', notes.join(T('h_notes_sep')))] : [])],
      legend: [],
      filters: items.length ? [{ id: 'all', label: T('filter_all'), count: items.length }, ...(n('few') && n('many') ? [{ id: 'few', label: T('h_inc_filter_few'), count: n('few') }, { id: 'many', label: T('h_inc_filter_many'), count: n('many') }] : [])] : [],
      selection: { tracks: true, download: true, ...selNames('track'), verb: i18n.t('tools.sel_verb_send_batch') },
      bulk: [],
      items
    };
  },
  async zerofiles(d, rel) {
    const n = d.files.length;
    // Raison écrite par le script (français) : « vide, 0 octet » ou « rempli de zéros (taille) »
    const reasonOf = (r) => (String(r).startsWith('vide') ? T('h_zero_empty') : T('h_zero_zeros_x', (/\(([^)]*)\)/.exec(r) || [])[1] || ''));
    return {
      title: T('h_zero_title'),
      summary: n ? N('h_zero_summary', n) : T('h_zero_none'),
      explain: [T('h_zero_explain_1'), T('h_zero_explain_2')],
      bulk: n ? [{ tool: 'health-zerofiles', action: 'apply', label: N('h_zero_bulk', n), confirm: T('h_zero_bulk_confirm'),
        plan: [N('h_zero_plan_1', n), T('h_zero_plan_2'), T('h_nothing_deleted')] }] : [],
      items: d.files.map((x) => ({ id: x.path, title: rel(x.path), badge: { level: 'warn', text: String(x.reason).startsWith('vide') ? T('h_zero_badge_empty') : T('h_zero_badge_zeros') },
        sections: [{ text: T(x.ids.length ? 'h_zero_known_x' : 'h_zero_unknown_x', reasonOf(x.reason)) }] }))
    };
  },
  async serverdupes(d) {
    const label = d.label || T('h_sd_the_server');
    const plexy = d.server === 'plex';
    return {
      title: T('h_sd_title_x', label), serverLabel: label,
      summary: d.groups.length ? N('h_sd_summary', d.groups.length, label) : T('h_sd_none_x', label),
      explain: [T('h_sd_explain_1_x', label), T('h_sd_explain_2')],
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
        const and = T('h_and');
        const rescan = T(plexy ? 'h_sd_rescanned_merged_x' : 'h_sd_rescanned_x', label);
        let what; let todo; let actions;
        let pick = null;
        if (!diffArtists && titles.length > 1) {
          what = T('h_sd_what_titles_x_x', titles.map(quote).join(and), label);
          if (g.beets && g.beets.length) {
            todo = T('h_sd_todo_pick_x', rescan);
            pick = { artist: artists[0] || g.artist, titles, beets: g.beets, orphans: g.orphans || [], fiches: g.fiches.map((f) => ({ id: f.id, album: f.album, year: f.year || null, tracks: f.tracks || 0 })) };
            actions = [{ tool: 'server-doublons', action: 'reunir', kind: 'write', pick: true, label: T('h_sd_pick') }];
          } else {
            todo = g.beetsError ? T('h_sd_beets_error_x', g.beetsError) : g.beets ? T('h_sd_beets_unknown') : T('h_sd_rerun_old');
            actions = [];
          }
        } else if (diffArtists) {
          what = T('h_sd_what_artists_x_x', artists.map(quote).join(and), label);
          todo = T(plexy ? 'h_sd_todo_artist_plex' : 'h_sd_todo_artist');
          actions = ranked.map((keep) => ({ tool: 'server-doublons', action: 'harmoniser', kind: 'write', fields: { album: g.album, keep, others: artists.filter((x) => x !== keep).join('|||') },
            label: T('h_sd_keep_x', keep), confirm: T('h_sd_keep_confirm_x_x_x', g.album, keep, rescan) }));
        } else if (sameDir) {
          what = T('h_sd_what_samedir');
          todo = T('h_sd_todo_rewrite');
          actions = [{ tool: 'server-doublons', action: 'reecrire', kind: 'write', fields: { album: g.album }, label: T('h_sd_rewrite'), confirm: T('h_sd_rewrite_confirm_x_x', g.album, label) }];
        } else if (plexy && empty === g.fiches.length) {
          what = T('h_sd_what_empty');
          todo = T('h_sd_todo_empty');
          actions = [{ tool: 'server-entretien', action: 'run', fields: { task: 'corbeille' }, kind: 'write', label: T('h_sd_empty_trash'), confirm: T('h_sd_empty_trash_confirm') },
            { tool: 'server-entretien', action: 'run', fields: { task: 'nettoyer' }, kind: 'write', label: T('h_sd_clean'), confirm: T('h_sd_clean_confirm') }];
        } else {
          what = empty ? T('h_sd_what_dirs_empty_x', N('h_sd_empty_fiches', empty)) : T('h_sd_what_dirs');
          todo = plexy ? T('h_sd_todo_split_plex') : T('h_sd_todo_split_x', label);
          actions = [{ tool: 'split-albums', action: 'scan', fields: { only: g.artist }, kind: 'read', label: T('h_sd_scan_split'), confirm: T('h_sd_scan_split_confirm_x', g.artist) },
            ...(plexy ? [{ tool: 'plex-merge', action: 'apply-artist', fields: { artist: g.artist }, kind: 'write', label: T('h_sd_merge'), confirm: T('h_sd_merge_confirm_x', g.artist) }] : []),
            ...(plexy && empty ? [{ tool: 'server-entretien', action: 'run', fields: { task: 'corbeille' }, kind: 'write', label: T('h_sd_empty_trash'), confirm: T('h_sd_empty_trash_confirm') }] : [])];
        }
        return {
          id: `${g.artist}|${g.album}`, title: `${g.artist} — ${g.album}`, badge: { level: 'warn', text: N('h_sd_fiches', g.fiches.length) },
          sections: [
            { label: T('h_sd_label_fiches'), list: g.fiches.map((f, i) => [T('h_sd_fiche_x', i + 1), f.album ? `${quote(f.album)}${f.year ? ` (${f.year})` : ''}` : (f.year ? `(${f.year})` : ''),
              f.artist ? quote(f.artist) : '', f.tracks ? N('h_tracks', f.tracks) : T('h_no_track'), f.dirs && f.dirs.length ? f.dirs.join(' ; ') : ''].filter(Boolean).join(' · ')) },
            { label: T('h_sd_label_what'), text: what },
            { label: T('h_sd_label_todo'), text: todo }
          ],
          actions,
          ...(pick ? { pick } : {})
        };
      })
    };
  },
  async emptydirs(d, rel) {
    const nd = d.dirs.length;
    return {
      title: T('h_ed_title'),
      summary: nd ? N('h_ed_summary', nd) : T('h_ed_none'),
      explain: [T('h_ed_explain_1'), T('h_ed_explain_2')],
      bulk: nd ? [{ tool: 'health-emptydirs', action: 'apply', label: N('h_ed_bulk', nd), confirm: T('h_ed_bulk_confirm'),
        plan: [N('h_ed_plan_1', nd), T('h_nothing_deleted')] }] : [],
      items: d.dirs.map((x) => ({ id: x.dir, title: rel(x.dir), sections: [{ text: x.files.length ? T('h_ed_contains_x', `${x.files.slice(0, 5).join(', ')}${x.files.length > 5 ? '…' : ''}`) : T('h_ed_empty') }] }))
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
// ---------------------------------------------------------------------------
// Nettoyage des tags : pochettes à remplacer, une carte par album, l'actuelle et la trouvée côte à côte
// ---------------------------------------------------------------------------
const CLEANUP_DIR = path.join(path.dirname(process.env.SETTINGS_FILE || path.join(ROOT_DIR, 'data', 'settings.json')), 'library-cleanup');
/** Notes d'un morceau dans la langue de la page (clés notées par le script ; anciens plans : texte tel quel). */
const whyOf = (e) => (e.why ? e.why.map(([k, ...a]) => i18n.t(`cleanup_note.${k}`, ...a)) : (e.notes || []).map((x) => i18n.tr(x)));
async function libraryCleanup() {
  const names = (await fs.readdir(CLEANUP_DIR).catch(() => [])).filter((n) => /^plan-.*\.json$/.test(n)).sort().reverse();
  if (!names.length) return null;
  const plan = await fs.readJson(path.join(CLEANUP_DIR, names[0])).catch(() => null);
  if (!plan) return null;
  const rel = relTo(plan.root);
  const img = (f) => (f ? `/api/tools/image?path=${encodeURIComponent(f)}` : null);
  // Clé d'album : notée par le script ; analyses plus anciennes : recalculée de la même façon (dossier du morceau)
  const keyOf = (e) => e.coverFix.key || require('crypto').createHash('md5').update(path.dirname(path.resolve(e.file))).digest('hex').slice(0, 12);
  const byKey = new Map();
  for (const e of plan.entries || []) if (e.coverFix) byKey.set(keyOf(e), [...(byKey.get(keyOf(e)) || []), e]);
  // Aperçus : gardés par l'analyse, sinon lus à la demande (image du fichier, pochette trouvée relayée par le serveur)
  const beforeOf = (e) => (e.coverFix.before ? img(e.coverFix.before) : e.coverFix.hash ? `/api/tools/embedded-cover?path=${encodeURIComponent(e.file)}` : null);
  const afterOf = (e) => (e.coverFix.after ? img(e.coverFix.after) : e.coverFix.url ? `/api/tools/remote-cover?u=${encodeURIComponent(e.coverFix.url)}` : null);
  const sent = await fs.readJson(path.join(CLEANUP_DIR, 'pochettes-envoyees.json')).catch(() => ({}));
  const items = [...byKey].map(([key, list]) => {
    const e = list[0]; const t = e.proposed || e.old || {};
    const dir = path.dirname(path.resolve(e.file));
    const mine = sent[dir]; // pochette envoyée à la main pour cet album
    const done = list.every((x) => x.applied);
    const kept = list.every((x) => x.coverChoice === 'keep');
    const probable = list.some((x) => x.status === 'probable');
    const missing = list.every((x) => x.coverFix.missing);
    const tagsToo = list.some((x) => x.changed.length > 1);
    const filter = done || mine ? 'done' : kept ? 'kept' : probable ? 'check' : 'safe';
    const promo = e.coverFix.reason ? list.some((x) => x.coverFix.reason === 'promo') : list.some((x) => /publicitaire/.test((x.notes || []).join(' ')));
    const why = missing ? i18n.t('results.cover_why_missing')
      : e.coverFix.hash && promo ? i18n.t('results.cover_why_promo')
        : i18n.t('results.cover_why_different');
    return {
      id: key, filter,
      title: `${t.albumartist || t.artist || '?'} — ${t.album || t.title || '?'}`,
      badge: mine ? { level: 'done', text: T('cm_badge_sent') } : done ? { level: 'done', text: i18n.t('results.cover_badge_replaced') } : kept ? { level: 'done', text: i18n.t('results.cover_badge_kept') }
        : probable ? { level: 'warn', text: i18n.t('results.cover_badge_check_cover') } : { level: 'ok', text: i18n.t('results.cover_badge_safe') },
      sections: [
        ...(mine ? [{ label: T('cm_label_yours'), coverDir: dir, compare: { before: mine.image ? img(mine.image) : `/api/tools/embedded-cover?path=${encodeURIComponent(mine.file)}`, beforeLabel: T('cm_sent_on_x', new Date(mine.at).toLocaleDateString(i18n.localeOf(i18n.current()))), single: true } }] : []),
        ...(mine ? [] : [{ label: i18n.t('results.cover_label_compare'), compare: { before: beforeOf(e), after: afterOf(e),
          beforeLabel: i18n.t('results.cover_current'), afterLabel: e.coverFix.after || e.coverFix.url ? i18n.t('results.cover_found_x', e.coverFix.source || '?') : i18n.t('results.cover_none_found') } }]),
        ...(done || kept || mine ? [] : [{ label: T('cm_label_upload'), upload: { dir } }]),
        { label: probable ? i18n.t('results.cover_how_to_decide') : i18n.t('results.cover_why'), list: [why, ...(probable ? [i18n.t('results.cover_decide_1'), i18n.t('results.cover_decide_2')] : []),
          ...(tagsToo ? [i18n.t('results.cover_tags_too')] : [])] },
        { label: i18n.t('results.cover_folder'), text: `${rel(path.dirname(e.file)) || '(racine)'} · ${i18n.n('results.cover_count_tracks', list.length)}` }
      ],
      parts: [],
      selectable: !done && !kept,
      actions: done || kept ? [] : [
        { tool: 'library-cleanup', action: 'covers-replace', fields: { groups: JSON.stringify([key]) }, kind: 'write', label: i18n.t('results.cover_replace'), warn: probable,
          confirm: i18n.t(e.coverFix.after ? 'results.cover_confirm_replace_x' : 'results.cover_confirm_remove_x', `${t.albumartist || t.artist || '?'} — ${t.album || t.title || '?'}`) },
        { tool: 'library-cleanup', action: 'covers-keep', fields: { groups: JSON.stringify([key]) }, kind: 'write', label: i18n.t('results.cover_keep'),
          confirm: i18n.t('results.cover_confirm_keep_x', `${t.albumartist || t.artist || '?'} — ${t.album || t.title || '?'}`) }
      ],
      done: done || kept
    };
  });
  // Morceaux « à vérifier » (tags) : tags actuels → proposés, appliquer ou ignorer un par un
  const crypto = require('crypto');
  const tagKey = (file) => `t${crypto.createHash('md5').update(path.resolve(file)).digest('hex').slice(0, 12)}`;
  const FIELDS = [['artist', 'results.tag_artist'], ['title', 'results.tag_title'], ['album', 'results.tag_album'], ['albumartist', 'results.tag_albumartist'], ['year', 'results.tag_year'], ['track', 'results.tag_track']];
  const form = (t, required) => [['artist', 'results.tag_artist'], ['title', 'results.tag_title'], ['album', 'results.tag_album'], ['albumartist', 'results.tag_albumartist'], ['year', 'results.tag_year'], ['track', 'results.tag_track']]
    .map(([name, label]) => ({ name, label: i18n.t(label), value: t && t[name] != null && t[name] !== 0 ? String(t[name]) : '', required: required.includes(name) }));
  const guess = (file) => { const b = path.basename(file, path.extname(file)).replace(/^\d+[\s.-]+/, ''); const m = b.split(/\s+-\s+/); return m.length > 1 ? { artist: m[0], title: m.slice(1).join(' - ') } : { title: b }; };
  const fmtSize = (f) => { try { const st = fs.statSync(f); return `${path.extname(f).slice(1).toUpperCase()} · ${(st.size / 1048576).toFixed(1)} ${i18n.t('results.mb')}`; } catch (e) { return path.extname(f).slice(1).toUpperCase(); } };
  for (const e of (plan.entries || []).filter((x) => !x.coverFix && (x.status === 'à vérifier' || x.status === 'non identifié' || x.status === 'doublon'))) {
    const key = tagKey(e.file);
    const done = Boolean(e.applied); const skipped = Boolean(e.skipped);
    const kind = e.status === 'doublon' ? 'dupe' : e.status === 'non identifié' ? 'unknown' : 'tags';
    const title = rel(e.file) || e.file;
    const badge = done ? { level: 'done', text: i18n.t(kind === 'dupe' ? 'results.dupe_badge_aside' : 'results.tag_badge_applied') }
      : skipped ? { level: 'done', text: i18n.t(kind === 'dupe' ? 'results.dupe_badge_kept' : 'results.tag_badge_skipped') }
        : { level: 'warn', text: i18n.t(kind === 'dupe' ? 'results.dupe_filter' : kind === 'unknown' ? 'results.unknown_filter' : 'results.cover_badge_check') };
    const base = { id: key, filter: done ? 'done' : skipped ? 'kept' : kind, title, badge, parts: [], selectable: false, done: done || skipped };
    const skip = { tool: 'library-cleanup', action: 'tags-skip', fields: { groups: JSON.stringify([key]) }, kind: 'write', label: i18n.t(kind === 'dupe' ? 'results.dupe_keep_both' : 'results.tag_skip'), confirm: i18n.t('results.tag_confirm_skip_x', title) };
    const fill = { tool: 'library-cleanup', action: 'tags-fill', kind: 'write', form: true, required: ['artist', 'title'], label: i18n.t('results.tag_apply_typed'), confirm: i18n.t('results.tag_confirm_fill') };
    if (kind === 'dupe') {
      items.push({ ...base, sections: [
        { label: i18n.t('results.dupe_this_copy'), text: `${title} · ${fmtSize(e.file)}` },
        { label: i18n.t('results.dupe_already'), text: e.duplicateOf ? `${rel(e.duplicateOf) || e.duplicateOf} · ${fmtSize(e.duplicateOf)}` : whyOf(e).join(' ') },
        { label: i18n.t('results.cover_how_to_decide'), list: [i18n.t('results.dupe_decide_1'), i18n.t('results.dupe_decide_2')] }
      ],
      actions: done || skipped ? [] : [
        { tool: 'library-cleanup', action: 'dupes-aside', fields: { groups: JSON.stringify([key]) }, kind: 'write', label: i18n.t('results.dupe_aside'), confirm: i18n.t('results.dupe_confirm_aside_x', title) }, skip] });
      continue;
    }
    if (kind === 'unknown') {
      items.push({ ...base, sections: [
        { label: i18n.t('results.unknown_why'), list: [i18n.t('results.unknown_why_1'), ...whyOf(e)] },
        { label: i18n.t('results.unknown_type'), form: form({ ...guess(e.file), ...Object.fromEntries(Object.entries(e.old || {}).filter(([, v]) => v)) }, ['artist', 'title']) },
        { label: i18n.t('results.cover_how_to_decide'), list: [i18n.t('results.unknown_decide_1'), i18n.t('results.unknown_decide_2')] }
      ], actions: done || skipped ? [] : [fill, skip] });
      continue;
    }
    const diff = FIELDS.filter(([k]) => String(e.old?.[k] ?? '') !== String(e.proposed[k] ?? '')).map(([k, label]) => i18n.t('results.tag_diff_x_x_x', i18n.t(label), e.old?.[k] || '—', e.proposed[k] || '—'));
    const name = `${e.proposed.artist || '?'} — ${e.proposed.title || '?'}`;
    items.push({ ...base, sections: [
      { label: i18n.t('results.tag_label_changes'), list: diff.length ? diff : [i18n.t('results.tag_no_change')] },
      { label: i18n.t('results.tag_label_why'), list: [...whyOf(e), ...(e.typed ? [i18n.t('results.tag_typed_by_hand')] : []), ...(e.sources?.length ? [i18n.t('results.tag_sources_x', e.sources.join(', '))] : [])] },
      { label: i18n.t('results.tag_label_where'), text: e.preview || '' },
      { label: i18n.t('results.tag_fix_here'), form: form(e.proposed, ['artist', 'title']) },
      { label: i18n.t('results.cover_how_to_decide'), list: [i18n.t('results.tag_decide_1'), i18n.t('results.tag_decide_2b')] }
    ],
    actions: done || skipped ? [] : [
      { tool: 'library-cleanup', action: 'tags-apply', fields: { groups: JSON.stringify([key]) }, kind: 'write', label: i18n.t('results.tag_apply'), warn: true, confirm: i18n.t('results.tag_confirm_apply_x', name) },
      { ...fill, label: i18n.t('results.tag_apply_corrected') }, skip] });
  }
  const count = (f) => items.filter((i) => i.filter === f).length;
  return {
    title: i18n.t('results.cover_title'), createdAt: plan.createdAt,
    summary: items.length ? [count('check') + count('safe') ? i18n.n('results.cover_summary', count('check') + count('safe')) : '', count('tags') ? i18n.n('results.tag_summary', count('tags')) : '', count('unknown') ? i18n.n('results.unknown_summary', count('unknown')) : '', count('dupe') ? i18n.n('results.dupe_summary', count('dupe')) : ''].filter(Boolean).join(' ') || i18n.t('results.all_decided') : i18n.t('results.cover_empty'),
    explain: [i18n.t('results.cover_explain_1'), i18n.t('results.cover_explain_2')],
    legend: [{ level: 'ok', label: i18n.t('results.cover_badge_safe'), text: i18n.t('results.cover_legend_safe') },
      { level: 'warn', label: i18n.t('results.cover_badge_check_cover'), text: i18n.t('results.cover_legend_check') },
      ...(count('tags') ? [{ level: 'warn', label: i18n.t('results.tag_filter'), text: i18n.t('results.tag_legend') }] : []),
      ...(count('unknown') ? [{ level: 'warn', label: i18n.t('results.unknown_filter'), text: i18n.t('results.unknown_legend') }] : []),
      ...(count('dupe') ? [{ level: 'warn', label: i18n.t('results.dupe_filter'), text: i18n.t('results.dupe_legend') }] : [])],
    filters: [{ id: 'all', label: i18n.t('results.filter_all'), count: items.length },
      ...(count('check') ? [{ id: 'check', label: i18n.t('results.cover_badge_check_cover'), count: count('check') }] : []),
      ...(count('safe') ? [{ id: 'safe', label: i18n.t('results.cover_badge_safe'), count: count('safe') }] : []),
      ...(count('tags') ? [{ id: 'tags', label: i18n.t('results.tag_filter'), count: count('tags') }] : []),
      ...(count('unknown') ? [{ id: 'unknown', label: i18n.t('results.unknown_filter'), count: count('unknown') }] : []),
      ...(count('dupe') ? [{ id: 'dupe', label: i18n.t('results.dupe_filter'), count: count('dupe') }] : []),
      ...(count('done') ? [{ id: 'done', label: i18n.t('results.filter_done'), count: count('done') }] : []),
      ...(count('kept') ? [{ id: 'kept', label: i18n.t('results.filter_left'), count: count('kept') }] : [])],
    selection: { tool: 'library-cleanup', action: 'covers-replace', field: 'groups', ...selNames('album'), verb: i18n.t('results.cover_verb_replace'),
      plan: [i18n.t('results.cover_plan_1'), i18n.t('results.cover_plan_2')] },
    bulk: [],
    empty: i18n.t('results.cover_empty'),
    items
  };
}

// ---------------------------------------------------------------------------
// Audit des albums : albums « à vérifier à la main » (artiste inconnu, album non confirmé…), à compléter ou laisser
// ---------------------------------------------------------------------------
const AUDIT_DIR = process.env.LIBRARY_AUDIT_DIR || path.join(ROOT_DIR, 'data', 'library-audit');
async function libraryAudit() {
  const names = (await fs.readdir(AUDIT_DIR).catch(() => [])).filter((n) => /^plan-.*\.json$/.test(n)).sort().reverse();
  if (!names.length) return null;
  const plan = await fs.readJson(path.join(AUDIT_DIR, names[0])).catch(() => null);
  if (!plan) return null;
  const rel = relTo(plan.root);
  const fixable = (plan.albums || []).filter((a) => a.status === 'fix' || a.status === 'fix-paths').length;
  const items = (plan.albums || []).filter((a) => /^review/.test(a.status)).map((a) => {
    const done = a.status === 'review-done'; const skipped = a.status === 'review-skipped';
    const one = a.files.length === 1;
    const first = a.files[0] ? a.files[0].from : '';
    const guessTitle = path.basename(first, path.extname(first)).replace(/^\s*(?:\d+[-.])?\d{1,3}\s*[-._)]*\s*/, '');
    const reason = a.reasonCode ? i18n.t(`results.audit_reason_${a.reasonCode}`) : a.reason;
    const fields = [
      ...(one ? [{ name: 'artist', label: i18n.t('results.tag_artist'), value: a.albumartist || '', required: true }, { name: 'title', label: i18n.t('results.tag_title'), value: guessTitle }] : []),
      { name: 'albumartist', label: i18n.t('results.tag_albumartist'), value: a.albumartist || '', required: !one },
      { name: 'album', label: i18n.t(one ? 'results.audit_album_or_empty' : 'results.tag_album'), value: a.album || '' },
      { name: 'year', label: i18n.t('results.tag_year'), value: '' }
    ];
    return {
      id: a.key, filter: done ? 'done' : skipped ? 'kept' : 'check',
      title: a.albumartist || a.album ? `${a.albumartist || '?'} — ${a.album || i18n.t('results.audit_no_album')}` : rel(first),
      badge: done ? { level: 'done', text: i18n.t('results.tag_badge_applied') } : skipped ? { level: 'done', text: i18n.t('results.audit_badge_left') } : { level: 'warn', text: i18n.t('results.audit_badge_check') },
      sections: [
        { label: i18n.t('results.unknown_why'), text: reason },
        { label: i18n.n('results.audit_files', a.files.length), list: [...a.files.slice(0, 20).map((f) => rel(f.from)), ...(a.files.length > 20 ? [i18n.t('results.audit_and_x_more', a.files.length - 20)] : [])] },
        ...(done || skipped ? [] : [{ label: i18n.t('results.audit_type'), form: fields }, { label: i18n.t('results.cover_how_to_decide'), list: [i18n.t('results.audit_decide_1'), i18n.t('results.audit_decide_2')] }])
      ],
      parts: [], selectable: false, done: done || skipped,
      actions: done || skipped ? [] : [
        { tool: 'library-audit', action: 'review-fill', kind: 'write', form: true, required: one ? ['artist'] : ['albumartist'], label: i18n.t('results.tag_apply_typed'), confirm: i18n.t('results.audit_confirm_fill') },
        { tool: 'library-audit', action: 'review-skip', fields: { groups: JSON.stringify([a.key]) }, kind: 'write', label: i18n.t('results.audit_leave'), confirm: i18n.t('results.audit_confirm_leave') }
      ]
    };
  });
  const count = (f) => items.filter((i) => i.filter === f).length;
  return {
    title: i18n.t('results.audit_title'), createdAt: plan.createdAt || plan.created,
    summary: [count('check') ? i18n.n('results.audit_summary', count('check')) : i18n.t('results.audit_none_left'), fixable ? i18n.n('results.audit_fixable', fixable) : ''].filter(Boolean).join(' '),
    explain: [i18n.t('results.audit_explain_1'), i18n.t('results.audit_explain_2')],
    legend: [{ level: 'warn', label: i18n.t('results.audit_badge_check'), text: i18n.t('results.audit_legend') }],
    filters: [{ id: 'all', label: i18n.t('results.filter_all'), count: items.length }, { id: 'check', label: i18n.t('results.audit_badge_check'), count: count('check') },
      ...(count('done') ? [{ id: 'done', label: i18n.t('results.tag_badge_applied'), count: count('done') }] : []),
      ...(count('kept') ? [{ id: 'kept', label: i18n.t('results.audit_badge_left'), count: count('kept') }] : [])],
    bulk: [], empty: i18n.t('results.audit_empty'), items
  };
}

// ---------------------------------------------------------------------------
// Pochettes : tout ce qui est à revoir au même endroit (pochettes repérées par « Nettoyage des tags », albums sans
// pochette de la santé de la bibliothèque), avec l'envoi de sa propre image
// ---------------------------------------------------------------------------
async function coverManager(profileId) {
  const crypto = require('crypto');
  const keyOf = (file) => crypto.createHash('md5').update(path.dirname(path.resolve(file))).digest('hex').slice(0, 12);
  const names = (await fs.readdir(CLEANUP_DIR).catch(() => [])).filter((n) => /^plan-.*\.json$/.test(n)).sort().reverse();
  const plan = names.length ? await fs.readJson(path.join(CLEANUP_DIR, names[0])).catch(() => null) : null;
  const health = await healthFile('covers', profileId);
  const sent = await fs.readJson(path.join(CLEANUP_DIR, 'pochettes-envoyees.json')).catch(() => ({}));
  const scan = await fs.readJson(path.join(CLEANUP_DIR, 'pochettes-albums.json')).catch(() => null); // analyse de cet outil (fichiers)
  if (!plan && !health && !scan && !Object.keys(sent).length) return null;
  const rel = relTo((scan && scan.root) || (health && health.root) || (plan && plan.root) || '');
  const img = (f) => (f ? `/api/tools/image?path=${encodeURIComponent(f)}` : null);
  const embedded = (f) => `/api/tools/embedded-cover?path=${encodeURIComponent(f)}`;
  const upload = (dir) => ({ label: T('cm_label_upload'), upload: { dir } });
  const items = []; const seen = new Set();
  // 1. Pochettes envoyées à la main
  for (const [dir, s] of Object.entries(sent)) {
    seen.add(dir);
    items.push({ id: `sent:${dir}`, filter: 'done', title: rel(dir) || dir, badge: { level: 'done', text: T('cm_badge_sent') },
      sections: [{ label: T('cm_label_yours'), compare: { before: s.image ? img(s.image) : embedded(s.file), after: null, beforeLabel: T('cm_sent_on_x', new Date(s.at).toLocaleDateString(i18n.localeOf(i18n.current()))), afterLabel: '', single: true } },
        upload(dir)], parts: [], actions: [], selectable: false, done: true });
  }
  // 2. Pochettes repérées par « Nettoyage des tags » (dernière analyse)
  const groups = new Map();
  for (const e of (plan && plan.entries) || []) if (e.coverFix) { const d = path.dirname(path.resolve(e.file)); if (!seen.has(d)) groups.set(d, [...(groups.get(d) || []), e]); }
  for (const [dir, list] of groups) {
    const e = list[0]; const t = e.proposed || e.old || {}; const key = e.coverFix.key || keyOf(e.file);
    const done = list.every((x) => x.applied); const kept = list.every((x) => x.coverChoice === 'keep');
    const reason = e.coverFix.reason || (e.coverFix.missing ? 'missing' : list.some((x) => /publicitaire/.test((x.notes || []).join(' '))) ? 'promo' : 'different');
    seen.add(dir);
    if (done || kept) continue; // traité : rien à revoir
    const name = `${t.albumartist || t.artist || '?'} — ${t.album || t.title || '?'}`;
    items.push({
      id: key, filter: reason === 'missing' ? 'missing' : reason === 'promo' ? 'promo' : 'check', title: name,
      badge: { level: reason === 'different' ? 'warn' : 'ok', text: T(`cm_badge_${reason === 'folder' ? 'different' : reason}`) },
      sections: [
        { label: T('cover_label_compare'), compare: { before: e.coverFix.before ? img(e.coverFix.before) : e.coverFix.hash ? embedded(e.file) : null,
          after: e.coverFix.after ? img(e.coverFix.after) : e.coverFix.url ? `/api/tools/remote-cover?u=${encodeURIComponent(e.coverFix.url)}` : null,
          beforeLabel: T('cover_current'), afterLabel: e.coverFix.url || e.coverFix.after ? T('cover_found_x', e.coverFix.source || '?') : T('cover_none_found') } },
        { label: T('cover_folder'), text: `${rel(dir) || dir} · ${N('cover_count_tracks', list.length)}` },
        upload(dir)
      ],
      parts: [], selectable: false, done: false,
      actions: [
        ...(e.coverFix.url || e.coverFix.after ? [{ tool: 'library-cleanup', action: 'covers-replace', fields: { groups: JSON.stringify([key]) }, kind: 'write', label: T('cm_take_found'), confirm: T('cover_confirm_replace_x', name) }] : []),
        { tool: 'library-cleanup', action: 'covers-keep', fields: { groups: JSON.stringify([key]) }, kind: 'write', label: T('cover_keep'), confirm: T('cover_confirm_keep_x', name) }
      ]
    });
  }
  // 3. Analyse de cet outil : albums trouvés par la recherche (même avec une pochette), puis albums sans aucune image
  for (const a of (scan && scan.albums) || []) {
    const dir = path.resolve(a.dir);
    if (seen.has(dir)) { const it = items.find((x) => x.sections.some((s) => s.upload && s.upload.dir === dir)); if (it && a.match && it.filter !== 'done') it.filter = 'search'; continue; }
    seen.add(dir);
    const name = a.artist || a.album ? `${a.artist || '?'} — ${a.album || '?'}` : rel(dir) || dir;
    const current = a.embedded ? embedded(a.file) : a.folderImage ? img(a.folderImage) : null;
    items.push({ id: `dir:${dir}`, filter: a.match ? 'search' : 'missing', title: name,
      badge: a.missing ? { level: 'ok', text: T('cm_badge_missing') } : { level: 'info', text: T('cm_badge_found') },
      sections: [...(a.missing ? [] : [{ label: T('cm_label_current'), compare: { before: current, beforeLabel: T('cover_current'), single: true } }]),
        { label: T('cover_folder'), text: `${rel(dir) || dir} · ${N('cover_count_tracks', a.tracks)}` }, upload(dir)],
      parts: [], selectable: false, done: false, actions: [] });
  }
  // 4. Albums sans pochette (« Albums sans pochette », santé de la bibliothèque)
  for (const a of (health && health.albums) || []) {
    const dir = path.resolve(a.dir);
    if (seen.has(dir)) continue;
    seen.add(dir);
    items.push({ id: `missing:${a.id}`, filter: 'missing', title: `${a.artist} — ${a.album}`, badge: { level: 'ok', text: T('cm_badge_missing') },
      sections: [{ label: T('cover_folder'), text: rel(dir) || dir }, upload(dir)], parts: [], selectable: false, done: false,
      actions: [{ tool: 'health-covers', action: 'apply', kind: 'write', label: T('cm_search_beets'), confirm: T('h_covers_bulk_confirm') }] });
  }
  const count = (f) => items.filter((i) => i.filter === f).length;
  const todo = items.filter((i) => !i.done).length;
  return {
    title: T('cm_title'), createdAt: (scan && scan.createdAt) || (health && health.createdAt) || (plan && plan.createdAt),
    summary: todo ? N('cm_summary', todo) : T('cm_none'),
    explain: [T('cm_explain_1b'), T('cm_explain_2'), T('cm_explain_search'), ...(!plan ? [T('cm_explain_no_cleanup')] : [])],
    legend: [{ level: 'ok', label: T('cm_badge_missing'), text: T('cm_legend_missing') }, { level: 'ok', label: T('cm_badge_promo'), text: T('cm_legend_promo') },
      { level: 'warn', label: T('cm_badge_different'), text: T('cm_legend_different') }],
    filters: [{ id: 'all', label: T('filter_all'), count: items.length },
      ...['search', 'missing', 'promo', 'check', 'done'].filter(count).map((f) => ({ id: f, label: f === 'search' ? T('cm_filter_search_x', scan.only) : T(`cm_filter_${f}`), count: count(f) }))],
    bulk: [], empty: T('cm_none'), items
  };
}

async function resultsFor(toolId, profileId) {
  if (toolId === 'library-cleanup') return libraryCleanup(profileId);
  if (toolId === 'cover-manager') return coverManager(profileId);
  if (toolId === 'library-audit') return libraryAudit(profileId);
  if (toolId === 'split-albums') return splitAlbums(profileId);
  if (toolId === 'server-doublons') return health('serverdupes', profileId);
  const m = toolId.match(/^health-(\w+)$/);
  if (m && HEALTH[m[1]]) return health(m[1], profileId);
  return null;
}

const HAS_RESULTS = new Set(['split-albums', 'server-doublons', 'library-cleanup', 'library-audit', 'cover-manager', ...Object.keys(HEALTH).filter((k) => k !== 'serverdupes').map((k) => `health-${k}`)]);

module.exports = { resultsFor, HAS_RESULTS };
