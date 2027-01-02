/*
 * Site sans mot de passe : un bandeau le rappelle en haut du site et de la version light (jamais dans le lecteur).
 *   chez soi (adresse privée) : peut être masqué sur cet appareil, c'est un choix possible ;
 *   par une adresse d'Internet : toujours affiché, n'importe qui peut entrer.
 * L'information vient de /api/appearance (openAccess), déjà demandé par chaque page ; rien n'est affiché si une connexion protège le site.
 */
(function () {
  'use strict';
  const KEY = 'openWarningHidden';
  window.OpenWarning = function (access) {
    const old = document.getElementById('open-warning'); if (old) old.remove(); const open = access === 'public';
    if (!access) { try { localStorage.removeItem(KEY); } catch (e) { /* navigation privée */ } return; }
    try { if (!open && localStorage.getItem(KEY)) return; } catch (e) { /* navigation privée */ }
    const I18N = window.I18N; const lite = location.pathname.startsWith('/lite'); const bar = document.createElement('div'); bar.id = 'open-warning'; bar.setAttribute('role', open ? 'alert' : 'status');
    bar.style.cssText = `display:flex;flex-wrap:wrap;align-items:center;justify-content:center;gap:6px 14px;padding:9px 16px;font-size:13.5px;line-height:1.4;text-align:center;position:relative;z-index:60;color:${open ? '#fff' : '#3b2a00'};background:${open ? '#b3261e' : '#ffd978'}`;
    const text = document.createElement('span'); text.textContent = open ? I18N.t('openwarning.public') : I18N.t('openwarning.private');
    const link = document.createElement('a'); link.href = lite ? '/lite/settings.html#sec-connexion' : '/settings#security'; link.textContent = I18N.t('openwarning.add_password'); link.style.cssText = 'color:inherit;font-weight:700;text-decoration:underline';
    bar.append(text, link);
    if (!open) { const b = document.createElement('button'); b.type = 'button'; b.textContent = I18N.t('openwarning.hide'); b.style.cssText = 'color:inherit;background:none;border:1px solid currentColor;border-radius:999px;padding:3px 12px;font:inherit;cursor:pointer'; b.addEventListener('click', () => { try { localStorage.setItem(KEY, '1'); } catch (e) { /* navigation privée */ } bar.remove(); }); bar.append(b); }
    document.body.prepend(bar);
  };
  const ask = () => fetch('/api/appearance', { headers: { Accept: 'application/json' } }).then((r) => (r.ok ? r.json() : null)).then((d) => { if (d) window.OpenWarning(d.openAccess); }).catch(() => {});
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', ask); else ask();
}());
