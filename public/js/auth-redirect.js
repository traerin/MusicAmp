/*
 * Session expirée ou révoquée : tout appel d'API reçoit 401. On renvoie alors vers la page de connexion, qui ramène
 * ensuite à la page en cours. Une seule redirection, même si plusieurs appels échouent en même temps.
 */
(function () {
  'use strict';
  if (!window.fetch || window.__authRedirect) return;
  window.__authRedirect = true;
  const orig = window.fetch.bind(window);
  let going = false;
  window.fetch = async function (input, init) {
    const res = await orig(input, init);
    if (res.status === 401 && !going) {
      let url = '';
      try { url = new URL(typeof input === 'string' ? input : input.url, location.href); } catch (e) { /* rien */ }
      if (url && url.origin === location.origin && url.pathname.startsWith('/api/') && !url.pathname.startsWith('/api/auth/') && !url.pathname.startsWith('/api/ext/')) {
        going = true;
        location.replace(`/login?next=${encodeURIComponent(location.pathname + location.search + location.hash)}`);
      }
    }
    return res;
  };
}());
