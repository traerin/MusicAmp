/**
 * Routeur de l'application mono-page.
 *
 * Chaque URL correspond à un fichier « vue » (HTML) qui est chargé puis injecté
 * dans <main id="app-content"> de index.html.
 */
const routes = {
  '/': '/views/home.html',
  '/download': '/views/downloads.html',
  '/import': '/views/batch.html',
  '/artist': '/views/artist.html',
  '/album': '/views/album.html',
  '/log': '/views/log.html',
  '/settings': '/views/settings.html',
  '/tools': '/views/tools.html' // Outils : gestion de la bibliothèque (les Logs en sont l'autre partie)
};
window.MusicAppCoreRoutes = Object.keys(routes); // les plugins ne peuvent pas prendre ces adresses (voir js/plugins.js)

/**
 * Les <script> insérés via innerHTML ne s'exécutent pas : on les recrée pour
 * qu'ils soient exécutés à chaque affichage de la vue.
 */
function runViewScripts(container) {
  container.querySelectorAll('script').forEach((oldScript) => {
    const newScript = document.createElement('script');
    Array.from(oldScript.attributes).forEach((attr) => newScript.setAttribute(attr.name, attr.value));

    if (!oldScript.src) {
      // Script inline : exécuté via un Blob pour éviter les problèmes de séquences d'échappement
      const blob = new Blob([oldScript.textContent], { type: 'text/javascript' });
      const blobUrl = URL.createObjectURL(blob);
      newScript.src = blobUrl;
      // L'adresse temporaire n'est plus utile une fois le script exécuté (sinon elle reste en mémoire à chaque visite)
      const release = () => URL.revokeObjectURL(blobUrl);
      newScript.addEventListener('load', release);
      newScript.addEventListener('error', release);
    }
    oldScript.replaceWith(newScript);
  });
}

/**
 * Historique de navigation dans l'application : chaque page ajoutée à l'historique reçoit un numéro (history.state.idx),
 * et son adresse est notée (sessionStorage) pour que le bouton « Retour » d'une page sache où il ramène.
 */
const NAV_KEY = 'app-nav-urls';
const navStack = () => { try { return JSON.parse(sessionStorage.getItem(NAV_KEY)) || {}; } catch (e) { return {}; } };
const saveNavStack = (s) => { try { sessionStorage.setItem(NAV_KEY, JSON.stringify(s)); } catch (e) { /* stockage indisponible */ } };
const navIdx = () => (Number.isInteger(window.history.state?.idx) ? window.history.state.idx : 0);
function pushNav(url) {
  const idx = navIdx() + 1;
  const stack = navStack();
  Object.keys(stack).forEach((k) => { if (Number(k) >= idx) delete stack[k]; }); // la suite « Suivant » est abandonnée
  stack[idx] = url;
  saveNavStack(stack);
  window.history.pushState({ idx }, '', url);
}
/** Page précédente dans l'application ({ url, path }), ou null si on est arrivé directement sur cette page. */
window.MusicAppPreviousPage = () => {
  const idx = navIdx();
  const url = idx > 0 ? navStack()[idx - 1] : null;
  return url ? { url, path: url.split('?')[0] } : null;
};
/**
 * Bouton « Retour » d'une page (album, artiste) : ramène à la page d'avant (discographie, autre album…) par l'historique,
 * avec un libellé qui la nomme ; « Retour à la recherche » quand on est arrivé directement.
 */
window.MusicAppBackButton = (link) => {
  const prev = window.MusicAppPreviousPage();
  if (!link || !prev) return;
  const label = { '/': I18N.t('common.back_to_the_search'), '/artist': I18N.t('site.back_to_the_artist'), '/album': I18N.t('site.back_to_the_album'), '/download': I18N.t('site.back_to_the_downloads'), '/import': I18N.t('site.back_to_the_import'), '/tools': I18N.t('site.back_to_the_tools') }[prev.path] || I18N.t('site.back');
  const span = link.querySelector('span');
  if (span) span.textContent = label;
  link.removeAttribute('data-link');
  link.setAttribute('href', prev.url);
  link.addEventListener('click', (e) => { e.preventDefault(); window.history.back(); });
};

/** Page ajoutée par un plugin (voir js/plugins.js) : il la dessine lui-même dans <main>. */
function showPluginPage(page, { path, search, url, push, navigationId }) {
  if (navigationId !== navigationCounter) return;
  if (push) pushNav(url);
  const appContent = document.getElementById('app-content');
  appContent.innerHTML = '';
  if (window.scrollY) window.scrollTo(0, 0);
  try {
    page.render(appContent, { path, search: search ? `?${search}` : '' });
  } catch (err) {
    console.error(`[Plugin ${page.plugin}] page ${path} :`, err);
    appContent.textContent = `${I18N.t('site.the_plugin_x_couldn_t_display', page.plugin)}`;
  }
  window.dispatchEvent(new CustomEvent('page-loaded', { detail: { path, search: search ? `?${search}` : '', url } }));
}

/**
 * Affiche la vue correspondant à `url`.
 * @param {string} url  chemin + paramètres (ex. « /album?id=12 »)
 * @param {boolean} push false quand on revient en arrière (l'historique est déjà à jour)
 */
let navigationCounter = 0; // numéro de la dernière navigation demandée

async function navigateTo(url, push = true) {
  const [path, search] = url.split('?');
  const navigationId = ++navigationCounter;

  try {
    // Les plugins doivent être chargés avant d'afficher la page : leurs pages, emplacements et boutons en font partie.
    // Le chargement de la vue part en même temps (pas d'attente en plus, sauf pour une page de plugin).
    const viewPath = routes[path] || routes['/'];
    const viewRequest = routes[path] || !window.MusicApp ? fetch(viewPath) : null;
    if (window.MusicApp) await window.MusicApp.ready;
    const pluginPage = !routes[path] && window.MusicApp ? window.MusicApp.pageFor(path) : null;
    if (pluginPage) return showPluginPage(pluginPage, { path, search, url, push, navigationId });

    const res = await (viewRequest || fetch(viewPath));
    if (!res.ok) throw new Error(`${I18N.t('site.can_t_load_the_view_x', viewPath)}`);
    const html = await res.text();
    // Une navigation plus récente a été demandée pendant le chargement : cette réponse tardive est ignorée
    if (navigationId !== navigationCounter) return;

    // L'URL est mise à jour AVANT l'injection : les scripts des vues lisent location.search
    if (push) pushNav(url);

    const appContent = document.getElementById('app-content');
    appContent.innerHTML = html;
    if (window.scrollY) window.scrollTo(0, 0); // téléphone : c'est la page qui défile, la nouvelle vue commence en haut
    runViewScripts(appContent);

    // Les vues (et les composants globaux) écoutent cet événement
    window.dispatchEvent(new CustomEvent('page-loaded', {
      detail: { path, search: search ? `?${search}` : '', url }
    }));
  } catch (err) {
    console.error('Erreur navigation :', err);
  }
}

// Les liens marqués data-link naviguent sans recharger la page
document.addEventListener('click', (e) => {
  const link = e.target.closest('[data-link]');
  if (!link) return;

  const href = link.getAttribute('href');
  if (href && !href.startsWith('http') && !href.startsWith('#')) {
    e.preventDefault();
    navigateTo(href);
  }
});

// Boutons Précédent / Suivant du navigateur
window.addEventListener('popstate', () => {
  navigateTo(window.location.pathname + window.location.search, false);
});

// Chargement initial
document.addEventListener('DOMContentLoaded', () => {
  // Menus de l'en-tête : après un choix, le menu se ferme (et se rouvrira au prochain survol)
  document.addEventListener('click', (e) => {
    const item = e.target.closest('.nav-dd-menu a');
    if (!item) return;
    const dd = item.closest('.nav-dd');
    dd.classList.add('nav-dd-closed'); item.blur();
    dd.addEventListener('mouseleave', () => dd.classList.remove('nav-dd-closed'), { once: true });
  });
  // Nouvel onglet (ou adresse tapée) : l'historique de l'application repart de cette page
  if (!Number.isInteger(window.history.state?.idx)) {
    window.history.replaceState({ ...(window.history.state || {}), idx: 0 }, '', window.location.href);
    saveNavStack({ 0: window.location.pathname + window.location.search });
  }
  navigateTo(window.location.pathname + window.location.search, false);
});
