/**
 * Fonctions et gabarits HTML partagés par toutes les vues (accueil, album, artiste…)
 * et par le lecteur d'extraits. Chargé en premier dans index.html.
 *
 * Tout est exposé dans l'objet global `MusicUI`.
 *
 * Contrat des boutons de téléchargement (lu par download-toast.js → downloadItem) :
 *   .btn-download  data-query         texte envoyé à Soulseek (« Artiste Titre »)
 *                  data-type          « track » ou « album »
 *                  data-quality-mode  « greater » (Lossless : FLAC, ALAC, WAV, AIFF), « exact » (320k) ou « lower » (<320k)
 *                  data-meta          JSON : { id, title, artist, album, cover, year }
 *                  data-official-tracks (optionnel) JSON : pistes officielles de l'album
 */
(function () {
  const PLACEHOLDER = '/assets/placeholder.svg';

  /** Échappe un texte pour l'insérer dans du HTML ou dans un attribut entre guillemets. */
  function escapeHtml(value) {
    if (value === null || value === undefined) return '';
    return String(value)
      .replace(/&/g, '&amp;')
      .replace(/'/g, '&#39;')
      .replace(/"/g, '&quot;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');
  }

  /** Passe une pochette par le proxy/cache du serveur (évite les soucis CORS et accélère). */
  function getProxyCoverUrl(rawUrl) {
    if (!rawUrl || rawUrl === PLACEHOLDER) return PLACEHOLDER;
    if (rawUrl.startsWith('/api/cover')) return rawUrl;
    return `/api/cover?url=${encodeURIComponent(rawUrl)}`;
  }

  /** Durée en secondes (ou déjà « m:ss ») → « m:ss ». */
  function formatDuration(seconds) {
    if (!seconds) return '--:--';
    if (typeof seconds === 'string' && seconds.includes(':')) return seconds;

    const total = parseInt(seconds, 10);
    if (isNaN(total)) return '--:--';

    const secs = total % 60;
    return `${Math.floor(total / 60)}:${secs < 10 ? '0' : ''}${secs}`;
  }

  /** Si l'image ne charge pas, on affiche l'image par défaut (une seule fois). */
  function withCoverFallback(img) {
    img.onerror = function () {
      this.onerror = null;
      this.src = PLACEHOLDER;
    };
  }

  /** Attribut HTML équivalent, pour les images générées en texte. */
  const COVER_FALLBACK_ATTR = `onerror="this.onerror=null; this.src='${PLACEHOLDER}';"`;

  // ===========================================================================
  // BOUTONS DE TÉLÉCHARGEMENT
  // ===========================================================================

  const ICONS = { greater: 'fa-gem', exact: 'fa-download', lower: 'fa-bolt' };

  /** Attributs data-* d'un bouton de téléchargement. */
  function dataAttrs(mode, { query, type, meta, officialTracks }) {
    let attrs = `data-query="${escapeHtml(query)}" data-type="${type}" data-quality-mode="${mode}" data-meta="${escapeHtml(JSON.stringify(meta))}"`;
    if (officialTracks) attrs += ` data-official-tracks="${escapeHtml(JSON.stringify(officialTracks))}"`;
    return attrs;
  }

  /**
   * Présentation de chaque variante de boutons :
   *   stack  : 3 boutons pleine largeur empilés (carte en grille)
   *   inline : 3 petits boutons côte à côte, libellé masqué sur mobile (ligne en liste)
   *   row    : 3 boutons compacts d'une ligne de piste (album / artiste)
   */
  const VARIANTS = {
    stack: {
      order: ['greater', 'exact', 'lower'],
      base: 'btn-download w-full font-medium px-2 rounded-lg transition flex items-center justify-center gap-1.5',
      extra: { greater: 'py-1.5 text-xs shadow-lg active:scale-95', exact: 'py-1.5 text-xs shadow-lg active:scale-95', lower: 'py-1 text-[11px]' },
      colors: {
        greater: 'bg-indigo-600 hover:bg-indigo-500 text-onink',
        exact: 'bg-emerald-600 hover:bg-emerald-500 text-onacc',
        lower: 'bg-slate-800 hover:bg-slate-700 text-slate-300 border border-slate-700'
      },
      label: { greater: I18N.t('site.dl_lossless'), exact: I18N.t('site.dl_320kbps_2'), lower: 'DL &lt; 320kbps' }
    },
    inline: {
      order: ['greater', 'exact', 'lower'],
      base: 'btn-download font-medium py-1.5 px-2.5 rounded-lg text-xs transition flex items-center gap-1',
      extra: { greater: 'active:scale-95', exact: 'active:scale-95', lower: '' },
      colors: {
        greater: 'bg-indigo-600 hover:bg-indigo-500 text-onink',
        exact: 'bg-emerald-600 hover:bg-emerald-500 text-onacc',
        lower: 'bg-slate-800 hover:bg-slate-700 text-slate-300 border border-slate-700'
      },
      label: {
        greater: `<span class="hidden sm:inline">${I18N.t('common.lossless')}</span>`,
        exact: '<span class="hidden sm:inline">320k</span>',
        lower: '<span class="hidden sm:inline">&lt; 320k</span>'
      }
    },
    row: {
      order: ['lower', 'exact', 'greater'],
      base: 'btn-download px-2.5 py-1.5 rounded-lg text-xs transition inline-flex items-center gap-1 cursor-pointer',
      extra: { greater: 'shadow-sm', exact: 'shadow-sm', lower: '' },
      colors: {
        greater: 'bg-indigo-600 hover:bg-indigo-500 text-onink',
        exact: 'bg-emerald-600 hover:bg-emerald-500 text-onacc',
        lower: 'bg-slate-800 hover:bg-slate-700 text-slate-300 hover:text-white border border-slate-700/60'
      },
      label: { greater: `<span>${I18N.t('common.lossless')}</span>`, exact: '<span>320k</span>', lower: '<span>&lt;320k</span>' },
      title: { greater: I18N.t('common.lossless_2'), exact: I18N.t('site.mp3_320kbps'), lower: '&lt; 320kbps' }
    }
  };

  /** Boutons ajoutés par les plugins à un titre ou un album proposé (voir js/plugins.js) ; '' s'il n'y en a pas. */
  const PLUGIN_STYLES = { stack: 'stack', inline: 'inline', row: 'row' };
  const pluginActions = (data, style) => (window.MusicApp ? window.MusicApp.itemActionsHtml('result', data, style) : '');

  /** Les 3 boutons de téléchargement d'une variante (+ ceux des plugins). `data` = { query, type, meta }. */
  function downloadButtons(variant, data) {
    return downloadButtonsOnly(variant, data) + pluginActions(data, PLUGIN_STYLES[variant]);
  }

  function downloadButtonsOnly(variant, data) {
    const v = VARIANTS[variant];
    return v.order.map((mode) => {
      const classes = `${v.base} ${v.colors[mode]} ${v.extra[mode]}`.replace(/\s+/g, ' ').trim();
      const title = v.title ? ` title="${v.title[mode]}"` : '';
      return `
        <button type="button" class="${classes}" ${dataAttrs(mode, data)}${title}>
          <i class="fa-solid ${ICONS[mode]}${mode === 'lower' && variant === 'row' ? ' text-slate-400' : ''}"></i>
          ${v.label[mode]}
        </button>`;
    }).join('');
  }

  /** Entrées du menu de téléchargement mobile (partagées avec le lecteur). */
  const MENU_ITEMS = {
    greater: { icon: 'fa-gem text-indigo-400', label: I18N.t('common.lossless'), extra: '' },
    exact: { icon: 'fa-download text-emerald-400', label: I18N.t('site.mp3_320kbps'), extra: '' },
    lower: { icon: 'fa-bolt text-slate-400', label: '&lt; 320kbps', extra: ' border-t border-zinc-800' }
  };

  /** Un bouton du menu mobile. `attrs` = attributs supplémentaires (data-*, id…). */
  function menuItemHtml(mode, attrs) {
    const item = MENU_ITEMS[mode];
    return `
      <button type="button" class="btn-download !bg-transparent w-full text-left px-3 py-2 text-zinc-200 hover:bg-zinc-800 hover:text-white flex items-center gap-2 cursor-pointer${item.extra}" ${attrs}>
        <i class="fa-solid ${item.icon}"></i> ${item.label}
      </button>`;
  }

  /**
   * Les 3 boutons des pistes : visibles directement sur PC (≥ md), regroupés dans
   * un menu déroulant sur mobile. Le menu est géré par le gestionnaire de clic en bas de ce fichier.
   */
  function trackDownloadControls(data) {
    const menu = ['greater', 'exact', 'lower'].map((mode) => menuItemHtml(mode, dataAttrs(mode, data))).join('') + pluginActions(data, 'menu');
    return `
      <div class="hidden md:flex items-center gap-1.5">${downloadButtons('row', data)}</div>

      <div class="relative inline-block text-left track-dl-dropdown md:hidden">
        <button type="button" class="btn-track-dl-toggle bg-slate-800 hover:bg-slate-700 text-slate-300 hover:text-white p-2 rounded-lg text-xs transition border border-slate-700/60 inline-flex items-center justify-center cursor-pointer" title="${I18N.ta('site.download_options')}">
          <i class="fa-solid fa-download"></i>
        </button>
        <div class="track-dl-menu hidden absolute right-0 bottom-full mb-2 w-44 bg-zinc-900 border border-zinc-700 rounded-lg shadow-2xl py-1 z-50 text-xs">${menu}</div>
      </div>`;
  }

  // ===========================================================================
  // LIGNE DE PISTE (vues album et artiste)
  // ===========================================================================

  /**
   * @param {object} p
   * @param {number} p.index      position (à partir de 1)
   * @param {string} p.coverHtml  miniature (voir PreviewPlayer.renderTrackCoverHtml)
   * @param {string} p.title      titre affiché
   * @param {string} [p.subtitle] ligne grise sous le titre (ex. nom de l'album)
   * @param {*}      p.duration   durée (secondes ou « m:ss »)
   * @param {object} p.download   { query, type, meta } pour les boutons
   */
  function trackRowHtml({ index, coverHtml, title, subtitle, featuring, duration, download }) {
    return `
      <div class="flex items-center justify-between bg-slate-800/60 p-2.5 sm:p-3 rounded-xl hover:bg-slate-800 transition gap-2 sm:gap-4 border border-slate-700/30">
        <div class="flex items-center gap-2 sm:gap-3 min-w-0 flex-1">
          <span class="text-slate-500 font-bold font-mono w-4 sm:w-5 text-right flex-shrink-0 text-xs sm:text-sm">${index}</span>

          <div class="w-9 h-9 sm:w-12 sm:h-12 relative rounded-lg overflow-hidden bg-slate-700 flex-shrink-0">${coverHtml}</div>

          <div class="min-w-0 flex-1">
            <p class="font-semibold text-white text-xs sm:text-sm truncate" translate="no" title="${escapeHtml(featuring ? `${title} ${featuring}` : title)}">${escapeHtml(title)}${featuring ? ` <span class="text-slate-400 font-normal text-[11px] sm:text-xs" translate="no">${escapeHtml(featuring)}</span>` : ''}</p>
            ${subtitle ? `<p class="text-[11px] sm:text-xs text-slate-400 truncate" translate="no">${escapeHtml(subtitle)}</p>` : ''}
          </div>
        </div>

        <div class="flex items-center gap-2 sm:gap-3 flex-shrink-0">
          <span class="text-[11px] sm:text-xs text-slate-400 font-mono flex-shrink-0">${formatDuration(duration)}</span>
          ${trackDownloadControls(download)}
        </div>
      </div>`;
  }

  // ===========================================================================
  // MENUS DÉROULANTS (un seul gestionnaire pour toute l'application)
  // ===========================================================================

  document.addEventListener('click', (e) => {
    const toggle = e.target.closest('.btn-track-dl-toggle');
    const menu = toggle ? toggle.closest('.track-dl-dropdown')?.querySelector('.track-dl-menu') : null;

    // On ferme tous les autres menus, sauf si le clic est dans le menu ouvert (hors bouton de téléchargement)
    const clickedInsideMenu = e.target.closest('.track-dl-menu') && !e.target.closest('.btn-download');
    document.querySelectorAll('.track-dl-menu').forEach((m) => {
      if (m !== menu && !(clickedInsideMenu && m.contains(e.target))) m.classList.add('hidden');
    });

    if (menu) menu.classList.toggle('hidden');
  });

  window.MusicUI = {
    PLACEHOLDER,
    COVER_FALLBACK_ATTR,
    escapeHtml,
    getProxyCoverUrl,
    formatDuration,
    withCoverFallback,
    dataAttrs,
    downloadButtons,
    menuItemHtml,
    trackRowHtml,
    pluginActions
  };
})();

// MusicAmp sans serveur multimédia (Plex, Jellyfin, Navidrome) : la recherche et les téléchargements fonctionnent ;
// les liens vers le lecteur restent visibles mais grisés, avec la raison (le lecteur l'explique aussi en détail).
// Redemandé à chaque ouverture du site : brancher un serveur dans les Réglages suffit.
(() => {
  fetch('/api/library-status', { cache: 'no-store', headers: { Accept: 'application/json' } })
    .then((r) => (r.ok ? r.json() : null))
    .then((st) => {
      if (!st) return;
      document.documentElement.dataset.library = st.hasServer ? 'ready' : 'none';
      if (st.hasServer) return;
      const why = window.I18N ? window.I18N.t('common.player_needs_media_server') : '';
      document.querySelectorAll('a[href="/player"]').forEach((a) => { a.classList.add('needs-library'); a.title = why; });
    })
    .catch(() => { /* hors connexion : rien à changer */ });
})();
