/*
 * Mode clair / sombre, posé AVANT l'affichage (chargé tôt dans <head>, sans defer). Partagé par le site et le lecteur.
 *
 *   - choisi à la main (bouton de l'en-tête, réglages) : « theme » = light | dark (par défaut : clair) ;
 *   - ou automatique selon l'heure locale : « theme-auto » = { on, day: "07:00", night: "20:00" } (clair de day à night,
 *     sombre le reste du temps). Le passage se fait en fondu (FADE_MS), vérifié toutes les 30 secondes.
 *
 * Le site et le lecteur partagent ces réglages, sauf quand le cadenas du lecteur est ouvert (« player-theme-lock » = open) :
 * le lecteur a alors les siens (« player-theme », « player-theme-auto »), comme son propre style (js/ui-style.js).
 * Portée des fonctions : 'site', 'player', ou rien (celle de la page affichée).
 *
 * Mêmes réglages sur tous les appareils : ils sont enregistrés sur le serveur (POST /api/settings/look) à chaque
 * changement, et recopiés depuis le serveur à l'ouverture de chaque page (js/accent.js → ThemeMode.fromServer).
 * localStorage n'en garde qu'une copie, pour les poser avant l'affichage.
 */
(function () {
  var root = document.documentElement;
  var PLAYER = location.pathname.indexOf('/player') === 0;
  var FADE_MS = 5000; // 5 s : assez lent pour être doux, assez court pour ne pas laisser l'écran entre deux teintes
  var DEF = { on: false, day: '07:00', night: '20:00' };
  var get = function (k) { try { return localStorage.getItem(k); } catch (e) { return null; } };
  var put = function (k, v) { try { if (v == null) localStorage.removeItem(k); else localStorage.setItem(k, v); } catch (e) { /* stockage indisponible */ } };
  var free = function () { return PLAYER && get('player-theme-lock') === 'open'; };
  var key = function (k, scope) { return scope === 'player' || (!scope && free()) ? 'player-' + k : k; };
  var hhmm = function (t) { return /^([01]\d|2[0-3]):[0-5]\d$/.test(t || '') ? t : null; };
  var mins = function (t) { return Number(t.slice(0, 2)) * 60 + Number(t.slice(3)); };

  function auto(scope) {
    var a = null;
    try { a = JSON.parse(get(key('theme-auto', scope)) || 'null'); } catch (e) { a = null; }
    if (!a || typeof a !== 'object') return { on: DEF.on, day: DEF.day, night: DEF.night };
    return { on: Boolean(a.on), day: hhmm(a.day) || DEF.day, night: hhmm(a.night) || DEF.night };
  }
  /** Mode de l'heure : clair entre day et night (fonctionne aussi si night est avant day). */
  function byClock(a, date) {
    var d = date || new Date(); var n = d.getHours() * 60 + d.getMinutes(); var x = mins(a.day); var y = mins(a.night);
    var light = x <= y ? n >= x && n < y : n >= x || n < y;
    return light ? 'light' : 'dark';
  }
  var manual = function (scope) { return get(key('theme', scope)) === 'dark' ? 'dark' : 'light'; };
  var resolve = function (scope) { var a = auto(scope); return a.on ? byClock(a) : manual(scope); };

  // --- Enregistrement sur le serveur (mêmes réglages sur tous les appareils) ---
  var pushTimer = null;
  var pending = false; // un changement fait ici part vers le serveur : il prime sur une réponse du serveur arrivée entre-temps
  function snapshot() {
    return {
      site: { mode: manual('site'), auto: auto('site') },
      lock: get('player-theme-lock') !== 'open',
      player: { style: get('player-look-id') || null, mode: manual('player'), auto: auto('player') }
    };
  }
  function send(keepalive) {
    pushTimer = null;
    if (typeof fetch !== 'function') { pending = false; return; }
    fetch('/api/settings/look', { method: 'POST', keepalive: Boolean(keepalive), headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify({ look: snapshot() }) })
      .catch(function () { /* hors ligne : gardé sur l'appareil, renvoyé au prochain changement */ })
      .then(function () { pending = false; });
  }
  function push() {
    clearTimeout(pushTimer);
    pending = true;
    pushTimer = setTimeout(send, 600);
  }
  // Page quittée juste après un changement (ex. site → lecteur) : envoyé tout de suite, sinon l'autre page lirait l'ancien
  window.addEventListener('pagehide', function () { if (pushTimer) { clearTimeout(pushTimer); send(true); } });

  /** Le choix (Clair / Sombre / Auto) a changé : boutons et réglages se remettent à jour, même si l'affichage reste le même. */
  function modeChanged() { try { window.dispatchEvent(new CustomEvent('thememodechange')); } catch (e) { /* vieux navigateur */ } }

  var fadeTimer = null;
  /** Pose le mode de la page ; `fade` : en fondu (passage automatique). Renvoie true s'il a changé. */
  function apply(fade) {
    var next = resolve(); var cur = root.getAttribute('data-theme');
    if (cur === next) return false;
    var still = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (fade && cur && !still) {
      root.classList.add('theme-fade');
      clearTimeout(fadeTimer);
      fadeTimer = setTimeout(function () { root.classList.remove('theme-fade'); }, FADE_MS + 300);
    }
    root.setAttribute('data-theme', next);
    try { window.dispatchEvent(new CustomEvent('themechange', { detail: { theme: next, fade: Boolean(fade) } })); } catch (e) { /* vieux navigateur */ }
    return true;
  }

  window.ThemeMode = {
    FADE_MS: FADE_MS, PLAYER: PLAYER, isFree: free, byClock: byClock,
    /** { mode (choix à la main), auto: { on, day, night }, current (affiché) } */
    get: function (scope) { return { mode: manual(scope), auto: auto(scope), current: resolve(scope) }; },
    /** Mode choisi à la main : coupe l'automatique. */
    set: function (mode, scope) {
      put(key('theme', scope), mode === 'dark' ? 'dark' : 'light');
      var a = auto(scope); if (a.on) { a.on = false; put(key('theme-auto', scope), JSON.stringify(a)); }
      apply(false); push(); modeChanged();
    },
    /** Choix actuel : 'light' | 'dark' | 'auto'. */
    choice: function (scope) { return auto(scope).on ? 'auto' : manual(scope); },
    /** Bouton de l'en-tête (site et lecteur) : Clair → Sombre → Auto → Clair. Même réglage que Réglages › Apparence. */
    cycle: function (scope) {
      var c = this.choice(scope);
      if (c === 'light') this.set('dark', scope);
      else if (c === 'dark') this.setAuto({ on: true }, scope);
      else this.set('light', scope);
      return this.choice(scope);
    },
    /** Automatique selon l'heure : { on, day, night } (les champs absents gardent leur valeur). */
    setAuto: function (patch, scope) {
      var a = auto(scope); var shown = resolve(scope);
      var next = { on: patch.on != null ? Boolean(patch.on) : a.on, day: hhmm(patch.day) || a.day, night: hhmm(patch.night) || a.night };
      if (a.on && !next.on) put(key('theme', scope), shown); // en coupant l'automatique, on garde le mode affiché
      put(key('theme-auto', scope), JSON.stringify(next));
      apply(false); push(); modeChanged(); // choix fait à la main : tout de suite (le fondu est pour le passage à l'heure)
    },
    /** Cadenas du lecteur : ouvert, le lecteur part des réglages du site puis a les siens ; fermé, il reprend ceux du site. */
    setLock: function (open) {
      if (open) {
        put('player-theme', manual('site')); put('player-theme-auto', JSON.stringify(auto('site')));
        put('player-theme-lock', 'open');
        // Thème du lecteur enregistré tout de suite (celui du site à cet instant) : sinon, sans thème propre enregistré,
        // chaque relecture des réglages lui redonnait celui du site
        if (!get('player-look-id') && window.UiStyle) { var t = UiStyle.storedTheme('site'); put('player-look-id', t ? 'theme:' + t.slug : (UiStyle.stored('site') || UiStyle.DEFAULT)); }
      } else {
        put('player-theme-lock', null); put('player-theme', null); put('player-theme-auto', null); put('player-look-id', null);
      }
      apply(false); push(); modeChanged();
    },
    /** Thème choisi pour le lecteur (cadenas ouvert) : son identifiant, enregistré avec le reste. */
    setPlayerStyleId: function (id) { put('player-look-id', id || null); push(); },
    push: push,
    /**
     * Réglages du serveur (réponse de /api/appearance) recopiés sur cet appareil, puis appliqués à la page. Si le serveur
     * n'en a encore aucun, ceux de cet appareil y sont envoyés (premier appareil réglé).
     */
    fromServer: function (look, playerLook) {
      if (!look || typeof look !== 'object' || pending) return;
      if (!look.saved) { push(); return; }
      var mode = function (m) { return m && m.mode === 'dark' ? 'dark' : 'light'; };
      put('theme', mode(look.site)); put('theme-auto', JSON.stringify((look.site && look.site.auto) || DEF));
      if (look.lock === false) {
        put('player-theme-lock', 'open');
        put('player-theme', mode(look.player)); put('player-theme-auto', JSON.stringify((look.player && look.player.auto) || DEF));
        put('player-look-id', (look.player && look.player.style) || null);
        if (window.UiStyle && UiStyle.setLook) {
          if (playerLook && playerLook.style) UiStyle.setLook(playerLook.style, playerLook.theme || null, 'player');
          // Pas de thème du lecteur dans la réponse : celui déjà en place est gardé (seul un lecteur jamais réglé part du site)
          else if (!UiStyle.stored('player')) UiStyle.setLook(UiStyle.stored('site') || UiStyle.DEFAULT, UiStyle.storedTheme('site'), 'player');
        }
      } else if (get('player-theme-lock') === 'open') {
        put('player-theme-lock', null); put('player-theme', null); put('player-theme-auto', null); put('player-look-id', null);
        if (window.UiStyle && UiStyle.setLock) UiStyle.setLock(false);
      }
      apply(false); modeChanged();
    },
    apply: apply
  };

  apply(false);
  setInterval(function () { apply(true); }, 30000);
  // Retour sur la page, ou réglage changé dans un autre onglet : sans fondu
  document.addEventListener('visibilitychange', function () { if (!document.hidden) apply(false); });
  window.addEventListener('storage', function (e) { if (!e.key || /theme/.test(e.key)) { apply(false); modeChanged(); } });
})();
