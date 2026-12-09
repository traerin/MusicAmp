/**
 * Assistant local (optionnel) : deux petits modèles open source qui tournent sur le serveur, sans internet une fois
 * téléchargés, et ne servent qu'à la playlist sur mesure.
 *   - Whisper (base, multilingue) : repasse sur l'enregistrement d'une dictée pour une transcription plus juste que Vosk.
 *   - Un modèle de « sens des mots » (paraphrase-multilingual-MiniLM) : rapproche une expression inconnue
 *     (« dîner entre amis », « pour courir ») des ambiances, énergies et genres connus.
 * Rien n'est installé tant que l'utilisateur ne l'a pas demandé (≈ 95 Mo de moteur une fois nettoyé, commun ; Whisper
 * ≈ 75 Mo ; sens des mots ≈ 135 Mo : chaque fonction s'installe à part) : le moteur (transformers.js / onnxruntime) va dans ai-runtime/ à côté de node_modules, les modèles dans
 * ai-runtime/models. « Désactiver » garde les fichiers ; « Désinstaller » (Réglages du lecteur, après confirmation)
 * supprime ai-runtime/ et seulement lui.
 */
const i18n = require('./i18n');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { log } = require('./logger');

const DIR = process.env.AI_RUNTIME_DIR || path.join(__dirname, '..', 'ai-runtime');
const MODELS = path.join(DIR, 'models');
const STATE = path.join(DIR, 'state.json');
const PKG = '@huggingface/transformers@4';
const EMBED_MODEL = process.env.AI_EMBED_MODEL || 'Xenova/paraphrase-multilingual-MiniLM-L12-v2';
const EMBED_DTYPE = process.env.AI_EMBED_DTYPE || 'q8';
// Whisper : « base » par défaut (rapide, ≈ 75 Mo) ; « small » au choix dans les réglages (plus juste, ≈ 250 Mo, 3 à 4 fois plus lent)
const WHISPER_MODELS = { base: 'Xenova/whisper-base', small: 'Xenova/whisper-small' };
const IDLE_MS = 20 * 60 * 1000; // modèles libérés de la mémoire après 20 min sans usage

const st = { installing: false, step: '', progress: 0, error: '', models: { embed: 'absent', whisper: 'absent' } };
const readState = () => { try { return JSON.parse(fs.readFileSync(STATE, 'utf8')); } catch (e) { return {}; } };
const writeState = (x) => { try { fs.mkdirSync(DIR, { recursive: true }); fs.writeFileSync(STATE, JSON.stringify({ ...readState(), ...x })); } catch (e) { /* rien */ } };
const libPath = () => path.join(DIR, 'node_modules', '@huggingface', 'transformers');
const installed = () => fs.existsSync(path.join(libPath(), 'package.json'));
// Deux fonctions indépendantes, chacune avec son modèle : « whisper » (dictée relue) et « embed » (sens des mots).
// state.json : { whisper: true/false, embed: true/false } (ancienne forme { enabled } : les deux)
const FEATURES = ['embed', 'whisper'];
const isOn = (name) => { if (!installed()) return false; const x = readState(); return x[name] !== undefined ? x[name] === true : x.enabled === true; };
const enabled = () => FEATURES.some(isOn);
/**
 * Mémoire dont MusicAmp dispose vraiment : la limite de SON service Docker (mem_limit, lue dans le cgroup v2 ou v1)
 * et ce qu'il utilise déjà (cache de fichiers récupérable déduit), sinon la mémoire libre du système (LXC, machine).
 * { limitMb (null si pas de limite), availMb, budgetMb (limite, sinon mémoire totale) }.
 */
function memInfo() {
  const rd = (f) => { try { return fs.readFileSync(f, 'utf8').trim(); } catch (e) { return null; } };
  const stat = (f, key) => { const t = rd(f); const m = t && new RegExp(`^${key} (\\d+)$`, 'm').exec(t); return m ? Number(m[1]) : 0; };
  let limit = null; let used = null;
  const v2 = rd('/sys/fs/cgroup/memory.max');
  if (v2 !== null) { if (/^\d+$/.test(v2)) { limit = Number(v2); used = Number(rd('/sys/fs/cgroup/memory.current') || 0) - stat('/sys/fs/cgroup/memory.stat', 'inactive_file'); } }
  else {
    const v1 = rd('/sys/fs/cgroup/memory/memory.limit_in_bytes');
    if (v1 && /^\d+$/.test(v1) && Number(v1) < 2 ** 60) { limit = Number(v1); used = Number(rd('/sys/fs/cgroup/memory/memory.usage_in_bytes') || 0) - stat('/sys/fs/cgroup/memory/memory.stat', 'total_inactive_file'); }
  }
  if (limit && limit >= os.totalmem()) limit = null; // « limite » plus grande que la machine : pas de vraie limite
  const sysFree = os.freemem();
  const avail = limit ? Math.min(sysFree, Math.max(0, limit - Math.max(0, used))) : sysFree;
  return { limitMb: limit ? Math.round(limit / 1e6) : null, availMb: Math.round(avail / 1e6), budgetMb: Math.round((limit || os.totalmem()) / 1e6) };
}
// Whisper small : seulement si MusicAmp a au moins ≈ 3 Go à lui (lecteur + modèle de sens + Whisper small + marge)
const SMALL_BUDGET_MB = 3000;
const smallOk = () => memInfo().budgetMb >= SMALL_BUDGET_MB;
// Choisi « small » mais pas assez de mémoire (limite baissée depuis) : base à la place, sans rien effacer
const whisperSize = () => (readState().whisperSize === 'small' && smallOk() ? 'small' : 'base');
const idDir = (id) => path.join(MODELS, ...id.split('/'));
const modelDir = (name, size) => idDir(name === 'embed' ? EMBED_MODEL : WHISPER_MODELS[size || whisperSize()]);
const modelThere = (name) => fs.existsSync(modelDir(name));
const anyThere = (name) => (name === 'whisper' ? Object.keys(WHISPER_MODELS).some((z) => fs.existsSync(modelDir('whisper', z))) : modelThere(name));

let T = null;
function lib() {
  if (T) return T;
  T = require(libPath());
  T.env.cacheDir = MODELS; T.env.localModelPath = MODELS; T.env.allowRemoteModels = true;
  return T;
}

function status() {
  const broken = Object.values(st.models).includes('error');
  const feat = (n) => ({ enabled: isOn(n), installed: installed() && modelThere(n), state: st.models[n], broken: isOn(n) && st.models[n] === 'error', ...(n === 'whisper' ? { size: whisperSize(), any: installed() && anyThere('whisper') } : {}) });
  const mem = memInfo();
  return { mem, smallOk: mem.budgetMb >= SMALL_BUDGET_MB, broken, bytes: installed() ? diskBytes() : 0, loadedMb: st.loadedMb || 0, totalMb: st.totalMb || 0, installed: installed(), enabled: enabled(), installing: st.installing, step: st.step, progress: st.progress, error: st.error, models: { ...st.models }, whisper: feat('whisper'), embed: feat('embed') };
}

// --- Modèles (chargés à la demande, libérés après IDLE_MS) ---
const slots = { embed: null, whisper: null };
const timers = {};
function touch(name) {
  clearTimeout(timers[name]);
  timers[name] = setTimeout(async () => {
    const p = slots[name]; slots[name] = null; if (st.models[name] === 'ready') st.models[name] = 'idle';
    try { const m = await p; if (m && m.dispose) await m.dispose(); } catch (e) { /* rien */ }
  }, IDLE_MS);
}
const failedAt = {};
const why = (e) => (/fetch failed|ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ETIMEDOUT|network/i.test(String(e && e.message)) ? 'téléchargement impossible (le serveur n\'arrive pas à joindre huggingface.co)' : String((e && e.message) || e));
function load(name) {
  if (slots[name]) { touch(name); return slots[name]; }
  if (failedAt[name] && Date.now() - failedAt[name] < 5 * 60 * 1000 && !st.installing) return Promise.reject(new Error(st.error || 'modèle indisponible')); // pas de nouvel essai à chaque frappe
  const t = lib();
  st.models[name] = 'loading';
  // Mémoire : un modèle trop gros pour ce qui reste fait ramer tout le serveur (échange sur le disque) : refusé avant
  const need = name === 'embed' ? 400 : whisperSize() === 'small' ? 1400 : 600; // Mo, à peu près, une fois chargé
  const mem = memInfo(); const free = mem.availMb;
  if (free < need + 150) { // + marge pour le reste du lecteur
    st.models[name] = 'error'; failedAt[name] = Date.now();
    const where = mem.limitMb ? `MusicAmp (limite de son service : ${mem.limitMb} Mo)` : 'le serveur';
    const err = new Error(`mémoire insuffisante pour ${where} : ${free} Mo disponibles, il en faut environ ${need + 150}${name === 'whisper' && whisperSize() === 'small' ? ' ; choisis Whisper « Rapide (base) »' : ''}`);
    log(`${i18n.t('log.local_assistant_x_2', err.message)}`); return Promise.reject(err);
  }
  // Avancement du téléchargement : tous les fichiers du modèle ensemble ; une ligne de journal tous les 10 %
  const files = new Map(); let lastLog = -10;
  const progress_callback = (x) => {
    if (!x || !x.file) return;
    if (x.status === 'progress' && x.total) files.set(x.file, [x.loaded || 0, x.total]);
    else if (x.status === 'done' && files.has(x.file)) { const [, tot] = files.get(x.file); files.set(x.file, [tot, tot]); }
    let l = 0; let tt = 0; for (const [a, b] of files.values()) { l += a; tt += b; }
    if (!tt) return;
    const pc = Math.min(100, Math.round((l / tt) * 100)); st.progress = pc; st.loadedMb = Math.round(l / 1e6); st.totalMb = Math.round(tt / 1e6);
    if (pc >= lastLog + 10) { lastLog = pc - (pc % 10); log(`${i18n.t('log.local_assistant_x_x_x_x', name === 'embed' ? i18n.t('server.meaning_model') : `Whisper ${whisperSize()}`, pc, st.loadedMb, st.totalMb)}`); }
  };
  // Calcul : la moitié des cœurs au plus, pour que le reste du serveur (pages, téléchargements) continue de répondre
  const session_options = { intraOpNumThreads: Math.max(1, Math.floor(os.cpus().length / 2)), interOpNumThreads: 1 };
  st.progress = 0; st.loadedMb = 0; st.totalMb = 0;
  const p = name === 'embed'
    ? t.pipeline('feature-extraction', EMBED_MODEL, { dtype: EMBED_DTYPE, progress_callback, session_options })
    : t.pipeline('automatic-speech-recognition', WHISPER_MODELS[whisperSize()], { dtype: 'q8', progress_callback, session_options }); // compressé : base ≈ 75 Mo, small ≈ 250 Mo
  slots[name] = p.then((m) => { st.models[name] = 'ready'; delete failedAt[name]; return m; }, (e) => { slots[name] = null; st.models[name] = 'error'; failedAt[name] = Date.now(); const err = new Error(why(e)); log(`${i18n.t('log.local_assistant_model_x_unavailable_x', name === 'embed' ? 'de sens' : i18n.t('player.whisper'), err.message)}`); throw err; });
  touch(name);
  return slots[name];
}

// --- Installation (une fois, à la demande) ---
function npmInstall() {
  return new Promise((resolve, reject) => {
    fs.mkdirSync(DIR, { recursive: true });
    const pj = path.join(DIR, 'package.json');
    if (!fs.existsSync(pj)) fs.writeFileSync(pj, JSON.stringify({ name: 'musicamp-ai-runtime', private: true, description: 'Assistant local de MusicAmp (optionnel)' }, null, 2));
    // --ignore-scripts : le moteur pour processeur est déjà dans le paquet ; le script ne télécharge que des extras (CUDA)
    const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
    const p = spawn(npm, ['install', PKG, '--prefix', DIR, '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund'], { cwd: DIR, stdio: ['ignore', 'ignore', 'pipe'] });
    let err = ''; p.stderr.on('data', (d) => { err = (err + d).slice(-2000); });
    p.on('error', reject);
    p.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`npm install a échoué (code ${code}) : ${err.trim().split('\n').slice(-3).join(' ')}`))));
  });
}
/**
 * Le paquet npm embarque le moteur pour tous les systèmes (Windows, Mac, Linux arm/x64 : ≈ 290 Mo), une version pour
 * navigateur (≈ 140 Mo) et une bibliothèque d'images : seul le moteur de ce serveur sert ici. 484 Mo → ≈ 80 Mo.
 */
async function prune() { // suppressions asynchrones : le serveur continue de répondre pendant ce temps
  const nm = path.join(DIR, 'node_modules'); const jobs = []; const rm = (p) => { jobs.push(fs.promises.rm(path.join(nm, p), { recursive: true, force: true }).catch(() => {})); };
  const bin = path.join(nm, 'onnxruntime-node', 'bin', 'napi-v6');
  try {
    for (const os of fs.readdirSync(bin)) {
      if (os !== process.platform) { rm(path.join('onnxruntime-node', 'bin', 'napi-v6', os)); continue; }
      for (const arch of fs.readdirSync(path.join(bin, os))) if (arch !== process.arch) rm(path.join('onnxruntime-node', 'bin', 'napi-v6', os, arch));
    }
  } catch (e) { /* rien */ }
  // sharp (+ @img) reste : transformers.js le charge au démarrage de Whisper, même sans image ; seule la variante
  // de ce serveur est gardée (glibc ou musl, x64 ou arm64)
  for (const p of [path.join('onnxruntime-web', 'dist'), '@types']) rm(p);
  let musl = false; try { musl = process.platform === 'linux' && !(process.report.getReport().header || {}).glibcVersionRuntime; } catch (e) { /* glibc par défaut */ }
  const mine = `${process.platform === 'linux' && musl ? 'linuxmusl' : process.platform}-${process.arch}`;
  try { for (const d of fs.readdirSync(path.join(nm, '@img'))) if (d.startsWith('sharp-') && d !== `sharp-${mine}` && d !== `sharp-libvips-${mine}`) rm(path.join('@img', d)); } catch (e) { /* rien */ }
  await Promise.all(jobs);
}
/** Moteur complet ? (une version précédente retirait sharp, dont Whisper a besoin) */
const engineComplete = () => fs.existsSync(path.join(DIR, 'node_modules', 'sharp', 'package.json'));
/** Au démarrage : moteur installé mais incomplet → réparé en arrière-plan (npm remet ce qui manque, puis nettoyage). */
function repairAtStart() {
  if (!installed() || engineComplete() || st.installing) return;
  st.installing = true; st.step = 'moteur'; st.error = '';
  log(i18n.t('log.local_assistant_incomplete_engine_sharp_missing'));
  npmInstall().then(() => prune()).then(() => { sizeCache.at = 0; T = null; for (const k of Object.keys(require.cache)) if (k.startsWith(DIR)) delete require.cache[k]; log(i18n.t('log.local_assistant_engine_repaired')); })
    .catch((e) => { st.error = why(e); log(`${i18n.t('log.local_assistant_can_t_repair_x', st.error)}`); })
    .finally(() => { st.installing = false; st.step = ''; });
}
setTimeout(repairAtStart, 20000).unref();

/** Place occupée sur le disque (moteur + modèles), recalculée au plus toutes les minutes. */
let sizeCache = { at: 0, bytes: 0 };
let sizing = false;
function diskBytes() { // recalculée en arrière-plan (sans bloquer le serveur) ; la valeur d'avant en attendant
  if (Date.now() - sizeCache.at < 60000 || sizing) return sizeCache.bytes;
  sizing = true;
  (async () => {
    let n = 0; const walk = async (d) => { let list = []; try { list = await fs.promises.readdir(d, { withFileTypes: true }); } catch (e) { return; } for (const x of list) { const p = path.join(d, x.name); if (x.isDirectory()) await walk(p); else if (x.isFile()) { try { n += (await fs.promises.stat(p)).size; } catch (e) { /* rien */ } } } };
    await walk(DIR); sizeCache = { at: Date.now(), bytes: n }; sizing = false;
  })();
  return sizeCache.bytes;
}
/**
 * Désinstalle une partie (« whisper » ou « embed ») : son modèle seulement. Le moteur commun part avec la dernière partie
 * (seul, il ne sert à rien). Sans nom : tout ai-runtime/. Sur demande explicite seulement ; rien d'autre n'est touché.
 */
async function uninstall(name) {
  if (st.installing) throw new Error('Installation en cours : attends qu\'elle se termine.');
  if (FEATURES.includes(name) && FEATURES.some((f) => f !== name && anyThere(f))) {
    setEnabled(false, name);
    const p = slots[name]; slots[name] = null; clearTimeout(timers[name]);
    if (p) { try { const m = await p; if (m && m.dispose) await m.dispose(); } catch (e) { /* rien */ } }
    for (const z of name === 'whisper' ? Object.keys(WHISPER_MODELS) : [undefined]) fs.rmSync(modelDir(name, z), { recursive: true, force: true }); // Whisper : les deux tailles
    st.models[name] = 'absent'; delete failedAt[name]; sizeCache = { at: 0, bytes: 0 };
    log(`${i18n.t('log.local_assistant_x_uninstalled', name === 'whisper' ? i18n.t('player.whisper') : i18n.t('server.word_meaning_model'))}`);
    return status();
  }
  setEnabled(false);
  for (const n of Object.keys(slots)) { const p = slots[n]; slots[n] = null; if (p) { try { const m = await p; if (m && m.dispose) await m.dispose(); } catch (e) { /* rien */ } } }
  T = null; for (const k of Object.keys(require.cache)) if (k.startsWith(DIR)) delete require.cache[k];
  fs.rmSync(DIR, { recursive: true, force: true });
  st.models = { embed: 'absent', whisper: 'absent' }; st.error = ''; st.step = ''; sizeCache = { at: 0, bytes: 0 };
  log(i18n.t('log.local_assistant_uninstalled_ai_runtime_folder'));
  return status();
}
/** Installe le moteur s'il manque, puis le modèle des fonctions demandées (« whisper », « embed »), et les active. */
/** Change le modèle Whisper (« base » / « small ») : l'ancien est libéré de la mémoire, le nouveau téléchargé s'il manque. */
async function setWhisperSize(size) {
  if (!WHISPER_MODELS[size]) throw new Error('Taille de Whisper inconnue.');
  if (size === 'small' && !smallOk()) { const m = memInfo(); throw new Error(`Whisper small demande environ ${SMALL_BUDGET_MB / 1000} Go pour MusicAmp ; ${m.limitMb ? `la limite de son service est de ${m.limitMb} Mo` : `le serveur n'a que ${m.budgetMb} Mo`}.`); }
  if (st.installing) throw new Error('Installation en cours : attends qu\'elle se termine.');
  writeState({ whisperSize: size });
  const p = slots.whisper; slots.whisper = null; clearTimeout(timers.whisper); delete failedAt.whisper;
  if (p) { try { const m = await p; if (m && m.dispose) await m.dispose(); } catch (e) { /* rien */ } }
  st.models.whisper = 'absent';
  log(`${i18n.t('log.local_assistant_whisper_x_chosen', size)}`);
  if (isOn('whisper') && !modelThere('whisper')) return install(['whisper']);
  return status();
}
async function install(features = FEATURES) {
  features = [].concat(features).filter((f) => FEATURES.includes(f)); if (!features.length) features = FEATURES;
  if (st.installing) return status();
  st.installing = true; st.error = ''; st.progress = 0; for (const n of Object.keys(failedAt)) delete failedAt[n];
  (async () => {
    try {
      if (!installed()) { st.step = 'moteur'; log(i18n.t('log.local_assistant_installing_the_engine_a')); await npmInstall(); await prune(); sizeCache.at = 0; }
      else if (!engineComplete()) { st.step = 'moteur'; log(i18n.t('log.local_assistant_incomplete_engine_repairing')); await npmInstall(); await prune(); sizeCache.at = 0; }
      else await prune(); // installé par une version précédente : nettoyé aussi
      writeState(Object.fromEntries(features.map((f) => [f, true])));
      if (features.includes('embed')) { st.step = 'sens'; st.progress = 0; log(i18n.t('log.local_assistant_downloading_the_word_meaning')); await load('embed'); }
      if (features.includes('whisper')) { st.step = 'whisper'; st.progress = 0; log(`${i18n.t('log.local_assistant_downloading_whisper_x_x', whisperSize(), whisperSize() === 'small' ? i18n.t('player.250_mb') : i18n.t('player.75_mb'))}`); await load('whisper'); }
      st.step = ''; sizeCache.at = 0; log(`${i18n.t('log.local_assistant_ready_x', features.map((f) => (f === 'whisper' ? i18n.t('player.dictation_checked_by_whisper') : i18n.t('server.understanding_moods'))).join(' et '))}`);
    } catch (e) {
      st.error = why(e); log(`${i18n.t('log.local_assistant_x', st.error)}`);
    } finally { st.installing = false; }
  })();
  return status();
}
/** Active / désactive une fonction (fichiers gardés). Sans nom : les deux. */
function setEnabled(on, name) {
  const names = FEATURES.includes(name) ? [name] : FEATURES;
  writeState(Object.fromEntries(names.map((n) => [n, Boolean(on)])));
  if (!on) for (const n of names) { clearTimeout(timers[n]); const p = slots[n]; slots[n] = null; st.models[n] = 'idle'; if (p) p.then((m) => m && m.dispose && m.dispose()).catch(() => {}); }
  return status();
}

// --- Sens des mots ---
const vecCache = new Map(); // texte → vecteur (normalisé)
async function embed(texts) {
  const m = await load('embed');
  const todo = [...new Set(texts.filter((t) => !vecCache.has(t)))];
  for (let i = 0; i < todo.length; i += 64) {
    const part = todo.slice(i, i + 64);
    const out = (await m(part, { pooling: 'mean', normalize: true })).tolist();
    part.forEach((t, j) => vecCache.set(t, out[j]));
  }
  if (vecCache.size > 20000) vecCache.clear();
  return texts.map((t) => vecCache.get(t));
}
const dot = (a, b) => { let s = 0; for (let i = 0; i < a.length; i++) s += a[i] * b[i]; return s; };
/**
 * Pour chaque expression, les candidats les plus proches par le sens.
 * candidates : [{ text, k, v, t }] (text : ce qui est comparé). Renvoie [[{ ...candidat, score }]] (triés).
 */
async function closest(phrases, candidates, top = 3) {
  if (!isOn('embed') || !phrases.length || !candidates.length) return phrases.map(() => []);
  const P = await embed(phrases); const C = await embed(candidates.map((c) => c.text));
  return P.map((p) => candidates.map((c, i) => ({ ...c, score: dot(p, C[i]) })).sort((a, b) => b.score - a.score).slice(0, top));
}

// --- Whisper ---
let queue = Promise.resolve();
const LANG = { fr: 'french', en: 'english', es: 'spanish', de: 'german', it: 'italian', pt: 'portuguese', nl: 'dutch' };
/** pcm : Int16 mono 16 kHz (Buffer). Renvoie le texte transcrit. */
function transcribe(pcm, lang = 'fr') {
  const run = async () => {
    if (!isOn('whisper')) throw new Error('Dictée relue par Whisper désactivée.');
    const n = Math.floor(pcm.length / 2); if (n < 16000 * 0.3) return '';
    const audio = new Float32Array(Math.min(n, 16000 * 60));
    for (let i = 0; i < audio.length; i++) audio[i] = pcm.readInt16LE(i * 2) / 32768;
    const m = await load('whisper');
    const t0 = Date.now();
    const out = await m(audio, { language: LANG[lang] || 'french', task: 'transcribe', chunk_length_s: 30 });
    const text = String((out && out.text) || '').replace(/\s+/g, ' ').trim();
    log(`${i18n.t('log.whisper_x_s_of_audio_transcribed', (audio.length / 16000).toFixed(1), ((Date.now() - t0) / 1000).toFixed(1))}`);
    return text;
  };
  const p = queue.then(run, run); queue = p.catch(() => {});
  return p;
}

module.exports = { memInfo, status, install, uninstall, setWhisperSize, setEnabled, enabled, isOn, closest, transcribe };
