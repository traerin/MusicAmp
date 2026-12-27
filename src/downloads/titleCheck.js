/**
 * Le nom d'un fichier porte-t-il bien le titre demandé, et non un autre titre qui contient le même mot ailleurs ?
 *
 * Les mots demandés peuvent se trouver au mauvais endroit : « Kaplan - Hank » ne doit donner ni « Kaplan/Hank/03 Tour Eiffel »
 * (Hank est l'album), ni « … Hank Dutt, Lisa Kaplan… - Tour Eiffel » (des musiciens), ni « Hank - Tour Eiffel » (Hank est l'artiste), ni « Thank you ». Un fichier n'est refusé que sur un signe clair ;
 * dans le doute (« Artiste - Titre - Autre chose ») il est gardé, mais passe après les autres.
 *
 *   judge({ title, artist, text, words }, chemin) → 'ok' | 'doubt' | 'no'
 *     text : recherche par mots (artiste et titre non séparés) ; sinon title et artist.
 */
const { norm } = require('../trackNames');

const GENERIC = new Set(['remix', 'mix', 'edit', 'dub', 'vip', 'bootleg', 'rework', 'version', 'remaster', 'remastered', 'extended', 'club', 'radio', 'original', 'live', 'acoustic', 'instrumental', 'explicit', 'clean', 'single', 'ep', 'album', 'bonus', 'track', 'feat', 'ft', 'featuring', 'with', 'prod', 'by', 'official', 'audio', 'video', 'clip', 'hq', 'hd', 'web', 'flac', 'mp3', 'wav', 'kbps', 'master', 'full', 'lossless', 'and', 'et', 'the', 'demo', 'mono', 'stereo']);
const plain = (t) => String(t || '').replace(/[([{][^()[\]{}]*[)\]}]/g, ' ').replace(/\s(?:feat|ft|featuring)\b\.?.*$/i, ' ');
const tokens = (t) => norm(t).split(' ').filter(Boolean);
const wanted = (t) => { const a = tokens(plain(t)); return a.length ? a : tokens(t); };
const isNumber = (w) => /^\d+[a-z]?$/.test(w) || (/^[0-9a-f]{8}$/.test(w) && /\d/.test(w));
const has = (list, words) => words.length > 0 && words.every((w) => list.includes(w));

/** Mot trouvé dans un texte découpé : un mot court (« hank ») doit commencer un mot (pas « thank »), ou être collé à d'autres mots demandés (« daftpunk »). */
function holdsWord(list, word, all = [word]) {
  if (word.length > 4 || /[^\x00-\x7f]/.test(word)) return list.some((t) => t.includes(word));
  return list.some((t) => t.startsWith(word) || (t.includes(word) && [...all].sort((a, b) => b.length - a.length).reduce((rest, w) => rest.split(w).join(' '), t).trim() === ''));
}

function split(filePath) {
  const parts = String(filePath || '').split(/[\\/]/);
  const base = parts.pop().replace(/\.[a-z0-9]{2,4}$/i, '').replace(/_/g, ' ');
  const segments = base.split(/\s/.test(base.trim()) ? /\s+[-\u2013\u2014]+\s+/ : /-/).map((s) => tokens(plain(s))).filter((s) => s.length);
  return { all: tokens(base), segments, folder: tokens(parts.slice(-1).join(' ')), folders: tokens(parts.slice(-2).join(' ')) };
}

/** Nombre de mots qui disent autre chose que `known` (numéros et mentions de version ignorés). */
const extras = (list, known) => list.filter((w) => !isNumber(w) && !GENERIC.has(w) && !known.includes(w)).length;

function byTitle(title, artist, filePath, strict) {
  const T = wanted(title); const A = wanted(artist); if (!T.length) return 'ok';
  const f = split(filePath);
  if (!has(f.all, T)) {
    const key = T.join(''); // « kaplanhank », « OneMoreTime » : mots collés
    if (f.all.some((t) => t === key || (t.includes(key) && (key.length > 5 || t.split(key).join('') === A.join(''))))) return 'ok';
    return strict || key.length <= 5 ? 'no' : 'ok'; // titre long écrit autrement : la comparaison approchée en a déjà jugé
  }
  const seg = f.segments; const holds = seg.map((s) => has(s, T)); const last = holds.lastIndexOf(true);
  if (last < 0) return 'ok';
  const artistIsTitle = A.length > 0 && A.join(' ') === T.join(' ');
  const rest = seg.slice(last + 1);
  const other = rest.filter((s) => s.some((w) => !isNumber(w) && !GENERIC.has(w) && !A.includes(w) && !T.includes(w)) && !(A.length && s.some((w) => w.length > 1 && A.includes(w))));
  // Mots en trop autour du titre, là où il se trouve : « David Cossin, Hank Dutt, Lisa Kaplan… » est une liste de musiciens, pas un titre
  const extra = Math.min(...seg.filter((s, i) => holds[i]).map((s) => extras(s, [...A, ...T])));
  if (!other.length && extra >= 2) return 'doubt'; // « Hank Goes To Paris »
  if (!other.length || (artistIsTitle && holds.filter(Boolean).length > 1 && last === seg.length - 1)) return 'ok';
  // Quelque chose suit le titre : « Titre - Album », ou « Artiste (ou album) - Autre titre »
  if (extra >= 2) return 'no';
  if (!A.length) return 'doubt';
  if (artistIsTitle && holds.filter(Boolean).length < 2) return 'no';
  const artistBefore = seg.slice(0, last + 1).some((s) => has(s, A));
  if (!artistBefore) return 'no';                                             // « Hank - Tour Eiffel »
  if (rest.some((s) => s.every(isNumber)) || has(f.folder, T)) return 'no';   // « Kaplan - Hank - 03 - Tour Eiffel », ou dossier « Hank »
  return 'doubt';
}

function judge({ title = '', artist = '', text = '', words = null }, filePath) {
  if (!words || !words.length) return title ? byTitle(title, artist, filePath, false) : 'ok';
  const sides = String(text || '').split(/\s+[-\u2013\u2014]+\s+/).filter((s) => wanted(s).length);
  if (sides.length >= 2) { // « Artiste - Titre », ou l'inverse
    const [a, b] = [sides[0], sides[sides.length - 1]];
    const v = [byTitle(b, a, filePath, true), byTitle(a, b, filePath, true)];
    return v.includes('ok') ? 'ok' : v.includes('doubt') ? 'doubt' : 'no';
  }
  // Texte libre : refusé si des mots ne sont que dans les dossiers, que le nom du fichier n'en apporte aucun, et qu'il dit autre chose
  const f = split(filePath);
  if (words.every((w) => holdsWord(f.all, w, words))) {
    // Tous là, mais dans une liste de noms, et le nom finit par autre chose : c'est un autre titre
    const said = f.segments.filter((s) => extras(s, []) > 0); const end = said[said.length - 1] || [];
    const inEnd = words.some((w) => holdsWord(end, w, words));
    return inEnd || !said.length || said.slice(0, -1).reduce((n, s) => n + extras(s, words), 0) < 2 ? 'ok' : 'no';
  }
  const brings = words.some((w) => holdsWord(f.all, w, words) && !holdsWord(f.folders, w, words));
  const other = f.segments.flat().some((w) => !isNumber(w) && !GENERIC.has(w) && !words.some((x) => w.includes(x)));
  return !brings && other ? 'no' : 'ok';
}

module.exports = { judge, holdsWord };
