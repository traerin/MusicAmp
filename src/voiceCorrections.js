'use strict';
/**
 * Carnet de corrections de la dictée (playlist sur mesure) : « j'ai entendu X » → « je voulais dire Y ».
 *
 * Le modèle de reconnaissance vocale a un vocabulaire figé : un mot qu'il ne connaît pas (souvent un genre en anglais,
 * un nom d'artiste) est remplacé par les mots les plus proches qu'il connaît (« downtempo » → « dame tempo »). On ne
 * peut pas lui apprendre de mots, mais on corrige son texte avant l'analyse : corrections apprises (data/
 * voice-corrections.json, communes à tous les appareils), plus quelques-unes fournies d'office pour des genres anglais.
 * Elles s'appliquent aussi au texte tapé. Langue : celle du site, qui est aussi celle de la dictée ; un carnet par langue
 * (voice-corrections.json : français, comme avant ; voice-corrections-<langue>.json pour les autres), les corrections d'une
 * langue ne servant pas à un modèle d'une autre langue.
 */
const fs = require('fs');
const i18n = require('./i18n');
const path = require('path');

const FILE = process.env.VOICE_CORRECTIONS_FILE || path.join(path.dirname(process.env.SETTINGS_FILE || path.join(__dirname, '..', 'data', 'settings.json')), 'voice-corrections.json');
const fold = (x) => String(x || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[’`]/g, "'").replace(/[^a-z0-9&' -]+/g, ' ').replace(/\s+/g, ' ').trim();

// Fournies d'office, par langue : ce qu'un petit modèle de cette langue a des chances d'entendre pour des genres anglais.
// Suppositions : le carnet appris complète.
const BUILTIN_FR = [
  [['dame tempo', 'daoun tempo', 'down tempo', 'dont tempo', 'don tempo', 'dans tempo'], 'downtempo'],
  [['dub step', 'deub step', 'deubstep', 'dubstep', 'deux steppe', 'du step'], 'dubstep'],
  [['drum and bass', 'drame and basse', 'drum ande basse', 'drome et basse', 'drame et basse', 'drum et basse', 'drum and base', 'dram and bass'], 'drum and bass'],
  [['dip house', 'di pause', 'dipe house', 'deep ouse', 'dip ouse', 'deep house'], 'deep house'],
  [['tech ouse', 'tec house', 'teck house', 'tek house'], 'tech house'],
  [['tri pop', 'trip op', 'tripe hop', 'trip hope', 'tripop', 'trip hop'], 'trip hop'],
  [['hip hope', 'hip op', 'hippo', 'hip-hop'], 'hip hop'],
  [['lo fi', 'low fi', 'lot fi', 'lofi', 'l eau fi', 'lauffi'], 'lo-fi'],
  [['afro bit', 'afro bite', 'afro beat', 'afro bits'], 'afrobeat'],
  [['r and b', 'r n b', 'air an bi', 'ere and bi', 'aire and bi', 'r et b'], 'r&b'],
  [['dense hall', 'dance hall', 'danse hall', 'dense hole'], 'dancehall'],
  [['fonk', 'fanque', 'fonque'], 'funk'],
  [['djaz', 'jaze', 'djazz'], 'jazz'],
  [['ponk', 'peunk', 'peunque', 'ponque'], 'punk'],
  [['blouse', 'blouses', 'blous'], 'blues'],
  [['ambiante', 'ambiant', 'ambiance music'], 'ambient'],
  [['regue', 'reggaee', 'reguee', 'raggae', 'reggay'], 'reggae'],
  [['garage uk', 'u k garage', 'uk garage'], 'uk garage'],
  [['trance', 'trans'], 'trance'],
  [['house music', 'aouce', 'haouse'], 'house']
];

const BUILTIN_EN = [
  [['down tempo', 'dawn tempo'], 'downtempo'],
  [['dub step', 'dab step'], 'dubstep'],
  [['drum and base', 'drum in bass', 'drum n base', 'drum and bass'], 'drum and bass'],
  [['tech ouse', 'tek house', 'tack house'], 'tech house'],
  [['trip hope', 'trip op', 'trip hop'], 'trip hop'],
  [['lo fi', 'low fi', 'low fie'], 'lo-fi'],
  [['afro beat', 'afro beats'], 'afrobeat'],
  [['r and b', 'are and be', 'are and bee', 'r n b'], 'r&b'],
  [['dance hall'], 'dancehall'],
  [['you k garage', 'u k garage'], 'uk garage'],
  [['hip hope', 'hip op'], 'hip hop']
];
const BUILTIN = { fr: BUILTIN_FR, en: BUILTIN_EN };

const lang = () => i18n.current();
/** Carnet d'une langue : le français garde le fichier d'origine (rien n'est déplacé ni renommé). */
const fileOf = (l) => (l === 'fr' ? FILE : FILE.replace(/\.json$/, `-${l}.json`));
const stores = new Map();
function load() {
  const l = lang();
  if (stores.has(l)) return stores.get(l);
  let st;
  try { st = JSON.parse(fs.readFileSync(fileOf(l), 'utf8')); } catch (e) { st = []; }
  if (!Array.isArray(st)) st = [];
  stores.set(l, st);
  return st;
}
function save() {
  const l = lang(); const file = fileOf(l); const st = stores.get(l) || [];
  try { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(`${file}.tmp`, JSON.stringify(st, null, 2)); fs.renameSync(`${file}.tmp`, file); } catch (e) { /* lecture seule : en mémoire */ }
}

/** Corrections apprises : [{ heard, meant, at }]. */
function list() { return load().slice().sort((a, b) => b.at - a.at); }

/** Apprend (ou remplace) une correction. */
function add(heard, meant) {
  const h = fold(heard); const m = String(meant || '').trim().slice(0, 80);
  if (!h || !m || h.length > 80 || fold(m) === h) throw new Error(i18n.t('server.correction_incomplete'));
  const st = load();
  const i = st.findIndex((x) => x.heard === h);
  if (i >= 0) st.splice(i, 1);
  st.push({ heard: h, meant: m, at: Date.now() });
  if (st.length > 500) st.splice(0, st.length - 500);
  save();
  return { heard: h, meant: m };
}

function remove(heard) {
  const h = fold(heard); const st = load();
  const i = st.findIndex((x) => x.heard === h);
  if (i >= 0) { st.splice(i, 1); save(); }
  return { removed: i >= 0 };
}

/** Motif qui retrouve un texte replié dans le texte d'origine (accents, majuscules, apostrophes, tirets ignorés). */
const LETTERS = { a: '[aàâäáã]', e: '[eéèêë]', i: '[iîïí]', o: '[oôöóõ]', u: '[uùûüú]', c: '[cç]', n: '[nñ]', y: '[yÿ]' };
function pattern(h) {
  return h.split('').map((ch) => (LETTERS[ch] || (ch === ' ' || ch === '-' ? '[\\s\\-]+' : ch === "'" ? "['’`]" : ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))).join('');
}

/**
 * Applique les corrections (apprises d'abord, puis celles fournies d'office ; les plus longues avant) sur des mots
 * entiers, dans le texte d'origine (le reste de la phrase garde ses accents). Renvoie { text, changes: [[entendu, voulu]] }.
 */
function apply(text) {
  const pairs = [...load().map((x) => [x.heard, x.meant]), ...(BUILTIN[lang()] || []).flatMap(([heard, meant]) => heard.map((h) => [fold(h), meant]))]
    .filter(([h, m]) => h && fold(m) !== h)
    .sort((a, b) => b[0].length - a[0].length);
  let t = String(text || ''); const changes = [];
  for (const [h, m] of pairs) {
    const re = new RegExp(`(^|[\\s,;.!?'’(])${pattern(h)}(?=$|[\\s,;.!?)])`, 'gi');
    if (re.test(t)) { re.lastIndex = 0; t = t.replace(re, (all, before) => `${before}${m}`); changes.push([h, m]); }
  }
  return { text: t, changes };
}

module.exports = { list, add, remove, apply, fold };
