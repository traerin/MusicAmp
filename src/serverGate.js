/**
 * Priorité des demandes faites au serveur multimédia (Plex, Jellyfin, Emby).
 *
 * Le travail d'arrière-plan (playlists lues d'avance, relectures, index de la bibliothèque) attend que les demandes de la
 * personne soient servies : 2 demandes de fond à la fois au plus, et aucune nouvelle tant qu'une page ou une recherche
 * attend une réponse. Sans cela, une recherche lancée pendant une lecture de fond prenait 2 à 3 fois plus de temps.
 *
 *   background(fn, token)  : exécute fn ; toutes les demandes faites dedans sont « de fond »
 *   token.bg = false; wake() : quelqu'un attend finalement ce résultat, ses demandes redeviennent prioritaires
 *   slot()                 : à appeler avant chaque demande ; rend la fonction à appeler quand elle est finie
 */
const { AsyncLocalStorage } = require('async_hooks');

const BG_MAX = 2; const PATIENCE = 8000; // une demande de fond ne patiente jamais plus de 8 s
const als = new AsyncLocalStorage();
let front = 0; let back = 0; const waiting = [];

function wake() {
  for (let i = 0; i < waiting.length;) {
    const w = waiting[i];
    if (!w.token.bg || w.late || (front === 0 && back < BG_MAX)) { waiting.splice(i, 1); clearTimeout(w.timer); w.go(); } else i++;
  }
}
function slot() {
  const token = als.getStore();
  const enter = () => {
    const bg = Boolean(token && token.bg); let done = false;
    if (bg) back++; else front++;
    return () => { if (done) return; done = true; if (bg) back--; else front--; wake(); };
  };
  if (!token || !token.bg || (front === 0 && back < BG_MAX)) return Promise.resolve(enter());
  return new Promise((resolve) => {
    const w = { token, late: false, go: () => resolve(enter()) };
    w.timer = setTimeout(() => { w.late = true; wake(); }, PATIENCE); if (w.timer.unref) w.timer.unref();
    waiting.push(w);
  });
}
const background = (fn, token = { bg: true }) => als.run(token, fn);

module.exports = { slot, background, wake };
