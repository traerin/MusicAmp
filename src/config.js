/**
 * Configuration centrale : variables d'environnement, chemins et constantes.
 *
 * Tout ce qui peut changer d'une machine à l'autre (URLs, clés, dossiers) est
 * lu ici, une seule fois. Les autres modules importent simplement `config`.
 */
const path = require('path');

const env = process.env;

module.exports = {
  PORT: env.PORT || 3000,

  // --- Sécurité (voir security.js) ---
  AUTH_USER: (env.AUTH_USER || '').trim(),         // identifiant de connexion (vide = pas d'authentification)
  AUTH_PASSWORD: env.AUTH_PASSWORD || '',          // mot de passe de connexion
  // Récupération d'accès (mot de passe oublié) : tant que AUTH_RESET=true, les identifiants enregistrés dans la page
  // Réglages sont IGNORÉS (pas effacés) et seuls AUTH_USER / AUTH_PASSWORD du docker-compose servent. Voir SECURITY.md.
  AUTH_RESET: /^(1|true|oui|yes)$/i.test(String(env.AUTH_RESET || '').trim()),
  AUTH_SECRET: env.AUTH_SECRET || '',              // secret qui signe les défis anti-robot de la page de connexion (optionnel : sinon créé automatiquement et gardé dans data/settings.json). Les sessions, elles, sont enregistrées dans data/sessions.json
  // true : jamais de site sans connexion, quoi qu'il arrive aux réglages (site sur Internet). false : sans mot de passe accepté d'emblée (chez soi).
  // Vide : une installation neuve le demande dans l'assistant, une ancienne ne change pas. Voir SECURITY.md, section 3.
  AUTH_REQUIRED: /^(1|true|oui|yes)$/i.test(String(env.AUTH_REQUIRED || '').trim()),
  AUTH_OPTIONAL: /^(0|false|non|no)$/i.test(String(env.AUTH_REQUIRED || '').trim()),
  // « Se souvenir de moi » : durée d'une session, en jours (1 à 365)
  SESSION_DAYS: Math.min(365, Math.max(1, Math.round(Number(env.SESSION_DAYS)) || 90)),
  TRUST_PROXY: env.TRUST_PROXY || '',              // ex. « 1 » derrière un reverse proxy (pour voir la vraie IP des visiteurs)
  CSP_ENFORCE: env.CSP_ENFORCE !== 'false',        // politique CSP bloquante par défaut ; CSP_ENFORCE=false : seulement signaler (console du navigateur)
  PROXY_ALLOWED_HOSTS: (env.PROXY_ALLOWED_HOSTS || '').split(',').map((h) => h.trim().toLowerCase()).filter(Boolean),
  TELEGRAM_ALLOWED_CHAT_IDS: (env.TELEGRAM_ALLOWED_CHAT_IDS || '').split(',').map((id) => id.trim()).filter(Boolean),

  // --- Soulseek (slskd) ---
  SLSKD_URL: env.SLSKD_URL || 'http://172.17.0.1:5030',
  SLSKD_API_KEY: (env.SLSKD_API_KEY || '').trim(),

  // --- Plex (scan de bibliothèque après import) ---
  PLEX_URL: env.PLEX_URL || '',
  PLEX_TOKEN: env.PLEX_TOKEN || '',
  PLEX_SECTION_ID: env.PLEX_SECTION_ID || '4',

  // --- Jellyfin (même rôle que Plex : scan après import, playlists), au choix à la place de Plex ---
  MEDIA_SERVER: ['jellyfin', 'emby', 'navidrome'].includes(env.MEDIA_SERVER) ? env.MEDIA_SERVER : 'plex', // serveur du profil « Par défaut (.env) »
  JELLYFIN_URL: env.JELLYFIN_URL || '',
  JELLYFIN_API_KEY: env.JELLYFIN_API_KEY || '',
  JELLYFIN_LIBRARY_ID: env.JELLYFIN_LIBRARY_ID || '',
  JELLYFIN_USER_ID: env.JELLYFIN_USER_ID || '', // utilisateur propriétaire des playlists (vide = premier administrateur)

  // --- Emby (même rôle et même fonctionnement que Jellyfin : voir src/mediaBrowser.js) ---
  EMBY_URL: env.EMBY_URL || '',
  EMBY_API_KEY: env.EMBY_API_KEY || '',
  EMBY_LIBRARY_ID: env.EMBY_LIBRARY_ID || '',
  EMBY_USER_ID: env.EMBY_USER_ID || '', // utilisateur propriétaire des playlists (vide = premier administrateur)

  // --- Navidrome (même rôle, par l'API Subsonic ; les playlists appartiennent à ce compte) ---
  NAVIDROME_URL: env.NAVIDROME_URL || '',
  NAVIDROME_USER: env.NAVIDROME_USER || '',
  NAVIDROME_PASSWORD: env.NAVIDROME_PASSWORD || '',
  NAVIDROME_LIBRARY_ID: env.NAVIDROME_LIBRARY_ID || '',

  // --- SoundCloud : client_id optionnel (sinon récupéré automatiquement) ---
  SOUNDCLOUD_CLIENT_ID: env.SOUNDCLOUD_CLIENT_ID || null,

  // --- Dossiers ---
  DOWNLOADS_DIR: env.DOWNLOADS_DIR || '/NAS/downloads', // où slskd dépose les fichiers
  MUSIC_DIR: env.MUSIC_DIR || '/NAS/Musique',           // bibliothèque finale
  BEETS_CONFIG: env.BEETS_CONFIG || '/app/beets-config.yaml', // dans Docker : /app ; sans Docker : chemin du beets-config.yaml (voir la page d'installation)
  PUBLIC_DIR: path.join(__dirname, '../public'),
  // Pochettes gardées sur le serveur : dans data/ (conservé par les mises à jour, comme le reste des données).
  // Avant : src/cache/covers, perdu à chaque mise à jour du conteneur → Plex devait refaire toutes les pochettes.
  COVER_CACHE_DIR: env.COVER_CACHE_DIR || path.join(path.dirname(env.SETTINGS_FILE || path.join(__dirname, '..', 'data', 'settings.json')), 'covers'),
  OLD_COVER_CACHE_DIR: path.join(__dirname, 'cache', 'covers'),

  // --- Téléchargements ---
  DOWNLOAD_TIMEOUT_MS: 90 * 1000,          // inactivité max d'un transfert avant échec
  BLACKLIST_DURATION_MS: 30 * 60 * 1000,   // durée de bannissement d'un peer fautif
  WATCHER_INTERVAL_MS: 5000,               // fréquence de surveillance des transferts
  RETRY_DELAY_MS: 10 * 1000,               // délai avant de relancer une recherche infructueuse
  MAX_PEER_QUEUE: 50,                      // on ignore les peers avec plus de fichiers en attente
  FALLBACK_PEER_QUEUE: 500,                // si RIEN d'autre n'est trouvé, on accepte des peers avec une file plus longue (jusqu'à ce nombre)
  AUDIO_EXTENSIONS: ['.mp3', '.flac', '.m4a', '.aac', '.ogg'],

  // --- En-têtes HTTP envoyés aux API externes ---
  BROWSER_USER_AGENT: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)',
  MUSICBRAINZ_HEADERS: { 'User-Agent': 'MusicAutomationApp/1.0.0 ( contact@example.com )' }
};
