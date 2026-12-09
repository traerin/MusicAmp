'use strict';
const i18n = require('./i18n');
/**
 * Modèles de reconnaissance vocale (Vosk, open source, Apache 2.0) pour la dictée de « Playlist sur mesure ».
 *
 * La reconnaissance tourne dans le navigateur (vosk-browser, WebAssembly) : rien n'est envoyé à un service. Le serveur
 * ne fait que fournir le modèle : il le télécharge une fois depuis alphacephei.com (miroir Hugging Face si besoin),
 * le convertit du zip officiel en tar.gz (format attendu par vosk-browser, dossier « model/ ») et le garde dans
 * data/voice/. Un fichier data/voice/vosk-<langue>.tar.gz déposé à la main est utilisé tel quel.
 *
 * Une langue par modèle : la dictée suit la langue du site (MODELS ci-dessous). Changer de langue fait préparer le modèle
 * de la nouvelle langue à la dictée suivante ; celui de l'ancienne est gardé (revenir en arrière est immédiat).
 * Une langue sans modèle : dictée indisponible (status().supported = false).
 */
const fs = require('fs');
const path = require('path');
const axios = require('axios');
const { log } = require('./logger');

const DIR = path.join(path.dirname(process.env.SETTINGS_FILE || path.join(__dirname, '..', 'data', 'settings.json')), 'voice');
// Petits modèles officiels (~40 Mo) ; VOSK_MODEL_URL_<LANGUE> pour en imposer un autre (zip ou tar.gz)
const MODELS = {
  fr: { name: 'vosk-model-small-fr-0.22', urls: ['https://alphacephei.com/vosk/models/vosk-model-small-fr-0.22.zip', 'https://huggingface.co/rhasspy/vosk-models/resolve/main/fr/vosk-model-small-fr-0.22.zip'] },
  en: { name: 'vosk-model-small-en-us-0.15', urls: ['https://alphacephei.com/vosk/models/vosk-model-small-en-us-0.15.zip'] },
  es: { name: 'vosk-model-small-es-0.42', urls: ['https://alphacephei.com/vosk/models/vosk-model-small-es-0.42.zip'] },
  de: { name: 'vosk-model-small-de-0.15', urls: ['https://alphacephei.com/vosk/models/vosk-model-small-de-0.15.zip'] },
  it: { name: 'vosk-model-small-it-0.22', urls: ['https://alphacephei.com/vosk/models/vosk-model-small-it-0.22.zip'] }
};
const langOf = (l) => (MODELS[String(l || '').slice(0, 2)] ? String(l).slice(0, 2) : null); // null : pas de modèle pour cette langue
const fileOf = (lang) => path.join(DIR, `vosk-${lang}.tar.gz`);

const state = {}; // langue → { preparing, progress (0..1), error }

function status(langIn) {
  const lang = langOf(langIn);
  if (!lang) return { lang: String(langIn || ''), supported: false, ready: false, preparing: false, progress: 0, error: null, size: null };
  const ready = fs.existsSync(fileOf(lang));
  const s = state[lang] || {};
  return { lang, supported: true, ready, preparing: Boolean(s.preparing), progress: s.progress || 0, error: s.error || null, size: ready ? fs.statSync(fileOf(lang)).size : null };
}

/** Télécharge et convertit le modèle d'une langue (une seule fois à la fois). */
async function prepare(langIn) {
  const lang = langOf(langIn);
  if (!lang) return status(langIn);
  if (fs.existsSync(fileOf(lang))) return status(lang);
  const s = state[lang] = state[lang] || {};
  if (s.preparing) return status(lang);
  s.preparing = true; s.progress = 0; s.error = null;
  (async () => {
    const tmp = path.join(DIR, `tmp-${lang}-${Date.now()}`);
    try {
      fs.mkdirSync(tmp, { recursive: true });
      const custom = process.env[`VOSK_MODEL_URL_${lang.toUpperCase()}`];
      const urls = custom ? [custom] : MODELS[lang].urls;
      let archive = null; let lastErr = null;
      for (const url of urls) {
        try {
          archive = path.join(tmp, url.endsWith('.tar.gz') ? 'model.tar.gz' : 'model.zip');
          const res = await axios.get(url, { responseType: 'stream', timeout: 30000, maxRedirects: 5 });
          const total = Number(res.headers['content-length']) || 45e6; let got = 0;
          await new Promise((resolve, reject) => {
            const out = fs.createWriteStream(archive);
            res.data.on('data', (c) => { got += c.length; s.progress = Math.min(0.95, got / total); });
            res.data.on('error', reject); out.on('error', reject); out.on('finish', resolve);
            res.data.pipe(out);
          });
          lastErr = null; break;
        } catch (e) { lastErr = e; archive = null; }
      }
      if (!archive) throw lastErr || new Error('téléchargement impossible');
      if (archive.endsWith('.tar.gz')) { fs.renameSync(archive, fileOf(lang)); }
      else {
        // zip officiel (un dossier vosk-model-…/) → tar.gz avec un dossier « model/ »
        const AdmZip = require('adm-zip');
        const ex = path.join(tmp, 'x'); new AdmZip(archive).extractAllTo(ex, true);
        const top = fs.readdirSync(ex).filter((n) => fs.statSync(path.join(ex, n)).isDirectory());
        const root = top.length === 1 && fs.existsSync(path.join(ex, top[0], 'am')) ? path.join(ex, top[0]) : ex;
        const pack = path.join(tmp, 'pack'); fs.mkdirSync(pack); fs.renameSync(root, path.join(pack, 'model'));
        const tar = require('tar');
        const partial = `${fileOf(lang)}.part`;
        await tar.c({ gzip: true, file: partial, cwd: pack, portable: true }, ['model']);
        fs.renameSync(partial, fileOf(lang));
      }
      s.progress = 1;
      log(`${i18n.t('log.dictation_model_x_ready_x_mb', lang, Math.round(fs.statSync(fileOf(lang)).size / 1e6))}`);
    } catch (e) {
      s.error = e.message || String(e);
      log(`${i18n.t('log.dictation_model_x_x_you_can', lang, s.error, lang)}`);
    } finally {
      s.preparing = false;
      fs.rm(tmp, { recursive: true, force: true }, () => {});
    }
  })();
  return status(lang);
}

/**
 * Bibliothèque vosk-browser, servie en deux fichiers : la page (vosk.js) et son « worker » (le moteur, en WebAssembly).
 * D'origine, le worker est caché dans vosk.js et lancé depuis un blob : il hérite alors de la politique de sécurité
 * (CSP) de la page, et le code d'Emscripten qui l'a compilé a besoin d'« eval ». En le servant comme fichier à part,
 * il reçoit sa propre politique, qui n'autorise « eval » que pour lui : le lecteur garde la sienne, stricte.
 */
let assets = null;
function voskAssets() {
  if (assets) return assets;
  const src = fs.readFileSync(require.resolve('vosk-browser/dist/vosk.js'), 'utf8');
  const re = /createBase64WorkerFactory\('([A-Za-z0-9+/=]+)',\s*null,\s*false\)/;
  const m = src.match(re);
  if (!m) throw new Error('vosk-browser : worker introuvable (version de la bibliothèque inattendue)');
  const decoded = Buffer.from(m[1], 'base64').toString('latin1');
  const worker = decoded.substring(decoded.indexOf('\n', 10) + 1); // comme createURL() de vosk-browser
  const main = src.replace(re, "(function WorkerFactory(options) { return new Worker('/api/voice/vosk-worker.js', options); })");
  assets = { main, worker };
  return assets;
}
const WORKER_CSP = "default-src 'self'; script-src 'self' 'unsafe-eval' 'wasm-unsafe-eval' blob:; connect-src 'self'; object-src 'none'";

module.exports = { status, prepare, fileOf, langOf, MODELS, voskAssets, WORKER_CSP };
