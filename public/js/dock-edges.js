/*
 * Boutons flottants du bas (notifications à gauche, « Remonter en haut » à droite) : collés au contenu de la page
 * plutôt qu'aux bords de l'écran. Sur un grand écran, le contenu est centré avec de larges marges : les boutons se placent
 * juste à côté de lui. Quand il n'y a pas la place (fenêtre étroite), ils restent à 1rem du bord, comme avant.
 * Écrit --dock-left et --dock-right sur <html> (utilisés par css/download-toast.css et css/scroll-top.css).
 */
(function () {
  var BTN = 48;   // largeur des boutons
  var GAP = 12;   // écart avec le contenu
  var EDGE = 16;  // 1rem : position par défaut

  function contentBox() {
    var root = document.getElementById('app-content');
    if (!root) return null;
    var el = root.firstElementChild;
    while (el && /^(STYLE|SCRIPT|TEMPLATE)$/.test(el.tagName)) el = el.nextElementSibling;
    if (!el) return null;
    var r = el.getBoundingClientRect();
    if (!r.width) return null;
    var cs = getComputedStyle(el);
    return { left: r.left + (parseFloat(cs.paddingLeft) || 0), right: r.right - (parseFloat(cs.paddingRight) || 0) };
  }

  var frame = 0;
  function update() {
    frame = 0;
    var box = contentBox();
    var de = document.documentElement;
    var vw = de.clientWidth;
    var left = EDGE, right = EDGE;
    if (box) {
      var l = box.left - GAP - BTN;
      var r = vw - box.right - GAP - BTN;
      if (l >= EDGE) left = Math.round(l);
      if (r >= EDGE) right = Math.round(r);
    }
    de.style.setProperty('--dock-left', left + 'px');
    de.style.setProperty('--dock-right', right + 'px');
  }
  function later() { if (!frame) frame = requestAnimationFrame(update); }

  window.addEventListener('resize', later);
  document.addEventListener('DOMContentLoaded', function () {
    update();
    var root = document.getElementById('app-content');
    // Changement de page (le routeur remplace le contenu) ou de mise en page
    if (root) new MutationObserver(later).observe(root, { childList: true });
    if (window.ResizeObserver && root) new ResizeObserver(later).observe(root);
  });
})();
