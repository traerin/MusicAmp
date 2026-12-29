/*
 * Version light : clair ou sombre, posé avant l'affichage (chargé en tête de chaque page).
 * Choix fait ici avec le bouton (« lite-theme ») ; sinon « Auto » : le même mode que le site complet (clair, sombre ou selon
 * l'heure), dont lite.js garde une copie (« lite-look »). Site jamais réglé : celui de l'appareil. Couleurs : /lite/theme.css.
 */
window.LiteTheme = (function () {
  var get = function (k) { try { return localStorage.getItem(k); } catch (e) { return null; } };
  var mins = function (t) { return Number(t.slice(0, 2)) * 60 + Number(t.slice(3)); };
  function site() {
    var l = null; try { l = JSON.parse(get('lite-look') || 'null'); } catch (e) { l = null; }
    if (!l) return null;
    var a = l.auto || {};
    if (!a.on || !/^\d\d:\d\d$/.test(a.day || '') || !/^\d\d:\d\d$/.test(a.night || '')) return l.mode === 'dark' ? 'dark' : 'light';
    var d = new Date(); var n = d.getHours() * 60 + d.getMinutes(); var x = mins(a.day); var y = mins(a.night);
    return (x <= y ? n >= x && n < y : n >= x || n < y) ? 'light' : 'dark';
  }
  function apply() {
    var t = get('lite-theme'); var mode = t === 'light' || t === 'dark' ? t : site();
    if (mode) document.documentElement.dataset.theme = mode; else delete document.documentElement.dataset.theme;
  }
  apply();
  setInterval(apply, 60000);
  return { apply: apply };
})();
