/**
 * Nom de l'application affiché dans l'en-tête (« MusicAmp » par défaut) et dans l'onglet du navigateur :
 * réglable dans Réglages > Apparence.
 *
 * Le nom est enregistré sur le serveur (data/settings.json, donc le même sur tous les appareils) et gardé en cache dans
 * localStorage pour être appliqué AVANT le premier affichage, sans clignotement : ce script est chargé juste après l'en-tête
 * de index.html. Le nom est inséré comme TEXTE (textContent) : il n'est jamais interprété comme du HTML.
 */
(function () {
  var DEFAULT = I18N.t('common.musicamp');
  var MAX = 24;

  /** Caractères de contrôle retirés, espaces réduits, longueur limitée ; null si vide. */
  function clean(value) {
    var text = String(value == null ? '' : value).replace(/[\u0000-\u001f\u007f]/g, '').replace(/\s+/g, ' ').trim();
    text = Array.from(text).slice(0, MAX).join('');
    return text || null;
  }

  function stored() {
    try { return clean(localStorage.getItem('appName')); } catch (e) { return null; }
  }

  function store(name) {
    try {
      if (name && name !== DEFAULT) localStorage.setItem('appName', name); else localStorage.removeItem('appName');
    } catch (e) { /* stockage indisponible : valable pour cette visite */ }
  }

  /** Affiche le nom (le nom par défaut si `name` est vide). */
  function apply(name) {
    var text = clean(name) || DEFAULT;
    var el = document.getElementById('app-name');
    if (el) {
      el.textContent = text;
      if (el.parentNode) el.parentNode.title = text; // nom complet au survol, utile quand il est tronqué sur téléphone
    }
    document.title = text;
    return text;
  }

  /** Reprend le nom effectif sur le serveur (celui du profil de bibliothèque actif s'il en a un, sinon celui des Réglages) ; sans effet s'il n'a pas changé (sauf `force`). */
  function syncFromServer(force) {
    if (typeof fetch !== 'function') return Promise.resolve();
    return fetch(location.pathname === '/login' ? '/api/auth/appearance' : '/api/appearance', { headers: { Accept: 'application/json' } })
      .then(function (res) { return res.ok ? res.json() : null; })
      .then(function (data) {
        if (!data || data.ok !== true) return;
        var serverName = clean(data.appName);
        if (!force && ((serverName || null) === stored() || (!serverName && !stored()))) return;
        store(serverName);
        apply(serverName);
      })
      .catch(function () { /* hors ligne ou non connecté : on garde le nom en cache */ });
  }

  window.AppName = { DEFAULT: DEFAULT, MAX: MAX, clean: clean, stored: stored, store: store, apply: apply, syncFromServer: syncFromServer };

  apply(stored());
  syncFromServer();
})();
