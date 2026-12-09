'use strict';
/**
 * Playlist sur mesure, sans IA : une phrase (« rap français des années 90, rap américain des années 2000, pas
 * d'Eminem ») est découpée en critères reconnus par mots-clés, que l'utilisateur voit et corrige avant de générer.
 *
 * Reconnu : genres présents dans la bibliothèque (+ synonymes), décennies et années, pays / nationalités, énergie
 * (calme, énervé…), artistes (à inclure ou à exclure), exclusions (« pas de », « sans », « sauf »), nombre de titres
 * ou durée. Les morceaux de phrase séparés par une virgule, « et », « puis » ou « ; » forment des blocs (OU) ; les
 * exclusions valent pour toute la playlist. Les mots qui n'ont rien donné sont renvoyés (« pas compris »).
 */
const trackFeatures = require('./trackFeatures');
const artistCountry = require('./artistCountry');
const i18n = require('./i18n');
const promptLang = require('./promptLang'); // vocabulaire par langue (src/promptLang/) : toutes les langues comprises, celle du site d'abord

const fold = (x) => String(x || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[’`]/g, "'");
const L = () => promptLang.vocabulary();

/** Nombres écrits en lettres → chiffres, dans toutes les langues (« quatre-vingt-dix », « nineteen ninety five »). */
function numbersInWords(txt) { return L().toDigits(txt); }

/**
 * Texte affiché dans le champ : nombres écrits en lettres → chiffres (« années quatre-vingt-dix » → « années 90 »,
 * « trente titres » → « 30 titres ») et noms rapprochés au son écrits comme dans la bibliothèque (« bouba » → « Booba »).
 * Le reste du texte (casse, accents, ponctuation) est gardé ; un « un » / « une » seul (article) aussi, et les noms
 * d'artistes qui contiennent un nombre (« Trois Cafés Gourmands »).
 * heard : [[mots entendus (repliés), nom de l'artiste]] (renvoyé par parse). Renvoie { text, changes }.
 */
function displayText(text, artists = [], heard = []) {
  const V = L();
  const foldKeep = (x) => [...x].map((c) => (c.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()[0] || c)).join(''); // même longueur
  const NUMW = `(?:${V.numberWords.join('|')})`;
  const run = new RegExp(`(?<![\\p{L}\\d])${NUMW}(?:[\\s-]+(?:(?:${V.numberJoin.join('|')})[\\s-]+)?${NUMW})*(?![\\p{L}\\d])`, 'gu');
  let out = text; const changes = [];
  // Noms d'artistes qui contiennent un nombre : protégés
  const f0 = foldKeep(out); const keep = [];
  for (const a of artists) {
    const fa = foldKeep(a); if (!new RegExp(`(^|[\\s-])${NUMW}([\\s-]|$)`).test(fa)) continue;
    let k = f0.indexOf(fa); while (k >= 0) { keep.push([k, k + fa.length]); k = f0.indexOf(fa, k + 1); }
  }
  if (f0.length === out.length) { // recherche sur le texte replié (« Dix-neuf » en début de phrase), remplacement aux mêmes positions
    let res = ''; let last = 0;
    for (const m of f0.matchAll(run)) {
      if (keep.some(([x, y]) => m.index < y && m.index + m[0].length > x)) continue;
      const n = numbersInWords(m[0].replace(/\s+/g, ' '));
      if (!/\d/.test(n)) continue;
      res += out.slice(last, m.index) + n; last = m.index + m[0].length;
    }
    out = res + out.slice(last);
  }
  // Noms rapprochés au son
  for (const [h, nm, pre] of heard) {
    const name = `${pre || ''}${nm}`; // « de minerai » → « d'Eminem »
    const re = new RegExp(`(?<![\\p{L}\\d])${h.split(' ').map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('[\\s-]*')}(?![\\p{L}\\d])`, 'u');
    const f = foldKeep(out); const m = re.exec(f);
    if (m && out.slice(m.index, m.index + m[0].length) !== name) { const was = out.slice(m.index, m.index + m[0].length); if (foldKeep(was) !== foldKeep(name)) changes.push([was, name]); // simple majuscule : pas signalé
      out = out.slice(0, m.index) + name + out.slice(m.index + m[0].length); }
  }
  return { text: out, changes };
}

/** Formes d'un nom (replié) : tel quel, puis abréviations dites (« dr dre » → « docteur dre », « doctor dre »), « & » → « et » / « and ». */
function spokenForms(f) {
  const V = L(); const out = new Set([f]);
  const base = f.replace(/\bft\b/g, 'feat').replace(/^the /, '');
  out.add(base);
  for (let i = 0; i < 2; i++) { // une forme par langue (au plus deux) : chaque abréviation dite de la même façon
    let s = base;
    for (const [abbr, forms] of Object.entries(V.said)) s = s.replace(new RegExp(`\\b${abbr}\\b`, 'g'), forms[Math.min(i, forms.length - 1)]);
    out.add(s.replace(/&/g, i ? ' and ' : ' et ').replace(/\s+/g, ' ').trim());
  }
  out.add(f.replace(/&/g, ' and ').replace(/\s+/g, ' ').trim());
  return [...out].filter(Boolean);
}
/** Écriture « au son » pour rapprocher un nom dicté d'un nom écrit : « bouba » ≈ « booba ». */
function sound(x) {
  return x.replace(/ph/g, 'f').replace(/ou|oo/g, 'u').replace(/eau|au/g, 'o').replace(/ai|ei/g, 'e').replace(/qu|ck|c(?=[aou])|k/g, 'k').replace(/y/g, 'i').replace(/h/g, '').replace(/w/g, 'v').replace(/z/g, 's').replace(/(.)\1+/g, '$1').replace(/[^a-z0-9]/g, '');
}
function lev(a, b) {
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++) d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
  return d[a.length][b.length];
}

/** Décennies et années trouvées dans un texte (déjà replié) → [[de, à], …] et le texte sans elles. */
function years(txt) {
  const out = [];
  let t = ` ${txt} `;
  for (const [re, f] of L().yearRules()) t = t.replace(re, (...a) => { out.push(f(a)); return ' '; });
  return { ranges: out, rest: t };
}

/**
 * Analyse une phrase. vocab : { genres: Set de mots de genre présents, artists: [noms d'artistes de la bibliothèque] }.
 * Renvoie { groups: [{ genres, years, countries, energy, artists }], exclude: { artists, genres }, count, minutes, unknown }.
 */
function parse(text, vocab) {
  const V = L(); const STOP = V.stop;
  const raw = numbersInWords(fold(text).replace(/[«»"“”!?.]/g, ' '));
  const res = { groups: [], exclude: { artists: [], genres: [] }, count: null, minutes: null, unknown: [], heard: [] }; // heard : noms rapprochés au son
  // Nombre ou durée
  let t = raw.replace(V.countRe, (m, n) => { res.count = Math.min(300, Number(n)); return ' '; });
  // « une heure et demie », « an hour and a half », « une demi-heure », « half an hour »
  t = t.replace(/\b(?:une\s+demi\s*-?\s*heure|half\s+an\s+hour|a\s+half\s+hour)\b/g, () => { res.minutes = 30; return ' '; });
  t = t.replace(/\b(\d{1,2}|une|an|a|one)\s*(?:h|heures?|hours?|hrs?)\s*(?:et\s+demie?|and\s+a\s+half)\b/g, (m, h) => { res.minutes = ((Number(h) || 1) * 60) + 30; return ' '; });
  t = t.replace(/\b(?:une|an|one)\s+(?:heure|hour)\b/g, () => { res.minutes = 60; return ' '; });
  t = t.replace(V.hourRe, (m, h, mn) => { res.minutes = Number(h) * 60 + (Number(mn) || 0); return ' '; });
  t = t.replace(V.minuteRe, (m, n) => { res.minutes = Number(n); return ' '; });
  // Artistes de la bibliothèque, du plus long au plus court (« The Roots » avant « Roots »)
  const artists = [...new Set((vocab.artists || []).filter(Boolean))].map((a) => ({ name: a, f: numbersInWords(fold(a).replace(/[^a-z0-9&' ]+/g, ' ').replace(/\s+/g, ' ').trim()) })).filter((a) => a.f.length >= 2).sort((a, b) => b.f.length - a.f.length); // « Trois Cafés Gourmands » ≈ « 3 cafes gourmands » (la phrase est convertie aussi) ; noms sans lettre latine (ТУЧА) : ignorés
  const genreWords = vocab.genres || new Set();
  const findGenres = (s) => { // genres d'un morceau de phrase (synonymes d'abord, puis mots de la bibliothèque)
    const g = []; let x = ` ${s} `;
    for (const [k, v] of Object.entries(V.genreSyn).sort((a, b) => b[0].length - a[0].length)) if (x.includes(` ${k} `)) { g.push(v); x = x.replace(` ${k} `, ' '); }
    for (const w of x.split(/[^a-z0-9&]+/)) if (w.length > 1 && genreWords.has(w) && !STOP.has(w)) { g.push(w); x = x.replace(new RegExp(`(^|\\s)${w.replace(/[&]/g, '\\$&')}(\\s|$)`), ' '); }
    return { genres: [...new Set(g)], rest: x };
  };
  const findArtists = (s) => {
    const found = []; let x = ` ${s.replace(/[^a-z0-9&' ]+/g, ' ')} `;
    for (const a of artists) { if (x.includes(` ${a.f} `)) { found.push(a.name); if (!/\d/.test(a.f)) res.heard.push([a.f, a.name, '']); x = x.split(` ${a.f} `).join(' '); } } // heard : écrit comme dans la bibliothèque
    // Dictée : un nom mal transcrit (« bouba », « kendrik lamar ») rapproché d'un artiste de la bibliothèque, par le son
    // « d'Eminem » se dit « déminem » : un artiste qui commence par une voyelle est aussi comparé avec le « d' » / « l' »
    // collé (« de minerai ») ; les abréviations sont comparées dites (« Dr Dre » ≈ « docteur dre »)
    const words = x.split(/\s+/).filter(Boolean);
    const close = (t, c) => t.length >= 4 && Math.abs(t.length - c.length) <= 2 && 1 - lev(t, c) / Math.max(t.length, c.length) >= (t.length >= 7 && c.length >= 7 ? 0.75 : 0.8);
    for (let i = 0; i < words.length; i++) {
      for (let len = 4; len >= 1; len--) {
        const chunk = words.slice(i, i + len); if (chunk.length < len) continue;
        const el = len >= 2 && V.elision.has(chunk[0]); const core = el ? chunk.slice(1) : chunk;
        const abbr = Boolean(V.said[core[0]]) || V.saidOf.has(core[0]); // « dr », « docteur », « doctor », « dj »…
        if (core.some((w) => STOP.has(w)) || (core[0].length < 3 && !abbr) || (!el && len === 4) || (abbr && core.length < 2)) continue;
        const c = sound(core.join('')); const cEl = el ? sound(chunk.join('')) : '';
        if (c.length < 4) continue;
        let elHit = false;
        const hit = artists.find((a) => {
          if (!a.snds) { a.snds = spokenForms(a.f).map((f) => sound(f.replace(/\s+/g, ''))); a.elis = spokenForms(a.f).filter((f) => /^[aeiouyh]/.test(f)).flatMap((f) => [sound(`d${f.replace(/\s+/g, '')}`), sound(`l${f.replace(/\s+/g, '')}`)]); }
          if (!el && a.snds.some((t) => close(t, c))) return true;
          // Nom qui commence par une abréviation bien entendue (« dr andre » ≈ « Dr. Dre ») : la suite peut être plus déformée
          if (!el && abbr) {
            const [aw, ...ar] = a.f.split(' '); const said = (w) => V.saidOf.get(w) || w;
            if (ar.length && said(aw) === said(core[0])) {
              const r1 = sound(core.slice(1).join('')); const r2 = sound(ar.join(''));
              if (r2.length >= 3 && (close(r2, r1) || (r1.includes(r2) && r1.length - r2.length <= 2) || (r1.length >= 3 && 1 - lev(r1, r2) / Math.max(r1.length, r2.length) >= 0.6))) return true;
            }
          }
          if (el && a.elis.some((t) => close(t, cEl))) { elHit = true; return true; }
          return false;
        });
        if (hit) { found.push(hit.name); res.heard.push([chunk.join(' '), hit.name, elHit ? `${chunk[0][0]}'` : '']); words.splice(i, len); i--; break; }
      }
    }
    return { artists: [...new Set(found)], rest: ` ${words.join(' ')} ` };
  };
  // Noms de genres ou d'artistes qui contiennent un séparateur (« drum and bass », « Simon & Garfunkel » dit « simon et
  // garfunkel ») : protégés le temps du découpage
  const JOIN = '__'; // caractères de mot : le découpage aux « et » / « and » ne passe pas au milieu
  const protect = (form) => { if (/\s(?:et|and|&|n)\s/.test(` ${form} `) && t.includes(form)) t = t.split(form).join(form.replace(/ /g, JOIN)); };
  for (const k of Object.keys(V.genreSyn)) protect(k);
  for (const a of artists) for (const f of new Set([a.f, a.f.replace(/&/g, 'et'), a.f.replace(/&/g, 'and')].map((x) => x.replace(/\s+/g, ' ').trim()))) protect(f);
  const unprotect = (x) => x.split(JOIN).join(' ');
  // Exclusions : « pas de X », « sans X », « without X », « no X »… jusqu'au prochain séparateur ; « sans X mais avec Y » : Y n'est pas exclu
  t = t.replace(V.excludeRe, (...args) => {
    const groups = args[args.length - 1]; const de = groups.de; const what = unprotect(groups.what);
    const a = findArtists(de === 'de' ? `de ${what}` : what); res.exclude.artists.push(...a.artists); // « pas de minerai » : le « de » sert au rapprochement « d'Eminem »
    const g = findGenres(a.rest); res.exclude.genres.push(...g.genres);
    for (const w of g.rest.split(/\s+/)) if (w && !STOP.has(w) && w.length > 2) res.unknown.push(w);
    return ' ';
  });
  // « entre 1965 et 1975 » : protégé avant le découpage aux « et »
  t = t.replace(/\b(?:entre|between)\s+(\d{4})\s+(?:et|and)\s+(\d{4})\b/g, '$1-$2');
  // Blocs
  for (const part of t.split(V.splitRe)) {
    let x = ` ${unprotect(part)} `;
    const g = { genres: [], years: [], countries: [], energy: null, artists: [], moods: [] };
    const y = years(x); g.years = y.ranges; x = y.rest;
    // « chanson française », « variété française » : genre + pays
    x = x.replace(/ (chanson|variete) (francaise|fr) /g, (m, gg) => { g.genres.push(gg); if (!g.countries.includes('FR')) g.countries.push('FR'); return ' '; });
    for (const [lvl, words] of Object.entries(V.energy)) for (const w of words.sort((a, b) => b.length - a.length)) if (x.includes(` ${w} `)) { g.energy = lvl; x = x.split(` ${w} `).join(' '); }
    for (const [w, list] of [...V.moodOf.entries()].sort((a, b) => b[0].length - a[0].length)) if (x.includes(` ${w} `)) { for (const m of list) if (!g.moods.includes(m)) g.moods.push(m); x = x.split(` ${w} `).join(' '); }
    for (const [w, list] of [...V.countryOf.entries()].sort((a, b) => b[0].length - a[0].length)) if (x.includes(` ${w} `)) { for (const c of list) if (!g.countries.includes(c)) g.countries.push(c); x = x.split(` ${w} `).join(' '); }
    const a = findArtists(x); g.artists = a.artists; x = a.rest;
    const gg = findGenres(x); g.genres = [...new Set([...g.genres, ...gg.genres])]; x = gg.rest;
    for (const w of x.split(/[^a-z0-9&']+/)) if (w && !STOP.has(w) && w.length > 2 && !/^\d+$/.test(w)) res.unknown.push(w);
    if (g.genres.length || g.years.length || g.countries.length || g.energy || g.artists.length || g.moods.length) res.groups.push(g);
  }
  // Un critère seul (« des années 90 », « français ») dans un bloc à part : il complète le bloc précédent s'il n'en a pas
  // (« rap, français » ≈ « rap français ») — seulement s'il n'apporte qu'une sorte de critère
  const merged = [];
  for (const g of res.groups) {
    const kinds = ['genres', 'years', 'countries', 'artists', 'moods'].filter((k) => g[k].length).concat(g.energy ? ['energy'] : []);
    const prev = merged[merged.length - 1];
    if (prev && kinds.length === 1 && !g.genres.length && !g.artists.length && !(kinds[0] === 'energy' ? prev.energy : prev[kinds[0]].length)) {
      if (kinds[0] === 'energy') prev.energy = g.energy; else prev[kinds[0]].push(...g[kinds[0]]);
    } else merged.push(g);
  }
  res.groups = merged;
  res.exclude.artists = [...new Set(res.exclude.artists)]; res.exclude.genres = [...new Set(res.exclude.genres)];
  res.unknown = [...new Set(res.unknown)];
  return res;
}

// --- Libellés affichés : dans la langue du site (fichiers lang/, clés « prompt.* » ; noms de pays : Intl.DisplayNames) ---
const GENRE_LABEL = { 'r&b': 'prompt.genre_rnb', dnb: 'prompt.genre_dnb', rap: 'prompt.genre_rap', electronic: 'prompt.genre_electronic', classical: 'prompt.genre_classical', variete: 'prompt.genre_variete', chanson: 'prompt.genre_chanson' };
const label = (w) => (GENRE_LABEL[w] ? i18n.t(GENRE_LABEL[w]) : w.charAt(0).toUpperCase() + w.slice(1));
const ENERGY_IDS = ['calm', 'groove', 'energy'];
const energyLabel = (e) => i18n.t(`prompt.energy_${e}`);
const moodKey = (m) => `prompt.mood_${m.replace(/[^a-z]+/g, '_')}`;
const moodLabel = (m) => { const k = moodKey(m); const v = i18n.t(k); return v !== k ? v : m.replace(/\b\w/g, (c) => c.toUpperCase()); };
const regionLabel = (r) => i18n.t(`prompt.region_${r}`);
const countryNames = new Map();
function countryName(code) {
  const loc = i18n.localeOf(i18n.current());
  if (!countryNames.has(loc)) { try { countryNames.set(loc, new Intl.DisplayNames([loc], { type: 'region' })); } catch (e) { countryNames.set(loc, null); } }
  const dn = countryNames.get(loc);
  try { return (dn && dn.of(code)) || code; } catch (e) { return code; }
}
/** Pays connus de l'analyseur (ceux qu'au moins une langue sait nommer). */
const knownCountries = () => Object.keys(L().countryWords);
/** Pays d'un bloc pour l'affichage : une région entière (Afrique…) en une pastille. */
function countryChips(list) {
  for (const r of promptLang.NAMED_REGIONS) {
    const codes = promptLang.REGIONS[r];
    if (codes.every((c) => list.includes(c))) {
      const rest = list.filter((c) => !codes.includes(c));
      return [{ k: 'countries', v: codes, t: regionLabel(r) }, ...countryChips(rest)];
    }
  }
  return list.map((x) => ({ k: 'countries', v: [x], t: countryName(x) }));
}
/** Critères lisibles (pour l'affichage). */
function describe(c) {
  const yr = ([a, b]) => (a === b ? String(a) : b - a === 9 && a % 10 === 0 ? i18n.t('prompt.decade_x', String(a).slice(a >= 2000 ? 0 : 2)) : `${a}–${b}`);
  return {
    groups: c.groups.map((g) => [...g.genres.map((x) => ({ k: 'genres', v: x, t: label(x) })), ...countryChips(g.countries), ...g.years.map((x) => ({ k: 'years', v: x, t: yr(x) })), ...(g.energy ? [{ k: 'energy', v: g.energy, t: energyLabel(g.energy) }] : []), ...(g.moods || []).map((x) => ({ k: 'moods', v: x, t: moodLabel(x) })), ...g.artists.map((x) => ({ k: 'artists', v: x, t: x }))]),
    exclude: [...c.exclude.artists.map((x) => ({ k: 'artists', v: x, t: x })), ...c.exclude.genres.map((x) => ({ k: 'genres', v: x, t: label(x) }))]
  };
}

/**
 * Génère la playlist. entries : [[id, { g, b, y, ar }]] (analyse des tags). Renvoie { ids, perGroup, noCountry }.
 * Chaque bloc reçoit une part égale ; les titres sont tirés au hasard dans le bloc, puis le tout rangé par proximité.
 */
function generate(c, entries, { count = 50 } = {}) {
  // Durée demandée : on tire large (2,5 min par titre au plus court), la sélection exacte se fait ensuite avec les vraies
  // durées des morceaux (fitDuration)
  const want = Math.max(5, Math.min(300, c.count || (c.minutes ? Math.ceil(c.minutes / 2.5) : count)));
  const exA = new Set(c.exclude.artists.map(artistCountry.mainName));
  const exG = new Set(c.exclude.genres);
  const ok = !exA.size && !exG.size ? entries : entries.filter(([, v]) => !(exA.size && v.ar && exA.has(artistCountry.mainName(v.ar))) && !(exG.size && (v.g || []).some((w) => exG.has(w))));
  const lvl = (v) => trackFeatures.energyOf(v); // ambiance Plex d'abord, sinon genres
  const energyOk = (e, v) => {
    if (e === 'calm') return lvl(v) !== 'high' && (v.b ? v.b < 105 : lvl(v) === 'low');
    if (e === 'groove') return lvl(v) !== 'low' && (v.b ? v.b >= 105 && v.b < 132 : false);
    if (e === 'energy') return lvl(v) !== 'low' && (v.b ? v.b >= 125 || (lvl(v) === 'high') : lvl(v) === 'high');
    return true;
  };
  let noCountry = 0;
  // Un artiste nommé dans un bloc s'ajoute aux autres critères (« rap américain avec Snoop Dogg » : du rap US, et du
  // Snoop Dogg) ; un bloc fait seulement d'artistes ne garde qu'eux
  const isArtist = (g, v) => g.artists.length && v.ar && g.artists.some((a) => artistCountry.mainName(a) === artistCountry.mainName(v.ar));
  const others = (g) => g.genres.length || g.years.length || g.countries.length || g.energy || (g.moods && g.moods.length);
  const matchGroup = (g) => ok.filter(([, v]) => {
    if (isArtist(g, v)) return true;
    if (g.artists.length && !others(g)) return false;
    if (g.genres.length && !g.genres.some((w) => (v.g || []).includes(w))) return false;
    if (g.years.length && !(v.y && g.years.some(([a, b]) => v.y >= a && v.y <= b))) return false;
    if (g.energy && !energyOk(g.energy, v)) return false;
    if (g.moods && g.moods.length) { // ambiance : celles de Plex si le morceau en a, sinon son énergie doit aller avec
      if (v.m && v.m.length) { if (!g.moods.some((m) => v.m.includes(m))) return false; }
      else { const want = trackFeatures.moodLevel(g.moods); if (want && !energyOk(want === 'low' ? 'calm' : 'energy', v)) return false; } // ambiance sans énergie claire (« joyeux ») : pas de filtre possible
    }
    if (g.countries.length) {
      const cc = v.ar ? artistCountry.countryOf(v.ar) : undefined;
      if (!cc) { noCountry++; return false; }
      if (!g.countries.includes(cc)) return false;
    }
    return true;
  }).map(([id]) => id);
  const groups = c.groups.length ? c.groups : [{ genres: [], years: [], countries: [], energy: null, artists: [], moods: [] }];
  const pools = groups.map(matchGroup);
  const share = Math.ceil(want / groups.length);
  const picked = new Set(); const perGroup = []; const groupOf = new Map();
  const byId = new Map(ok);
  pools.forEach((pool, i) => {
    const g = groups[i];
    // Artistes nommés avec d'autres critères : environ un tiers du bloc pour eux, d'abord
    const mix = g.artists.length && others(g);
    const fromArtists = mix ? trackFeatures._shuffle(pool.filter((id) => isArtist(g, byId.get(id)))).slice(0, Math.ceil(share / 3)) : [];
    const take = [...fromArtists, ...trackFeatures._shuffle(pool).filter((id) => !fromArtists.includes(id))].filter((id) => !picked.has(id)).slice(0, share);
    take.forEach((id) => { picked.add(id); groupOf.set(id, i); }); perGroup.push({ found: pool.length, taken: take.length, index: i });
  });
  // Un bloc trop maigre : les autres complètent
  if (picked.size < want) pools.forEach((pool, i) => { for (const id of trackFeatures._shuffle(pool)) { if (picked.size >= want) break; if (!picked.has(id)) { picked.add(id); groupOf.set(id, i); } } });
  return { ids: [...picked].slice(0, want), perGroup, noCountry, want, groupOf, groups: groups.length };
}

/** Artistes des titres qui correspondent à un bloc, pays mis à part (ceux dont il faut connaître le pays). */
function artistsFor(g, entries) {
  const names = new Set();
  for (const [, v] of entries) {
    if (!v.ar) continue;
    if (g.genres.length && !g.genres.some((w) => (v.g || []).includes(w))) continue;
    if (g.years.length && !(v.y && g.years.some(([a, b]) => v.y >= a && v.y <= b))) continue;
    names.add(v.ar);
  }
  return [...names];
}

/**
 * Durée demandée : garde, parmi les titres tirés (tracks, avec leur durée en secondes), de quoi remplir `minutes` au plus
 * juste, à parts égales entre les blocs ; on s'arrête au titre qui rapproche le plus de la cible (± un demi-titre).
 */
function fitDuration(tracks, minutes, groupOf, nGroups) {
  const target = minutes * 60; const dur = (t) => Number(t.duration) || 240;
  const byGroup = Array.from({ length: nGroups || 1 }, () => []);
  for (const t of tracks) byGroup[Math.min(byGroup.length - 1, groupOf.get(t.id) || 0)].push(t);
  const out = []; const used = new Set(); let total = 0;
  const per = target / byGroup.length;
  for (const list of byGroup) {
    let sum = 0;
    for (const t of list) { const d = dur(t); if (sum + d / 2 > per) break; out.push(t); used.add(t.id); sum += d; }
    total += sum;
  }
  // Blocs trop courts : les titres restants complètent, jusqu'à la cible
  for (const t of tracks) { if (used.has(t.id)) continue; const d = dur(t); if (total + d / 2 > target) continue; out.push(t); used.add(t.id); total += d; }
  return out;
}

/**
 * Autocomplétion d'une étiquette (champ « Ajouter » d'un bloc) : ce que la saisie veut dire d'après l'analyse de phrase
 * (« années 90 », « français », « calme »…), puis les genres, artistes, pays et énergies qui commencent par la saisie.
 * Renvoie [{ k, v, t, sub }] (au plus limit).
 */
function suggest(text, vocab, { exclude = false, limit = 8 } = {}) {
  const q = fold(text).replace(/\s+/g, ' ').trim();
  if (!q) return [];
  const out = []; const seen = new Set();
  const push = (x, sub) => { const key = `${x.k}|${JSON.stringify(x.v)}`; if (seen.has(key) || (exclude && !['genres', 'artists'].includes(x.k))) return; seen.add(key); out.push({ ...x, sub }); };
  const SUB = Object.fromEntries(['genres', 'artists', 'countries', 'years', 'energy', 'moods'].map((k) => [k, i18n.t(`prompt.kind_${k}`)]));
  const V = L();
  // 1. Ce que l'analyse de phrase comprend de la saisie
  const c = parse(text, vocab); const d = describe(c);
  for (const x of [...d.groups.flat(), ...d.exclude]) push(x, SUB[x.k]);
  // 2. Années : « 199 » → années 90, « 1995 » → 1995 et années 90, « 80 » / « 80s » → années 80
  let m;
  if ((m = q.match(/^(?:annees? |the )?'?(\d)0s?$/))) { const a = Number(m[1]) <= 2 ? 2000 + Number(m[1]) * 10 : 1900 + Number(m[1]) * 10; push({ k: 'years', v: [a, a + 9], t: describe({ groups: [{ genres: [], countries: [], years: [[a, a + 9]], energy: null, artists: [], moods: [] }], exclude: { artists: [], genres: [] } }).groups[0][0].t }, SUB.years); }
  if ((m = q.match(/^(19|20)(\d)(\d)?$/))) {
    const dec = Number(m[1] + m[2] + '0'); const yrs = [[dec, dec + 9]]; if (m[3]) yrs.unshift([dec + Number(m[3]), dec + Number(m[3])]);
    for (const y of yrs) push({ k: 'years', v: y, t: describe({ groups: [{ genres: [], countries: [], years: [y], energy: null, artists: [], moods: [] }], exclude: { artists: [], genres: [] } }).groups[0][0].t }, SUB.years);
  }
  // 3. Début de mot : genres, artistes, pays, énergies
  const starts = (name) => { const f = fold(name); return f.startsWith(q) ? 2 : f.split(/[^a-z0-9&]+/).some((w) => w.startsWith(q)) ? 1 : 0; };
  const cand = [];
  for (const g of vocab.genres) { const r = starts(g); if (r) cand.push([r + 0.5, { k: 'genres', v: g, t: label(g) }]); }
  for (const a of vocab.artists) { const r = starts(a); if (r) cand.push([r, { k: 'artists', v: a, t: a }]); }
  if (!exclude) {
    for (const code of knownCountries()) { const name = countryName(code); const r = Math.max(starts(name) ? starts(name) + 0.4 : 0, ...(V.countryWords[code] || []).map((w) => (starts(w) ? starts(w) - 0.6 : 0))); if (r > 0) cand.push([r, { k: 'countries', v: [code], t: name }]); }
    for (const rg of promptLang.NAMED_REGIONS) { const name = regionLabel(rg); const r = starts(name); if (r) cand.push([r + 0.4, { k: 'countries', v: promptLang.REGIONS[rg], t: name }]); }
    for (const m of new Set([...(vocab.moods || []), ...Object.keys(V.moodWords)])) { const r = Math.max(starts(moodLabel(m)) ? starts(moodLabel(m)) + 0.3 : 0, starts(m) ? starts(m) - 0.4 : 0); if (r > 0) cand.push([r, { k: 'moods', v: m, t: moodLabel(m) }]); }
    for (const [lvl, words] of Object.entries(V.energy)) { const l = starts(energyLabel(lvl)); const r = Math.max(l ? l + 0.6 : 0, ...words.map((w) => (starts(w) ? starts(w) - 0.6 : 0))); if (r > 0) cand.push([r, { k: 'energy', v: lvl, t: energyLabel(lvl) }]); }
  }
  cand.sort((a, b) => b[0] - a[0] || a[1].t.length - b[1].t.length || a[1].t.localeCompare(b[1].t, i18n.localeOf(i18n.current())));
  for (const [, x] of cand) { if (out.length >= limit) break; push(x, SUB[x.k]); }
  return out.slice(0, limit);
}

module.exports = { displayText, artistsFor, parse, describe, generate, fitDuration, suggest, moodLabel, energyLabel, label, ENERGY_IDS, moodIds: () => Object.keys(L().moodWords), glueWords: () => L().glue };
