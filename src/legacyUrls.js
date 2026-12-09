/**
 * Anciennes adresses françaises (avant la 2.1) → adresses anglaises, les mêmes dans toutes les langues.
 *
 * Les favoris, liens partagés et raccourcis d'écran d'accueil restent valables : redirection permanente (301) vers la
 * nouvelle adresse, paramètres compris (`onglet` → `tab`, `tri` → `sort`, onglets « titres » et « artistes »).
 * Le lecteur fait la même correspondance de son côté (legacyPlayerUrl dans public/player/player.js) quand il s'ouvre
 * sans réseau, depuis son service worker : garder les deux tables identiques.
 *
 * Ne concerne que des pages. Les clés internes du stockage hors ligne du lecteur (« /player/hors-ligne/<id> ») ne
 * sont pas des adresses de pages et ne changent pas : les changer ferait perdre la musique gardée sur les appareils.
 */
const PLAYER = { recherche: 'search', bibliotheque: 'library', 'hors-ligne': 'offline', artiste: 'artist', catalogue: 'catalog', statistiques: 'stats', nouveautes: 'new-releases', 'sur-mesure': 'custom', recommandes: 'recommended', diagnostic: 'diagnostics' };
const LIB_TABS = { titres: 'tracks', artistes: 'artists' };
const LITE = { 'telechargements.html': 'downloads.html', 'reglages.html': 'settings.html', 'artiste.html': 'artist.html', 'echecs.html': 'failures.html', 'outils.html': 'tools.html' };

/** Nouvelle adresse (chemin + paramètres), ou null si l'adresse est déjà à jour. `search` : « ?… » ou vide. */
function legacyUrl(pathname, search = '') {
  let path = pathname;
  let m;
  // (« /player/hors-ligne/<id> » : clé du stockage hors ligne, jamais une page : pas touchée)
  if ((m = /^\/player\/([^/]+)(?:\/([^/]+))?\/?$/.exec(pathname)) && PLAYER[m[1]] && !(m[1] === 'hors-ligne' && m[2])) {
    const sub = m[2] ? `/${m[1] === 'catalogue' && m[2] === 'artiste' ? 'artist' : m[2]}` : '';
    path = `/player/${PLAYER[m[1]]}${sub}`;
  } else if ((m = /^\/outils(\/.*)?$/.exec(pathname))) {
    path = `/tools${m[1] || ''}`;
  } else if ((m = /^\/lite\/([^/]+)$/.exec(pathname)) && LITE[m[1]]) {
    path = `/lite/${LITE[m[1]]}`;
  }
  const q = new URLSearchParams(search);
  let changed = path !== pathname;
  if (path.startsWith('/player')) {
    if (q.has('onglet')) { const v = q.get('onglet'); q.delete('onglet'); q.set('tab', LIB_TABS[v] || v); changed = true; }
    if (q.has('tri')) { const v = q.get('tri'); q.delete('tri'); q.set('sort', v); changed = true; }
  }
  if (!changed) return null;
  const qs = q.toString();
  return `${path}${qs ? `?${qs}` : ''}`;
}

/** À brancher avant les pages et les fichiers statiques. Seulement GET/HEAD : rien d'autre ne visait ces pages. */
function registerLegacyRedirects(app) {
  app.use((req, res, next) => {
    if ((req.method !== 'GET' && req.method !== 'HEAD') || req.path.startsWith('/api')) return next();
    const q = req.originalUrl.includes('?') ? req.originalUrl.slice(req.originalUrl.indexOf('?')) : '';
    const to = legacyUrl(req.path, q);
    if (!to) return next();
    res.redirect(301, to);
  });
}

/**
 * Anciennes pages légères (noms français, avant la 2.1) restées sur le disque après une mise à jour par copie de fichiers :
 * supprimées au démarrage. Seulement ces cinq fichiers, et seulement si la page qui les remplace est bien là. Leurs
 * adresses restent valables (redirection ci-dessus). Renvoie les noms supprimés.
 */
function removeObsoleteLitePages(publicDir) {
  const fs = require('fs');
  const path = require('path');
  const dir = path.join(publicDir, 'lite');
  const removed = [];
  for (const [old, now] of Object.entries(LITE)) {
    const from = path.join(dir, old);
    try {
      if (fs.existsSync(from) && fs.existsSync(path.join(dir, now))) { fs.unlinkSync(from); removed.push(old); }
    } catch (e) { /* fichier en lecture seule : la redirection suffit */ }
  }
  return removed;
}

module.exports = { legacyUrl, registerLegacyRedirects, removeObsoleteLitePages };
