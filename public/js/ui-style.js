/*
 * Style de l'interface et thème installé, posés AVANT l'affichage (chargé tôt dans <head>, sans defer).
 * Partagé par le site (index.html) et le lecteur (/player) : les deux suivent le même choix de Réglages › Apparence,
 * sauf quand le cadenas du lecteur est ouvert (« player-theme-lock » = open) : le lecteur garde alors son propre style
 * (« player-uiStyle », « player-uiTheme »), que le serveur ne remplace pas. Portée : 'site', 'player' ou rien (la page).
 */
/* Style de l'interface (Réglages > Apparence : Apple, Classique…) : posé AVANT l'affichage, comme le thème.
   Le choix est enregistré sur le serveur (style du profil actif, le même sur tous les appareils) et gardé en cache ici ;
   js/accent.js le resynchronise (au chargement et quand on change de profil). */
(function () {
  var STYLES = ['apple', 'classic'], DEFAULT = 'apple';
  var root = document.documentElement;
  var valid = function (s) { return STYLES.indexOf(s) >= 0 ? s : DEFAULT; };
  var apply = function (s) { s = valid(s); root.setAttribute('data-style', s); return s; };
  var PLAYER = location.pathname.indexOf('/player') === 0;
  var free = function () { try { return PLAYER && localStorage.getItem('player-theme-lock') === 'open'; } catch (e) { return false; } };
  var key = function (k, scope) { return scope === 'player' || (!scope && free()) ? 'player-' + k : k; };
  var stored = function (scope) { try { return localStorage.getItem(key('uiStyle', scope)); } catch (e) { return null; } };
  var store = function (s, scope) { try { localStorage.setItem(key('uiStyle', scope), valid(s)); } catch (e) { /* stockage indisponible */ } };

  /* Thème installé (dossier themes/ de l'application, voir src/themes.js) : { slug, href } ou null.
     Son CSS est chargé APRÈS celui de l'application (lien #ui-theme) et son nom posé sur <html data-ui-theme>. */
  var validTheme = function (t) {
    return t && /^[a-z0-9][a-z0-9-]{0,47}$/.test(t.slug) && typeof t.href === 'string'
      && t.href.indexOf('/themes/' + t.slug + '/theme.css') === 0 && !/["<>\s]/.test(t.href) ? { slug: t.slug, href: t.href } : null;
  };
  var storedTheme = function (scope) { try { return validTheme(JSON.parse(localStorage.getItem(key('uiTheme', scope)) || 'null')); } catch (e) { return null; } };
  var storeTheme = function (t, scope) { try { t = validTheme(t); if (t) localStorage.setItem(key('uiTheme', scope), JSON.stringify(t)); else localStorage.removeItem(key('uiTheme', scope)); } catch (e) { /* stockage indisponible */ } };
  // Changement de thème sans trou : la nouvelle feuille est chargée à côté de l'ancienne, qui n'est retirée qu'une fois
  // la nouvelle arrivée. Sinon, pendant le chargement (ou s'il échoue, ou si deux changements rapides se croisent),
  // seule la base reste : fond noir en sombre. Un chargement dépassé par un changement plus récent est ignoré.
  var themeSeq = 0;
  var applyTheme = function (t) {
    t = validTheme(t);
    var link = document.getElementById('ui-theme');
    var seq = ++themeSeq;
    if (!t) {
      Array.prototype.forEach.call(document.querySelectorAll('link[data-ui-theme-next]'), function (n) { n.remove(); });
      if (link) link.remove(); root.removeAttribute('data-ui-theme'); return null;
    }
    if (link && (link.getAttribute('data-href') || link.getAttribute('href')) === t.href && link.sheet) { root.setAttribute('data-ui-theme', t.slug); return t; }
    Array.prototype.forEach.call(document.querySelectorAll('link[data-ui-theme-next]'), function (n) { n.remove(); }); // chargement précédent dépassé
    var next = document.createElement('link'); next.rel = 'stylesheet'; next.setAttribute('data-ui-theme-next', '');
    var tries = 0;
    var done = function () {
      if (seq !== themeSeq) { next.remove(); return; } // un autre thème a été choisi entre-temps
      var old = document.getElementById('ui-theme'); if (old && old !== next) old.remove();
      next.removeAttribute('data-ui-theme-next'); next.id = 'ui-theme';
      root.setAttribute('data-ui-theme', t.slug);
      try { window.dispatchEvent(new Event('resize')); } catch (e) { /* sans importance */ } // curseur des onglets… replacés
    };
    next.onload = done;
    next.onerror = function () {
      if (seq !== themeSeq) { next.remove(); return; }
      if (tries++ < 2) { setTimeout(function () { if (seq === themeSeq) next.setAttribute('href', t.href + (t.href.indexOf('?') >= 0 ? '&' : '?') + 'r=' + Date.now()); }, 600 * tries); return; }
      next.remove(); // échec répété : l'ancien thème reste affiché plutôt qu'une page sans thème
    };
    next.setAttribute('data-href', t.href); next.setAttribute('href', t.href);
    (link && link.parentNode ? link.parentNode : document.head).insertBefore(next, link ? link.nextSibling : null);
    if (!link) root.setAttribute('data-ui-theme', t.slug); // premier thème : rien à garder en attendant
    return t;
  };
  // Vérification : thème choisi mais feuille absente ou vide (chargement perdu, page revenue de l'historique…) → rechargée
  var healTheme = function () {
    var want = storedTheme(); if (!want) return;
    var link = document.getElementById('ui-theme'); var rules = -1;
    try { rules = link && link.sheet ? link.sheet.cssRules.length : -1; } catch (e) { rules = 1; } // lecture refusée : la feuille est là
    var href = link ? (link.getAttribute('data-href') || link.getAttribute('href') || '').split('?')[0] : '';
    if (!link || href !== want.href || rules === 0 || (rules < 0 && link.getAttribute('data-ui-theme-next') == null && document.readyState === 'complete')) {
      if (link) link.removeAttribute('data-href');
      if (link && rules <= 0) link.remove();
      if (!document.querySelector('link[data-ui-theme-next]')) applyTheme(want);
    }
  };
  window.addEventListener('pageshow', function () { setTimeout(healTheme, 300); });
  document.addEventListener('visibilitychange', function () { if (!document.hidden) setTimeout(healTheme, 300); });
  window.addEventListener('themechange', function () { setTimeout(healTheme, 1500); });
  window.addEventListener('load', function () { setTimeout(healTheme, 1500); });
  var currentTheme = function () {
    var link = document.getElementById('ui-theme') || document.querySelector('link[data-ui-theme-next]');
    return link ? validTheme({ slug: root.getAttribute('data-ui-theme'), href: link.getAttribute('data-href') || link.getAttribute('href') }) : null;
  };
  /** Style de départ + thème installé éventuel : gardés en cache (portée donnée, sinon celle de la page) et appliqués
   *  s'ils concernent la page affichée. */
  var setLook = function (style, theme, scope) {
    store(style, scope); storeTheme(theme, scope);
    var mine = !scope || (scope === 'player') === free();
    if (mine) { apply(style); applyTheme(theme); }
  };
  var sameTheme = function (a, b) { return (a ? a.href : '') === (b ? b.href : ''); };

  window.UiStyle = { STYLES: STYLES, DEFAULT: DEFAULT, apply: apply, store: store, stored: stored,
    current: function () { return root.getAttribute('data-style') || DEFAULT; },
    storedTheme: storedTheme, applyTheme: applyTheme, currentTheme: currentTheme, setLook: setLook,
    /** Réponse du serveur (/api/appearance) : style du site ; appliquée seulement si elle diffère de ce qui est affiché.
     *  Lecteur au cadenas ouvert : gardée pour le site, sans toucher au style du lecteur. */
    sync: function (style, theme) {
      theme = validTheme(theme);
      if (!style) return;
      if (free()) { setLook(style, theme, 'site'); return; }
      if (style !== stored() || !sameTheme(theme, storedTheme()) || !sameTheme(theme, currentTheme())) setLook(style, theme);
    },
    isFree: free,
    /** Cadenas du lecteur : ouvert, le lecteur part du style du site puis a le sien ; fermé, il reprend celui du site. */
    setLock: function (open) {
      if (open) {
        store(stored('site') || DEFAULT, 'player'); storeTheme(storedTheme('site'), 'player');
        try { localStorage.setItem('player-theme-lock', 'open'); } catch (e) { /* stockage indisponible */ }
      } else {
        try { localStorage.removeItem('player-theme-lock'); localStorage.removeItem('player-uiStyle'); localStorage.removeItem('player-uiTheme'); } catch (e) { /* rien */ }
      }
      apply(stored()); applyTheme(storedTheme());
    },
    /* Lien du thème en cache, écrit pendant la lecture de la page (juste après css/apple.css, voir plus bas) :
       le navigateur attend ce CSS avant d'afficher, donc pas de flash */
    writeCachedLink: function () {
      var t = storedTheme();
      if (!t || document.getElementById('ui-theme')) return;
      root.setAttribute('data-ui-theme', t.slug);
      document.write('<link rel="stylesheet" id="ui-theme" href="' + t.href + '">');
    } };
  apply(stored());
})();
