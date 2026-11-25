/**
 * Plugins, côté navigateur : charge le CSS et le JavaScript des plugins activés, et leur donne window.MusicApp.
 *
 * Un plugin s'enregistre ainsi (tout est décrit dans docs/PLUGINS.md) :
 *   MusicApp.register('mon-plugin', (app) => {
 *     app.addPage('/p/mon-plugin', { render(root) { … } });             // une page à lui
 *     app.addMenuLink({ href: '/p/mon-plugin', label: 'Mon plugin' });  // et son lien dans le menu
 *     app.addToSlot('album.below-header', (el, { album }) => { … });    // du contenu à un emplacement prévu
 *     app.addItemAction({ label: 'Discogs', where: ['result'], onClick(item) { … } }); // un bouton sur chaque titre / album
 *     app.on('download:completed', (item) => { … });                    // un événement en direct
 *     app.download({ artist, title });  app.search('texte');            // des actions
 *   });
 *
 * Seul ce qui est décrit ici fait partie du contrat (API_VERSION) : le HTML des pages peut changer d'une version à l'autre.
 * Une erreur dans un plugin est affichée dans la console et n'empêche ni les autres plugins ni le site de fonctionner.
 */
(function () {
  'use strict';

  const API_VERSION = 1;
  /** Emplacements prévus dans les pages (data-plugin-slot) ; « page.top » existe sur toutes les pages. */
  const SLOTS = ['page.top', 'home.below-search', 'album.below-header', 'artist.below-header'];
  /** Endroits où un plugin peut ajouter un bouton : titres et albums proposés, téléchargements en cours, historique. */
  const ACTION_PLACES = ['result', 'download', 'history'];
  /** Événements reçus en direct (envoyés par le serveur, sauf search:results et downloads:progress, produits ici). */
  const EVENTS = ['request:created', 'download:started', 'download:completed', 'download:failed', 'set:analyzed',
    'library:deleted', 'library:moved', 'downloads:progress', 'search:results'];

  const pages = new Map();       // chemin -> { render, plugin }
  const pageHooks = [];          // { path, fn, plugin }
  const slotRenderers = [];      // { slot, fn, plugin, path }
  const itemActions = [];        // { id, plugin, label, icon, where, kinds, onClick, isVisible }
  const listeners = new Map();   // événement -> [{ fn, plugin }]
  let lastPage = null;           // dernière page affichée : { path, search, url }

  const report = (plugin, what, err) => console.error(`[Plugin ${plugin}] ${what} :`, err);
  const escapeHtml = (value) => String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const iconClass = (icon) => String(icon || 'fa-solid fa-puzzle-piece').replace(/[^\w -]/g, '');
  const copy = (data) => { try { return JSON.parse(JSON.stringify(data)); } catch (e) { return {}; } };

  // ===========================================================================
  // PAGES ET EMPLACEMENTS
  // ===========================================================================

  function runHook(hook, detail) {
    if (hook.path !== '*' && hook.path !== detail.path) return;
    try { hook.fn({ ...detail, root: document.getElementById('app-content') }); } catch (err) { report(hook.plugin, `onPage(${hook.path})`, err); }
  }

  /**
   * Remplit un emplacement : chaque plugin reçoit son propre bloc (data-plugin=…) à l'intérieur.
   * Appelé par les pages quand leurs données sont prêtes (ex. l'album est chargé), avec ces données.
   */
  function fillSlot(slot, data = {}, root = document.getElementById('app-content')) {
    const host = root && root.querySelector(`[data-plugin-slot="${slot}"]`);
    if (!host) return;
    host.textContent = '';
    for (const r of slotRenderers) {
      if (r.slot !== slot || (r.path && lastPage && r.path !== lastPage.path)) continue;
      const box = document.createElement('div');
      box.dataset.plugin = r.plugin;
      host.appendChild(box);
      try { r.fn(box, copy(data)); } catch (err) { report(r.plugin, `addToSlot(${slot})`, err); }
      if (!box.childNodes.length) box.remove();
    }
  }

  window.addEventListener('page-loaded', (event) => {
    lastPage = event.detail;
    // Emplacement « page.top » : en tête de chaque page
    const root = document.getElementById('app-content');
    if (root && slotRenderers.some((r) => r.slot === 'page.top')) {
      const host = document.createElement('div');
      host.dataset.pluginSlot = 'page.top';
      root.prepend(host);
      fillSlot('page.top', { path: event.detail.path, search: event.detail.search });
    }
    pageHooks.forEach((hook) => runHook(hook, event.detail));
  });

  /** Lien de menu : sur ordinateur dans la barre (avant la plume « Version légère »), sur mobile dans le menu (avant « Réglages »). */
  function addMenuLink(plugin, { href, label, icon }) {
    if (!href || !label) throw new Error('addMenuLink : href et label sont obligatoires.');
    const desktop = document.createElement('a');
    desktop.href = href; desktop.title = label; desktop.setAttribute('aria-label', label); desktop.dataset.link = ''; desktop.dataset.plugin = plugin;
    desktop.className = 'px-3 py-2 rounded-lg text-sm font-medium text-zinc-300 hover:text-white hover:bg-zinc-800/60 transition-all flex items-center gap-2';
    desktop.innerHTML = `<i class="${iconClass(icon)} text-sm sm:text-xs text-emerald-400"></i><span class="hidden sm:inline"></span>`;
    desktop.querySelector('span').textContent = label;
    const nav = document.querySelector('nav.nav-desktop');
    if (nav) nav.insertBefore(desktop, nav.querySelector('[data-lite-link]') || nav.querySelector('#settings-link'));

    const mobile = document.createElement('a');
    mobile.href = href; mobile.setAttribute('role', 'menuitem'); mobile.dataset.link = ''; mobile.dataset.plugin = plugin;
    mobile.innerHTML = `<i class="${iconClass(icon)}"></i>`;
    mobile.append(label);
    const menu = document.getElementById('mnav-menu');
    if (menu) menu.insertBefore(mobile, menu.querySelector('a[href="/settings"]'));
  }

  // ===========================================================================
  // BOUTONS SUR LES ÉLÉMENTS (titres, albums, téléchargements, historique)
  // ===========================================================================

  /** Élément « proposé au téléchargement » tel que le reçoit un plugin, à partir des données d'un bouton Télécharger. */
  function resultItem({ query, type, meta } = {}) {
    const m = meta || {};
    return {
      kind: type === 'album' ? 'album' : 'track', query: query || '',
      artist: m.artist || '', title: m.title || '', album: m.album || '', year: m.year || null, cover: m.cover || '', id: m.id || null
    };
  }

  /**
   * HTML des boutons des plugins pour un élément, dans le style de l'endroit :
   *   stack (carte de résultat) · inline (ligne de résultat) · row (ligne de piste) · square (téléchargement, historique) · menu (menu mobile)
   * Appelé par les gabarits de l'application (common.js, pages) ; '' quand aucun plugin n'a de bouton ici.
   */
  function itemActionsHtml(place, item, style = 'inline') {
    if (!itemActions.length) return '';
    const data = place === 'result' && item && item.meta !== undefined ? resultItem(item) : item;
    const kind = data && data.kind;
    const html = [];
    for (const action of itemActions) {
      if (!action.where.includes(place) || (action.kinds && kind && !action.kinds.includes(kind))) continue;
      try { if (action.isVisible && !action.isVisible(copy(data))) continue; } catch (err) { report(action.plugin, 'isVisible', err); continue; }
      const attrs = `data-plugin-action="${action.id}" data-plugin-item="${escapeHtml(JSON.stringify(data))}" title="${escapeHtml(action.label)}" aria-label="${escapeHtml(action.label)}"`;
      const icon = `<i class="${iconClass(action.icon)}"></i>`;
      if (style === 'stack') html.push(`<button type="button" class="plugin-action plugin-action-stack" ${attrs}>${icon}<span>${escapeHtml(action.label)}</span></button>`);
      else if (style === 'menu') html.push(`<button type="button" class="plugin-action plugin-action-menu" ${attrs}>${icon} ${escapeHtml(action.label)}</button>`);
      else html.push(`<button type="button" class="plugin-action plugin-action-${style === 'square' ? 'square' : 'small'}${style === 'inline' ? ' plugin-action-inline' : ''}" ${attrs}>${icon}</button>`);
    }
    return html.join('');
  }

  // Clic sur un bouton de plugin (phase de capture : passe avant les gestionnaires des pages, qui ouvriraient la ligne)
  document.addEventListener('click', (event) => {
    const button = event.target.closest('[data-plugin-action]');
    if (!button) return;
    event.preventDefault();
    event.stopPropagation();
    const action = itemActions.find((a) => a.id === button.dataset.pluginAction);
    if (!action) return;
    let item = {};
    try { item = JSON.parse(button.dataset.pluginItem || '{}'); } catch (e) { /* données illisibles : objet vide */ }
    button.closest('.track-dl-menu')?.classList.add('hidden');
    Promise.resolve().then(() => action.onClick(item, { button })).catch((err) => report(action.plugin, `bouton « ${action.label} »`, err));
  }, true);

  // ===========================================================================
  // ÉVÉNEMENTS EN DIRECT
  // ===========================================================================

  function dispatch(event, data) {
    for (const { fn, plugin } of listeners.get(event) || []) {
      try { fn(copy(data)); } catch (err) { report(plugin, `on(${event})`, err); }
    }
  }

  /** Téléchargements en cours, tels que les reçoit un plugin (downloads:progress). */
  const simplifyDownloads = (list) => (Array.isArray(list) ? list : []).map((g) => ({
    id: g.id, kind: g.mode === 'album' ? 'album' : 'track', title: g.metaTitle || g.title || '', artist: g.artist || '',
    status: g.status, progress: g.progress || 0, speed: g.speed || 0, queued: Boolean(g.queued)
  }));

  function connectSocket() {
    const socket = window.socket;
    if (!socket || connectSocket.done) return;
    connectSocket.done = true;
    socket.on('plugin_event', ({ event, data } = {}) => dispatch(event, data));
    const progress = (list) => { if (listeners.has('downloads:progress')) dispatch('downloads:progress', simplifyDownloads(list)); };
    socket.on('download_progress', progress);
    socket.on('downloads_state', progress);
  }
  // Résultats de recherche affichés sur l'Accueil (événement envoyé par home.html)
  window.addEventListener('music-search-results', (event) => dispatch('search:results', event.detail));

  // ===========================================================================
  // OUTILS REMIS À UN PLUGIN
  // ===========================================================================

  function toolsFor(plugin) {
    let actionCount = 0;
    return Object.freeze({
      id: plugin,
      apiVersion: API_VERSION,

      onPage(path, fn) {
        if (typeof fn !== 'function') throw new Error('onPage(chemin, fonction) : la fonction manque.');
        const hook = { path: path || '*', fn, plugin };
        pageHooks.push(hook);
        if (lastPage) runHook(hook, lastPage); // plugin chargé après l'affichage de la première page
      },

      addPage(path, { render } = {}) {
        if (!/^\/[\w\-/]*$/.test(path || '') || window.MusicAppCoreRoutes?.includes(path)) throw new Error(`addPage : chemin « ${path} » invalide ou déjà pris par l'application.`);
        if (typeof render !== 'function') throw new Error('addPage : render(root) manque.');
        pages.set(path, { render, plugin }); // lien direct vers cette page : le routeur attend MusicApp.ready avant d'afficher
      },

      addMenuLink: (options) => addMenuLink(plugin, options || {}),

      /** Du contenu à un emplacement prévu (SLOTS). `path` : seulement sur cette page (utile pour « page.top »). */
      addToSlot(slot, fn, { path } = {}) {
        if (!SLOTS.includes(slot)) throw new Error(`addToSlot : emplacement « ${slot} » inconnu (connus : ${SLOTS.join(', ')}).`);
        if (typeof fn !== 'function') throw new Error('addToSlot(emplacement, fonction) : la fonction manque.');
        slotRenderers.push({ slot, fn, plugin, path: path || null });
      },

      /** Un bouton sur chaque élément d'un endroit (ACTION_PLACES). */
      addItemAction({ label, icon, where = ['result'], kinds, onClick, isVisible } = {}) {
        const places = (Array.isArray(where) ? where : [where]).filter((w) => ACTION_PLACES.includes(w));
        if (!label || typeof onClick !== 'function' || !places.length) throw new Error(`addItemAction : label, onClick et where (${ACTION_PLACES.join(', ')}) sont obligatoires.`);
        itemActions.push({ id: `${plugin}:${actionCount++}`, plugin, label: String(label), icon, where: places, kinds: Array.isArray(kinds) ? kinds : null, onClick, isVisible: typeof isVisible === 'function' ? isVisible : null });
      },

      /** Réagir à un événement en direct (EVENTS). */
      on(event, fn) {
        if (!EVENTS.includes(event)) throw new Error(`on : événement « ${event} » inconnu (connus : ${EVENTS.join(', ')}).`);
        if (typeof fn !== 'function') throw new Error('on(événement, fonction) : la fonction manque.');
        if (!listeners.has(event)) listeners.set(event, []);
        listeners.get(event).push({ fn, plugin });
        connectSocket();
      },

      /** Lance un téléchargement, comme les boutons du site (avec la même notification en bas de l'écran). */
      download({ artist = '', title = '', album = '', kind = 'track', quality = 'greater', query = '', cover = '', id = null } = {}) {
        const type = kind === 'album' ? 'album' : 'track';
        const text = query || [artist, type === 'album' ? (album || title) : title].filter(Boolean).join(' ');
        if (!text) throw new Error('download : il faut au moins query, ou artist et title.');
        const button = document.createElement('button');
        button.dataset.query = text;
        button.dataset.type = type;
        button.dataset.qualityMode = ['greater', 'exact', 'lower'].includes(quality) ? quality : 'greater';
        button.dataset.meta = JSON.stringify({ id, artist, title: type === 'album' ? (album || title) : title, album, cover, ...(type === 'album' && !id ? { rawAlbum: true } : {}) });
        return window.downloadItem(button);
      },

      /** Ouvre l'Accueil et lance cette recherche (texte ou lien). */
      search(text) { window.navigateTo(`/?q=${encodeURIComponent(String(text || ''))}`); },
      /** Ouvre une page du site (sans recharger). */
      navigate(url) { window.navigateTo(String(url || '/')); },
      /** Lit un extrait dans le lecteur du bas : { url, title, artist, cover }. */
      playPreview(track) { if (track && track.url) window.PreviewPlayer?.playTrack(track); },

      /** Options du plugin (Réglages › Plugins), sans les mots de passe. */
      async settings() {
        const res = await fetch(`/api/plugins/${plugin}/settings`);
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || `Erreur ${res.status}`);
        return data.values || {};
      },

      /** Appel à la partie serveur du plugin : api('/stats') -> GET /api/plugin/<id>/stats ; api('/x', { method: 'POST', body: {…} }). */
      async api(path, { method = 'GET', body } = {}) {
        const res = await fetch(`/api/plugin/${plugin}${path.startsWith('/') ? path : `/${path}`}`, {
          method,
          headers: body !== undefined ? { 'Content-Type': 'application/json' } : {},
          body: body !== undefined ? JSON.stringify(body) : undefined
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || `Erreur ${res.status}`);
        return data;
      },

      /** Petit message en bas de l'écran (comme ceux de l'application). */
      notify(message, type = 'info') { if (window.showToast) window.showToast(String(message), type); else console.log(`[Plugin ${plugin}] ${message}`); }
    });
  }

  let resolveReady;
  const ready = new Promise((resolve) => { resolveReady = resolve; });

  window.MusicApp = Object.freeze({
    apiVersion: API_VERSION,
    /** Le plugin s'enregistre : setup(app) reçoit les outils ci-dessus. */
    register(plugin, setup) {
      try {
        const result = setup(toolsFor(String(plugin)));
        if (result && typeof result.catch === 'function') result.catch((err) => report(plugin, 'register', err)); // setup async
      } catch (err) { report(plugin, 'register', err); }
    },
    // Utilisés par l'application elle-même (routeur, gabarits, pages) :
    pageFor: (path) => pages.get(path),
    fillSlot,
    itemActionsHtml,
    /** Résolue quand les scripts des plugins sont chargés (ou en échec) : le routeur l'attend avant d'afficher une page. */
    ready
  });
  window.MusicAmp = window.MusicApp; // même interface sous le nouveau nom (2.0) ; « MusicApp » reste valable pour les plugins existants

  // Chargement des fichiers des plugins activés (la liste vient du serveur : Réglages > Plugins)
  fetch('/api/plugins/browser', { credentials: 'same-origin' })
    .then((res) => (res.ok ? res.json() : { plugins: [] }))
    .then(({ plugins = [] }) => {
      const scripts = [];
      for (const plugin of plugins) {
        for (const href of plugin.css || []) {
          const link = document.createElement('link');
          link.rel = 'stylesheet'; link.href = href; link.dataset.plugin = plugin.id;
          document.head.appendChild(link); // en dernier : passe devant le CSS de l'application et des thèmes
        }
        for (const src of plugin.js || []) {
          scripts.push(new Promise((resolve) => {
            const script = document.createElement('script');
            script.src = src; script.async = false; script.dataset.plugin = plugin.id; // async = false : dans l'ordre
            script.onload = resolve;
            script.onerror = () => { console.error(`[Plugin ${plugin.id}] impossible de charger ${src}`); resolve(); };
            document.body.appendChild(script);
          }));
        }
      }
      return Promise.all(scripts);
    })
    .catch((err) => console.error('Plugins : liste indisponible', err))
    .finally(() => resolveReady());
})();
