/*
 * Se déconnecter de cet appareil : même geste dans Réglages (views/settings.html), la version light et les réglages du lecteur.
 *   SignOut.run(next)   ferme la session sur le serveur, oublie les pages gardées par le lecteur, puis affiche la connexion. Serveur injoignable : erreur,
 *                       et on reste là (partir ferait croire à une déconnexion qui n'a pas eu lieu).
 *   SignOut.active()    y a-t-il une session à fermer ? (non si MusicAmp tourne sans mot de passe)
 * La musique gardée hors ligne n'est pas effacée : elle a pu être longue à télécharger.
 */
(function () {
  'use strict';
  const I18N = window.I18N;
  async function forgetPages() {
    if (typeof caches === 'undefined') return;
    try {
      await caches.delete('lecteur-donnees'); // pages de la bibliothèque déjà vues (player.js, Swr)
      for (const k of await caches.keys()) if (/^lecteur-v\d+$/.test(k)) await (await caches.open(k)).delete('/player'); // sinon le lecteur s'ouvrirait encore sans réseau
    } catch (e) { /* stockage refusé : rien à oublier */ }
  }
  async function run(next) {
    let r; try { r = await fetch('/api/auth/logout', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }); } catch (e) { throw new Error(I18N.t('site.server_unreachable_check_your_connection_and')); }
    if (!r.ok && r.status !== 401) throw new Error(I18N.t('settings.sign_out_failed')); // 401 : déjà fermée
    await forgetPages(); location.replace(next ? `/login?next=${encodeURIComponent(next)}` : '/login');
  }
  async function active() { try { const r = await fetch('/api/auth/sessions', { cache: 'no-store' }); return r.ok && ((await r.json()).sessions || []).some((s) => s.current); } catch (e) { return false; } }
  window.SignOut = { run, active };
}());
