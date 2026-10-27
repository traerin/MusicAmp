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
 * Affiche la vue correspondant à `url`.
 * @param {string} url  chemin + paramètres (ex. « /album?id=12 »)
 * @param {boolean} push false quand on revient en arrière (l'historique est déjà à jour)
 */
let navigationCounter = 0; // numéro de la dernière navigation demandée

async function navigateTo(url, push = true) {
  const [path, search] = url.split('?');
  const viewPath = routes[path] || routes['/'];
  const navigationId = ++navigationCounter;

  try {
    const res = await fetch(viewPath);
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
