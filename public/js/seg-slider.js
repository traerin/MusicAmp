/**
 * Onglets « qui glissent » : quand on change d'onglet, le repère de l'onglet actif glisse jusqu'au nouveau au lieu de sauter.
 *   - Réglages (sections), Import par lot (Liste / Envoyer des fichiers) : conteneurs [role="tablist"].seg
 *   - Téléchargements (Téléchargements / Échecs) : .dl-tabs
 *   - Accueil, choix Grille / Liste : .view-seg (repère de la couleur d'accentuation, même forme que les boutons)
 * (Le choix Texte / URL de l'accueil a son propre curseur, #toggle-slider, géré par home.html.)
 *
 * Un repère (.seg-thumb) est ajouté au conteneur puis placé sous l'onglet actif (classe .seg-on ou aria-selected="true") ;
 * sa forme vient de css/apple.css : pastille en style Apple, trait souligné en style Classique.
 * Rien à faire dans les pages : les changements d'onglet sont repérés automatiquement (MutationObserver).
 */
(function () {
  var SELECTOR = '[role="tablist"].seg, .dl-tabs, .view-seg';

  function activeTab(container) {
    for (var i = 0; i < container.children.length; i++) {
      var el = container.children[i];
      if (el.classList.contains('seg-thumb')) continue;
      if (el.classList.contains('seg-on') || el.getAttribute('aria-selected') === 'true') return el;
    }
    return null;
  }

  function place(container, animate) {
    var tab = activeTab(container);
    var thumb = null;
    for (var i = 0; i < container.children.length; i++) {
      if (container.children[i].classList.contains('seg-thumb')) { thumb = container.children[i]; break; }
    }
    // Conteneur masqué (ex. onglets des Réglages sur téléphone, remplacés par une liste) : rien à placer
    if (!tab || !container.offsetParent || !tab.offsetWidth) { if (thumb) thumb.style.opacity = '0'; return; }
    if (!thumb) {
      thumb = document.createElement('span');
      thumb.className = 'seg-thumb';
      thumb.setAttribute('aria-hidden', 'true');
      container.insertBefore(thumb, container.firstChild);
      animate = false; // première pose : pas d'animation depuis le bord
    }
    if (getComputedStyle(container).position === 'static') container.style.position = 'relative';
    if (!container.classList.contains('seg-animated')) container.classList.add('seg-animated');
    // Position par « transform » (et non « left ») : le navigateur anime le repère à part, sans attendre la page.
    // Le glissement reste fluide même si la page est occupée au même moment (ex. afficher des centaines d'échecs).
    var move = 'translateX(' + tab.offsetLeft + 'px)';
    var width = tab.offsetWidth + 'px';
    if (thumb.style.transform === move && thumb.style.width === width && thumb.style.opacity === '1') return;
    if (container.classList.contains('view-seg')) {
      // Grille / Liste : le repère prend exactement la place du bouton ; ses bouts suivent l'arrondi du cadre (même centre de
      // courbure : arrondi du cadre moins l'écart entre le cadre et le bouton), quel que soit le style ou le thème
      thumb.style.top = tab.offsetTop + 'px';
      thumb.style.height = tab.offsetHeight + 'px';
      var cs = getComputedStyle(container);
      var outer = parseFloat(cs.borderTopLeftRadius) || 0;
      var inset = (parseFloat(cs.borderTopWidth) || 0) + tab.offsetTop;
      thumb.style.borderRadius = Math.max(2, Math.min(outer - inset, tab.offsetHeight / 2)) + 'px';
    }
    if (!animate) thumb.style.transition = 'none';
    thumb.style.transform = move;
    thumb.style.width = width;
    thumb.style.opacity = '1';
    if (!animate) { void thumb.offsetWidth; thumb.style.transition = ''; }
  }

  var pending = false;
  var animateNext = true;
  function placeAll(animate) {
    if (animate === false) animateNext = false;
    if (pending) return;
    pending = true;
    requestAnimationFrame(function () {
      pending = false;
      var anim = animateNext;
      animateNext = true;
      var list = document.querySelectorAll(SELECTOR);
      for (var i = 0; i < list.length; i++) place(list[i], anim);
    });
  }

  function start() {
    placeAll(false);
    // Onglet changé (classe / aria-selected) ou nouvelle page affichée (le routeur remplace le contenu)
    new MutationObserver(function (mutations) {
      for (var i = 0; i < mutations.length; i++) {
        var m = mutations[i];
        if (m.type === 'childList') {
          // Seulement si des onglets apparaissent (nouvelle page) : les listes qui se redessinent sans cesse ne comptent pas
          for (var j = 0; j < m.addedNodes.length; j++) {
            var n = m.addedNodes[j];
            if (n.nodeType === 1 && !n.classList.contains('seg-thumb') && (n.matches(SELECTOR) || n.querySelector(SELECTOR))) { placeAll(false); return; }
          }
          continue;
        }
        if (m.target.closest && m.target.closest(SELECTOR)) { placeAll(true); return; }
      }
    }).observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ['class', 'aria-selected'] });
    // Style (Apple / Classique) changé dans les Réglages : formes et largeurs des onglets changent
    new MutationObserver(function () { placeAll(false); }).observe(document.documentElement, { attributes: true, attributeFilter: ['data-style'] });
    window.addEventListener('resize', function () { placeAll(false); });
    // Polices chargées après coup : la largeur des onglets change
    if (document.fonts && document.fonts.ready) document.fonts.ready.then(function () { placeAll(false); });
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start);
  else start();
})();
