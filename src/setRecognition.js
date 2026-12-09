/**
 * Import par lot, onglet « Playlists et sets » (BÊTA) : reconnaissance audio d'un set SoundCloud sans tracklist écrite.
 *
 * Principe (comme quelqu'un qui lancerait Shazam pendant l'écoute du set) :
 *   1. ffmpeg (déjà présent dans le conteneur) lit le flux d'écoute public du set et le convertit en son brut, EN MÉMOIRE ;
 *   2. toutes les 45 secondes, on garde 12 secondes de son, dont on calcule l'empreinte Shazam (bibliothèque shazamio-core),
 *      puis le son est aussitôt jeté ;
 *   3. chaque empreinte est envoyée à Shazam, une à la fois, avec une pause entre deux demandes ; écoute approfondie (par défaut) :
 *      un extrait non reconnu est réessayé en compensant la vitesse du DJ (disque accéléré de 3 ou 6 %, ralenti de 3 %) ;
 *      Sauts : un morceau reconnu sur 2 extraits d'affilée continue sans doute : l'extrait suivant n'est pas envoyé (environ
 *      un tiers de demandes en moins sur un set), le suivant est réécouté pour repérer le changement de morceau ;
 *   4. les résultats identiques qui se suivent sont regroupés en un seul morceau (avec son heure de début dans le set) ;
 *      un passage non reconnu d'au moins 1 min 30 devient une ligne « ID ».
 *
 * Rien n'est enregistré sur le disque à partir du flux : ni le son, ni un extrait, ni un fichier audio. Seuls les titres trouvés
 * sont gardés (data/set-recognition.json, sans limite pratique : une analyse ne part que par le bouton de la page). Ce n'est donc
 * pas un téléchargement : la règle reste respectée, on ne fait jamais de fichier à partir du flux d'écoute.
 *
 * Enregistrement envoyé depuis l'ordinateur (startFile) : le fichier de l'utilisateur est écrit dans data/set-uploads le temps de
 * l'écoute, puis supprimé (fin, annulation, erreur ou redémarrage). Mixcloud : pas d'écoute (flux chiffré), voir importSources.js.
 *
 * Limites (bêta) :
 *   - SoundCloud seulement (pas de YouTube : son flux est protégé contre les robots) ;
 *   - flux chiffrés (certains titres « Go+ ») illisibles : message clair ;
 *   - Shazam ne connaît pas les morceaux non sortis, ni toujours les edits / remixes de DJ ;
 *   - API Shazam non officielle : elle peut changer ou limiter le nombre de demandes. Une seule analyse à la fois.
 *
 * Installation (une fois) : docker exec musicamp npm install shazamio-core   (puis redémarrer le conteneur)
 * Test depuis le serveur   : docker exec musicamp node scripts/test-set-recognition.js <lien du set SoundCloud>
 */
const i18n = require('./i18n');
const axios = require('axios');
const { spawn } = require('child_process');
const config = require('./config');
const { log } = require('./logger');
const { transition } = require('./stateMachines'); // états : voir src/stateMachines.js
const { HttpError } = require('./helpers');

const RATE = 16000;            // son brut : 16 kHz, mono, nombres à virgule 32 bits (ce que Shazam utilise)
const WINDOW_S = 12;           // durée de chaque extrait analysé
const STEP_S = 45;             // un extrait toutes les 45 s
const FIRST_S = 20;            // premier extrait à 0:20 (les toutes premières secondes sont souvent du bruit ou une intro)
const MAX_DURATION_S = 6 * 3600;
/**
 * Écoute approfondie : un DJ joue souvent ses disques un peu accélérés (ou ralentis), ce qui décale la hauteur et le tempo :
 * l'empreinte ne correspond plus et Shazam ne reconnaît rien. Pour un extrait non reconnu, on réessaie en « remettant » le son
 * à la vitesse d'origine, pour ces écarts courants (+3 %, +6 %, −3 %), et on s'arrête au premier résultat.
 */
const SPEEDS = [1.03, 1.06, 0.97];
// Pause entre deux demandes à Shazam (il accepte environ 20 demandes par minute : au-delà, il fait patienter), attentes s'il refuse
const timing = { pause: 2800, waits: [20000, 45000, 90000] };
const MAX_KEPT = 5000;        // analyses terminées gardées : toutes, en pratique (une analyse ne part que par le bouton de la page)
const MIN_ESTIMATE_MS = 20000; // pas d'estimation du temps restant avant 20 s d'écoute et 5 extraits : elle serait trompeuse
const fs = require('fs');
const path = require('path');
const JOBS_FILE = path.join(path.dirname(process.env.SETTINGS_FILE || path.join(__dirname, '..', 'data', 'settings.json')), 'set-recognition.json');
// Enregistrement d'un set envoyé depuis l'ordinateur : gardé le temps de l'analyse seulement, puis supprimé
const UPLOAD_DIR = path.join(path.dirname(JOBS_FILE), 'set-uploads');
const isFileId = (id) => /^file-[a-f0-9]{16}$/.test(String(id));
function dropUpload(job) { if (job && job.file) { fs.rm(job.file, { force: true }, () => {}); job.file = null; } }
/**
 * Avis de l'utilisateur sur les morceaux reconnus (« Juste » / « Faux »), par set : { [id du set]: { [clé]: { verdict, artist,
 * title, at } } }. Gardés à part de l'historique des analyses : ils survivent à une nouvelle analyse du même set, ce qui
 * permet de mesurer les progrès (morceaux confirmés retrouvés, erreurs qui reviennent) avec scripts/bench-sets.js.
 */
const VERDICTS_FILE = path.join(path.dirname(JOBS_FILE), 'set-recognition-verdicts.json');
const SOUNDCLOUD_HEADERS = { 'User-Agent': config.BROWSER_USER_AGENT, Origin: 'https://soundcloud.com', Referer: 'https://soundcloud.com/' };

const SHAZAM_AGENTS = [
  'Dalvik/2.1.0 (Linux; U; Android 10; SM-G973F Build/QP1A.190711.020)',
  'Dalvik/2.1.0 (Linux; U; Android 11; Pixel 4a Build/RQ3A.210805.001.A1)',
  'Dalvik/2.1.0 (Linux; U; Android 12; SM-A525F Build/SP1A.210812.016)'
];

// Adresses remplaçables par les tests (pas de réseau dans les tests automatiques)
const endpoints = {
  shazam: 'https://amp.shazam.com/discovery/v5/en/US/android/-/tag',
  soundcloud: 'https://api-v2.soundcloud.com',
  protocols: 'https,tls,tcp,crypto',                                  // ffmpeg : HTTPS seulement (pas de fichier local)
  check: (url) => require('./security').assertSafeUrl(url)            // adresse du flux : site connu, pas le réseau local
};

let verdicts = null;
const verdictKey = (artist, title) => `${require('./trackNames').norm(artist)}|${require('./trackNames').norm(title)}`;
function loadVerdicts() {
  if (verdicts) return verdicts;
  try { verdicts = JSON.parse(fs.readFileSync(VERDICTS_FILE, 'utf8')) || {}; } catch (e) { verdicts = {}; }
  return verdicts;
}
function saveVerdicts() {
  try {
    fs.mkdirSync(path.dirname(VERDICTS_FILE), { recursive: true });
    const tmp = `${VERDICTS_FILE}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(verdicts));
    fs.renameSync(tmp, VERDICTS_FILE);
  } catch (err) { log(`${i18n.t('log.audio_recognition_can_t_save_opinions', err.message)}`); }
}
/** Morceaux du set avec l'avis de l'utilisateur (verdict : 'ok', 'wrong' ou absent). */
function withVerdicts(job) {
  const mine = loadVerdicts()[job.id] || {};
  return (job.tracks || []).map((t) => {
    if (t.unknown) return t;
    const v = mine[verdictKey(t.artist, t.title)];
    return v ? { ...t, verdict: v.verdict } : t;
  });
}

/**
 * « Juste » ou « Faux » pour un morceau reconnu (verdict null : retire l'avis). Un morceau « Faux » n'est plus sélectionné ;
 * un morceau « Juste » l'est, même s'il était « à vérifier ».
 */
function setVerdict(id, { artist, title, verdict } = {}) {
  const job = jobs.get(String(id || ''));
  if (!job) throw new HttpError(404, i18n.t('server.analysis_not_found'));
  if (verdict !== null && verdict !== 'ok' && verdict !== 'wrong') throw new HttpError(400, i18n.t('server.expected_opinion_ok_wrong_or_null'));
  const track = (job.tracks || []).find((t) => !t.unknown && t.artist === artist && t.title === title);
  if (!track) throw new HttpError(404, i18n.t('server.track_not_found_in_this_analysis'));
  const all = loadVerdicts();
  const mine = all[job.id] || (all[job.id] = {});
  const key = verdictKey(artist, title);
  if (verdict === null) delete mine[key];
  else mine[key] = { verdict, artist, title, at: Date.now() };
  if (!Object.keys(mine).length) delete all[job.id];
  saveVerdicts();
  log(`${i18n.t('log.x_audio_recognition_x_x_x', verdict === 'ok' ? '✅' : verdict === 'wrong' ? '❌' : '↩️', job.title, artist, title, verdict === 'ok' ? i18n.t('server.confirmed') : verdict === 'wrong' ? i18n.t('server.marked_wrong') : i18n.t('server.opinion_removed'))}`);
  return publicView(job);
}

let core = null;
/** Bibliothèque d'empreintes Shazam (chargée au premier usage, comme youtubei.js). */
function loadCore() {
  if (core) return core;
  try {
    core = require('shazamio-core');
  } catch (e) {
    if (e.code === 'MODULE_NOT_FOUND' && /shazamio-core/.test(e.message) && !/node_modules[\\/]shazamio-core[\\/]/.test(e.message)) {
      throw new HttpError(501, i18n.t('server.audio_recognition_requires_the_shazamio_core'));
    }
    // Installée mais impossible à charger (fichier .wasm manquant, Node trop ancien…) : on donne la vraie raison
    log(`${i18n.t('log.shazamio_core_installed_but_can_t', e.message)}`);
    throw new HttpError(501, `${i18n.t('server.the_shazamio_core_library_is_installed', String(e.message).split('\n')[0].slice(0, 200))}`);
  }
  return core;
}

const jobs = new Map();   // identifiant du morceau SoundCloud → analyse (en cours ou terminée)
let running = null;       // analyse en cours (une seule à la fois)
const queue = [];         // analyses en attente, dans l'ordre (elles s'enchaînent : une seule à la fois face à Shazam)
const MAX_QUEUE = 10;

const uuid = () => 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
  const r = (Math.random() * 16) | 0;
  return (c === 'x' ? r : ((r & 3) | 8)).toString(16);
}).toUpperCase();
const sleep = (ms, job) => new Promise((resolve) => {
  const t = setTimeout(resolve, ms);
  if (job) job.wake = () => { clearTimeout(t); resolve(); };
});
const clock = (s) => {
  const h = Math.floor(s / 3600); const m = Math.floor((s % 3600) / 60); const sec = Math.floor(s % 60);
  return h ? `${h}:${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}` : `${m}:${String(sec).padStart(2, '0')}`;
};

// =============================================================================
// SOUNDCLOUD : informations du set et adresse de son flux d'écoute
// =============================================================================

async function scGet(path, params = {}) {
  const catalog = require('./catalog');
  return catalog.withSoundCloudClientId(async (clientId) => {
    const { data } = await axios.get(path.startsWith('http') ? path : `${endpoints.soundcloud}/${path}`, { params: { ...params, client_id: clientId }, timeout: 20000 });
    return data;
  }, [401, 403]);
}

/** Flux lisible par ffmpeg : MP3 direct de préférence, sinon HLS non chiffré. */
function pickTranscoding(track) {
  const list = (track.media?.transcodings || []).filter((t) => t && t.url && t.format?.protocol && !/encrypted/i.test(t.format.protocol));
  return list.find((t) => t.format.protocol === 'progressive') || list.find((t) => t.format.protocol === 'hls') || null;
}

async function streamUrlOf(track, transcoding) {
  return scGet(transcoding.url, track.track_authorization ? { track_authorization: track.track_authorization } : {})
    .then((data) => {
      if (!data?.url || !/^https?:\/\//.test(data.url)) throw new HttpError(502, i18n.t('server.soundcloud_did_not_give_the_stream'));
      return data.url;
    })
    .then(async (url) => { await endpoints.check(url); return url; });
}

// =============================================================================
// SHAZAM
// =============================================================================

/** Envoie une empreinte à Shazam → { key, artist, title, album } ou null (rien reconnu). */
async function askShazam(sig) {
  const body = {
    timezone: 'Europe/Paris',
    signature: { uri: sig.uri, samplems: sig.samplems },
    timestamp: Date.now(), context: {}, geolocation: {}
  };
  const { data } = await axios.post(`${endpoints.shazam}/${uuid()}/${uuid()}`, body, {
    params: { sync: 'true', webv3: 'true', sampling: 'true', connected: '', shazamapiversion: 'v3', sharehub: 'true', hubv5minorversion: 'v5.1', hidelb: 'true', video: 'v3' },
    headers: {
      'X-Shazam-Platform': 'ANDROID', 'X-Shazam-AppVersion': '14.1.0', Accept: '*/*', 'Content-Type': 'application/json',
      'Accept-Language': 'en', 'User-Agent': SHAZAM_AGENTS[Math.floor(Math.random() * SHAZAM_AGENTS.length)]
    },
    timeout: 20000
  });
  const t = data?.track;
  if (!Array.isArray(data?.matches) || !data.matches.length || !t || !t.title) return null;
  const meta = (t.sections || []).find((s) => s.type === 'SONG')?.metadata || [];
  return {
    key: String(t.key || `${t.subtitle}|${t.title}`),
    artist: String(t.subtitle || '').trim(),
    title: String(t.title || '').trim(),
    album: String(meta.find((m) => m.title === 'Album')?.text || '').trim(),
    // Pour les mesures (script de test, option « mesures ») : position de l'extrait dans le morceau (s) et code ISRC
    offset: Number.isFinite(data.matches[0]?.offset) ? Math.round(data.matches[0].offset) : null,
    isrc: typeof t.isrc === 'string' ? t.isrc : null,
    // Pour vérifier à l'oreille dans la page : extrait de 30 s (fourni par Shazam, hébergé chez Apple), pochette, page Shazam
    preview: previewOf(t),
    cover: /^https:\/\//.test(t.images?.coverart || '') ? t.images.coverart : '',
    link: /^https:\/\/(www\.)?shazam\.com\//.test(t.url || '') ? t.url : ''
  };
}

/** Adresse de l'extrait audio d'un morceau Shazam (actions du « hub »), ou '' : seulement chez Apple (site autorisé par le proxy). */
function previewOf(t) {
  const actions = [...(t.hub?.actions || []), ...((t.hub?.options || []).flatMap((o) => o.actions || []))];
  const uri = actions.map((a) => a && a.uri).find((u) => typeof u === 'string' && /^https:\/\/[^/]+\.apple\.com\/.+\.(m4a|mp3|aac)(\?|$)/i.test(u));
  return uri || '';
}

/** Demande à Shazam, en patientant si Shazam limite les demandes (429). Lève une erreur si le refus persiste. */
async function askShazamPatiently(sig, job) {
  const { waits } = timing;
  for (let attempt = 0; ; attempt++) {
    try {
      return await askShazam(sig);
    } catch (err) {
      const status = err.response?.status;
      const retry = status === 429 || status >= 500 || !status;
      if (!retry || attempt >= waits.length || job.stop) {
        throw new Error(status === 429 ? 'Shazam limite le nombre de demandes : réessaie dans quelques heures.' : `Shazam ne répond pas correctement (${status ? `réponse ${status}` : err.message}).`);
      }
      job.waiting = status === 429 ? 'Shazam demande de ralentir : pause…' : 'Shazam ne répond pas : nouvel essai…';
      const pausedAt = Date.now();
      await sleep(waits[attempt], job);
      job.waitMs = (job.waitMs || 0) + (Date.now() - pausedAt); // attente imposée : exclue du rythme (estimation du temps restant)
      job.waiting = '';
    }
  }
}

// =============================================================================
// REGROUPEMENT : extraits reconnus → tracklist
// =============================================================================

/**
 * Titres qui sont en fait des mixes entiers mis en ligne (« Warehouse Rave Mix », « Chillout Ibiza mix 2026 »…) : Shazam les
 * reconnaît parce qu'ils contiennent le morceau joué, mais ce n'est pas le morceau lui-même.
 */
const MIX_TITLE = /\b(dj[ -]?mix|mixtape|megamix|continuous mix|live (?:set|mix)|rave mix|ibiza mix|mix (?:19|20)\d\d|(?:19|20)\d\d mix)\b/i;

/**
 * windows : [{ seconds, match: { key, artist, title, album } | null }] dans l'ordre du set.
 * → tracks au format des sets ({ time, seconds, artist, title, label, unknown, doubtful, hits }).
 *
 * Nettoyage (constaté sur de vrais sets) :
 *   - entre deux extraits du même morceau A, 1 ou 2 extraits « autres » (non reconnus, ou un autre morceau entendu une seule
 *     fois : transition, superposition, erreur de Shazam) font partie de A ;
 *   - un morceau entendu sur un seul extrait, ou dont le titre est celui d'un mix entier, est marqué « à vérifier » (doubtful) :
 *     affiché, mais pas sélectionné d'office.
 */
function mergeWindows(windows) {
  const w = windows.map((x) => ({ seconds: x.seconds, match: x.match || null })).sort((a, b) => a.seconds - b.seconds);
  for (let i = 1; i < w.length; i++) {
    const a = w[i - 1].match;
    if (!a || (w[i].match && w[i].match.key === a.key)) continue;
    for (let gap = 1; gap <= 2 && i + gap < w.length; gap++) {
      const end = w[i + gap].match;
      if (!end || end.key !== a.key) continue;
      const inner = w.slice(i, i + gap);
      // Deux extraits d'affilée d'un même autre morceau : c'est un vrai morceau joué entre deux passages de A, on le garde
      const realOther = inner.length === 2 && inner[0].match && inner[1].match && inner[0].match.key === inner[1].match.key;
      if (!realOther) for (const x of inner) x.match = a;
      break;
    }
  }
  const groups = [];
  for (const x of w) {
    const key = x.match ? x.match.key : null;
    const last = groups[groups.length - 1];
    if (last && last.key === key) last.count++;
    else groups.push({ key, match: x.match, seconds: x.seconds, count: 1 });
  }
  const tracks = [];
  for (const g of groups) {
    if (g.match) {
      const doubtful = g.count < 2 || MIX_TITLE.test(g.match.title);
      tracks.push({ time: clock(g.seconds), seconds: g.seconds, artist: g.match.artist, title: g.match.title, label: '', unknown: false, doubtful, hits: g.count,
        preview: g.match.preview || '', cover: g.match.cover || '', link: g.match.link || '' });
    } else if (g.count >= 2 && tracks[tracks.length - 1]?.title !== 'ID') {
      tracks.push({ time: clock(g.seconds), seconds: g.seconds, artist: 'ID', title: 'ID', label: '', unknown: true, doubtful: false, hits: 0 });
    }
  }
  // Un morceau « à vérifier » déjà reconnu de façon sûre à moins de 10 minutes : c'est le même passage (retour du morceau
  // pendant une transition), pas un nouveau morceau → retiré
  const kept = tracks.filter((t) => !(t.doubtful && tracks.some((o) => o !== t && !o.doubtful && !o.unknown
    && o.artist === t.artist && o.title === t.title && Math.abs(o.seconds - t.seconds) <= 600)))
    .filter((t, i, list) => !(t.unknown && list[i - 1]?.unknown)); // deux « ID » d'affilée : un seul
  // Un passage « ID » en toute fin de set (applaudissements, silence) n'apporte rien
  while (kept.length && kept[kept.length - 1].unknown) kept.pop();
  return kept;
}

// =============================================================================
// ANALYSE
// =============================================================================

/**
 * Lit le flux avec ffmpeg et appelle onWindow(seconds, Float32Array) pour chaque extrait de 12 s (toutes les 45 s).
 * Le son est lu par morceaux et jeté au fur et à mesure : la mémoire utilisée reste faible, même pour un set de 4 h.
 */
function readWindows(url, isHls, job, onWindow) {
  return new Promise((resolve, reject) => {
    if (job.stop) { resolve(); return; } // annulée pendant la recherche de l'adresse du flux
    // isHls === 'file' : enregistrement envoyé depuis l'ordinateur (fichier du dossier set-uploads, rien d'autre)
    const args = isHls === 'file' ? ['-nostdin', '-hide_banner', '-loglevel', 'error', '-protocol_whitelist', 'file'] : ['-nostdin', '-hide_banner', '-loglevel', 'error',
      '-protocol_whitelist', endpoints.protocols,
      '-user_agent', SOUNDCLOUD_HEADERS['User-Agent'],
      '-headers', `Origin: ${SOUNDCLOUD_HEADERS.Origin}\r\nReferer: ${SOUNDCLOUD_HEADERS.Referer}\r\n`];
    if (!isHls) args.push('-reconnect', '1', '-reconnect_streamed', '1', '-reconnect_delay_max', '10');
    args.push('-i', url, '-vn', '-ac', '1', '-ar', String(RATE), '-f', 'f32le', 'pipe:1');
    let proc;
    try { proc = spawn('ffmpeg', args, { stdio: ['ignore', 'pipe', 'pipe'] }); } catch (e) { reject(e); return; }
    job.kill = () => { try { proc.kill('SIGKILL'); } catch (e) { /* déjà arrêté */ } };

    const winSamples = WINDOW_S * RATE;
    let pos = 0;                         // échantillons lus depuis le début du set
    let next = FIRST_S * RATE;           // début du prochain extrait
    let buf = null; let filled = 0;      // extrait en cours de remplissage
    let carry = Buffer.alloc(0);         // octets d'un nombre coupé entre deux morceaux de lecture
    let errText = '';

    proc.stdout.on('data', (chunk) => {
      const data = carry.length ? Buffer.concat([carry, chunk]) : chunk;
      const usable = data.length - (data.length % 4);
      carry = data.subarray(usable);
      const n = usable / 4;
      for (let i = 0; i < n;) {
        if (!buf) {
          if (pos + (n - i) <= next) { pos += n - i; break; }   // tout ce morceau tombe avant le prochain extrait : jeté
          i += next - pos; pos = next;
          buf = new Float32Array(winSamples); filled = 0;
        }
        const take = Math.min(n - i, winSamples - filled);
        for (let k = 0; k < take; k++) buf[filled + k] = data.readFloatLE((i + k) * 4);
        filled += take; i += take; pos += take;
        if (filled === winSamples) {
          onWindow(Math.round((next / RATE)), buf);
          buf = null; next += STEP_S * RATE;
          if (job.limit && ++job.windowsRead >= job.limit) { job.enough = true; job.kill(); break; } // test rapide : assez d'extraits
        }
      }
      job.readSeconds = Math.round(pos / RATE);
    });
    proc.stderr.on('data', (d) => { errText = (errText + d.toString()).slice(-600); });
    proc.on('error', (e) => reject(e.code === 'ENOENT' ? new Error('ffmpeg introuvable dans le conteneur.') : e));
    proc.on('close', (code) => {
      job.kill = null;
      if (job.stop || job.enough) return resolve();
      // Dernier extrait incomplet mais assez long (≥ 6 s) : on l'analyse aussi
      if (buf && filled >= 6 * RATE) onWindow(Math.round(next / RATE), buf.subarray(0, filled));
      if (code === 0) return resolve();
      reject(new Error(`lecture du flux interrompue${errText ? ` (${errText.trim().split('\n').pop().slice(0, 200)})` : ''}`));
    });
  });
}

async function run(job, track, transcoding) {
  const { DecodedSignature } = loadCore();
  const queue = [];          // empreintes en attente d'envoi à Shazam ({ seconds, uri, samplems, variants? })
  let readingDone = false;
  let readError = null;
  let wakeSender = null;
  let streak = { match: null, count: 0, skippedLast: false }; // morceau reconnu sur les derniers extraits envoyés (sauts)

  const reading = (job.file ? Promise.resolve(job.file) : streamUrlOf(track, transcoding))
    .then((url) => readWindows(url, job.file ? 'file' : transcoding.format.protocol === 'hls', job, (seconds, samples) => {
      // Empreinte telle quelle, + (écoute approfondie) une par vitesse : un son joué à la vitesse s est lu comme s'il avait été
      // enregistré à RATE / s, ce qui le ramène à sa vitesse d'origine
      const signature = (speed) => {
        let sig = null;
        try { sig = DecodedSignature.new(samples, Math.round(RATE / speed), 1); return { uri: sig.uri, samplems: sig.samplems, speed }; }
        catch (e) { return null; } finally { if (sig) sig.free(); }
      };
      const base = signature(1);
      if (!base) job.windows.push({ seconds, match: null });
      else queue.push({ seconds, ...base, variants: job.deep ? SPEEDS.map(signature).filter(Boolean) : [] });
      if (wakeSender) { wakeSender(); wakeSender = null; }
    }))
    .catch((err) => { readError = err; })
    .finally(() => { readingDone = true; if (wakeSender) { wakeSender(); wakeSender = null; } });

  try {
    while (!job.stop) {
      if (!queue.length) {
        if (readingDone) break;
        await new Promise((resolve) => { wakeSender = resolve; });
        continue;
      }
      const item = queue.shift();
      // Saut : le même morceau reconnu sur les 2 derniers extraits envoyés → on n'envoie pas celui-ci (on considère que le
      // morceau continue), on réécoute le suivant pour repérer le changement. Jamais 2 sauts d'affilée.
      if (!job.noSkip && streak.count >= 2 && !streak.skippedLast) {
        job.windows.push({ seconds: item.seconds, match: streak.match, skipped: true });
        job.done++; job.skipped++;
        streak.skippedLast = true;
        job.tracks = mergeWindows(job.windows);
        continue;
      }
      streak.skippedLast = false;
      let match = await askShazamPatiently(item, job);
      for (const v of item.variants || []) {
        if (match || job.stop) break;
        await sleep(timing.pause, job);
        match = await askShazamPatiently(v, job);
        if (match) { match.speed = v.speed; job.recovered = (job.recovered || 0) + 1; }
      }
      job.windows.push({ seconds: item.seconds, match });
      job.done++;
      saveSoon();
      if (match && streak.match && match.key === streak.match.key) streak.count++;
      else streak = { match, count: match ? 1 : 0, skippedLast: false };
      job.tracks = mergeWindows(job.windows);
      if (queue.length || !readingDone) await sleep(timing.pause, job);
    }
  } catch (err) {
    job.stop = true;               // arrête aussi la lecture du flux
    if (job.kill) job.kill();
    await reading;
    throw err;
  }
  await reading;
  if (readError && !job.stop) {
    // Flux coupé en cours de route : on garde ce qui a été trouvé si l'analyse était bien avancée
    if (job.done >= Math.max(4, job.total * 0.5)) job.warning = `Lecture du flux interrompue vers ${clock(job.readSeconds || 0)} : la fin du set n'a pas été analysée.`;
    else throw readError;
  }
}

// =============================================================================
// API (routes) : démarrer, suivre, annuler
// =============================================================================

/**
 * Temps restant estimé (secondes), ou null tant qu'il est trop tôt pour estimer. D'après le rythme réel depuis le début
 * (pauses de Shazam, sauts et nouveaux essais de l'écoute approfondie compris) : se précise au fil de l'analyse.
 */
function remainingSeconds(job) {
  if (job.status !== 'running' || job.waiting || !job.startedAt) return null; // pendant une pause imposée par Shazam : pas d'estimation
  const active = Date.now() - job.startedAt - (job.waitMs || 0);
  if (job.done < 5 || active < MIN_ESTIMATE_MS) return null;
  const perWindow = active / 1000 / job.done;
  return Math.max(0, Math.round(perWindow * (job.total - job.done)));
}

function publicView(job) {
  const position = job.status === 'queued' ? queue.indexOf(job) + 1 : 0;
  return {
    id: job.id, status: job.status, title: job.title, url: job.url || '', subtitle: job.subtitle || '', cover: job.cover || null, source: job.source || 'soundcloud',
    duration: job.duration, endedAt: job.endedAt || 0,
    done: job.done, total: job.total, waiting: job.waiting || '',
    position, // en attente : place dans la file (1 = la prochaine)
    tracks: withVerdicts(job), warning: job.warning || '', error: job.error || '',
    found: job.tracks.filter((t) => !t.unknown).length,
    sure: job.tracks.filter((t) => !t.unknown && !t.doubtful).length,
    // Avis de l'utilisateur : morceaux confirmés justes, marqués faux
    confirmed: withVerdicts(job).filter((t) => t.verdict === 'ok').length,
    wrong: withVerdicts(job).filter((t) => t.verdict === 'wrong').length,
    deep: Boolean(job.deep), recovered: job.recovered || 0, skipped: job.skipped || 0,
    remaining: remainingSeconds(job),
    // Durées (ms) : file d'attente, écoute ; heure de fin estimée pendant l'analyse, réelle ensuite
    queuedAt: job.queuedAt || 0, startedAt: job.startedAt || 0, now: Date.now(),
    elapsedMs: job.startedAt ? (job.endedAt || Date.now()) - job.startedAt : 0,
    etaAt: (() => { const r = remainingSeconds(job); return r == null ? 0 : Date.now() + r * 1000; })()
  };
}

// -----------------------------------------------------------------------------
// Enregistrement (data/set-recognition.json) : l'historique survit à un redémarrage
// -----------------------------------------------------------------------------

const KEPT_FIELDS = ['id', 'title', 'url', 'subtitle', 'cover', 'duration', 'status', 'done', 'total', 'tracks', 'warning', 'error',
  'deep', 'recovered', 'skipped', 'noSkip', 'queuedAt', 'startedAt', 'endedAt', 'waitMs', 'limit', 'file', 'source'];
let saveTimer = null;
function saveSoon() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    try {
      const list = [...jobs.values()].filter((j) => j.status !== 'cancelled').map((j) => Object.fromEntries(KEPT_FIELDS.map((k) => [k, j[k]])));
      fs.mkdirSync(path.dirname(JOBS_FILE), { recursive: true });
      const tmp = `${JOBS_FILE}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify({ savedAt: Date.now(), jobs: list, queue: queue.map((j) => j.id) }));
      fs.renameSync(tmp, JOBS_FILE);
    } catch (err) { log(`${i18n.t('log.audio_recognition_can_t_save_the', err.message)}`); }
  }, 1500);
  if (saveTimer.unref) saveTimer.unref();
}

/**
 * Au démarrage : analyses terminées relues ; celle qui tournait passe « interrompue » (le serveur a redémarré, elle peut être
 * relancée) ; celles en attente reprennent leur place dans la file et démarrent toutes seules.
 */
function loadJobs() {
  if (process.env.MUSIC_APP_SCRIPT === '1') return; // chargé par un script (outil de repasse) : les analyses restent à l'application
  let data;
  try { data = JSON.parse(fs.readFileSync(JOBS_FILE, 'utf8')); } catch (e) { return; }
  for (const raw of Array.isArray(data.jobs) ? data.jobs : []) {
    if (!raw || !(/^\d+$/.test(String(raw.id)) || isFileId(raw.id))) continue;
    const job = { ...raw, windows: [], tracks: Array.isArray(raw.tracks) ? raw.tracks : [], stop: false, cancelled: false, windowsRead: 0, enough: false, waiting: '' };
    if (job.file && job.status !== 'queued') dropUpload(job); // fichier d'une analyse finie ou coupée : plus utile
    if (job.status === 'running') {
      transition('setAnalysis', job, 'interrupted');
      job.error = 'Interrompue par un redémarrage du serveur : relance-la pour l\'écouter en entier.';
      job.endedAt = job.endedAt || Number(data.savedAt) || Date.now(); // dernier enregistrement (après chaque extrait) : vraie heure d'arrêt, à ~1 min près
    }
    jobs.set(job.id, job);
  }
  for (const id of Array.isArray(data.queue) ? data.queue : []) {
    const job = jobs.get(String(id));
    if (job && job.status === 'queued') queue.push(job); // set relu au démarrage (pas de firstRead : le jeton d'accès a expiré)
  }
  for (const job of jobs.values()) if (job.status === 'queued' && !queue.includes(job)) { transition('setAnalysis', job, 'interrupted'); job.endedAt = Number(data.savedAt) || Date.now(); }
  if (queue.length) {
    log(`${i18n.t('log.audio_recognition_x_waiting_analysis_es', queue.length)}`);
    setTimeout(() => { try { loadCore(); startNext(); } catch (e) { log(`${i18n.t('log.audio_recognition_can_t_resume_x', e.message)}`); } }, 5000).unref?.();
  }
}

function forgetOld() {
  const active = (j) => j.status === 'running' || j.status === 'queued';
  for (const [id, job] of jobs) if (job.status === 'cancelled' && Date.now() - (job.endedAt || 0) > 60000) jobs.delete(id);
  const ended = [...jobs.values()].filter((j) => !active(j)).sort((a, b) => a.endedAt - b.endedAt);
  while (ended.length > MAX_KEPT) jobs.delete(ended.shift().id);
}

/** Lit le set sur SoundCloud et vérifie qu'il est analysable. → { track, transcoding, duration } */
async function readSet(id) {
  let track;
  try { track = await scGet(`tracks/${id}`); } catch (err) {
    if (err.response?.status === 404) throw new HttpError(404, i18n.t('server.soundcloud_set_not_found_deleted_or'));
    throw new HttpError(502, `${i18n.t('server.unable_to_read_the_set_x', err.message)}`);
  }
  const duration = Math.round((track.full_duration || track.duration || 0) / 1000);
  if (track.policy === 'SNIP' || (track.duration && track.full_duration && track.duration < track.full_duration - 1000)) {
    throw new HttpError(422, i18n.t('server.soundcloud_only_gives_a_30_second'));
  }
  if (!duration) throw new HttpError(422, i18n.t('server.set_duration_unknown_analysis_impossible'));
  if (duration > MAX_DURATION_S) throw new HttpError(422, i18n.t('server.set_too_long_analysis_is_limited'));
  const transcoding = pickTranscoding(track);
  if (!transcoding) throw new HttpError(422, i18n.t('server.this_set_s_stream_is_protected'));
  return { track, transcoding, duration };
}

/**
 * Démarre l'analyse d'un set SoundCloud (référence « soundcloud:track:123 »), ou renvoie celle déjà faite / en cours / en attente.
 * Une analyse tourne déjà : celle-ci est mise en file et démarrera après (les analyses s'enchaînent, une à la fois).
 */
async function start(ref, { again = false, limit = 0, deep = true, noSkip = false } = {}) {
  const m = String(ref || '').match(/^soundcloud:track:(\d+)$/);
  if (!m) throw new HttpError(400, i18n.t('server.audio_recognition_only_works_for_a'));
  const id = m[1];
  deep = deep !== false;
  forgetOld();
  const reuse = (job) => job && (job.status === 'running' || job.status === 'queued' || (job.status === 'done' && !again && (job.deep || !deep)));
  // Analyse en cours ou en attente : renvoyée telle quelle. Déjà faite : aussi, sauf si on demande une écoute approfondie et qu'elle ne l'était pas
  if (reuse(jobs.get(id))) return publicView(jobs.get(id));
  loadCore();
  if (queue.length >= MAX_QUEUE) throw new HttpError(409, `${i18n.t('server.already_x_analyses_waiting_wait_for', MAX_QUEUE)}`);
  const { track, duration } = await readSet(id); // vérifie tout de suite (set introuvable, chiffré…), pas au moment de démarrer
  if (reuse(jobs.get(id))) return publicView(jobs.get(id)); // demandée deux fois en même temps

  const all = Math.max(1, Math.floor((duration - FIRST_S - 6) / STEP_S) + 1);
  const total = limit > 0 ? Math.min(all, limit) : all;   // limit : seulement les premiers extraits (script de test)
  const job = {
    id, title: track.title || '', url: /^https:\/\/soundcloud\.com\//.test(track.permalink_url || '') ? track.permalink_url : '',
    subtitle: track.user?.username || '', cover: track.artwork_url || track.user?.avatar_url || null,
    duration, status: 'queued', done: 0, total, limit: total < all ? total : 0, windowsRead: 0, enough: false,
    windows: [], tracks: [], warning: '', error: '', waiting: '', startedAt: 0, endedAt: 0, stop: false, cancelled: false,
    deep, recovered: 0, skipped: 0, noSkip: noSkip === true, firstRead: { track }
  };
  job.queuedAt = Date.now();
  jobs.set(id, job);
  queue.push(job);
  saveSoon();
  if (running) log(`${i18n.t('log.audio_recognition_x_waiting_x_in', job.title, queue.length, running.title)}`);
  startNext();
  return publicView(job);
}

/** Durée d'un fichier audio (ffprobe, présent avec ffmpeg), en secondes ; 0 si illisible. */
function probeDuration(file) {
  return new Promise((resolve) => {
    let out = '';
    let proc;
    try { proc = spawn('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', file], { stdio: ['ignore', 'pipe', 'ignore'] }); } catch (e) { resolve(0); return; }
    proc.stdout.on('data', (d) => { out += d; });
    proc.on('error', () => resolve(0));
    proc.on('close', () => resolve(Math.floor(Number(String(out).trim()) || 0)));
  });
}
/**
 * Analyse d'un enregistrement de set envoyé depuis l'ordinateur (fichier déjà écrit dans set-uploads par la route). Même écoute
 * que pour SoundCloud ; le fichier est supprimé à la fin. Seuls les titres trouvés sont gardés.
 */
async function startFile(file, name, { deep = true } = {}) {
  loadCore();
  if (queue.length >= MAX_QUEUE) { fs.rm(file, { force: true }, () => {}); throw new HttpError(409, `${i18n.t('server.already_x_analyses_waiting_wait_for', MAX_QUEUE)}`); }
  const duration = await probeDuration(file);
  if (duration < 60) { fs.rm(file, { force: true }, () => {}); throw new HttpError(422, i18n.t('server.set_file_unreadable_or_too_short')); }
  if (duration > MAX_DURATION_S) { fs.rm(file, { force: true }, () => {}); throw new HttpError(422, i18n.t('server.set_file_too_long_x', clock(MAX_DURATION_S))); }
  forgetOld();
  const id = `file-${require('crypto').createHash('sha1').update(`${name}|${Date.now()}|${Math.random()}`).digest('hex').slice(0, 16)}`;
  const total = Math.max(1, Math.floor((duration - FIRST_S - 6) / STEP_S) + 1);
  const job = {
    id, title: String(name || '').replace(/\.[a-z0-9]{2,5}$/i, '').slice(0, 200) || i18n.t('server.uploaded_set'), url: '', subtitle: '', cover: null,
    duration, status: 'queued', done: 0, total, limit: 0, windowsRead: 0, enough: false, windows: [], tracks: [], warning: '', error: '', waiting: '',
    startedAt: 0, endedAt: 0, stop: false, cancelled: false, deep: deep !== false, recovered: 0, skipped: 0, noSkip: false, file, source: 'file'
  };
  job.queuedAt = Date.now();
  jobs.set(id, job);
  queue.push(job);
  saveSoon();
  startNext();
  return publicView(job);
}

/** Démarre la prochaine analyse de la file, si aucune ne tourne. */
function startNext() {
  if (running) return;
  const job = queue.shift();
  if (!job) return;
  running = job;
  transition('setAnalysis', job, 'running');
  job.startedAt = Date.now();
  job.waitMs = 0; job.endedAt = 0;
  saveSoon();
  log(`${i18n.t('log.audio_recognition_beta_analyzing_x_x', job.title, clock(job.duration), job.total, job.deep ? `, ${i18n.t('server.deep_listening')}` : '')}`);
  (async () => {
    if (job.file) { await run(job, null, null); return; } // fichier envoyé : lu sur le disque
    // Set relu au démarrage si l'analyse a attendu dans la file (le jeton d'accès au flux de SoundCloud expire)
    const fresh = job.firstRead && Date.now() - (job.queuedAt || Date.now()) < 60000 ? null : await readSet(job.id);
    const { track } = fresh || job.firstRead;
    job.firstRead = null;
    await run(job, track, fresh ? fresh.transcoding : pickTranscoding(track));
  })()
    .then(() => {
      transition('setAnalysis', job, job.cancelled ? 'cancelled' : 'done');
      job.tracks = mergeWindows(job.windows);
      if (job.status === 'done') log(`${i18n.t('log.audio_recognition_x_analyzed_x_track', job.title, publicView(job).found, job.skipped, job.deep ? ` ${i18n.t('server.x_excerpt_s_recognized_thanks_to', job.recovered)}` : '')}`);
      if (job.status === 'done') {
        const view = publicView(job);
        require('./plugins').emit('set:analyzed', { title: job.title, url: job.url || '', duration: job.duration || 0, found: view.found, tracks: view.tracks || [] });
      }
    })
    .catch((err) => {
      if (job.cancelled) { transition('setAnalysis', job, 'cancelled'); job.tracks = mergeWindows(job.windows); return; }
      transition('setAnalysis', job, 'error');
      job.error = err.message || String(err);
      job.tracks = mergeWindows(job.windows);
      log(`${i18n.t('log.audio_recognition_of_x_stopped_x', job.title, job.error)}`);
    })
    .finally(() => {
      dropUpload(job); // fichier envoyé : supprimé dès la fin de l'écoute (réussie, annulée ou en erreur)
      job.endedAt = job.endedAt || Date.now();
      job.kill = null; job.wake = null;
      if (running === job) running = null;
      saveSoon();
      startNext();
    });
}

function status(id) {
  const job = jobs.get(String(id || ''));
  if (!job) throw new HttpError(404, i18n.t('server.analysis_not_found_server_restarted_run'));
  return publicView(job);
}

/**
 * Analyses à montrer dans la page : celle en cours, celles en attente (dans l'ordre), puis les terminées (50 au plus,
 * enregistrées dans data/set-recognition.json). Les analyses annulées ne sont pas rappelées.
 */
function list() {
  forgetOld();
  const ended = [...jobs.values()].filter((j) => ['done', 'error', 'interrupted'].includes(j.status)).sort((a, b) => b.endedAt - a.endedAt);
  return [...(running ? [running] : []), ...queue, ...ended].map(publicView);
}

/** Retire une analyse terminée de l'historique (bouton de la page). Une analyse en cours ou en attente doit d'abord être annulée. */
function remove(id) {
  const job = jobs.get(String(id || ''));
  if (!job) return false;
  if (job.status === 'running' || job.status === 'queued') throw new HttpError(409, i18n.t('server.analysis_in_progress_or_waiting_cancel'));
  dropUpload(job);
  jobs.delete(job.id);
  saveSoon();
  return true;
}

function cancel(id) {
  const job = jobs.get(String(id || ''));
  if (!job) throw new HttpError(404, i18n.t('server.analysis_not_found'));
  if (job.status === 'queued') {
    const i = queue.indexOf(job);
    if (i >= 0) queue.splice(i, 1);
    job.cancelled = true; transition('setAnalysis', job, 'cancelled'); job.endedAt = Date.now();
    dropUpload(job); // fichier envoyé, jamais écouté : supprimé
  } else if (job.status === 'running') {
    job.cancelled = true; job.stop = true;
    if (job.kill) job.kill();
    if (job.wake) job.wake();
    transition('setAnalysis', job, 'cancelled');
    job.endedAt = Date.now();
    if (running === job) running = null;
    startNext(); // la suivante de la file démarre tout de suite
  }
  saveSoon();
  return publicView(job);
}

loadJobs();

// =============================================================================
// FICHIER DE LA BIBLIOTHÈQUE : reconnaissance d'un morceau (outil de repasse, scripts/library-cleanup.js)
// =============================================================================

/**
 * Reconnaît un fichier audio local (morceau sans artiste ni titre) : 12 s lues en mémoire à l'endroit demandé, empreinte
 * Shazam, une seule demande. Rien n'est écrit. Renvoie { artist, title, album, isrc } ou null.
 * @param {string} file chemin du fichier (dans la bibliothèque)
 * @param {number} atSeconds début de l'extrait
 */
function recognizeFile(file, atSeconds = 30) {
  const { DecodedSignature } = loadCore();
  return new Promise((resolve, reject) => {
    const args = ['-nostdin', '-hide_banner', '-loglevel', 'error', '-ss', String(Math.max(0, Math.floor(atSeconds))), '-t', String(WINDOW_S),
      '-i', file, '-vn', '-ac', '1', '-ar', String(RATE), '-f', 'f32le', 'pipe:1'];
    let proc;
    try { proc = spawn('ffmpeg', args, { stdio: ['ignore', 'pipe', 'pipe'] }); } catch (e) { reject(e); return; }
    const chunks = [];
    let errText = '';
    proc.stdout.on('data', (c) => chunks.push(c));
    proc.stderr.on('data', (d) => { errText = (errText + d.toString()).slice(-400); });
    proc.on('error', (e) => reject(e.code === 'ENOENT' ? new Error('ffmpeg introuvable dans le conteneur.') : e));
    proc.on('close', async () => {
      const buf = Buffer.concat(chunks);
      const n = Math.floor(buf.length / 4);
      if (n < 6 * RATE) return resolve(null); // moins de 6 s de son à cet endroit
      const samples = new Float32Array(n);
      for (let i = 0; i < n; i++) samples[i] = buf.readFloatLE(i * 4);
      let sig = null;
      let base;
      try { sig = DecodedSignature.new(samples, RATE, 1); base = { uri: sig.uri, samplems: sig.samplems }; } catch (e) { return resolve(null); } finally { if (sig) sig.free(); }
      try { resolve(await askShazamPatiently(base, {})); } catch (e) { reject(e); }
    });
  });
}

module.exports = { recognizeFile, start, startFile, UPLOAD_DIR, status, cancel, remove, list, setVerdict, VERDICTS_FILE, JOBS_FILE, mergeWindows, publicView: (id) => (jobs.get(String(id)) ? publicView(jobs.get(String(id))) : null), _test: { endpoints, timing, readWindows, pickTranscoding, jobs, queue, STEP_S, FIRST_S, WINDOW_S } };
