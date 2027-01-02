'use strict';
/**
 * Masque les secrets dans les logs (console et page Logs), quel que soit le module qui écrit la ligne : une erreur d'un site ou d'une
 * bibliothèque peut contenir l'adresse demandée, jeton compris.
 *   1. les valeurs connues : variables d'environnement et réglages dont le nom finit par KEY, TOKEN, PASSWORD, PASS ou SECRET (8 caractères au moins,
 *      pour ne pas masquer des mots ordinaires) ;
 *   2. les formes connues : X-Plex-Token=…, api_key=…, /bot123:…, Bearer …
 */
const config = require('./config');
const NAME = /(?:^|_)(?:KEY|TOKEN|PASSWORD|PASS|SECRET)$/;
const SHAPES = [
  [/((?:X-Plex-Token|X-Emby-Token|api_?key|access_token|refresh_token|client_secret)["']?\s*[=:]\s*["']?)(?!\*)[^\s"'&,}]{6,}/gi, '$1***'],
  [/((?:password|passwd|pwd)=)[^\s&"']+/gi, '$1***'],
  [/(["'](?:password|passwd|pwd|pass)["']\s*:\s*["'])[^"']+/gi, '$1***'],
  [/(\/bot\d+:)[\w-]{10,}/g, '$1***'],
  [/(\bBearer\s+)[\w.~+/-]{10,}=*/gi, '$1***']
];
let cache = { at: 0, list: [] };
function values() {
  if (Date.now() - cache.at < 5000) return cache.list;
  const out = new Set();
  for (const src of [process.env, config]) for (const [k, v] of Object.entries(src)) if (NAME.test(k) && typeof v === 'string' && v.trim().length >= 8) { out.add(v.trim()); const e = encodeURIComponent(v.trim()); if (e !== v.trim()) out.add(e); }
  cache = { at: Date.now(), list: [...out].sort((a, b) => b.length - a.length) };
  return cache.list;
}
module.exports = function redact(text) {
  let s = String(text);
  for (const v of values()) if (s.includes(v)) s = s.split(v).join('***');
  for (const [re, to] of SHAPES) s = s.replace(re, to);
  return s;
};
