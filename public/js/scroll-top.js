/**
 * Bouton « Remonter en haut » : en bas à droite, sur ordinateur seulement (voir css/scroll-top.css), visible dès que la page
 * a défilé de plus de 600 px. Un clic remonte en douceur (sans animation si le système le demande). Vaut pour toutes les
 * pages. Ce qui défile, c'est la zone de contenu (#app-content, sous l'en-tête) et non la fenêtre : on suit les deux.
 */
(function () {
  var THRESHOLD = 600; // px défilés avant d'afficher le bouton (environ une hauteur d'écran d'ordinateur portable)

  function start() {
    if (document.getElementById('scroll-top-btn')) return;
    var btn = document.createElement('button');
    btn.type = 'button';
    btn.id = 'scroll-top-btn';
    btn.title = I18N.t('site.back_to_the_top_of_the');
    btn.setAttribute('aria-label', I18N.t('site.back_to_the_top_of_the'));
    btn.innerHTML = '<i class="fa-solid fa-arrow-up" aria-hidden="true"></i>';
    var content = function () { return document.getElementById('app-content'); };
    var position = function () {
      var c = content();
      return Math.max(window.scrollY || document.documentElement.scrollTop || 0, c ? c.scrollTop : 0);
    };
    btn.addEventListener('click', function () {
      var reduce = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
      var behavior = reduce ? 'auto' : 'smooth';
      var c = content();
      if (c && c.scrollTop > 0) c.scrollTo({ top: 0, behavior: behavior });
      if ((window.scrollY || 0) > 0) window.scrollTo({ top: 0, behavior: behavior });
      btn.blur();
    });
    document.body.appendChild(btn);

    var pending = false;
    function update() {
      pending = false;
      var visible = position() > THRESHOLD;
      btn.classList.toggle('is-visible', visible);
      btn.tabIndex = visible ? 0 : -1; // invisible : pas atteignable au clavier
    }
    // « capture » : reçoit aussi le défilement de la zone de contenu (un défilement ne remonte pas jusqu'au document)
    document.addEventListener('scroll', function () {
      if (pending) return;
      pending = true;
      requestAnimationFrame(update);
    }, { passive: true, capture: true });
    // Changement de page (le routeur remplace le contenu, souvent remis en haut) : on revérifie
    window.addEventListener('popstate', function () { setTimeout(update, 50); });
    document.addEventListener('click', function () { setTimeout(update, 300); });
    window.addEventListener('resize', update);
    update();
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start); else start();
})();
