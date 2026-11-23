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
  var applyTheme = function (t) {
    t = validTheme(t);
    var link = document.getElementById('ui-theme');
    if (!t) { if (link) link.remove(); root.removeAttribute('data-ui-theme'); return null; }
    root.setAttribute('data-ui-theme', t.slug);
    if (!link) { link = document.createElement('link'); link.id = 'ui-theme'; link.rel = 'stylesheet'; document.head.appendChild(link); }
    if (link.getAttribute('href') !== t.href) {
      // Une fois chargé : les éléments qui dépendent des tailles (curseur des onglets…) se replacent
      link.onload = function () { try { window.dispatchEvent(new Event('resize')); } catch (e) { /* sans importance */ } };
      link.setAttribute('href', t.href);
    }
    return t;
  };
  var currentTheme = function () {
    var link = document.getElementById('ui-theme');
    return link ? validTheme({ slug: root.getAttribute('data-ui-theme'), href: link.getAttribute('href') }) : null;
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
