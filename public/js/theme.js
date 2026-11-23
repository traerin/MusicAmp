/**
 * Bouton « clair / sombre » de l'en-tête.
 * Le thème initial est posé par js/theme-mode.js en tête de index.html ; ici on ne gère que le clic.
 * Le choix est mémorisé (localStorage) et coupe le passage automatique selon l'heure (Réglages › Apparence).
 */
(function () {
  document.getElementById('theme-toggle')?.addEventListener('click', () => {
    const next = document.documentElement.getAttribute('data-theme') === 'light' ? 'dark' : 'light';
    if (window.ThemeMode) ThemeMode.set(next);
    else {
      document.documentElement.setAttribute('data-theme', next);
      try { localStorage.setItem('theme', next); } catch (e) { /* stockage indisponible : valable pour cette visite */ }
    }
  });
})();
