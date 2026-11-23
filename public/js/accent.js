/**
 * Couleur d'accentuation (le orange) : réglable dans Réglages > Apparence.
 *
 * Le thème (css/theme.css) définit la couleur vive par les variables --acc-300…700 et --onacc, pour le thème sombre et le
 * thème clair. Ce script en CALCULE de nouvelles à partir d'une seule couleur choisie, les écrit dans une feuille de style
 * qui prend le pas sur celles du thème (attribut data-accent), et la retire pour revenir à l'orange d'origine.
 *
 *   --acc-600   la couleur choisie (boutons, anneaux)           --acc-500 / 700   un peu plus claire / plus foncée (survol, appui)
 *   --acc-400 / 300   texte coloré : éclairci en thème sombre, assombri en thème clair jusqu'à rester lisible (contraste)
 *   --onacc     texte posé sur la couleur : sombre ou blanc, selon ce qui se lit le mieux
 *
 * Le choix est enregistré sur le serveur (data/settings.json, donc le même sur tous les appareils) et gardé en cache dans
 * localStorage pour être appliqué AVANT l'affichage, sans flash. Chargé en tête de index.html.
 */
(function () {
  var DEFAULT = '#ff6a1f';
  var DARK_BG = [22, 23, 25];     // --n-950 du thème sombre
  var LIGHT_BG = [244, 243, 240]; // --n-950 du thème clair
  var DARK_INK = [22, 23, 25];
  var WHITE = [255, 255, 255];
  var BLACK = [0, 0, 0];

  /** « #F60 », « ff6a1f », « #FF6A1F » -> « #ff6a1f » ; null si ce n'est pas une couleur valide. */
  function normalize(value) {
    var text = String(value == null ? '' : value).trim().replace(/^#/, '').toLowerCase();
    if (/^[0-9a-f]{3}$/.test(text)) text = text.split('').map(function (c) { return c + c; }).join('');
    return /^[0-9a-f]{6}$/.test(text) ? '#' + text : null;
  }

  function toRgb(hex) {
    var n = parseInt(hex.slice(1), 16);
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
  }

  function mix(a, b, t) {
    return [0, 1, 2].map(function (i) { return Math.round(a[i] + (b[i] - a[i]) * t); });
  }

  function luminance(rgb) {
    var l = rgb.map(function (v) { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); });
    return 0.2126 * l[0] + 0.7152 * l[1] + 0.0722 * l[2];
  }

  function contrast(a, b) {
    var la = luminance(a), lb = luminance(b);
    return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
  }

  /** Éclaircit (vers le blanc) ou assombrit (vers le noir) `rgb` par pas de 4 % jusqu'à atteindre le contraste voulu sur `bg`. */
  function adjustUntil(rgb, target, bg, min) {
    var out = rgb;
    for (var t = 0; t <= 1 && contrast(out, bg) < min; t += 0.04) out = mix(rgb, target, t);
    return out;
  }

  var triplet = function (rgb) { return rgb.join(' '); };

  /** Les variables du thème pour une couleur de base (hex normalisé). */
  function palette(hex) {
    var c = toRgb(hex);
    var onacc = contrast(c, DARK_INK) >= contrast(c, WHITE) ? DARK_INK : [250, 250, 250];
    var base = { 500: mix(c, WHITE, 0.16), 600: c, 700: mix(c, BLACK, 0.12) };
    return {
      onacc: onacc,
      dark: Object.assign({
        300: adjustUntil(mix(c, WHITE, 0.42), WHITE, DARK_BG, 7),
        400: adjustUntil(mix(c, WHITE, 0.2), WHITE, DARK_BG, 4.5)
      }, base),
      light: Object.assign({
        300: adjustUntil(c, BLACK, LIGHT_BG, 7),
        400: adjustUntil(c, BLACK, LIGHT_BG, 4.5)
      }, base)
    };
  }

  function block(vars, onacc) {
    return Object.keys(vars).sort().map(function (k) { return '--acc-' + k + ': ' + triplet(vars[k]) + ';'; }).join(' ')
      + ' --onacc: ' + triplet(onacc) + ';';
  }

  var root = document.documentElement;

  /**
   * Icônes de la page (onglet du navigateur, écran d'accueil) dans la couleur choisie : créées par le serveur à la première
   * demande puis gardées (data/icons), une fois par couleur. Orange d'origine : les fichiers de /assets.
   */
  var ICONS = [
    ['link[rel="icon"][type="image/svg+xml"]', 'logo.svg'],
    ['link[rel="icon"][type="image/png"]', 'favicon-32.png'],
    ['link[rel="apple-touch-icon"]', 'apple-touch-icon.png']
  ];
  function setIcons(hex) {
    ICONS.forEach(function (it) {
      var link = document.querySelector(it[0]);
      if (!link) return;
      var href = hex && hex !== DEFAULT ? '/api/icons/' + hex.slice(1) + '/' + it[1] : '/assets/' + it[1];
      if (link.getAttribute('href') !== href) link.setAttribute('href', href);
    });
  }

  function apply(value) {
    var hex = normalize(value);
    if (!hex || hex === DEFAULT) { clear(); return hex === DEFAULT; }
    var p = palette(hex);
    var style = document.getElementById('accent-style');
    if (!style) {
      style = document.createElement('style');
      style.id = 'accent-style';
      document.head.appendChild(style);
    }
    // Spécificité plus forte que celle de theme.css (attribut data-accent en plus) : la feuille du thème n'a pas besoin d'être modifiée
    style.textContent =
      ':root[data-accent]:not([data-theme="light"]) { ' + block(p.dark, p.onacc) + ' }\n' +
      ':root[data-accent][data-theme="light"] { ' + block(p.light, p.onacc) + ' }';
    root.setAttribute('data-accent', hex);
    if (hex === stored()) setIcons(hex); // aperçu non enregistré (Réglages) : les icônes gardent la couleur enregistrée
    return true;
  }

  function clear() {
    var style = document.getElementById('accent-style');
    if (style) style.remove();
    root.removeAttribute('data-accent');
    if (!stored()) setIcons(null);
  }

  function stored() {
    try { return normalize(localStorage.getItem('accent')); } catch (e) { return null; }
  }

  function store(hex) {
    try {
      if (hex) localStorage.setItem('accent', hex); else localStorage.removeItem('accent');
    } catch (e) { /* stockage indisponible : valable pour cette visite */ }
  }

  /** Contraste de la couleur sur le fond de chaque thème (pour prévenir si elle sera peu visible). */
  function visibility(value) {
    var hex = normalize(value);
    if (!hex) return null;
    var c = toRgb(hex);
    return { dark: contrast(c, DARK_BG), light: contrast(c, LIGHT_BG) };
  }

  /** Reprend la couleur effective sur le serveur (celle du profil de bibliothèque actif s'il en a une, sinon celle des Réglages ; même couleur sur tous les appareils) ; sans effet si elle n'a pas changé (sauf `force`). */
  function syncFromServer(force) {
    if (typeof fetch !== 'function') return Promise.resolve();
    return fetch(location.pathname === '/login' ? '/api/auth/appearance' : '/api/appearance', { headers: { Accept: 'application/json' } })
      .then(function (res) { return res.ok ? res.json() : null; })
      .then(function (data) {
        if (!data || data.ok !== true) return;
        // Style de l'interface (Apple, Classique…) : même réponse, un seul appel
        if (window.UiStyle && data.style) {
          if (UiStyle.sync) UiStyle.sync(data.style, data.theme || null); // style + thème installé éventuel (dossier themes/)
          else if (data.style !== UiStyle.stored()) { UiStyle.store(data.style); UiStyle.apply(data.style); }
        }
        // Mode clair / sombre, cadenas et thème du lecteur : les mêmes sur tous les appareils (js/theme-mode.js)
        if (window.ThemeMode && ThemeMode.fromServer && data.look) ThemeMode.fromServer(data.look, data.playerLook || null);
        // Nom de l'application : gardé ici aussi pour les pages qui n'ont pas js/appname.js (lecteur : titre de l'onglet)
        try {
          var name = String(data.appName || '').trim();
          if (name && name !== (localStorage.getItem('appName') || '')) { localStorage.setItem('appName', name); window.dispatchEvent(new Event('appname')); }
        } catch (e) { /* stockage indisponible */ }
        var serverHex = normalize(data.accent);
        if (!force && serverHex === stored()) return;
        store(serverHex);
        if (serverHex) apply(serverHex); else clear();
      })
      .catch(function () { /* hors ligne ou non connecté : on garde la couleur en cache */ });
  }

  /** Aperçu non enregistré : on restaure la couleur enregistrée dès qu'on quitte la page Réglages. */
  var watching = null;
  function watchPreview() {
    if (watching) return;
    watching = setInterval(function () {
      if (/\/settings/.test(location.pathname)) return;
      clearInterval(watching); watching = null;
      var s = stored(); if (s) apply(s); else clear();
    }, 400);
  }

  window.Accent = { watchPreview: watchPreview, DEFAULT: DEFAULT, normalize: normalize, apply: apply, clear: clear, stored: stored, store: store, visibility: visibility, syncFromServer: syncFromServer };

  var cached = stored();
  if (cached) apply(cached);
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', syncFromServer);
  else syncFromServer();
})();
