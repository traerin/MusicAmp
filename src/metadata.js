/**
 * Résolution de métadonnées pour la route /api/metadata.
 *
 * Trois entrées possibles, essayées dans cet ordre :
 *   1. `url`  : lien YouTube / Deezer / Spotify / autre plateforme de streaming
 *   2. `id`   : identifiant direct (UUID MusicBrainz ou id Deezer)
 *   3. texte  : `q`, ou `artist` + `title`/`album`
 *
 * Chaque fonction renvoie un objet « métadonnées » ou lève une HttpError.
 */
const axios = require('axios');
const config = require('./config');
const { log } = require('./logger');
const { safeGet } = require('./security');
const { cleanVideoNames } = require('./trackNames');
const {
  HttpError, isUuid, yearOf, decodeHtmlEntities, getCachedCoverUrl, proxyPreviewUrl, pickCover
} = require('./helpers');

// =============================================================================
// 1. À PARTIR D'UNE URL
// =============================================================================
//
// Chaque plateforme a sa fonction `fromXxx(url)` qui renvoie { source, id, title, artist, cover, platform }
// (ou null si le lien n'est pas le sien / illisible). `fromUrl` choisit la bonne d'après le nom de domaine.
// L'accueil en fait une recherche « artiste titre » ; pour un lien d'artiste, titre = artiste = son nom.

/** En-têtes d'un navigateur (certains sites refusent les requêtes sans User-Agent). */
const BROWSER_HEADERS = {
  'User-Agent': `${config.BROWSER_USER_AGENT} AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36`,
  'Accept-Language': 'fr-FR,fr;q=0.9,en;q=0.8'
};

const hostOf = (url) => { try { return new URL(url).hostname.toLowerCase(); } catch (e) { return ''; } };
const isHost = (url, ...domains) => { const h = hostOf(url); return domains.some((d) => h === d || h.endsWith(`.${d}`)); };

/** Retire « (Official Video) », « [HD] », « (Lyrics) »… d'un titre YouTube : ces mots faussent la recherche. */
const NOISE = /\s*[(\[][^)\]]*\b(official|officiel|video|vidéo|clip|lyrics?|paroles|audio|visuali[sz]er|hd|hq|4k|remaster(ed)?)\b[^)\]]*[)\]]/gi;
const cleanVideoTitle = (title) => title.replace(NOISE, '').replace(/\s{2,}/g, ' ').trim() || title;

/** Retire le nom du site que les pages ajoutent à leur titre (« … - YouTube Music », « … on Apple Music »…). */
const SITE_SUFFIX = /\s*(?:[-–|·]\s*|\bon\s+)(?:YouTube Music|YouTube|Apple Music|TIDAL|Tidal|Qobuz|Spotify|Deezer|Bandcamp|Shazam)\s*$/i;
const stripSiteName = (title) => title.replace(SITE_SUFFIX, '').trim();

/** Récupère une page web (HTML) avec des en-têtes de navigateur ; cookies de consentement pour YouTube. */
async function fetchHtml(url, extraHeaders = {}) {
  // safeGet : seules les adresses de sites musicaux connus sont suivies (pas de requête vers le réseau interne)
  const { data } = await safeGet(url, { headers: { ...BROWSER_HEADERS, ...extraHeaders }, timeout: 10000, maxContentLength: 5 * 1024 * 1024 });
  return typeof data === 'string' ? data : '';
}

/** Valeur d'une balise <meta property|name="…" content="…"> (quel que soit l'ordre des attributs). */
function metaContent(html, ...names) {
  for (const name of names) {
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const m = html.match(new RegExp(`<meta[^>]+(?:property|name)=["']${escaped}["'][^>]*content=["']([^"']*)["']`, 'i'))
      || html.match(new RegExp(`<meta[^>]+content=["']([^"']*)["'][^>]*(?:property|name)=["']${escaped}["']`, 'i'));
    if (m && m[1]) return decodeHtmlEntities(m[1]);
  }
  return null;
}

/** Données schema.org (JSON-LD) d'une page : { name, artist } d'un morceau, album ou artiste, si présentes. */
function jsonLdMusic(html) {
  const blocks = [...html.matchAll(/<script[^>]+type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)];
  for (const [, raw] of blocks) {
    try {
      const parsed = JSON.parse(raw);
      const nodes = Array.isArray(parsed) ? parsed : [parsed, ...(parsed['@graph'] || [])];
      const node = nodes.find((n) => /^Music(Recording|Album|Group|Playlist)$/.test([].concat(n?.['@type'] || []).join(',')));
      if (!node?.name) continue;

      const by = node.byArtist || node.author;
      const artist = [].concat(by || []).map((a) => (typeof a === 'string' ? a : a?.name)).filter(Boolean)[0] || '';
      const inAlbum = [].concat(node.inAlbum || [])[0];
      const album = typeof inAlbum === 'string' ? inAlbum : (inAlbum?.name || '');
      return {
        name: decodeHtmlEntities(node.name), artist: decodeHtmlEntities(artist), album: decodeHtmlEntities(album),
        isArtist: /MusicGroup/.test(node['@type'])
      };
    } catch (e) { /* bloc illisible : on passe au suivant */ }
  }
  return null;
}

// --- YouTube / YouTube Music -------------------------------------------------

/** Identifiant de vidéo (11 caractères) d'un lien YouTube : watch?v=, youtu.be/, shorts/, embed/, live/. */
function youTubeVideoId(url) {
  try {
    const u = new URL(url);
    if (u.hostname === 'youtu.be') return u.pathname.slice(1).slice(0, 11);
    const fromPath = u.pathname.match(/^\/(?:shorts|embed|live|v)\/([\w-]{11})/);
    return u.searchParams.get('v') || fromPath?.[1] || null;
  } catch (e) { return null; }
}

/** YouTube / YouTube Music : vidéo (API oEmbed) ou album / artiste / playlist (balises de la page). */
async function fromYouTube(url) {
  if (!isHost(url, 'youtube.com', 'youtu.be', 'youtube-nocookie.com')) return null;

  const isMusic = isHost(url, 'music.youtube.com');
  const platform = isMusic ? 'youtubemusic' : 'youtube';
  const videoId = youTubeVideoId(url);

  if (videoId && /^[\w-]{11}$/.test(videoId)) {
    try {
      const { data } = await axios.get('https://www.youtube.com/oembed', {
        params: { url: `https://www.youtube.com/watch?v=${videoId}`, format: 'json' }, timeout: 10000
      });

      // Sur YouTube Music l'auteur est « Nom de l'artiste - Topic ».
      // Sur YouTube classique l'artiste est dans le titre de la vidéo (« Artiste - Titre (Official Video) ») : on le sépare du titre.
      // Le nom de la chaîne n'est PAS l'artiste (label, compte de partage…), sauf pour les chaînes « … - Topic ».
      const names = cleanVideoNames(data.title || '', data.author_name || '');
      const channelArtist = isMusic && data.author_name ? data.author_name.replace(/ - Topic$/, '').trim() : '';
      const artist = names.artist || channelArtist;
      const title = names.title || cleanVideoTitle(data.title || '');
      return { source: 'youtube', id: videoId, title, artist, cover: data.thumbnail_url, platform };
    } catch (err) {
      return { source: 'youtube', id: videoId, title: `Vidéo YouTube (${videoId})`, artist: '', platform };
    }
  }

  // Album (playlist?list=OLAK…, browse/MPRE…), artiste (channel/UC…), playlist : pas d'API, on lit la page.
  try {
    const html = await fetchHtml(url, { Cookie: 'CONSENT=YES+1; SOCS=CAI' }); // évite la page de consentement européenne
    const title = metaContent(html, 'og:title', 'twitter:title');
    if (!title) return null;
    return { source: 'youtube', id: url, title: stripSiteName(title), artist: '', cover: metaContent(html, 'og:image'), platform };
  } catch (err) {
    log(`⚠️ Erreur de lecture de la page YouTube ${url}: ${err.message}`);
    return null;
  }
}

// --- Deezer ------------------------------------------------------------------

/** Deezer : lien vers un morceau, album, artiste ou playlist (y compris les liens courts link.deezer.com). */
async function fromDeezer(url) {
  if (!isHost(url, 'deezer.com', 'deezer.page.link')) return null;

  let fullUrl = url;
  if (!/deezer\.com\/(?:[a-z]{2}(?:-[a-z]{2})?\/)?(track|album|artist|playlist)\/\d+/.test(url)) {
    // Lien court : on suit la redirection pour retrouver la vraie adresse
    try {
      const res = await safeGet(url, { headers: BROWSER_HEADERS, timeout: 10000, maxContentLength: 1024 * 1024 });
      fullUrl = res.request?.res?.responseUrl || url;
    } catch (err) { return null; }
  }

  const match = fullUrl.match(/deezer\.com\/(?:[a-z]{2}(?:-[a-z]{2})?\/)?(track|album|artist|playlist)\/(\d+)/);
  if (!match) return null;

  const [, kind, deezerId] = match;
  const { data } = await axios.get(`https://api.deezer.com/${kind}/${deezerId}`);
  if (data.error) return null;

  return {
    source: 'deezer',
    id: String(data.id),
    title: data.title || data.name,
    artist: kind === 'artist' ? data.name : (data.artist?.name || data.creator?.name || 'Artiste inconnu'),
    album: kind === 'album' ? data.title : (data.album?.title || null),
    cover: getCachedCoverUrl(
      pickCover(data, ['cover_xl', 'cover_big', 'picture_xl']) || pickCover(data.album, ['cover_xl', 'cover_big'])
    ),
    platform: 'deezer'
  };
}

// --- Spotify -----------------------------------------------------------------

/** Passe un lien « spotify:track:ID » ou open.spotify.com/intl-fr/track/ID?si=… à la forme https://open.spotify.com/<type>/<id>. */
function normalizeSpotifyUrl(url) {
  const uri = url.match(/^spotify:(track|album|artist|playlist):(\w+)/);
  if (uri) return { kind: uri[1], url: `https://open.spotify.com/${uri[1]}/${uri[2]}` };

  const m = url.match(/spotify\.com\/(?:intl-[a-z]+\/)?(track|album|artist|playlist)\/(\w+)/);
  return m ? { kind: m[1], url: `https://open.spotify.com/${m[1]}/${m[2]}` } : null;
}

/** Artiste et titre lus dans la page « embed » de Spotify (données JSON __NEXT_DATA__), plus fiable que la page normale. */
async function spotifyFromEmbed(norm) {
  const html = await fetchHtml(`https://open.spotify.com/embed/${norm.kind}/${norm.url.split('/').pop()}`);
  const raw = html.match(/<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/)?.[1];
  if (!raw) return null;

  const data = JSON.parse(raw);
  const entity = data?.props?.pageProps?.state?.data?.entity || data?.props?.pageProps?.state?.data;
  if (!entity) return null;

  const title = entity.name || entity.title;
  const artist = entity.artists?.[0]?.name || (entity.subtitle || '').split(',')[0].trim();
  const cover = entity.coverArt?.sources?.slice(-1)[0]?.url || entity.visualIdentity?.image?.slice(-1)[0]?.url || null;
  return title ? { title, artist, cover } : null;
}

/**
 * Spotify : on cherche le titre ET l'artiste (l'API oEmbed ne donne que le titre).
 * Sources essayées dans l'ordre : page « embed », balises de la page (og:title + og:description « Artiste · … »),
 * puis oEmbed en dernier recours (titre seul).
 */
async function fromSpotify(url) {
  if (!isHost(url, 'spotify.com', 'spotify.link') && !url.startsWith('spotify:')) return null;

  const norm = normalizeSpotifyUrl(url);
  const cleanUrl = norm?.url || url;
  const result = (title, artist, cover) => ({ source: 'spotify', id: cleanUrl, title, artist, cover: cover || null, platform: 'spotify' });
  const wantsArtist = norm && (norm.kind === 'track' || norm.kind === 'album');

  let found = null; // meilleur résultat obtenu jusqu'ici (peut manquer l'artiste)

  if (norm) {
    try {
      const embed = await spotifyFromEmbed(norm);
      if (embed) found = result(embed.title, norm.kind === 'artist' ? embed.title : embed.artist, embed.cover);
    } catch (err) { log(`⚠️ Page embed Spotify illisible (${err.message})`); }
  }

  if (!found || (wantsArtist && !found.artist)) {
    try {
      const html = await fetchHtml(cleanUrl);
      const title = metaContent(html, 'og:title');
      if (title) {
        const description = (metaContent(html, 'og:description') || '').replace(/^.*?\bon Spotify\.\s*/i, '');
        const first = description.split('·')[0].trim();
        const artist = norm?.kind === 'artist' ? stripSiteName(title) : (wantsArtist ? first : '');
        found = result(stripSiteName(title), found?.artist || artist, found?.cover || metaContent(html, 'og:image'));
      }
    } catch (err) { log(`⚠️ Page Spotify illisible (${err.message})`); }
  }

  if (found) return found;

  try {
    const { data } = await axios.get('https://open.spotify.com/oembed', { params: { url: cleanUrl }, timeout: 10000 });
    if (data?.title) return result(data.title, '', data.thumbnail_url);
  } catch (err) {
    log(`⚠️ Erreur oEmbed Spotify pour l'URL ${url}: ${err.message}`);
  }
  return null;
}

// --- Apple Music -------------------------------------------------------------

/** Apple Music : ids lus dans l'adresse (…/album/nom/123?i=456 = morceau 456 de l'album 123), détails via l'API iTunes. */
async function fromAppleMusic(url) {
  if (!isHost(url, 'music.apple.com', 'itunes.apple.com', 'geo.music.apple.com')) return null;

  try {
    const u = new URL(url);
    const country = u.pathname.match(/^\/([a-z]{2})\//)?.[1] || 'fr';
    const trackId = u.searchParams.get('i');
    const pathId = u.pathname.match(/\/(?:id)?(\d+)\/?$/)?.[1];
    const id = trackId || pathId;

    if (id) {
      const { data } = await axios.get('https://itunes.apple.com/lookup', { params: { id, country }, timeout: 10000 });
      const item = data?.results?.[0];
      if (item) {
        const isArtist = item.wrapperType === 'artist';
        return {
          source: 'apple',
          id: String(id),
          title: isArtist ? item.artistName : (item.trackName || item.collectionName),
          artist: item.artistName || '',
          album: item.wrapperType === 'track' ? item.collectionName : null,
          cover: item.artworkUrl100 ? item.artworkUrl100.replace('100x100bb', '600x600bb') : null,
          platform: 'apple'
        };
      }
    }
  } catch (err) {
    log(`⚠️ Erreur API iTunes pour ${url}: ${err.message}`);
  }
  return fromOpenGraph(url, 'apple');
}

// --- Tidal, Qobuz et autres (lecture de la page) -----------------------------

/**
 * Dernier recours : données schema.org (JSON-LD) de la page, sinon balises OpenGraph.
 * Utilisé pour Tidal, Qobuz, et pour Apple Music si l'API iTunes ne répond pas.
 */
async function fromOpenGraph(url, forcedPlatform) {
  let platform = forcedPlatform || 'streaming';
  if (!forcedPlatform) {
    if (isHost(url, 'apple.com')) platform = 'apple';
    else if (isHost(url, 'tidal.com')) platform = 'tidal';
    else if (isHost(url, 'qobuz.com')) platform = 'qobuz';
  }

  try {
    const html = await fetchHtml(url);

    const ld = jsonLdMusic(html);
    if (ld) {
      return {
        source: platform, id: url, title: ld.name, artist: ld.isArtist ? ld.name : ld.artist,
        cover: metaContent(html, 'og:image'), platform
      };
    }

    const title = metaContent(html, 'og:title', 'twitter:title');
    if (title) {
      return { source: platform, id: url, title: stripSiteName(title), artist: '', cover: metaContent(html, 'og:image'), platform };
    }
  } catch (err) {
    log(`⚠️ Erreur de lecture de la page ${url}: ${err.message}`);
  }
  return null;
}

// --- Bandcamp ----------------------------------------------------------------

/**
 * Bandcamp : les pages de morceau et d'album contiennent des données schema.org (JSON-LD) avec l'artiste (« byArtist ») et le titre.
 * Sinon, le titre de la page est de la forme « Titre, by Artiste ».
 * Seuls les sous-domaines bandcamp.com sont lus (un site à nom de domaine personnalisé doit être ajouté dans Réglages).
 */
async function fromBandcamp(url) {
  if (!isHost(url, 'bandcamp.com')) return null;

  // En-têtes plus complets : Bandcamp refuse parfois les requêtes qui ressemblent trop à un robot
  const extra = {
    Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
    'Accept-Encoding': 'gzip, deflate',
    'Upgrade-Insecure-Requests': '1',
    'Sec-Fetch-Dest': 'document',
    'Sec-Fetch-Mode': 'navigate',
    'Sec-Fetch-Site': 'none'
  };

  let lastError = null;
  for (const headers of [{}, extra]) {
    try {
      const html = await fetchHtml(url, headers);
      const cover = metaContent(html, 'og:image');

      const ld = jsonLdMusic(html);
      if (ld && !ld.isArtist && ld.artist) {
        return { source: 'bandcamp', id: url, title: ld.name, artist: ld.artist, album: ld.album || null, cover, platform: 'bandcamp' };
      }

      const title = metaContent(html, 'og:title', 'twitter:title');
      const m = title && title.match(/^(.+),\s+by\s+(.+)$/i);
      if (m) return { source: 'bandcamp', id: url, title: m[1].trim(), artist: m[2].trim(), cover, platform: 'bandcamp' };
      if (title) return { source: 'bandcamp', id: url, title: stripSiteName(title), artist: '', cover, platform: 'bandcamp' };
      lastError = new Error('page lue mais sans titre reconnaissable');
    } catch (err) {
      lastError = new Error(err.response ? `HTTP ${err.response.status}` : err.message);
    }
  }
  log(`⚠️ Erreur de lecture de la page Bandcamp ${url}: ${lastError?.message}`);

  // Dernier recours : le titre se déduit de l'adresse (…/track/seven-elements), la recherche se fait dessus
  try {
    const slug = new URL(url).pathname.match(/^\/(?:track|album)\/([^/?#]+)/)?.[1];
    const title = slug ? decodeURIComponent(slug).replace(/[-_]+/g, ' ').trim() : '';
    if (title) {
      log(`ℹ️ Bandcamp : titre déduit de l'adresse (« ${title} »), la page n'a pas pu être lue.`);
      return { source: 'bandcamp', id: url, title, artist: '', cover: null, platform: 'bandcamp' };
    }
  } catch (e) { /* adresse illisible */ }
  return null;
}

// --- Shazam ------------------------------------------------------------------

/** Adresse finale d'un lien court (shz.am/t123… -> shazam.com/track/123…) ; chaque redirection reste soumise à la liste des sites autorisés. */
async function finalUrlOf(url) {
  const response = await safeGet(url, { headers: BROWSER_HEADERS, timeout: 10000, maxContentLength: 5 * 1024 * 1024 });
  return response.request?.res?.responseUrl || url;
}

/**
 * Shazam : l'identifiant du morceau (…/track/123456789/nom-du-morceau) donne artiste, titre, album et pochette via l'API que
 * le site utilise lui-même ; à défaut, données schema.org (JSON-LD) ou titre de la page (« Titre by Artiste »).
 * Les liens courts shz.am sont suivis.
 */
async function fromShazam(url) {
  if (!isHost(url, 'shazam.com', 'shz.am')) return null;

  try {
    let pageUrl = url;
    if (isHost(url, 'shz.am')) pageUrl = await finalUrlOf(url);

    const trackId = new URL(pageUrl).pathname.match(/\/(?:track|song)\/(\d+)/)?.[1];
    if (trackId) {
      try {
        const { data } = await axios.get(`https://www.shazam.com/discovery/v5/fr/FR/web/-/track/${trackId}`, {
          params: { shazamapiversion: 'v3', video: 'v3' }, headers: BROWSER_HEADERS, timeout: 10000
        });
        if (data?.title && data?.subtitle) {
          const albumRow = (data.sections || []).flatMap((s) => s.metadata || []).find((row) => /^(album|álbum)$/i.test(row.title || ''));
          return {
            source: 'shazam', id: trackId, title: data.title, artist: data.subtitle, album: albumRow?.text || null,
            cover: data.images?.coverarthq || data.images?.coverart || null, platform: 'shazam'
          };
        }
      } catch (err) {
        log(`⚠️ API Shazam indisponible pour ${trackId} (${err.message}), lecture de la page.`);
      }
    }

    // Repli : la page elle-même
    const html = await fetchHtml(pageUrl);
    const cover = metaContent(html, 'og:image');
    const ld = jsonLdMusic(html);
    if (ld && !ld.isArtist && ld.artist) {
      return { source: 'shazam', id: trackId || pageUrl, title: ld.name, artist: ld.artist, album: ld.album || null, cover, platform: 'shazam' };
    }
    const title = stripSiteName(metaContent(html, 'og:title', 'twitter:title') || '');
    const m = title.match(/^(.+)\s+by\s+(.+)$/i);
    if (m) return { source: 'shazam', id: trackId || pageUrl, title: m[1].trim(), artist: m[2].trim(), cover, platform: 'shazam' };
    if (title) return { source: 'shazam', id: trackId || pageUrl, title, artist: '', cover, platform: 'shazam' };
  } catch (err) {
    log(`⚠️ Erreur de lecture du lien Shazam ${url}: ${err.message}`);
  }
  return null;
}

/** Choisit la bonne plateforme d'après le domaine du lien. */
async function fromUrl(url) {
  let parsed = null;
  try { parsed = new URL(url); } catch (e) { /* pas une adresse */ }
  if (!parsed || !/^https?:$/.test(parsed.protocol)) {
    log(`⚠️ /api/metadata : « ${String(url).slice(0, 120)} » n'est pas une adresse web (http/https).`);
    throw new HttpError(400, 'Ce texte n\'est pas un lien web : colle une adresse complète commençant par https://');
  }

  const result = (await fromYouTube(url))
    || (await fromDeezer(url))
    || (await fromSpotify(url))
    || (await fromAppleMusic(url))
    || (await fromBandcamp(url))
    || (await fromShazam(url))
    || (await fromOpenGraph(url));

  if (!result) {
    log(`⚠️ /api/metadata : aucune information lisible sur ${parsed.hostname} (voir les erreurs de lecture juste au-dessus).`);
    throw new HttpError(400, 'Impossible de récupérer les métadonnées de cette URL. Veuillez vérifier le lien.');
  }
  return result;
}

// =============================================================================
// 2. À PARTIR D'UN IDENTIFIANT
// =============================================================================

async function fromId(id, type) {
  // --- MusicBrainz ---
  if (isUuid(id)) {
    const entity = type === 'album' ? 'release' : 'recording';
    const { data } = await axios.get(
      `https://musicbrainz.org/ws/2/${entity}/${id}?inc=artists+releases+media&fmt=json`,
      { headers: config.MUSICBRAINZ_HEADERS }
    );

    const release = data.releases?.[0];
    return {
      source: 'musicbrainz',
      id: data.id,
      title: data.title,
      artist: data['artist-credit']?.[0]?.name || 'Artiste inconnu',
      album: release?.title || null,
      year: yearOf(data.date) || yearOf(release?.date),
      cover: release ? getCachedCoverUrl(`https://coverartarchive.org/release/${release.id}/front-500`) : null
    };
  }

  // --- Deezer ---
  const { data } = await axios.get(`https://api.deezer.com/${type === 'album' ? 'album' : 'track'}/${id}`);
  if (data.error) throw new HttpError(404, 'Métadonnées introuvables sur Deezer');

  return {
    source: 'deezer',
    id: String(data.id),
    title: data.title,
    artist: data.artist?.name || 'Artiste inconnu',
    album: type === 'album' ? data.title : (data.album?.title || null),
    year: yearOf(data.release_date),
    cover: getCachedCoverUrl(pickCover(data, ['cover_xl', 'cover_big']) || pickCover(data.album, ['cover_xl', 'cover_big'])),
    bpm: data.bpm || null,
    isrc: data.isrc || null,
    upc: data.upc || null
  };
}

// =============================================================================
// 3. À PARTIR D'UN TEXTE
// =============================================================================

async function fromText({ q, artist, title, album }, type) {
  const searchQuery = q || [artist, title || album].filter(Boolean).join(' ');
  if (!searchQuery.trim()) {
    throw new HttpError(400, 'Paramètre de recherche manquant (url, id, q, ou combination artist/title)');
  }

  const { data } = await axios.get(`https://api.deezer.com/search/${type === 'album' ? 'album' : 'track'}`, {
    params: { q: searchQuery, limit: 1 }
  });

  const item = data.data?.[0];
  if (!item) throw new HttpError(404, 'Aucune métadonnée trouvée');

  return {
    source: 'deezer',
    id: String(item.id),
    title: item.title,
    artist: item.artist?.name || 'Artiste inconnu',
    album: type === 'album' ? item.title : (item.album?.title || null),
    cover: getCachedCoverUrl(pickCover(item, ['cover_xl', 'cover_big']) || pickCover(item.album, ['cover_xl', 'cover_big'])),
    preview: proxyPreviewUrl(item.preview)
  };
}

// =============================================================================

/** Point d'entrée : choisit la bonne stratégie selon les paramètres reçus. */
async function resolveMetadata(params) {
  const { id, url, type = 'track' } = params;
  if (url) return fromUrl(url);
  if (id) return fromId(id, type);
  return fromText(params, type);
}

module.exports = { resolveMetadata };
