/**
 * Bouton « clair / sombre » de l'en-tête.
 * Le thème initial est posé par le script en tête de index.html ; ici on ne gère que le clic.
 * Le choix est mémorisé (localStorage) et prime ensuite sur le réglage de l'appareil.
 */
(function () {
  document.getElementById('theme-toggle')?.addEventListener('click', () => {
    const next = document.documentElement.getAttribute('data-theme') === 'light' ? 'dark' : 'light';
    document.documentElement.setAttribute('data-theme', next);
    try { localStorage.setItem('theme', next); } catch (e) { /* stockage indisponible : valable pour cette visite */ }
  });
})();
