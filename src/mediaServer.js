/**
 * Serveur multimédia d'un profil de bibliothèque : Plex, Jellyfin ou Navidrome, au choix pour chaque profil.
 * Le reste de l'application passe par ici et n'a pas à savoir lequel est utilisé :
 *   - nom à afficher, serveur configuré ou non ;
 *   - bibliothèques de musique (choix de la bibliothèque d'un profil) ;
 *   - playlists (liste, ajout de fichiers) ;
 *   - scan et « scan en cours ? » (utilisés par postProcess.js, qui regroupe et rattrape les scans de la même façon pour les deux).
 */
const axios = require('axios');
const config = require('./config');
const plexPlaylists = require('./plexPlaylists');
const jellyfin = require('./jellyfin');
const emby = require('./emby');
const navidrome = require('./navidrome');

const SERVERS = Object.freeze(['plex', 'jellyfin', 'emby', 'navidrome']);
const LABELS = Object.freeze({ plex: 'Plex', jellyfin: 'Jellyfin', emby: 'Emby', navidrome: 'Navidrome' });
/** Jellyfin et Emby : même famille d'API (src/mediaBrowser.js), même code partout ; mbOf(server) rend son module. */
const MEDIA_BROWSER = Object.freeze({ jellyfin, emby });
const isMediaBrowser = (server) => Object.prototype.hasOwnProperty.call(MEDIA_BROWSER, server);
const mbOf = (server) => MEDIA_BROWSER[server] || null;

/** 'plex', 'jellyfin', 'emby' ou 'navidrome' (tout le reste, ancien profil compris, vaut Plex). */
const normalize = (server) => (SERVERS.includes(server) ? server : 'plex');
const serverOf = (profile) => normalize(profile && profile.server);
const labelOf = (server) => LABELS[normalize(server)];

// --- Plex : scan (inchangé, repris de postProcess.js) ---
const plexBase = () => String(config.PLEX_URL).replace(/\/+$/, '');

const BACKENDS = {
  plex: {
    label: 'Plex',
    isConfigured: () => Boolean(config.PLEX_URL && config.PLEX_TOKEN),
    envHint: 'PLEX_URL / PLEX_TOKEN',
    requestScan: (sectionId) => axios.get(`${plexBase()}/library/sections/${sectionId}/refresh`, { params: { 'X-Plex-Token': config.PLEX_TOKEN }, timeout: 15000 }),
    /** Plex est-il en train de scanner cette bibliothèque ? (null si on ne sait pas) */
    async isScanning(sectionId) {
      try {
        const { data } = await axios.get(`${plexBase()}/library/sections`, { params: { 'X-Plex-Token': config.PLEX_TOKEN }, headers: { Accept: 'application/json' }, timeout: 10000 });
        const section = (data?.MediaContainer?.Directory || []).find((d) => String(d.key) === String(sectionId));
        return section ? Boolean(section.refreshing) : null;
      } catch (err) {
        return null;
      }
    },
    listMusicSections: () => plexPlaylists.listMusicSections(),
    listPlaylists: () => plexPlaylists.listPlaylists(),
    addFilesToPlaylist: (files, target) => plexPlaylists.addFilesToPlaylist(files, target)
  },
  jellyfin: {
    label: 'Jellyfin',
    isConfigured: () => jellyfin.isConfigured(),
    envHint: 'JELLYFIN_URL / JELLYFIN_API_KEY',
    requestScan: (libraryId) => jellyfin.requestScan(libraryId),
    isScanning: (libraryId) => jellyfin.isScanning(libraryId),
    listMusicSections: () => jellyfin.listMusicSections(),
    listPlaylists: () => jellyfin.listPlaylists(),
    addFilesToPlaylist: (files, target) => jellyfin.addFilesToPlaylist(files, target)
  },
  emby: {
    label: 'Emby',
    isConfigured: () => emby.isConfigured(),
    envHint: 'EMBY_URL / EMBY_API_KEY',
    requestScan: (libraryId) => emby.requestScan(libraryId),
    isScanning: (libraryId) => emby.isScanning(libraryId),
    listMusicSections: () => emby.listMusicSections(),
    listPlaylists: () => emby.listPlaylists(),
    addFilesToPlaylist: (files, target) => emby.addFilesToPlaylist(files, target)
  },
  navidrome: {
    label: 'Navidrome',
    isConfigured: () => navidrome.isConfigured(),
    envHint: 'NAVIDROME_URL / NAVIDROME_USER / NAVIDROME_PASSWORD',
    // Navidrome scanne toutes ses bibliothèques à la fois : l'identifiant de bibliothèque est ignoré
    requestScan: () => navidrome.requestScan(),
    isScanning: () => navidrome.isScanning(),
    listMusicSections: () => navidrome.listMusicSections(),
    listPlaylists: () => navidrome.listPlaylists(),
    addFilesToPlaylist: (files, target) => navidrome.addFilesToPlaylist(files, target)
  }
};

const backend = (server) => BACKENDS[normalize(server)];
const isConfigured = (server) => backend(server).isConfigured();

/** Identifiant de bibliothèque valide pour ce serveur (Plex : numéro ; Jellyfin : GUID sans tirets) ; '' sinon. */
function cleanLibraryId(server, value) {
  const raw = String(value ?? '').trim();
  if (isMediaBrowser(normalize(server))) return mbOf(normalize(server)).normId(raw);
  if (normalize(server) === 'navidrome') return navidrome.normId(raw);
  return /^\d{1,9}$/.test(raw) ? raw : '';
}

/**
 * État des serveurs pour l'interface : { plex: { label, configured }, jellyfin: { … }, navidrome: { …, realPath } }.
 * realPath (Navidrome) : vérification des chemins réels (voir navidrome.js).
 */
function statusView() {
  const out = Object.fromEntries(SERVERS.map((s) => [s, { label: LABELS[s], configured: isConfigured(s) }]));
  out.navidrome.realPath = navidrome.realPathStatus();
  return out;
}

module.exports = { SERVERS, LABELS, normalize, serverOf, labelOf, backend, isConfigured, cleanLibraryId, statusView, isMediaBrowser, mbOf };
