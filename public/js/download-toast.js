/**
 * Notifications de téléchargement (« toasts »).
 *
 *  - Un clic sur un bouton .btn-download lance la recherche Soulseek puis le téléchargement
 *    (window.downloadItem), et affiche un toast qui suit l'avancement.
 *  - Le serveur pousse l'état des téléchargements via Socket.IO (downloads_state / download_progress).
 *  - L'état des toasts est mémorisé dans localStorage : ils survivent à un rechargement
 *    et restent synchronisés entre plusieurs onglets.
 *
 * Fonctions globales exposées : showToast, updateToast, dismissToast, formatDownloadLabel, downloadItem.
 * La connexion Socket.IO est partagée avec les vues via window.socket.
 */
(function () {
  if (typeof io === 'undefined' && !window.socket) {
    console.error("[DownloadToast] Socket.io n'est pas chargé !");
    return;
  }

  const socket = window.socket || io();
  window.socket = socket; // la vue « Téléchargements » réutilise cette connexion

  // ===========================================================================
  // CONSTANTES ET ÉTAT
  // ===========================================================================

  const DISMISSED_KEY = 'dismissed_toasts_v4';       // toasts fermés / terminés (id → horodatage)
  const STATE_STORAGE_KEY = 'active_download_toasts_v4'; // toasts en cours, pour les restaurer
  const DISMISSED_TTL_MS = 10 * 60 * 1000;           // on retient les téléchargements terminés 10 min
  const STATE_TTL_MS = 5 * 60 * 1000;                // un état non mis à jour depuis 5 min est abandonné
  const AUTO_CLOSE_MS = 3000;
  const FINALIZE_DELAY_MS = 1000;                    // pause entre 100 % et « fichiers disponibles »
  const ORPHAN_GRACE_MS = 8000;                      // téléchargement disparu de l'état du serveur : son toast part après ce délai
  const FAILED_CLOSE_MS = 6000;                      // toast « problème sur le téléchargement » : fermé après ce délai
  // Beaucoup de téléchargements à la fois (relances, import par lot) : au plus 5 notifications pour TES téléchargements ;
  // les autres (relances d'échecs, import par lot, et tes téléchargements au-delà de 5) sont réunis dans UNE seule notification.
  const MAX_DOWNLOAD_TOASTS = 5;
  const SUMMARY_ID = 'toast-summary';

  // Message de fin : PlexAmp pour un profil Plex, Jellyfin ou Navidrome sinon (serveur du profil actif, lu une fois,
  // au premier toast de la page : voir mediaServerOnce)
  const FINAL_MESSAGES = { plex: I18N.t('site.files_moved_and_available_on_plexamp'), jellyfin: I18N.t('site.files_moved_and_available_on_jellyfin'), emby: I18N.t('site.files_moved_and_available_on_emby'), navidrome: I18N.t('site.files_moved_and_available_on_navidrome') };
  let mediaServer = 'plex';
  let mediaServerAsked = false;
  function mediaServerOnce() {
    if (mediaServerAsked) return;
    mediaServerAsked = true;
    fetch('/api/appearance', { headers: { Accept: 'application/json' } })
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => { if (d && FINAL_MESSAGES[d.mediaServer]) mediaServer = d.mediaServer; })
      .catch(() => { /* PlexAmp par défaut */ });
  }
  const finalMessage = () => FINAL_MESSAGES[mediaServer] || FINAL_MESSAGES.plex;
  const SEARCHING_MESSAGE = I18N.t('site.searching_for_a_peer');
  const FAILED_STATUSES = ['errored', 'failed', 'stalled', 'cancelled', 'error'];

  /** toasts affichés, retrouvés par identifiant (albumId, titre nettoyé ou id de recherche Slskd) */
  const activeToastsMap = new Map();
  let isMobilePanelOpen = false;

  /** Icônes SVG (trait) affichées à gauche du toast */
  const svgIcon = (colorClass, path) => `
    <svg class="w-7 h-7 ${colorClass}" style="transform: none !important;" fill="none" stroke="currentColor" stroke-width="2.5" viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg">
      <path stroke-linecap="round" stroke-linejoin="round" d="${path}"></path>
    </svg>`;

  const ICONS = {
    success: svgIcon('text-emerald-400', 'M4.5 12.75l6 6 9-13.5'),
    error: svgIcon('text-red-500', 'M6 18L18 6M6 6l12 12'),
    warning: svgIcon('text-amber-400', 'M12 9v3.75m9-.75a9 9 0 11-18 0 9 9 0 0118 0zm-9 3.75h.008v.008H12v-.008z'),
    info: `
      <svg class="w-6 h-6 text-slate-400" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg">
        <path stroke-linecap="round" stroke-linejoin="round" d="M11.25 11.25l.041-.02a.75.75 0 011.063.852l-.708 2.836a.75.75 0 001.063.853l.041-.021M21 12a9 9 0 11-18 0 9 9 0 0118 0zm-9-3.75h.008v.008H12V8.25z"></path>
      </svg>`
  };

  // ===========================================================================
  // STOCKAGE LOCAL (localStorage peut être indisponible : on ignore alors les erreurs)
  // ===========================================================================

  function readStorage(key) {
    try { return JSON.parse(localStorage.getItem(key) || '{}'); } catch (e) { return {}; }
  }

  function writeStorage(key, value) {
    try { localStorage.setItem(key, JSON.stringify(value)); } catch (e) { /* ignoré */ }
  }

  /** Toasts fermés récemment : Map(id en minuscules → horodatage) */
  const dismissedToasts = (() => {
    const now = Date.now();
    const map = new Map();
    Object.entries(readStorage(DISMISSED_KEY)).forEach(([id, ts]) => {
      if (now - ts < DISMISSED_TTL_MS) map.set(id, ts);
    });
    return map;
  })();

  /**
   * Écritures regroupées : pendant un gros lot, le serveur envoie l'état de centaines de téléchargements toutes les 1,5 s.
   * Écrire localStorage pour chacun (et réveiller ainsi tous les autres onglets à chaque écriture) faisait ramer le navigateur.
   * On écrit donc au plus une fois toutes les 400 ms, et seulement si quelque chose a changé.
   */
  const pendingWrites = new Map(); // clé de stockage -> fonction qui produit la valeur
  let writeTimer = null;
  function scheduleWrite(key, produce) {
    pendingWrites.set(key, produce);
    if (writeTimer) return;
    writeTimer = setTimeout(() => {
      writeTimer = null;
      pendingWrites.forEach((fn, k) => writeStorage(k, fn()));
      pendingWrites.clear();
    }, 400);
  }
  window.addEventListener('beforeunload', () => { pendingWrites.forEach((fn, k) => writeStorage(k, fn())); pendingWrites.clear(); });

  function dismissedSnapshot() {
    const now = Date.now();
    const obj = {};
    dismissedToasts.forEach((ts, key) => { if (now - ts < DISMISSED_TTL_MS) obj[key] = ts; });
    return obj;
  }

  function markDismissed(id) {
    if (!id) return;
    const key = String(id).toLowerCase();
    const previous = dismissedToasts.get(key);
    if (previous !== undefined && Date.now() - previous < 60 * 1000) return; // déjà noté il y a moins d'une minute : rien à écrire
    dismissedToasts.set(key, Date.now());
    scheduleWrite(DISMISSED_KEY, dismissedSnapshot);
  }

  /** Oublie un « déjà terminé » : un nouveau téléchargement du même titre doit pouvoir afficher son toast. */
  function unmarkDismissed(id) {
    if (!id) return;
    if (!dismissedToasts.delete(String(id).toLowerCase())) return;
    scheduleWrite(DISMISSED_KEY, dismissedSnapshot);
  }

  /** Relit la liste enregistrée par les autres onglets (marque ou retrait d'un « déjà terminé »). */
  function reloadDismissed() {
    const now = Date.now();
    dismissedToasts.clear();
    Object.entries(readStorage(DISMISSED_KEY)).forEach(([id, ts]) => {
      if (now - ts < DISMISSED_TTL_MS) dismissedToasts.set(id, ts);
    });
  }

  function isDismissed(id) {
    if (!id) return false;
    const key = String(id).toLowerCase();
    const ts = dismissedToasts.get(key);
    if (ts === undefined) return false;
    if (Date.now() - ts >= DISMISSED_TTL_MS) {
      dismissedToasts.delete(key);
      return false;
    }
    return true;
  }

  // États des toasts en cours : gardés en mémoire (relus seulement quand un AUTRE onglet les change)
  let toastStates = readStorage(STATE_STORAGE_KEY);

  function saveToastState(id, data) {
    const old = toastStates[id] || {};
    const changed = Object.keys(data).some((k) => old[k] !== data[k]);
    // Inchangé et récent : pas d'écriture (l'horodatage n'est rafraîchi que toutes les 30 s)
    if (!changed && old.timestamp && Date.now() - old.timestamp < 30 * 1000) return;
    toastStates[id] = { ...old, ...data, timestamp: Date.now() };
    scheduleWrite(STATE_STORAGE_KEY, () => toastStates);
  }

  function removeToastState(id) {
    if (!id || !(id in toastStates)) return; // rien à effacer : pas d'écriture
    delete toastStates[id];
    scheduleWrite(STATE_STORAGE_KEY, () => toastStates);
  }

  // ===========================================================================
  // IDENTIFIANTS
  // ===========================================================================

  /** Minuscules, sans année ni ponctuation : sert à comparer deux libellés. */
  function cleanString(str) {
    if (!str) return '';
    return String(str).toLowerCase().replace(/\b(19|20)\d{2}\b/g, '').replace(/[^a-z0-9]/g, '');
  }

  /** Identifiant stable d'un téléchargement (même valeur côté client pour un même album/titre). */
  function getPrimaryId(meta = {}, fallbackQuery = '') {
    return cleanString(meta.albumId || meta.id || meta.title || fallbackQuery || 'unknown');
  }

  // ===========================================================================
  // CONTENEUR ET BADGE MOBILE
  // ===========================================================================

  /** Les vrais toasts (hors message d'information « aucun téléchargement »). */
  function realToastsOf(container) {
    return Array.from(container.children).filter((el) => el.dataset.notice !== 'true');
  }

  /** Notifications d'un téléchargement précis (ni le résumé, ni les messages éphémères). */
  function downloadToastsOf(container) {
    return realToastsOf(container).filter((el) => el.id !== SUMMARY_ID && el.dataset.primaryId && !String(el.dataset.primaryId).startsWith('notice-'));
  }

  /** Nombre de téléchargements représentés (le résumé compte pour tous ceux qu'il réunit). */
  function representedCount(container) {
    return realToastsOf(container).reduce((n, el) => n + (el.id === SUMMARY_ID ? Number(el.dataset.count) || 0 : 1), 0);
  }

  // Résumé fermé : il ne revient que si le nombre de téléchargements réunis augmente
  let summaryClosedAt = null;

  /** Notification unique qui réunit les autres téléchargements en cours ; un clic ouvre la page Téléchargements. */
  function renderSummary(container, grouped) {
    let el = document.getElementById(SUMMARY_ID);
    const count = grouped.length;
    if (count === 0) summaryClosedAt = null;
    if (count === 0 || (summaryClosedAt !== null && count <= summaryClosedAt)) {
      if (el) el.remove();
      return;
    }
    summaryClosedAt = null;
    const queued = grouped.filter((a) => !(a.progress > 0) && !(a.speed > 0)).length;
    const active = count - queued;
    if (!el) {
      el = document.createElement('div');
      el.id = SUMMARY_ID;
      el.className = 'download-toast toast-info';
      el.style.cssText = 'opacity: 1; transform: translateY(0); pointer-events: auto; cursor: pointer;';
      el.innerHTML = `
        <div class="toast-left-wrapper toast-progress-ring flex items-center justify-center">
          <svg class="w-7 h-7 text-slate-300" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24" aria-hidden="true">
            <path stroke-linecap="round" stroke-linejoin="round" d="M6.429 9.75L2.25 12l4.179 2.25m0-4.5l5.571 3 5.571-3m-11.142 0L2.25 7.5 12 2.25l9.75 5.25-4.179 2.25m0 0L21.75 12l-4.179 2.25m0 0l4.179 2.25L12 21.75 2.25 16.5l4.179-2.25m11.142 0l-5.571 3-5.571-3"></path>
          </svg>
        </div>
        <a href="/download" data-link class="toast-info" style="text-decoration:none;color:inherit;min-width:0;flex:1">
          <div class="toast-title"></div>
          <div class="toast-sub"></div>
        </a>
        <button class="toast-close" type="button" aria-label="${I18N.ta('common.hide')}">&times;</button>
      `;
      el.querySelector('.toast-close').addEventListener('click', (e) => {
        e.stopPropagation();
        summaryClosedAt = Number(el.dataset.count) || 0;
        el.remove();
        updateMobileBadge();
      });
      container.appendChild(el);
    }
    el.dataset.count = String(count);
    el.querySelector('.toast-title').textContent = `${I18N.t('site.x_other_download_x', count, count > 1 ? 's' : '', count > 1 ? 's' : '')}`;
    const parts = [];
    if (active) parts.push(`${I18N.t('stored.x_in_progress', active)}`);
    if (queued) parts.push(`${I18N.t('site.x_queued', queued)}`);
    el.querySelector('.toast-sub').textContent = `${I18N.t('site.x_see_the_downloads_page', parts.join(' · '))}`;
  }

  /** Sur mobile, les toasts sont masqués derrière un bouton rond avec un compteur. */
  function updateMobileBadge() {
    let btn = document.getElementById('mobile-toast-toggle');
    if (!btn && document.body) {
      btn = document.createElement('button');
      btn.id = 'mobile-toast-toggle';
      btn.setAttribute('aria-label', I18N.t('common.downloads'));
      btn.innerHTML = `
        <svg class="w-6 h-6" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg">
          <path stroke-linecap="round" stroke-linejoin="round" d="M3 16.5v2.25A2.25 2.25 0 005.25 21h13.5A2.25 2.25 0 0021 18.75V16.5M16.5 12L12 16.5m0 0L7.5 12m4.5 4.5V3"></path>
        </svg>
        <span id="mobile-toast-badge">0</span>
      `;
      btn.addEventListener('click', toggleMobileToasts);
      document.body.appendChild(btn);
    }

    const badge = document.getElementById('mobile-toast-badge');
    const container = document.getElementById('download-toasts-container');
    if (!badge) return;

    const count = container ? representedCount(container) : 0;
    if (count > 0) {
      badge.textContent = count;
      badge.style.display = 'flex';
    } else {
      badge.style.display = 'none';
      if (!isMobilePanelOpen && container) container.classList.add('mobile-hidden');
    }
  }

  function toggleMobileToasts() {
    const container = getOrCreateContainer();
    const existingNotice = container.querySelector('[data-notice="true"]');

    if (existingNotice) {
      existingNotice.remove();
      isMobilePanelOpen = false;
      container.classList.add('mobile-hidden');
      updateMobileBadge();
      return;
    }

    // Aucun téléchargement : on l'indique brièvement
    if (realToastsOf(container).length === 0) {
      container.classList.remove('mobile-hidden');
      isMobilePanelOpen = true;

      const noticeToast = window.showToast(I18N.t('site.no_downloads_in_progress'), 'info');
      noticeToast.dataset.notice = 'true';
      window.updateToast(noticeToast, I18N.t('site.no_downloads_in_progress'), '', 'info', true, ICONS.info);
      updateMobileBadge();

      setTimeout(() => {
        if (noticeToast.parentElement) noticeToast.remove();
        if (realToastsOf(container).length === 0) {
          isMobilePanelOpen = false;
          container.classList.add('mobile-hidden');
        }
        updateMobileBadge();
      }, 3500);
      return;
    }

    isMobilePanelOpen = !isMobilePanelOpen;
    container.classList.toggle('mobile-hidden', !isMobilePanelOpen);
  }

  function getOrCreateContainer() {
    let container = document.getElementById('download-toasts-container');
    if (!container) {
      container = document.createElement('div');
      container.id = 'download-toasts-container';
      if (!isMobilePanelOpen) container.classList.add('mobile-hidden');
      if (document.body) document.body.appendChild(container);
    }
    updateMobileBadge();
    return container;
  }

  // ===========================================================================
  // CRÉATION / MISE À JOUR D'UN TOAST
  // ===========================================================================

  function createToastElement(primaryId) {
    mediaServerOnce();
    const toast = document.createElement('div');
    toast.id = `toast-${primaryId}`;
    toast.dataset.primaryId = primaryId;
    toast.className = 'download-toast';
    toast.style.cssText = 'transition: opacity 0.3s ease, transform 0.3s ease; opacity: 1; transform: translateY(0); pointer-events: auto;';
    toast.innerHTML = `
      <div class="toast-left-wrapper"></div>
      <div class="toast-info">
        <div class="toast-title"></div>
        <div class="toast-sub"></div>
      </div>
      <button class="toast-close">&times;</button>
    `;
    // Écouteur plutôt qu'un onclick écrit dans le HTML : l'identifiant n'est jamais interprété comme du code
    toast.querySelector('.toast-close').addEventListener('click', () => window.dismissToast(primaryId));
    return toast;
  }

  /** Vitesse lisible : octets par seconde -> « 2,3 Mo/s » ou « 850 Ko/s ». */
  function formatSpeed(bytesPerSecond) {
    const mb = bytesPerSecond / (1024 * 1024);
    if (mb >= 1) return `${I18N.t('common.x_mb_s', mb.toLocaleString(((window.I18N && I18N.locale) || 'fr-FR'), { maximumFractionDigits: 1 }))}`;
    return `${I18N.t('common.x_kb_s', Math.max(1, Math.round(bytesPerSecond / 1024)))}`;
  }

  /**
   * Visuel à gauche du toast :
   *  - 'icon'     : l'icône SVG fournie
   *  - 'progress' : anneau de progression avec le pourcentage
   *  - sinon      : spinner (recherche en cours)
   */
  function updateLeftVisual(wrapper, mode, progressPercent, statusIcon) {
    if (mode === 'progress') {
      const radius = 18;
      const circumference = 2 * Math.PI * radius;
      const offset = circumference - (progressPercent / 100) * circumference;
      wrapper.className = 'toast-left-wrapper toast-progress-ring';
      wrapper.innerHTML = `
        <svg viewBox="0 0 44 44">
          <circle class="bg" cx="22" cy="22" r="${radius}"></circle>
          <circle class="progress" cx="22" cy="22" r="${radius}" stroke-dasharray="${circumference}" style="stroke-dashoffset: ${offset};"></circle>
        </svg>
        <div class="toast-progress-text">${progressPercent}%</div>
      `;
      return;
    }

    wrapper.className = 'toast-left-wrapper toast-progress-ring flex items-center justify-center';
    wrapper.innerHTML = mode === 'icon' ? (statusIcon || '') : `
      <svg class="toast-smooth-spinner text-amber-400 w-7 h-7" fill="none" viewBox="0 0 24 24">
        <circle class="opacity-20" cx="12" cy="12" r="10" stroke="currentColor" stroke-width="3.5"></circle>
        <path class="opacity-80" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z"></path>
      </svg>
    `;
  }

  function setToastData(toast, title, subtitle, mode, progressPercent = 0, statusIcon = null) {
    const titleEl = toast.querySelector('.toast-title');
    const subEl = toast.querySelector('.toast-sub');
    const leftWrapper = toast.querySelector('.toast-left-wrapper');

    if (titleEl) titleEl.textContent = title;
    if (subEl) subEl.textContent = subtitle || '';
    if (leftWrapper) updateLeftVisual(leftWrapper, mode, progressPercent, statusIcon);
  }

  /**
   * Un toast déjà affiché pour ce libellé (les ids serveur/client peuvent différer).
   *  1. libellé identique (« Artiste - Titre » nettoyé) : c'est le bon toast ;
   *  2. à défaut, et seulement si `fuzzy` : libellé qui en contient un autre. Ce repli sert quand le serveur nomme le
   *     téléchargement autrement que le client, mais il ne doit JAMAIS prendre le toast d'un autre téléchargement
   *     (« Titre » et « Titre (Live) » lancés ensemble) : on écarte donc les toasts déjà rattachés à un autre
   *     téléchargement (data-server-key) et ceux dont le libellé est exactement celui d'un autre téléchargement en cours (`claimed`).
   */
  function findExistingToastByTitle(cleanTitle, { fuzzy = false, claimed = null } = {}) {
    if (!cleanTitle) return undefined;
    const container = getOrCreateContainer();
    const toasts = Array.from(container.children).filter((t) => t.dataset.displayLabel);

    const exact = toasts.find((t) => cleanString(t.dataset.displayLabel) === cleanTitle);
    if (exact || !fuzzy) return exact;

    return toasts.find((t) => {
      const existing = cleanString(t.dataset.displayLabel);
      if (!existing || !(existing.includes(cleanTitle) || cleanTitle.includes(existing))) return false;
      if (t.dataset.serverKey && t.dataset.serverKey !== cleanTitle) return false;
      if (claimed && claimed.has(existing) && existing !== cleanTitle) return false;
      return true;
    });
  }

  function getOrCreateToastForAlbum(primaryId, title) {
    const container = getOrCreateContainer();

    let toast = activeToastsMap.get(primaryId)
      || document.getElementById(`toast-${primaryId}`)
      || findExistingToastByTitle(cleanString(title));

    if (!toast) {
      toast = createToastElement(primaryId);
      container.appendChild(toast);
    } else {
      toast.id = `toast-${primaryId}`;
      toast.dataset.primaryId = primaryId;
    }

    activeToastsMap.set(primaryId, toast);
    toast.dataset.displayLabel = title;
    updateMobileBadge();
    return toast;
  }

  /** Message éphémère (3 s). */
  window.showToast = function (message, type = 'info') {
    const container = getOrCreateContainer();
    const toast = createToastElement(`notice-${Date.now()}`);
    toast.className = `download-toast toast-${type}`;
    setToastData(toast, message, '', 'spinner');
    container.appendChild(toast);
    updateMobileBadge();

    setTimeout(() => {
      if (toast.parentElement) toast.remove();
      updateMobileBadge();
    }, AUTO_CLOSE_MS);
    return toast;
  };

  /** Change le contenu et le style d'un toast ; `autoClose` le ferme au bout de 3 s. */
  window.updateToast = function (toast, title, subtitle = '', type = 'info', autoClose = true, statusIcon = null) {
    if (!toast) return;
    toast.className = `download-toast toast-${type}`;
    const mode = statusIcon ? 'icon' : (type === 'progress' ? 'progress' : 'spinner');
    setToastData(toast, title, subtitle, mode, 0, statusIcon);

    if (autoClose) {
      const primaryId = toast.dataset.primaryId;
      setTimeout(() => { if (primaryId) window.dismissToast(primaryId); }, AUTO_CLOSE_MS);
    }
  };

  /** Libellé « Artiste - Titre » d'un téléchargement. */
  window.formatDownloadLabel = function (query, meta = {}) {
    const artist = meta.artist || meta.artistName;
    const title = meta.title || meta.trackTitle || meta.album || meta.albumTitle;
    if (artist && title) return `${artist} - ${title}`;
    if (artist) return `${artist} - ${query}`;
    return query;
  };

  /** Passe un toast en « terminé » (coche verte, verrouillé : plus aucune mise à jour serveur ne l'écrase). */
  function showCompleted(toast, title, subtitle) {
    toast.dataset.completed = 'true';
    toast.dataset.completedAt = String(Date.now());
    window.updateToast(toast, title, subtitle, 'success', false, ICONS.success);
    // Fermeture garantie, quel que soit le chemin qui l'a passé en « terminé » (le minuteur de updateToasts peut viser un autre id)
    setTimeout(() => closeToastElement(toast), AUTO_CLOSE_MS + 1000);
  }

  /**
   * Tous les noms sous lesquels un toast est connu (id serveur « artiste + titre », id client « titre », libellé…) :
   * le fermer doit tous les oublier, sinon l'état mémorisé sous un autre nom le fait réapparaître (retour sur l'onglet, autre onglet).
   */
  function toastKeys(toast, extra = []) {
    return [...new Set([
      toast?.dataset?.primaryId,
      toast?.id ? toast.id.replace(/^toast-/, '') : '',
      toast?.dataset?.serverKey,
      cleanString(toast?.dataset?.displayLabel || ''),
      ...extra
    ].filter(Boolean))];
  }

  /** Oublie un toast sous tous ses noms (terminé / fermé) : il ne sera plus restauré. */
  function forgetToast(toast, extra = []) {
    toastKeys(toast, extra).forEach((key) => { markDismissed(key); removeToastState(key); });
  }

  /** Ferme un élément de toast, quel que soit son id actuel. */
  function closeToastElement(toast) {
    if (!toast || !toast.parentElement) return;
    forgetToast(toast);
    if (toast.dataset.timerId) clearTimeout(Number(toast.dataset.timerId));
    toast.style.opacity = '0';
    toast.style.transform = 'translateY(10px)';
    setTimeout(() => {
      toast.remove();
      activeToastsMap.forEach((val, key) => { if (val === toast) activeToastsMap.delete(key); });
      updateMobileBadge();
    }, 300);
  }

  /** Recrée les toasts en cours après un rechargement de page ou un changement d'onglet. */
  function restoreActiveToasts() {
    const now = Date.now();

    Object.entries({ ...toastStates }).forEach(([id, data]) => {
      // Déjà terminé / fermé : on ne le restaure pas
      if (isDismissed(id) || isDismissed(cleanString(data.displayLabel || ''))) return;
      // Terminé (ou en train de l'être) : rien à restaurer — avant, il revenait avec sa coche et sans minuteur, et ne partait plus
      if (data.status === 'completed' || data.mode === 'icon') {
        removeToastState(id);
        markDismissed(id);
        return;
      }

      if (data.timestamp && now - data.timestamp > STATE_TTL_MS) {
        removeToastState(id);
        return;
      }

      const toast = getOrCreateToastForAlbum(id, data.displayLabel);

      if (data.mode === 'progress') {
        setToastData(toast, data.displayLabel, data.subtitle, 'progress', data.progressPercent || 0);
        // Téléchargement suivi par le serveur : rattaché à sa clé, pour être fermé s'il n'existe plus (voir closeOrphanToasts)
        if (!toast.dataset.serverKey) toast.dataset.serverKey = cleanString(data.displayLabel);
      } else {
        setToastData(toast, data.displayLabel, data.subtitle || SEARCHING_MESSAGE, 'spinner');
      }
    });
    updateMobileBadge();
  }

  // ===========================================================================
  // LANCEMENT D'UN TÉLÉCHARGEMENT (clic sur un bouton .btn-download)
  // ===========================================================================

  /** Lit un attribut data-* contenant du JSON (valeur de repli si absent ou invalide). */
  function readJsonDataset(el, name, fallback) {
    try {
      return el.dataset[name] ? JSON.parse(el.dataset[name]) : fallback;
    } catch (e) {
      console.error(`Erreur de lecture du JSON ${name}:`, e);
      return fallback;
    }
  }

  async function postJson(url, body) {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });
    return res.json();
  }

  /**
   * Recherche sur Soulseek puis téléchargement automatique du meilleur résultat.
   * Les paramètres viennent des attributs data-* du bouton (voir common.js).
   */
  window.downloadItem = async function (btnElement) {
    if (!btnElement || !(btnElement instanceof HTMLElement)) {
      console.error('downloadItem requiert un élément HTML valide.');
      return;
    }

    const query = btnElement.dataset.query || '';
    const mode = btnElement.dataset.type || 'track';
    const qualityMode = btnElement.dataset.qualityMode || 'greater';
    const meta = readJsonDataset(btnElement, 'meta', {});
    const officialTracks = readJsonDataset(btnElement, 'officialTracks', []);
    if (!meta.cover) meta.cover = '/assets/placeholder.svg';

    const originalHtml = btnElement.innerHTML;
    const restoreButton = () => {
      btnElement.innerHTML = originalHtml;
      btnElement.disabled = false;
    };
    btnElement.disabled = true;

    const displayLabel = window.formatDownloadLabel(query, meta);
    const primaryId = getPrimaryId(meta, query);

    // Nouveau téléchargement voulu : même si ce titre vient d'être terminé, son toast doit s'afficher
    unmarkDismissed(primaryId);
    unmarkDismissed(cleanString(displayLabel));

    const toast = getOrCreateToastForAlbum(primaryId, displayLabel);

    setToastData(toast, displayLabel, SEARCHING_MESSAGE, 'spinner');
    saveToastState(primaryId, { displayLabel, subtitle: SEARCHING_MESSAGE, mode: 'spinner' });

    try {
      const searchData = await postJson('/api/slskd/search', { query });
      if (!searchData.success || !searchData.search?.id) {
        throw new Error(searchData.error || I18N.t('site.slskd_search_failed'));
      }

      const searchId = String(searchData.search.id);
      activeToastsMap.set(searchId, toast);

      const downloadData = await postJson(`/api/slskd/search/${searchId}/auto-download`, { mode, qualityMode, meta, officialTracks });

      if (downloadData.success) {
        // Coche pendant 3 s pour confirmer la prise en compte
        btnElement.innerHTML = '<i class="fa-solid fa-check text-emerald-400 text-[10px]"></i>';
        setTimeout(restoreButton, AUTO_CLOSE_MS);
      } else {
        removeToastState(primaryId);
        window.updateToast(toast, displayLabel, downloadData.message || I18N.t('site.no_valid_peer_found'), 'warning', true);
        restoreButton();
      }
    } catch (err) {
      // Requête interrompue (navigation, rechargement) : rien à signaler
      if (err.name === 'AbortError' || err.message?.includes('Failed to fetch') || err.message?.includes('NetworkError')) {
        return;
      }
      removeToastState(primaryId);
      window.updateToast(toast, displayLabel, err.message || I18N.t('site.error_while_processing'), 'error', true);
      restoreButton();
    }
  };

  document.addEventListener('click', (e) => {
    const dlBtn = e.target.closest('.btn-download');
    if (!dlBtn) return;
    e.preventDefault();
    e.stopPropagation();
    window.downloadItem(dlBtn);
  });

  // ===========================================================================
  // ÉVÉNEMENTS SERVEUR (Socket.IO)
  // ===========================================================================

  /**
   * Toasts « orphelins » : rattachés à un téléchargement du serveur (data-server-key) qui n'apparaît plus dans la liste complète
   * envoyée par le serveur (transfert échoué puis retiré, téléchargement purgé, signal de fin manqué pendant un gros lot…).
   * Sans cela, ils restaient affichés indéfiniment sur la page ouverte. On laisse un court délai (le téléchargement peut
   * réapparaître au message suivant), puis on les ferme. Un toast terminé (coche verte) se ferme déjà de lui-même.
   */
  function closeOrphanToasts(container, albums) {
    const present = new Set(albums.map((album) => {
      const realName = album.metaTitle || album.parentDir || '';
      return cleanString(album.artist ? `${album.artist} - ${realName}` : realName);
    }));
    Array.from(container.children).forEach((toast) => {
      const key = toast.dataset.serverKey;
      if (!key || toast.dataset.completed === 'true' || toast.dataset.postProcessTimer === 'true') return;
      if (present.has(key)) {
        if (toast.dataset.orphanTimer) { clearTimeout(Number(toast.dataset.orphanTimer)); delete toast.dataset.orphanTimer; }
        return;
      }
      if (toast.dataset.orphanTimer) return; // déjà programmé
      toast.dataset.orphanTimer = String(setTimeout(() => {
        delete toast.dataset.orphanTimer;
        if (!toast.parentElement || toast.dataset.completed === 'true') return;
        const id = toast.dataset.primaryId;
        if (id) window.dismissToast(id); else toast.remove();
        if (toast.parentElement) toast.remove(); // retiré même si son identifiant a changé entre-temps
        updateMobileBadge();
      }, ORPHAN_GRACE_MS));
    });
  }

  /** Reçoit l'état des téléchargements (un objet ou une liste) et met les toasts à jour. */
  function updateToasts(data) {
    if (!data) return;
    const container = getOrCreateContainer();
    const albums = Array.isArray(data) ? data : [data];
    if (Array.isArray(data)) closeOrphanToasts(container, data); // liste complète : les toasts dont le téléchargement a disparu sont fermés

    // Un téléchargement est « en cours » tant qu'il n'est ni terminé ni en import (les échecs ont leur propre événement)
    const isRunning = (album) => {
      const status = (album.status || '').toLowerCase();
      return status !== 'completed' && status !== 'processing' && !FAILED_STATUSES.includes(status);
    };
    const titleOf = (album) => {
      const realName = album.metaTitle || album.parentDir || '';
      return cleanString(album.artist ? `${album.artist} - ${realName}` : realName);
    };
    const runningTitles = new Set(albums.filter(isRunning).map(titleOf));
    const payloadTitles = new Set(albums.map(titleOf)); // libellés de tous les téléchargements de ce message : chacun a son toast
    const grouped = []; // téléchargements en cours réunis dans la notification résumé

    albums.forEach((album) => {
      const realName = album.metaTitle || album.parentDir || '';
      const title = album.artist ? `${album.artist} - ${realName}` : realName;
      if (!title) return;

      const cleanIncomingTitle = cleanString(title);
      // Identifiant côté serveur : « artiste + titre » (deux artistes peuvent avoir un album du même nom)
      const primaryId = cleanIncomingTitle || getPrimaryId({ title: realName }, title);

      // Même titre déjà téléchargé puis relancé : l'ancien téléchargement (terminé) ne doit toucher ni au toast du nouveau
      // ni le faire passer en « terminé » trop tôt
      if (!isRunning(album) && runningTitles.has(cleanIncomingTitle)) return;

      // Un téléchargement réellement en cours n'est jamais « déjà terminé » : c'est une nouvelle demande du même titre
      if (isRunning(album)) {
        unmarkDismissed(cleanIncomingTitle);
        unmarkDismissed(primaryId);
      }

      // Déjà terminé ou fermé : on supprime les restes et on ignore tout signal du serveur
      if (isDismissed(cleanIncomingTitle) || isDismissed(primaryId)) {
        if (!activeToastsMap.has(primaryId) && !(primaryId in toastStates) && !document.getElementById(`toast-${primaryId}`)) return; // rien à nettoyer (cas de loin le plus courant pendant un lot)
        const existing = findExistingToastByTitle(cleanIncomingTitle) || activeToastsMap.get(primaryId);
        if (existing && (!existing.dataset.serverKey || existing.dataset.serverKey === cleanIncomingTitle)) {
          existing.remove();
          activeToastsMap.delete(primaryId);
        }
        removeToastState(primaryId);
        return;
      }

      const status = (album.status || '').toLowerCase();

      // Lancé en arrière-plan (relance d'un échec, import par lot) : pas de notification à lui, il rejoint le résumé
      if (album.background) {
        const own = findExistingToastByTitle(cleanIncomingTitle) || activeToastsMap.get(primaryId);
        if (own && own.dataset.completed !== 'true' && own.dataset.postProcessTimer !== 'true') {
          own.remove();
          activeToastsMap.delete(primaryId);
          removeToastState(primaryId);
        }
        if (isRunning(album)) grouped.push(album);
        return;
      }

      let toast = findExistingToastByTitle(cleanIncomingTitle)
        || activeToastsMap.get(primaryId)
        || findExistingToastByTitle(cleanIncomingTitle, { fuzzy: true, claimed: payloadTitles });

      // Déjà 5 notifications de téléchargement : celui-ci rejoint le résumé
      if (!toast && isRunning(album) && downloadToastsOf(container).length >= MAX_DOWNLOAD_TOASTS) {
        grouped.push(album);
        return;
      }

      // Toast déjà verrouillé en succès : aucune mise à jour ne peut l'écraser
      if (toast && toast.dataset.completed === 'true') return;

      if (!toast) {
        if (status === 'completed') return;
        toast = createToastElement(primaryId);
        container.appendChild(toast);
      } else {
        toast.id = `toast-${primaryId}`;
        toast.dataset.primaryId = primaryId;
      }

      activeToastsMap.set(primaryId, toast);
      toast.dataset.displayLabel = title;
      toast.dataset.serverKey = cleanIncomingTitle; // ce toast appartient désormais à ce téléchargement

      // Les échecs sont gérés par l'événement download_failed_researching
      if (FAILED_STATUSES.includes(status) || album.error) return;

      const progressPercent = status === 'completed' ? 100 : Math.round(album.progress || album.progressPercent || 0);
      const totalTracks = album.tracks ? album.tracks.length : (album.totalTracks || 0);
      const completedTracks = album.tracks
        ? album.tracks.filter((t) => t.status === 'completed' || t.status === 'done').length
        : (album.completedTracks || 0);

      const baseSubtitle = totalTracks > 0
        ? I18N.t('site.x_of_y_downloaded', completedTracks, totalTracks)
        : `${I18N.t('site.downloading_x', progressPercent)}`;
      // Vitesse du téléchargement (somme des fichiers en cours), seulement tant qu'il avance
      const speedText = status !== 'completed' && album.speed > 0 ? formatSpeed(album.speed) : '';
      const subtitle = speedText ? `${baseSubtitle} · ${speedText}` : baseSubtitle;

      setToastData(toast, title, subtitle, 'progress', progressPercent);
      saveToastState(primaryId, { displayLabel: title, subtitle: baseSubtitle, mode: 'progress', progressPercent, status });

      // 100 % : on attend la fin du post-traitement, puis succès, puis disparition
      if ((status === 'completed' || progressPercent === 100) && !toast.dataset.postProcessTimer) {
        toast.dataset.postProcessTimer = 'true';

        setTimeout(() => {
          if (!toast.parentElement) return;

          showCompleted(toast, title, finalMessage());
          saveToastState(primaryId, { displayLabel: title, subtitle: finalMessage(), mode: 'icon', status: 'completed' });

          setTimeout(() => {
            markDismissed(cleanIncomingTitle);
            markDismissed(primaryId);
            window.dismissToast(primaryId);
          }, AUTO_CLOSE_MS);
        }, FINALIZE_DELAY_MS);
      }
    });
    if (Array.isArray(data)) renderSummary(container, grouped); // liste complète seulement : un message partiel ne dit pas tout
    updateMobileBadge();
  }

  /** Ferme un toast (animation puis suppression) et le mémorise comme terminé. */
  window.dismissToast = function (albumId) {
    const id = String(albumId);
    markDismissed(id);
    removeToastState(id);

    const toast = activeToastsMap.get(id) || document.getElementById(`toast-${id}`);
    if (!toast) {
      updateMobileBadge();
      return;
    }
    forgetToast(toast, [id]); // sous tous ses noms : sinon l'état gardé sous un autre nom le fait revenir

    if (toast.dataset.timerId) clearTimeout(parseInt(toast.dataset.timerId, 10));
    toast.style.opacity = '0';
    toast.style.transform = 'translateY(10px)';

    setTimeout(() => {
      toast.remove();
      activeToastsMap.forEach((val, key) => { if (val === toast) activeToastsMap.delete(key); });
      updateMobileBadge();
    }, 300);
  };

  // Un téléchargement a échoué : le serveur relance lui-même la recherche d'un autre peer
  socket.on('download_failed_researching', (data) => {
    const meta = data.meta || {};
    const displayLabel = window.formatDownloadLabel(data.query, meta);
    const primaryId = getPrimaryId(meta, data.query);

    if (isDismissed(primaryId) || isDismissed(cleanString(displayLabel))) return;
    // Téléchargement d'arrière-plan sans notification à lui : rien à afficher (il retourne dans « Échecs », le résumé se met à jour)
    if (data.background && !activeToastsMap.get(primaryId) && !document.getElementById(`toast-${primaryId}`)) return;

    const toast = getOrCreateToastForAlbum(primaryId, displayLabel);
    if (toast.dataset.completed === 'true' || toast.dataset.postProcessTimer === 'true') return;

    window.updateToast(toast, displayLabel, I18N.t('site.problem_with_the_download_the_request'), 'error', false, ICONS.error);
    toastKeys(toast, [primaryId]).forEach(removeToastState); // pas restauré à 0 % pendant les 6 s d'affichage
    toast.dataset.failedAt = String(Date.now());
    // Fermé après quelques secondes (avant : il restait jusqu'à un clic sur la croix)
    if (toast.dataset.timerId) clearTimeout(Number(toast.dataset.timerId));
    const id = toast.dataset.primaryId || primaryId;
    toast.dataset.timerId = String(setTimeout(() => { window.dismissToast(id); if (toast.parentElement) toast.remove(); updateMobileBadge(); }, FAILED_CLOSE_MS));
  });

  // Le transfert a échoué chez une source : le serveur passe tout de suite à une source de secours (sans nouvelle recherche).
  // Le toast reste ouvert et le dit ; la progression du nouveau transfert le remplace ensuite (même « artiste - titre »).
  socket.on('download_source_switch', (data) => {
    const meta = data.meta || {};
    const displayLabel = window.formatDownloadLabel(data.query, meta);
    const primaryId = getPrimaryId(meta, data.query);
    if (isDismissed(primaryId) || isDismissed(cleanString(displayLabel))) return;
    const toast = activeToastsMap.get(primaryId) || document.getElementById(`toast-${primaryId}`)
      || findExistingToastByTitle(cleanString(displayLabel)) || findExistingToastByTitle(cleanString(displayLabel), { fuzzy: true });
    if (!toast || toast.dataset.completed === 'true') return;
    // Ni fermeture d'échec ni fermeture « orphelin » pendant la bascule (le nouveau transfert apparaît au message suivant)
    if (toast.dataset.timerId) { clearTimeout(Number(toast.dataset.timerId)); delete toast.dataset.timerId; }
    if (toast.dataset.orphanTimer) { clearTimeout(Number(toast.dataset.orphanTimer)); delete toast.dataset.orphanTimer; }
    const message = `${I18N.t('site.source_unavailable_trying_another_source_x', data.left ? ` ${I18N.t('site.x_backup_x_left', data.left, data.left > 1 ? 's' : '')}` : '')}`;
    setToastData(toast, displayLabel, message, 'spinner');
    saveToastState(toast.dataset.primaryId || primaryId, { displayLabel, subtitle: message, mode: 'spinner' });
  });

  // Aucun résultat trouvé sur Slskd
  socket.on('download_no_results', (data) => {
    const meta = data.meta || {};
    const displayLabel = window.formatDownloadLabel(data.query, meta);
    const primaryId = getPrimaryId(meta, data.query);

    const toast = activeToastsMap.get(primaryId) || document.getElementById(`toast-${primaryId}`);
    if (!toast || toast.dataset.completed === 'true') return;

    removeToastState(primaryId);
    window.updateToast(toast, displayLabel, I18N.t('site.no_results_available_for_this_search'), 'warning', true, ICONS.warning);

    // Fermeture après 5 s ; l'id du minuteur est gardé pour pouvoir l'annuler dans dismissToast
    toast.dataset.timerId = setTimeout(() => window.dismissToast(primaryId), 5000);
  });

  // Rien trouvé avec le texte d'origine : le serveur relance seul la recherche avec un texte plus propre
  socket.on('download_search_retry', (data) => {
    const meta = data.meta || {};
    const primaryId = getPrimaryId(meta, data.query);
    const toast = activeToastsMap.get(primaryId) || document.getElementById(`toast-${primaryId}`);
    if (!toast || toast.dataset.completed === 'true') return;

    const displayLabel = window.formatDownloadLabel(data.query, meta);
    const message = `${I18N.t('site.new_attempt_with_x', data.newQuery)}`;
    setToastData(toast, displayLabel, message, 'spinner');
    saveToastState(primaryId, { displayLabel, subtitle: message, mode: 'spinner' });
  });

  // Un téléchargement a été annulé par l'utilisateur : son toast disparaît immédiatement sur tous les onglets
  socket.on('download_cancelled', (data) => {
    const meta = data.meta || {};
    const realName = data.title || data.parentDir || '';
    const fullTitle = data.artist ? `${data.artist} - ${realName}` : realName;

    const ids = new Set([
      getPrimaryId(meta, data.query),
      getPrimaryId({ title: realName }, fullTitle),
      cleanString(fullTitle),
      cleanString(window.formatDownloadLabel(data.query, meta))
    ]);

    // Toast retrouvé par son titre (même logique que updateToasts), pour qu'aucun ne reste orphelin
    const byTitle = findExistingToastByTitle(cleanString(fullTitle))
      || findExistingToastByTitle(cleanString(fullTitle), { fuzzy: true });
    if (byTitle?.dataset.primaryId) ids.add(byTitle.dataset.primaryId);

    ids.forEach((id) => { if (id) window.dismissToast(id); });
    if (byTitle?.parentElement) byTitle.remove();
    updateMobileBadge();
  });

  socket.on('download_progress', updateToasts);
  socket.on('downloads_state', updateToasts);

  // ===========================================================================
  // SYNCHRONISATION ENTRE ONGLETS ET DÉMARRAGE
  // ===========================================================================

  // Un autre onglet a changé les toasts : on se resynchronise, au plus une fois par seconde (avant : à chaque écriture,
  // et les onglets se réveillaient mutuellement sans fin pendant un gros lot)
  let syncTimer = null;
  window.addEventListener('storage', (e) => {
    if (e.key !== DISMISSED_KEY && e.key !== STATE_STORAGE_KEY) return;
    if (syncTimer) return;
    syncTimer = setTimeout(() => {
      syncTimer = null;
      reloadDismissed();
      activeToastsMap.forEach((toast, id) => { if (isDismissed(id)) window.dismissToast(id); });
      toastStates = readStorage(STATE_STORAGE_KEY);
      restoreActiveToasts();
    }, 1000);
  });

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') restoreActiveToasts();
  });

  // Filet de sécurité : un toast terminé (coche) ou en échec qui serait resté affiché malgré tout est retiré
  setInterval(() => {
    const container = document.getElementById('download-toasts-container');
    if (!container) return;
    const now = Date.now();
    Array.from(container.children).forEach((toast) => {
      const doneAt = Number(toast.dataset.completedAt || 0);
      const failedAt = Number(toast.dataset.failedAt || 0);
      if ((doneAt && now - doneAt > 15000) || (failedAt && now - failedAt > FAILED_CLOSE_MS + 9000)) closeToastElement(toast);
    });
  }, 5000);

  restoreActiveToasts();
  updateMobileBadge();
})();
