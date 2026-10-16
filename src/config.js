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
  AUTH_SECRET: env.AUTH_SECRET || '',              // secret des cookies de session (optionnel : sinon créé automatiquement et gardé dans data/settings.json)
  TRUST_PROXY: env.TRUST_PROXY || '',              // ex. « 1 » derrière un reverse proxy (pour voir la vraie IP des visiteurs)
  CSP_ENFORCE: env.CSP_ENFORCE === 'true',         // true : la politique CSP bloque au lieu de seulement signaler
  PROXY_ALLOWED_HOSTS: (env.PROXY_ALLOWED_HOSTS || '').split(',').map((h) => h.trim().toLowerCase()).filter(Boolean),
  TELEGRAM_ALLOWED_CHAT_IDS: (env.TELEGRAM_ALLOWED_CHAT_IDS || '').split(',').map((id) => id.trim()).filter(Boolean),

  // --- Soulseek (slskd) ---
  SLSKD_URL: env.SLSKD_URL || 'http://172.17.0.1:5030',
  SLSKD_API_KEY: (env.SLSKD_API_KEY || '').trim(),

  // --- Plex (scan de bibliothèque après import) ---
  PLEX_URL: env.PLEX_URL || '',
  PLEX_TOKEN: env.PLEX_TOKEN || '',
  PLEX_SECTION_ID: env.PLEX_SECTION_ID || '4',

  // --- SoundCloud : client_id optionnel (sinon récupéré automatiquement) ---
  SOUNDCLOUD_CLIENT_ID: env.SOUNDCLOUD_CLIENT_ID || null,

  // --- Dossiers ---
  DOWNLOADS_DIR: env.DOWNLOADS_DIR || '/NAS/downloads', // où slskd dépose les fichiers
  MUSIC_DIR: env.MUSIC_DIR || '/NAS/Musique',           // bibliothèque finale
  BEETS_CONFIG: env.BEETS_CONFIG || '/app/beets-config.yaml', // dans Docker : /app ; sans Docker : chemin du beets-config.yaml (voir la page d'installation)
  PUBLIC_DIR: path.join(__dirname, '../public'),
  COVER_CACHE_DIR: path.join(__dirname, 'cache', 'covers'),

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
