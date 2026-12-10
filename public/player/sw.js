/*
 * Service worker du lecteur (/player) : rend l'application installable et la fait s'ouvrir vite.
 *   - la page et ses fichiers (styles, scripts, polices, icônes, thème) : gardés sur l'appareil. La version du serveur s'il
 *     répond en moins de 3,5 s, sinon celle de l'appareil : l'application s'ouvre sans réseau ou avec un réseau trop lent.
 *     Les fichiers versionnés (?v=) sont repris directement de l'appareil ;
 *   - les pochettes de la bibliothèque (/api/playlists/art) : gardées sur l'appareil (au plus ART_MAX), reprises de là
 *     sans rien demander au serveur ; le lecteur peut les effacer (menu ⚙ › « Vider les pochettes de cet appareil ») ;
 *   - la musique des playlists « Hors ligne » (cache lecteur-hors-ligne, rempli par le lecteur) : un morceau gardé est
 *     lu depuis l'appareil (avec ou sans réseau, sauts dans le morceau compris) ; le contenu de ces playlists aussi ;
 *   - rien d'autre n'est gardé : ni le reste de la bibliothèque, ni le reste du site.
 */
const OFFLINE_CACHE = 'lecteur-hors-ligne';
const ART_CACHE = 'lecteur-pochettes-2'; // -2 : pochettes gardées avant les numéros de version (2.1), effacées par activate
const ART_MAX = 4000;
const CACHE = 'lecteur-v170';
const SHELL = ['/player', '/player/player.css?v=107', '/player/player.js?v=107', '/css/theme.css', '/css/fonts.css', '/css/apple.css', '/js/accent.js', '/js/ui-style.js', '/js/theme-mode.js', '/js/tutorial.js', '/css/tutorial.css', '/i18n.js',
  '/vendor/fontawesome/css/all.min.css', '/js/hls.min.js', '/player/icons/icon-192.png'];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).catch(() => {}).then(() => self.skipWaiting()));
});
self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((k) => k.startsWith('lecteur-') && k !== CACHE && k !== ART_CACHE && k !== OFFLINE_CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});

const isShell = (url) => url.origin === self.location.origin && !url.pathname.startsWith('/api/')
  && (url.pathname.startsWith('/player') || url.pathname.startsWith('/fonts/') || url.pathname.startsWith('/vendor/') || ['/i18n.js', '/css/theme.css', '/css/tutorial.css', '/js/tutorial.js', '/css/fonts.css', '/css/apple.css', '/js/accent.js', '/js/ui-style.js', '/js/theme-mode.js', '/js/hls.min.js'].includes(url.pathname) || url.pathname.startsWith('/themes/'));

/** Garde au plus ART_MAX pochettes : les plus anciennes enregistrées partent d'abord. */
let puts = 0;
async function trimArt(cache) {
  const keys = await cache.keys();
  for (let i = 0; i < keys.length - ART_MAX; i++) await cache.delete(keys[i]);
}
async function artResponse(req) {
  const cache = await caches.open(ART_CACHE);
  const hit = await cache.match(req);
  if (hit) return hit;
  const res = await fetch(req);
  if (res.ok && (res.headers.get('content-type') || '').startsWith('image/')) {
    await cache.put(req, res.clone());
    if (++puts % 100 === 0) trimArt(cache).catch(() => {});
  }
  return res; // 404, 429… : rendus tels quels (le lecteur réessaie après un 429), jamais gardés
}

const NETWORK_WAIT_MS = 3500;
/** Le serveur s'il répond dans les 3,5 s (et la réponse est gardée), sinon la version de l'appareil ; rien de gardé : le serveur. */
async function fastNetwork(req, key) {
  const cache = await caches.open(CACHE);
  const net = fetch(req).then((res) => {
    if (res.ok && res.type === 'basic') cache.put(key, res.clone()).catch(() => {});
    return res;
  });
  const first = await Promise.race([net.catch(() => null), new Promise((r) => setTimeout(r, NETWORK_WAIT_MS, null))]);
  if (first) return first;
  const hit = await cache.match(key);
  if (hit) { net.catch(() => {}); return hit; }
  return net.catch(() => Response.error());
}
/** Fichier versionné : celui de l'appareil s'il existe, sinon le serveur (et il est gardé). */
async function cacheFirst(req) {
  const cache = await caches.open(CACHE);
  const hit = await cache.match(req);
  if (hit) return hit;
  const res = await fetch(req);
  if (res.ok && res.type === 'basic') cache.put(req, res.clone()).catch(() => {});
  return res;
}

/** Morceaux gardés sur l'appareil (ids). Seuls ceux-là passent par le service worker : tout le reste de l'écoute va
 *  directement au serveur, sans intermédiaire. Rechargée quand le lecteur signale un changement (« offline-changed »). */
let keptIds = null;
let keptLoading = null;
function loadKept() {
  keptLoading = caches.open(OFFLINE_CACHE).then((c) => c.keys()).then((keys) => {
    const s = new Set();
    for (const r of keys) { const m = /\/player\/hors-ligne\/([^/]+)$/.exec(new URL(r.url).pathname); if (m) s.add(decodeURIComponent(m[1])); }
    keptIds = s;
  }).catch(() => { keptIds = new Set(); });
  return keptLoading;
}
loadKept();
self.addEventListener('message', (e) => { if (e.data && e.data.type === 'offline-changed') e.waitUntil(loadKept()); });

/** Morceau gardé sur l'appareil : servi d'ici, avec les plages d'octets demandées (le lecteur avance dans le morceau). */
async function offlineStream(req, url) {
  const id = url.searchParams.get('id') || '';
  const hit = await caches.open(OFFLINE_CACHE).then((c) => c.match(`/player/hors-ligne/${encodeURIComponent(id)}`)).catch(() => null);
  if (!hit) return fetch(req).catch(() => Response.error()); // lecture interrompue (changement de titre) : erreur réseau ordinaire
  const blob = await hit.blob(); const type = hit.headers.get('Content-Type') || 'audio/mpeg'; const size = blob.size;
  const range = /bytes=(\d*)-(\d*)/.exec(req.headers.get('Range') || '');
  if (!range) return new Response(blob, { status: 200, headers: { 'Content-Type': type, 'Content-Length': String(size), 'Accept-Ranges': 'bytes' } });
  let start; let end;
  if (range[1] === '') { start = Math.max(0, size - Number(range[2] || 0)); end = size - 1; } else { start = Number(range[1]); end = range[2] ? Math.min(Number(range[2]), size - 1) : size - 1; }
  if (start >= size || start > end) return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${size}` } });
  return new Response(blob.slice(start, end + 1), { status: 206, headers: { 'Content-Type': type, 'Content-Length': String(end - start + 1), 'Content-Range': `bytes ${start}-${end}/${size}`, 'Accept-Ranges': 'bytes' } });
}

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin === self.location.origin && url.pathname === '/api/playlists/stream') {
    // Liste pas encore chargée (service worker qui démarre) : on vérifie sur l'appareil. Sinon : seulement les morceaux gardés.
    if (keptIds === null || keptIds.has(url.searchParams.get('id') || '')) e.respondWith(offlineStream(req, url));
    return;
  }
  if (url.origin === self.location.origin && url.pathname === '/api/playlists/art') { e.respondWith(artResponse(req)); return; }
  if (!isShell(url)) return; // musique, pochettes, API : directement au serveur
  if (req.mode === 'navigate' && url.searchParams.has('connexion')) return; // « Se reconnecter » : toujours le serveur
  // Pages du lecteur : toutes servies par la même page. Fichiers versionnés (?v=) : tels quels depuis l'appareil.
  // Le reste : le serveur s'il répond vite, sinon la version gardée (réseau absent ou trop lent : l'application s'ouvre quand même).
  const key = req.mode === 'navigate' ? '/player' : req;
  e.respondWith(url.searchParams.has('v') ? cacheFirst(req) : fastNetwork(req, key));
});
