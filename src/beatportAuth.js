'use strict';
const i18n = require('./i18n');
/**
 * Authentification automatique à l'API Beatport v4 (usage personnel, non officiel).
 *
 * Le jeton d'accès dure ~10 min. Ce module le renouvelle tout seul :
 *   1. jeton en mémoire encore valide            -> on le réutilise
 *   2. refresh token (fichier, ou variable)      -> on le renouvelle
 *   3. sinon, identifiant + mot de passe (env)   -> connexion complète, puis on garde le refresh token
 *
 * Configuration (variables d'environnement du conteneur) :
 *   BEATPORT_USERNAME / BEATPORT_PASSWORD   connexion automatique (recommandé, une seule fois suffit)
 *   BEATPORT_REFRESH_TOKEN                  alternative : amorçage avec un refresh token existant
 *   BEATPORT_TOKEN_FILE                     fichier où est gardé le refresh token (défaut: data/beatport-token.json)
 *   BEATPORT_CLIENT_ID                      client_id public de la doc (défaut intégré)
 * Les jetons ne sont JAMAIS écrits dans les logs.
 */
const fs = require('fs');
const path = require('path');
const axios = require('axios');

const API = () => (process.env.BEATPORT_API_BASE || 'https://api.beatport.com').replace(/\/$/, '');
const ACCOUNT = () => (process.env.BEATPORT_ACCOUNT_BASE || 'https://account.beatport.com').replace(/\/$/, '');
const CLIENT_ID = () => process.env.BEATPORT_CLIENT_ID || '0GIvkCltVIuPkkwSJHp6NDb3s0potTjLBQr388Dd';
const TOKEN_FILE = () => process.env.BEATPORT_TOKEN_FILE || path.join(__dirname, '..', 'data', 'beatport-token.json');
const UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';

let cache = { access: null, expiresAt: 0, refresh: null, source: null };
let inflight = null;

function readFileToken() {
  try { return JSON.parse(fs.readFileSync(TOKEN_FILE(), 'utf8')).refresh_token || null; } catch { return null; }
}
function saveRefresh(refresh) {
  if (!refresh) return;
  try { fs.mkdirSync(path.dirname(TOKEN_FILE()), { recursive: true }); fs.writeFileSync(TOKEN_FILE(), JSON.stringify({ refresh_token: refresh, saved: new Date().toISOString() }), { mode: 0o600 }); }
  catch (e) { console.warn(i18n.t('log.beatportauth_can_t_write'), TOKEN_FILE(), '-', e.code || e.message); }
}
function store(data, source) {
  if (!data || !data.access_token) throw new Error('Réponse sans access_token');
  cache.access = data.access_token;
  cache.expiresAt = Date.now() + Math.max(30, (data.expires_in || 600) - 60) * 1000; // marge 60 s
  if (data.refresh_token) { cache.refresh = data.refresh_token; saveRefresh(data.refresh_token); }
  cache.source = source;
  return cache.access;
}
const errMsg = (e) => e.response ? `HTTP ${e.response.status}${e.response.data && e.response.data.error ? ' ' + e.response.data.error : ''}` : (e.code || e.message);

async function refresh(refreshToken) {
  const body = new URLSearchParams({ grant_type: 'refresh_token', refresh_token: refreshToken, client_id: CLIENT_ID() });
  const r = await axios.post(`${ACCOUNT()}/o/token/`, body.toString(), {
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'User-Agent': UA }, timeout: 15000,
  });
  return r.data;
}

function cookieJar(res, jar) {
  for (const c of [].concat(res.headers['set-cookie'] || [])) {
    const [kv] = c.split(';'); const i = kv.indexOf('=');
    if (i > 0) jar[kv.slice(0, i).trim()] = kv.slice(i + 1).trim();
  }
}
const cookieHeader = (jar) => Object.entries(jar).map(([k, v]) => `${k}=${v}`).join('; ');

/** Connexion complète (identifiant + mot de passe) puis échange du code OAuth. */
async function login(username, password) {
  const jar = {};
  const common = { timeout: 15000, validateStatus: () => true, maxRedirects: 0 };
  const l = await axios.post(`${API()}/v4/auth/login/`, { username, password },
    { ...common, headers: { 'Content-Type': 'application/json', 'User-Agent': UA } });
  cookieJar(l, jar);
  if (l.status >= 400) throw new Error(`Connexion refusée (HTTP ${l.status}) — identifiants incorrects, ou blocage anti-robot`);
  const redirectUri = `${API()}/v4/auth/o/post-message/`;
  const q = new URLSearchParams({ response_type: 'code', client_id: CLIENT_ID(), redirect_uri: redirectUri });
  const a = await axios.get(`${API()}/v4/auth/o/authorize/?${q}`,
    { ...common, headers: { Cookie: cookieHeader(jar), 'User-Agent': UA } });
  cookieJar(a, jar);
  const loc = a.headers.location || '';
  const code = loc ? new URL(loc, API()).searchParams.get('code') : null;
  if (!code) throw new Error(`Pas de code d'autorisation reçu (HTTP ${a.status}${loc ? ', redirection vers ' + new URL(loc, API()).pathname : ''})`);
  const body = new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: redirectUri, client_id: CLIENT_ID() });
  const t = await axios.post(`${API()}/v4/auth/o/token/`, body.toString(), {
    ...common, headers: { 'Content-Type': 'application/x-www-form-urlencoded', Cookie: cookieHeader(jar), 'User-Agent': UA },
  });
  if (t.status >= 400) throw new Error(`Échange du code refusé (HTTP ${t.status})`);
  return t.data;
}

async function obtain() {
  const tried = [];
  const rt = cache.refresh || readFileToken() || process.env.BEATPORT_REFRESH_TOKEN || null;
  if (rt) {
    try { return store(await refresh(rt), 'refresh'); }
    catch (e) { tried.push('refresh: ' + errMsg(e)); cache.refresh = null; }
  }
  const { BEATPORT_USERNAME: u, BEATPORT_PASSWORD: p } = process.env;
  if (u && p) {
    try { return store(await login(u, p), 'login'); }
    catch (e) { tried.push('login: ' + (e.response ? errMsg(e) : e.message)); }
  } else if (!rt) {
    throw new Error('Beatport non configuré : définir BEATPORT_USERNAME et BEATPORT_PASSWORD (ou BEATPORT_REFRESH_TOKEN)');
  }
  throw new Error('Authentification Beatport impossible (' + tried.join(' ; ') + ')');
}

/** Renvoie un jeton d'accès valide (renouvelé si besoin). */
async function getAccessToken() {
  if (cache.access && Date.now() < cache.expiresAt) return cache.access;
  if (!inflight) inflight = obtain().finally(() => { inflight = null; });
  return inflight;
}

/** GET authentifié sur l'API ; un 401 déclenche un renouvellement puis une seule nouvelle tentative. */
async function apiGet(pathAndQuery, params, opts = {}) {
  const call = async () => axios.get(`${API()}${pathAndQuery}`, {
    params, timeout: opts.timeout || 15000, validateStatus: () => true,
    headers: { Authorization: `Bearer ${await getAccessToken()}`, Accept: 'application/json', 'User-Agent': UA },
  });
  let r = await call();
  if (r.status === 401) { cache.access = null; r = await call(); }
  return r;
}

const isConfigured = () => !!(readFileToken() || cache.refresh || process.env.BEATPORT_REFRESH_TOKEN ||
  (process.env.BEATPORT_USERNAME && process.env.BEATPORT_PASSWORD));
const status = () => ({ source: cache.source, expiresInS: cache.access ? Math.round((cache.expiresAt - Date.now()) / 1000) : null });
const _reset = () => { cache = { access: null, expiresAt: 0, refresh: null, source: null }; inflight = null; };

module.exports = { getAccessToken, apiGet, isConfigured, status, _reset };
