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
  '/settings': '/views/settings.html'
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

/** Page ajoutée par un plugin (voir js/plugins.js) : il la dessine lui-même dans <main>. */
function showPluginPage(page, { path, search, url, push, navigationId }) {
  if (navigationId !== navigationCounter) return;
  if (push) window.history.pushState({}, '', url);
  const appContent = document.getElementById('app-content');
  appContent.innerHTML = '';
  if (window.scrollY) window.scrollTo(0, 0);
  try {
    page.render(appContent, { path, search: search ? `?${search}` : '' });
  } catch (err) {
    console.error(`[Plugin ${page.plugin}] page ${path} :`, err);
    appContent.textContent = `Le plugin « ${page.plugin} » n'a pas pu afficher cette page (détails dans la console du navigateur).`;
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
    if (!res.ok) throw new Error(`Impossible de charger la vue : ${viewPath}`);
    const html = await res.text();
    // Une navigation plus récente a été demandée pendant le chargement : cette réponse tardive est ignorée
    if (navigationId !== navigationCounter) return;

    // L'URL est mise à jour AVANT l'injection : les scripts des vues lisent location.search
    if (push) window.history.pushState({}, '', url);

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
  navigateTo(window.location.pathname + window.location.search, false);
});
