/**
 * Connexion de slskd au réseau Soulseek : état, veille demandée depuis l'interface, veille automatique quand plus
 * personne n'utilise le site, et réveil avant chaque recherche ou téléchargement.
 *
 * Partie du moteur de téléchargement (voir src/downloader.js pour la vue d'ensemble).
 */
const i18n = require('../i18n');
const config = require('../config');
const { log } = require('../logger');
const { sleep, HttpError } = require('../helpers');
const { activeDownloadsTracker, slskdApi } = require('./core');

// CONNEXION SLSKD
// =============================================================================

/** Lit les options de slskd (sert de test de connexion). */
const fetchSlskdOptions = (timeout) =>
  slskdApi.get('/api/v0/options', { timeout, headers: { Accept: 'application/json' } });

/** Vérifie au démarrage que slskd répond, et journalise le résultat. */
async function checkSlskdConnection() {
  try {
    log(`${i18n.t('log.trying_to_connect_to_slskd_at', config.SLSKD_URL.replace(/\/$/, ''))}`);
    const response = await fetchSlskdOptions(5000);
    log(`${i18n.t('log.connected_to_slskd_instance_x', response.data.instanceName || 'default')}`);
    return true;
  } catch (error) {
    if (error.response && error.response.status === 403) { log(i18n.t('log.slskd_key_read_only')); return true; } // slskd répond : recherches et téléchargements marchent
    log(error.response
      ? `${i18n.t('server.slskd_failure_status_x_on_x', error.response.status, error.config.url)}`
      : `${i18n.t('server.slskd_failure_x', error.message)}`);
    return false;
  }
}

// =============================================================================
// VEILLE SOULSEEK (déconnecter slskd du réseau pour ne plus uploader 24 h/24)
// =============================================================================

let soulseekAsleep = false; // veille demandée depuis l'interface (en mémoire : un redémarrage de l'appli l'oublie)
let sleepWatchdog = null;

const hasFlag = (state, flag) => String(state || '').split(',').map((v) => v.trim()).includes(flag);

/** État de la connexion de slskd au réseau Soulseek. */
async function getSoulseekState(timeout = 4000) {
  const { data } = await slskdApi.get('/api/v0/server', { timeout, headers: { Accept: 'application/json' } });
  const state = String(data.state || '');
  return {
    state,
    connected: typeof data.isConnected === 'boolean' ? data.isConnected : hasFlag(state, 'Connected'),
    loggedIn: typeof data.isLoggedIn === 'boolean' ? data.isLoggedIn : hasFlag(state, 'LoggedIn'),
    transitioning: /Connecting|LoggingIn|Disconnecting/.test(state),
    asleep: soulseekAsleep
  };
}

const isSoulseekOnline = (s) => s.connected && s.loggedIn;

/** Nombre de fichiers en cours de téléchargement (une mise en veille les interromprait). */
const countActiveTransfers = () => Array.from(activeDownloadsTracker.values()).filter((t) => t.status === 'downloading').length;

/**
 * Pendant la veille, si slskd se reconnecte tout seul on le déconnecte de nouveau (vérification toutes les 30 s).
 * Arrêté dès que la veille est levée.
 */
function startSleepWatchdog() {
  if (sleepWatchdog) return;
  sleepWatchdog = setInterval(async () => {
    if (!soulseekAsleep) return stopSleepWatchdog();
    try {
      const state = await getSoulseekState();
      if (state.connected && !state.transitioning) {
        log(i18n.t('log.slskd_reconnected_during_sleep_disconnecting_aga'));
        await slskdApi.delete('/api/v0/server', { data: JSON.stringify('Veille') });
      }
    } catch (err) { /* slskd injoignable : on réessaiera */ }
  }, 30000);
  sleepWatchdog.unref();
}

function stopSleepWatchdog() {
  if (sleepWatchdog) clearInterval(sleepWatchdog);
  sleepWatchdog = null;
}

/**
 * Met slskd en veille (déconnexion du réseau Soulseek) ou le réactive.
 * @param {'sleep'|'wake'} action
 * @param {{ force?: boolean }} options  force : mettre en veille même si des téléchargements sont en cours
 * @throws {HttpError} 409 si des téléchargements sont en cours et que `force` n'est pas demandé
 * @returns {Promise<object>} l'état après l'action
 */
async function setSoulseekConnection(action, options) {
  try { return await changeConnection(action, options); } catch (err) {
    if (err.response && err.response.status === 403) throw new HttpError(409, i18n.t('log.slskd_key_read_only'));
    throw err;
  }
}
async function changeConnection(action, { force = false, auto = false } = {}) {
  if (action !== 'sleep' && action !== 'wake') throw new HttpError(400, i18n.t('server.unknown_action_sleep_or_wake'));
  if (!auto) autoSlept = false; // un geste manuel (bouton Veille) reprend la main : le retour sur le site ne réveillera pas slskd tout seul

  if (action === 'sleep') {
    const active = countActiveTransfers();
    if (active > 0 && !force) {
      const err = new HttpError(409, `${i18n.t('server.x_download_s_in_progress_would', active)}`);
      err.activeDownloads = active;
      throw err;
    }
    await slskdApi.delete('/api/v0/server', { data: JSON.stringify('Veille') });
    soulseekAsleep = true;
    startSleepWatchdog();
    log(i18n.t('log.slskd_put_to_sleep_disconnected_from'));
  } else {
    soulseekAsleep = false;
    stopSleepWatchdog();
    let before = null;
    try { before = await getSoulseekState(); } catch (err) { logServerFailure('GET', err); }
    if (before && isSoulseekOnline(before) && !before.transitioning) return before; // déjà connecté : on ne coupe rien
    let forced = false;
    if (before && before.transitioning) {
      // slskd bloqué dans ses propres tentatives (Connecting, LoggingIn…) : un simple PUT n'y change rien
      await forceReconnect(i18n.t('log.slskd_reason_stuck_x', before.state));
      forced = true;
    } else {
      try {
        await slskdApi.put('/api/v0/server');
        log(i18n.t('log.slskd_woken_up_reconnecting_to_the'));
      } catch (err) {
        logServerFailure('PUT', err);
        await forceReconnect(i18n.t('log.slskd_reason_put_refused'));
        forced = true;
      }
    }
    // Toujours pas connecté et identifié après 6 s : une reconnexion forcée, une seule fois
    const state = await waitOnline();
    if (forced || isSoulseekOnline(state)) return state;
    await forceReconnect(i18n.t('log.slskd_reason_not_online_x', state.state || '?'));
    return waitOnline(16);
  }

  return waitStable();
}

/** La reconnexion prend quelques secondes : état stable attendu (`rounds` × 0,5 s, 6 s par défaut) pour répondre juste. */
async function waitStable(rounds = 12) {
  let state = await getSoulseekState();
  for (let i = 0; i < rounds && state.transitioning; i += 1) {
    await sleep(500);
    state = await getSoulseekState();
  }
  return state;
}

/** Réveil : on attend que slskd soit connecté ET identifié (`rounds` × 0,5 s, 6 s par défaut), pas seulement stable. */
async function waitOnline(rounds = 12) {
  let state = await getSoulseekState();
  for (let i = 0; i < rounds && !isSoulseekOnline(state); i += 1) {
    await sleep(500);
    state = await getSoulseekState();
  }
  return state;
}

/** Journalise la réponse exacte de slskd à une requête sur /api/v0/server (code HTTP et corps, 500 caractères au plus). */
function logServerFailure(method, err) {
  const r = err && err.response;
  let body = '';
  if (r) { try { body = typeof r.data === 'string' ? r.data : JSON.stringify(r.data); } catch (e) { body = String(r.data); } }
  log(i18n.t('log.slskd_server_request_failed_x_x_x', method, r ? r.status : (err && err.code) || '-', (body || (err && err.message) || '').slice(0, 500)));
}

/**
 * Reconnexion forcée, comme l'assistant d'installation : DELETE /api/v0/server (déconnexion, même si slskd est bloqué
 * en pleine tentative), 1 s de pause, puis PUT /api/v0/server. Un échec du PUT est journalisé puis renvoyé.
 */
async function forceReconnect(reason) {
  log(i18n.t('log.slskd_forced_reconnect_x', reason));
  try { await slskdApi.delete('/api/v0/server', { data: JSON.stringify('Reconnexion (MusicAmp)') }); } catch (err) { logServerFailure('DELETE', err); }
  await sleep(1000);
  try { await slskdApi.put('/api/v0/server'); } catch (err) { logServerFailure('PUT', err); throw err; }
}

// -----------------------------------------------------------------------------
// VEILLE AUTOMATIQUE (Réglages > Téléchargements) : quand plus aucun navigateur n'est connecté au site, slskd est déconnecté de
// Soulseek ; il est reconnecté dès qu'un navigateur revient (ou qu'une recherche / un téléchargement est demandé, ex. Telegram).
// « Quelqu'un est sur le site » = au moins une connexion Socket.IO ouverte (chaque page en ouvre une). Ne touche ni au bouton
// Veille ni à la pastille : elle réutilise la même veille (setSoulseekConnection) ; une veille posée à la main n'est jamais levée.
// -----------------------------------------------------------------------------

const AUTO_SLEEP_GRACE_MS = Number(process.env.SLSKD_AUTOSLEEP_GRACE_MS) || 3 * 60 * 1000; // délai sans personne avant la veille (recharger une page ne la déclenche pas)
let autoSlept = false;      // la veille en cours a été posée automatiquement (et sera donc levée automatiquement)
let autoSleepTimer = null;
let wakeInFlight = null;
let autoSleepDeps = { countClients: () => 1, isEnabled: () => false };

function configureAutoSleep(deps) {
  autoSleepDeps = { ...autoSleepDeps, ...deps };
  scheduleAutoSleep(); // au démarrage, personne n'est encore connecté
}

function clearAutoSleepTimer() {
  if (autoSleepTimer) clearTimeout(autoSleepTimer);
  autoSleepTimer = null;
}

function scheduleAutoSleep(delay = AUTO_SLEEP_GRACE_MS) {
  clearAutoSleepTimer();
  if (!autoSleepDeps.isEnabled() || autoSleepDeps.countClients() > 0 || soulseekAsleep) return;
  autoSleepTimer = setTimeout(tryAutoSleep, delay);
  autoSleepTimer.unref();
}

async function tryAutoSleep() {
  autoSleepTimer = null;
  if (!autoSleepDeps.isEnabled() || autoSleepDeps.countClients() > 0 || soulseekAsleep) return;
  if (countActiveTransfers() > 0) return scheduleAutoSleep(60 * 1000); // jamais pendant un téléchargement : on réessaie dans 1 min
  try {
    const state = await getSoulseekState();
    if (!state.connected && !state.transitioning) return; // déjà déconnecté (par autre chose) : rien à faire, rien à rétablir
    await setSoulseekConnection('sleep', { auto: true });
    autoSlept = true;
    log(i18n.t('log.automatic_sleep_nobody_on_the_site'));
  } catch (err) {
    scheduleAutoSleep(5 * 60 * 1000); // slskd injoignable ou autre souci : on réessaie plus tard
  }
}

/** Réveille slskd si c'est la veille automatique qui l'a endormi (sans effet sinon). */
async function wakeIfAutoSlept() {
  if (!autoSlept && !wakeInFlight) return;
  if (!wakeInFlight) {
    wakeInFlight = setSoulseekConnection('wake', { auto: true })
      .then(() => log(i18n.t('log.slskd_woken_up_automatically_back_on')))
      .catch((err) => log(`${i18n.t('log.can_t_wake_slskd_up_automatically', err.message)}`))
      .finally(() => { wakeInFlight = null; });
    autoSlept = false;
  }
  await wakeInFlight;
}

/** Un navigateur se connecte au site. */
function autoSleepClientConnected() {
  clearAutoSleepTimer();
  wakeIfAutoSlept();
}

/** Un navigateur se déconnecte : si c'était le dernier, la veille se prépare. */
function autoSleepClientDisconnected() {
  scheduleAutoSleep();
}

/** Appelée après l'enregistrement du réglage : on arme la veille, ou on réveille slskd si l'option vient d'être décochée. */
function autoSleepSettingChanged() {
  if (autoSleepDeps.isEnabled()) scheduleAutoSleep();
  else { clearAutoSleepTimer(); wakeIfAutoSlept(); }
}

/** À appeler avant toute recherche / tout téléchargement Soulseek : réveille slskd s'il dort à cause de la veille automatique, et repousse la veille. */
async function prepareSoulseekWork() {
  await wakeIfAutoSlept();
  scheduleAutoSleep();
}

// =============================================================================

module.exports = {
  checkSlskdConnection,
  fetchSlskdOptions,
  getSoulseekState,
  isSoulseekOnline,
  setSoulseekConnection,
  configureAutoSleep,
  autoSleepClientConnected,
  autoSleepClientDisconnected,
  autoSleepSettingChanged,
  prepareSoulseekWork
};
