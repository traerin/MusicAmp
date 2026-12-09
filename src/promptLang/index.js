'use strict';
/**
 * Langues de la playlist sur mesure : un paquet par langue (fr.js, en.js…), réunis ici.
 *
 * L'analyseur comprend toutes les langues installées en même temps (une phrase tapée dans une autre langue que celle
 * du site, ou après un changement de langue, est quand même comprise). La langue du site passe d'abord : un mot vide
 * dans cette langue (« us » en anglais) n'est jamais pris dans le vocabulaire d'une autre (« us » = États-Unis en français).
 *
 * Forme d'un paquet (mots repliés : sans accents, en minuscules) :
 *   countries { ISO: [mots] }, regions { id: [mots] } (id : voir REGIONS), genreSyn { mot: genre }, energy { calm|groove|energy: [mots] },
 *   moods { ambiance Plex: [mots] }, stop [mots vides], countWords / hourWords / minuteWords, exclude (motif : ce qui précède
 *   une exclusion, sans groupe capturant sauf (?<de>…)), excludeEnd [mots qui terminent une exclusion], separators [mots
 *   qui séparent deux blocs], glue [petits mots], said { abréviation: [formes dites] }, elision [mots élidés].
 * Nombres en lettres et années : fonctions par langue (toDigits, yearRules) ci-dessous.
 * Libellés affichés : fichiers lang/ (clés « prompt.* ») et noms de pays du navigateur (Intl.DisplayNames).
 */
const fs = require('fs');
const path = require('path');
const i18n = require('../i18n');

const AFRICA = ['DZ', 'AO', 'BJ', 'BW', 'BF', 'BI', 'CM', 'CV', 'CF', 'TD', 'KM', 'CG', 'CD', 'CI', 'DJ', 'EG', 'GQ', 'ER', 'ET', 'GA', 'GM', 'GH', 'GN', 'GW', 'KE', 'LS', 'LR', 'LY', 'MG', 'MW', 'ML', 'MR', 'MU', 'MA', 'MZ', 'NA', 'NE', 'NG', 'RW', 'SN', 'SL', 'SO', 'ZA', 'SS', 'SD', 'TZ', 'TG', 'TN', 'UG', 'ZM', 'ZW'];
const LATAM = ['MX', 'CU', 'CO', 'AR', 'BR', 'CL', 'PE', 'VE', 'UY', 'PY', 'BO', 'EC', 'DO', 'PR', 'PA', 'CR', 'GT', 'HN', 'SV', 'NI'];
const EUROPE = ['FR', 'GB', 'DE', 'IT', 'ES', 'PT', 'BE', 'NL', 'CH', 'AT', 'SE', 'NO', 'DK', 'FI', 'IS', 'IE', 'PL', 'GR', 'CZ', 'HU', 'RO', 'BG', 'HR', 'RS', 'SI', 'SK', 'UA', 'RU', 'LU', 'EE', 'LV', 'LT'];
const CARIB = ['JM', 'CU', 'HT', 'DO', 'PR', 'TT', 'BB', 'BS', 'GP', 'MQ'];
const REGIONS = { africa: AFRICA, latam: LATAM, europe: EUROPE, caribbean: CARIB, nordic: ['SE', 'NO', 'DK', 'FI', 'IS'], northam: ['US', 'CA'], maghreb: ['MA', 'DZ', 'TN'] };
// Régions montrées en une seule pastille (les autres s'affichent pays par pays)
const NAMED_REGIONS = ['africa', 'latam', 'europe', 'caribbean'];

// ---------------------------------------------------------------------------
// Nombres écrits en lettres → chiffres
// ---------------------------------------------------------------------------
/** Français : « années quatre-vingt-dix », « trente titres », « mille neuf cent quatre-vingt-quinze ». « un » / « une » seuls restent des mots. */
const FR_UNITS = { zero: 0, un: 1, une: 1, deux: 2, trois: 3, quatre: 4, cinq: 5, six: 6, sept: 7, huit: 8, neuf: 9, dix: 10, onze: 11, douze: 12, treize: 13, quatorze: 14, quinze: 15, seize: 16 };
const FR_TENS = { vingt: 20, vingts: 20, trente: 30, quarante: 40, cinquante: 50, soixante: 60, septante: 70, huitante: 80, octante: 80, nonante: 90 };
function digitsFr(txt) {
  const tok = txt.replace(/-/g, ' ').split(/\s+/);
  const out = [];
  for (let i = 0; i < tok.length;) {
    const isNum = (w) => w in FR_UNITS || w in FR_TENS || w === 'cent' || w === 'cents' || w === 'mille';
    if (!isNum(tok[i]) || ((tok[i] === 'un' || tok[i] === 'une') && !isNum(tok[i + 1] || ''))) { out.push(tok[i]); i++; continue; }
    let total = 0; let cur = 0; let j = i;
    while (j < tok.length) {
      const w = tok[j];
      if (w === 'et' && (tok[j - 1] in FR_TENS) && (tok[j + 1] === 'un' || tok[j + 1] === 'une' || tok[j + 1] === 'onze')) { j++; continue; }
      const low = cur % 100;
      if (w in FR_UNITS) {
        // « soixante-dix », « quatre-vingt-quinze » : 10 à 19 seulement après 60 ou 80 (ou rien) ; un chiffre après un chiffre : nouveau nombre
        if (FR_UNITS[w] >= 10 ? !(low === 0 || low === 60 || low === 80) : low % 10 !== 0 || (low >= 11 && low <= 19)) break;
        cur += FR_UNITS[w];
      } else if (w in FR_TENS) {
        if (FR_TENS[w] === 20 && low === 4) cur += 76; // quatre-vingt
        else if (low !== 0) break;
        else cur += FR_TENS[w];
      } else if (w === 'cent' || w === 'cents') cur = (cur || 1) * 100;
      else if (w === 'mille') { total += (cur || 1) * 1000; cur = 0; } else break;
      j++;
    }
    out.push(String(total + cur)); i = j;
  }
  return out.join(' ');
}
/** Anglais : « thirty songs », « nineteen ninety five » (année dite en deux nombres), « two thousand and five ». */
const EN_UNITS = { zero: 0, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19 };
const EN_TENS = { twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90 };
function digitsEn(txt) {
  const tok = txt.replace(/-/g, ' ').split(/\s+/);
  const isNum = (w) => w in EN_UNITS || w in EN_TENS || w === 'hundred' || w === 'thousand';
  const read = (i) => { // un nombre ordinaire à partir de i : [valeur, fin]
    let total = 0; let cur = 0; let j = i;
    while (j < tok.length) {
      const w = tok[j]; const low = cur % 100;
      if (w === 'and' && (tok[j - 1] === 'hundred' || tok[j - 1] === 'thousand') && isNum(tok[j + 1] || '') && tok[j + 1] !== 'hundred' && tok[j + 1] !== 'thousand') { j++; continue; }
      if (w in EN_UNITS) {
        if (EN_UNITS[w] >= 10 ? low !== 0 : !(low === 0 || (low >= 20 && low % 10 === 0))) break;
        cur += EN_UNITS[w];
      } else if (w in EN_TENS) { if (low !== 0) break; cur += EN_TENS[w]; } else if (w === 'hundred') { if (j === i) break; cur = (cur || 1) * 100; } else if (w === 'thousand') { if (j === i) break; total += (cur || 1) * 1000; cur = 0; } else break;
      j++;
    }
    return [total + cur, j];
  };
  const out = [];
  for (let i = 0; i < tok.length;) {
    if (!isNum(tok[i]) || tok[i] === 'hundred' || tok[i] === 'thousand') { out.push(tok[i]); i++; continue; }
    let [v, j] = read(i);
    if (j === i) { out.push(tok[i]); i++; continue; }
    // « nineteen ninety five », « twenty twenty » : une année dite en deux nombres
    if (v >= 10 && v <= 20 && j < tok.length && (tok[j] in EN_UNITS || tok[j] in EN_TENS || tok[j] === 'oh')) {
      const oh = tok[j] === 'oh';
      const [v2, k] = read(oh ? j + 1 : j);
      if (k > (oh ? j + 1 : j) && v2 < 100 && (oh ? v2 < 10 : v2 >= 10)) { v = v * 100 + v2; j = k; }
    }
    out.push(String(v)); i = j;
  }
  return out.join(' ');
}
const DIGITS = { fr: digitsFr, en: digitsEn };
const NUMBER_WORDS = { fr: [...Object.keys(FR_UNITS), ...Object.keys(FR_TENS), 'cents?', 'mille'], en: [...Object.keys(EN_UNITS), ...Object.keys(EN_TENS), 'hundred', 'thousand'] };
const NUMBER_JOIN = { fr: ['et'], en: ['and', 'oh'] };

// ---------------------------------------------------------------------------
// Décennies et années (texte replié, nombres déjà en chiffres) : [motif, (m) → [de, à]]
// ---------------------------------------------------------------------------
const dec = (n) => { const d = Number(n); const full = d < 100 ? (d >= 30 ? 1900 + d : 2000 + d) : d; return [full, full + 9]; };
const EN_DECADES = { twenties: 1920, thirties: 1930, forties: 1940, fifties: 1950, sixties: 1960, seventies: 1970, eighties: 1980, nineties: 1990, noughties: 2000, 'two thousands': 2000 };
function yearRules(nowY) {
  return {
    fr: [
      [/\bentre\s+(\d{4})\s+et\s+(\d{4})\b/g, (m) => [Number(m[1]), Number(m[2])]],
      [/\b(?:de\s+)?(\d{4})\s+a\s+(\d{4})\b/g, (m) => [Number(m[1]), Number(m[2])]],
      [/\bdepuis\s+(?:les\s+annees\s+)?(\d{4})\b/g, (m) => [Number(m[1]), nowY]],
      [/\b(?:apres|apres les annees)\s+(\d{4})\b/g, (m) => [Number(m[1]) + 1, nowY]],
      [/\bavant\s+(?:les\s+annees\s+)?(\d{4})\b/g, (m) => [1900, Number(m[1]) - 1]],
      [/\bannees\s+(19\d0|20\d0|\d0)\b/g, (m) => dec(m[1])],
      [/\bdes\s+(\d0)\b/g, (m) => dec(m[1])]
    ],
    en: [
      [/\bbetween\s+(\d{4})\s+and\s+(\d{4})\b/g, (m) => [Number(m[1]), Number(m[2])]],
      [/\bfrom\s+(\d{4})\s+(?:to|until|till)\s+(\d{4})\b/g, (m) => [Number(m[1]), Number(m[2])]],
      [/\b(\d{4})\s+to\s+(\d{4})\b/g, (m) => [Number(m[1]), Number(m[2])]],
      [/\bsince\s+(?:the\s+)?(\d{4})s?\b/g, (m) => [Number(m[1]), nowY]],
      [/\bafter\s+(?:the\s+)?(\d{4})s?\b/g, (m) => [Number(m[1]) + 1, nowY]],
      [/\bbefore\s+(?:the\s+)?(\d{4})s?\b/g, (m) => [1900, Number(m[1]) - 1]],
      [new RegExp(`\\b(?:the\\s+)?(${Object.keys(EN_DECADES).join('|')})\\b`, 'g'), (m) => [EN_DECADES[m[1]], EN_DECADES[m[1]] + 9]]
    ],
    // Toutes langues (après les règles des langues) : « 1990-1999 », « 90s », « 1995 »
    any: [
      [/\b(\d{4})\s*[-–]\s*(\d{4})\b/g, (m) => [Number(m[1]), Number(m[2])]],
      [/\b(19\d0|20\d0|\d0)\s*'?s\b/g, (m) => dec(m[1])],
      [/\b(19\d\d|20\d\d)\b/g, (m) => [Number(m[1]), Number(m[1])]]
    ]
  };
}

// ---------------------------------------------------------------------------
// Réunion des paquets
// ---------------------------------------------------------------------------
let packs = null;
function loadPacks() {
  if (packs) return packs;
  packs = {};
  for (const f of fs.readdirSync(__dirname)) {
    if (!/^[a-z]{2}\.js$/.test(f)) continue;
    try { const p = require(path.join(__dirname, f)); packs[p.code || f.slice(0, 2)] = p; } catch (e) { /* paquet illisible : ignoré */ }
  }
  return packs;
}
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const built = new Map();

/** Vocabulaire réuni de toutes les langues, la langue `primary` (celle du site) d'abord. */
function vocabulary(primary = i18n.current()) {
  const all = loadPacks();
  const code = all[primary] ? primary : (all.en ? 'en' : Object.keys(all)[0]);
  if (built.has(code)) return built.get(code);
  const order = [all[code], ...Object.values(all).filter((p) => p !== all[code])];
  const mainStop = new Set(all[code].stop || []);
  const take = (p, w) => p === all[code] || !mainStop.has(w); // mot vide de la langue du site : jamais pris ailleurs
  const V = {
    primary: code, langs: order.map((p) => p.code),
    stop: new Set(order.flatMap((p) => p.stop || [])),
    countryOf: new Map(), countryWords: {}, genreSyn: {}, energy: { calm: [], groove: [], energy: [] }, moodOf: new Map(), moodWords: {},
    countWords: new Set(), hourWords: new Set(), minuteWords: new Set(), excludeEnd: new Set(), separators: new Set(), glue: new Set(),
    said: {}, elision: new Set(), regions: REGIONS
  };
  for (const p of order) {
    for (const [c, words] of Object.entries(p.countries || {})) for (const w of words) if (take(p, w)) { if (!V.countryOf.has(w)) V.countryOf.set(w, [c]); (V.countryWords[c] = V.countryWords[c] || []).push(w); }
    for (const [r, words] of Object.entries(p.regions || {})) for (const w of words) if (REGIONS[r] && take(p, w) && !V.countryOf.has(w)) V.countryOf.set(w, REGIONS[r]);
    for (const [k, v] of Object.entries(p.genreSyn || {})) if (take(p, k) && !(k in V.genreSyn)) V.genreSyn[k] = v;
    for (const [lvl, words] of Object.entries(p.energy || {})) for (const w of words) if (take(p, w) && V.energy[lvl] && !V.energy[lvl].includes(w)) V.energy[lvl].push(w);
    for (const [m, words] of Object.entries(p.moods || {})) for (const w of words) if (take(p, w)) { if (!V.moodOf.has(w)) V.moodOf.set(w, []); if (!V.moodOf.get(w).includes(m)) V.moodOf.get(w).push(m); (V.moodWords[m] = V.moodWords[m] || []).push(w); }
    for (const k of ['countWords', 'hourWords', 'minuteWords', 'excludeEnd', 'separators', 'glue', 'elision']) for (const w of p[k] || []) V[k].add(w);
    for (const [a, forms] of Object.entries(p.said || {})) V.said[a] = [...new Set([...(V.said[a] || []), ...forms])];
  }
  for (const ws of Object.values(V.energy)) for (const w of ws) V.moodOf.delete(w); // déjà des énergies
  V.saidOf = new Map(); for (const [a, forms] of Object.entries(V.said)) for (const f of forms) V.saidOf.set(f, a);
  // Motifs
  const words = (set) => [...set].sort((a, b) => b.length - a.length).map(esc).join('|');
  V.countRe = new RegExp(`\\b(\\d{1,3})\\s*(?:${words(V.countWords)})\\b`, 'g');
  V.hourRe = new RegExp(`\\b(\\d{1,2})\\s*(?:${words(V.hourWords)})(?:\\s*(\\d{1,2}))?\\b`, 'g');
  V.minuteRe = new RegExp(`\\b(\\d{1,3})\\s*(?:${words(V.minuteWords)})\\b`, 'g');
  const ex = order.map((p) => p.exclude).filter(Boolean);
  V.excludeRe = new RegExp(`\\b(?:${ex.map((e, i) => (i ? e.replace(/\(\?<de>/g, '(?:') : e)).join('|')})(?<what>[^,;]+?)(?=,|;|\\b(?:${words(V.excludeEnd)})\\b|$)`, 'g');
  V.splitRe = new RegExp(`,|;|\\+|\\b(?:${words(V.separators)})\\b`);
  const joins = [...new Set(order.flatMap((p) => NUMBER_JOIN[p.code] || []))];
  V.numberWords = [...new Set(order.flatMap((p) => NUMBER_WORDS[p.code] || []))].sort((a, b) => b.length - a.length);
  V.numberJoin = joins;
  V.toDigits = (s) => order.reduce((acc, p) => (DIGITS[p.code] ? DIGITS[p.code](acc) : acc), s);
  V.yearRules = () => { const r = yearRules(new Date().getFullYear()); return [...order.flatMap((p) => r[p.code] || []), ...r.any]; };
  built.set(code, V);
  return V;
}

module.exports = { vocabulary, REGIONS, NAMED_REGIONS, packs: loadPacks };
