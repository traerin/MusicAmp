/**
 * Lecteur d'extraits audio global (barre fixe en bas de la page).
 *
 * API publique : window.PreviewPlayer
 *   - playTrack({ url, fallbackUrl?, lastResortUrl?, title, artist, album?, cover?, duration?, query?, type?, meta?, inLibrary? })
 *     fallbackUrl : HLS refusé, ou (morceau de la bibliothèque) format illisible par le navigateur ;
 *     inLibrary : morceau déjà dans la bibliothèque, boutons de téléchargement masqués
 *   - renderTrackCoverHtml(track, coverUrl, artistName) : miniature + bouton lecture pour les vues album/artiste
 *
 * Tout élément portant l'attribut data-play-track='{...JSON...}' lance la lecture au clic
 * (voir le gestionnaire délégué en bas de fichier) : plus besoin de onclick="" dans le HTML.
 *
 * Dépend de : common.js (MusicUI), hls.js (lecture des flux SoundCloud), download-toast.js (boutons .btn-download).
 */
(function () {
  const { escapeHtml } = MusicUI;

  /** Icône de disque affichée quand aucune pochette n'est connue. */
  const NOTE_ICON = (size) =>
    `data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='${size}' height='${size}' viewBox='0 0 24 24' fill='none' stroke='%2394a3b8' stroke-width='2'%3E%3Cpath d='M9 18V5l12-2v13'%3E%3C/path%3E%3Ccircle cx='6' cy='18' r='3'%3E%3C/circle%3E%3Ccircle cx='18' cy='16' r='3'%3E%3C/circle%3E%3C/svg%3E`;

  const QUALITY_MODES = ['greater', 'exact', 'lower'];

  const audio = new Audio();
  let currentTrack = null;
  let hlsInstance = null;

  // Volume mémorisé d'une visite à l'autre
  try {
    const saved = localStorage.getItem('preview_volume');
    audio.volume = saved !== null ? parseFloat(saved) : 0.8;
  } catch (e) {
    audio.volume = 0.8;
  }

  /** Flux HLS (SoundCloud) : nécessite hls.js, contrairement aux MP3 de Deezer. */
  const isHlsUrl = (url) => /\.m3u8|hls/.test(url);

  /** secondes → « m:ss » */
  function formatTime(secs) {
    if (secs === Infinity) return '–:––'; // durée inconnue (morceau converti à la volée)
    if (isNaN(secs)) return '0:00';
    const s = Math.floor(secs % 60);
    return `${Math.floor(secs / 60)}:${s < 10 ? '0' : ''}${s}`;
  }

  // ===========================================================================
  // INTERFACE DE LA BARRE
  // ===========================================================================

  /** Boutons de téléchargement verticaux (PC) : Lossless / 320k / 128k. */
  const DESKTOP_BUTTONS = {
    greater: { label: I18N.t('common.lossless'), title: I18N.t('site.dl_lossless_2'), colors: 'bg-indigo-600 hover:bg-indigo-500 text-onink' },
    exact: { label: '320k', title: I18N.t('site.dl_320kbps_2'), colors: 'bg-emerald-600 hover:bg-emerald-500 text-onacc' },
    lower: { label: '128k', title: I18N.t('site.dl_320kbps'), colors: 'bg-slate-800 hover:bg-slate-700 text-slate-300 border border-slate-700' }
  };

  function desktopButtonsHtml() {
    return QUALITY_MODES.map((mode) => {
      const b = DESKTOP_BUTTONS[mode];
      return `<button type="button" id="dl-pc-${mode}" class="btn-download px-1.5 py-0.5 ${b.colors} font-medium rounded text-[10px] transition text-center cursor-pointer" data-quality-mode="${mode}" title="${b.title}">${b.label}</button>`;
    }).join('');
  }

  /** Construit la barre (une seule fois). */
  function createPlayerUI() {
    const playerEl = document.getElementById('global-preview-player');
    if (!playerEl || playerEl.querySelector('#player-play-btn')) return;

    // --dock-h : hauteur de la barre quand elle est visible (les notifications et la console de l'éditeur se placent d'après
    // elle). Les boutons ronds du bas (téléchargements, « Remonter en haut ») gardent leur taille.
    if (window.ResizeObserver) {
      new ResizeObserver(() => {
        const h = playerEl.classList.contains('hidden') ? 0 : Math.round(playerEl.getBoundingClientRect().height);
        if (h) document.documentElement.style.setProperty('--dock-h', h + 'px');
        else document.documentElement.style.removeProperty('--dock-h');
      }).observe(playerEl);
    }

    playerEl.innerHTML = `
      <!-- Croix en haut à droite : ferme la barre et arrête la lecture -->
      <button type="button" id="player-close-btn" class="player-close-btn" aria-label="${I18N.ta('site.close_the_player')}" title="${I18N.ta('common.close')}">
        <i class="fa-solid fa-xmark"></i>
      </button>

      <div class="player-container flex items-center justify-between w-full h-full px-4 gap-4">
        <!-- Pochette + titre -->
        <div class="player-track-info flex items-center gap-3 min-w-[180px] max-w-[250px]">
          <img id="player-cover" src="" alt="${I18N.ta('site.cover')}" class="player-cover-img w-12 h-12 object-cover rounded flex-shrink-0" />
          <div class="player-text overflow-hidden">
            <div id="player-title" class="player-title text-white font-medium text-sm truncate">--</div>
            <div id="player-artist" class="player-artist text-zinc-400 text-xs truncate">--</div>
          </div>
        </div>

        <!-- Lecture + barre de progression -->
        <div class="player-controls flex flex-col items-center justify-center gap-1.5 flex-grow max-w-xl h-full">
          <div class="flex items-center gap-4">
            <button id="player-play-btn" class="player-btn-main text-onacc text-lg" aria-label="${I18N.ta('site.play_pause')}">
              <i class="fa-solid fa-play"></i>
            </button>
          </div>
          <div class="player-progress-container flex items-center gap-2 w-full text-xs text-zinc-400">
            <span id="player-current-time" class="player-time">0:00</span>
            <input type="range" id="player-progress" class="player-progress-bar w-full h-1.5 bg-zinc-700 rounded-lg appearance-none accent-emerald-500 cursor-pointer" min="0" max="100" value="0" />
            <span id="player-duration" class="player-time">0:00</span>
          </div>
        </div>

        <!-- PC : boutons de téléchargement + volume -->
        <div class="player-volume-container flex items-center gap-3 min-w-[120px] justify-end">
          <div id="player-desktop-downloads" class="hidden md:flex flex-col gap-0.5">${desktopButtonsHtml()}</div>
          <div class="hidden md:block h-8 w-[1px] bg-zinc-700"></div>
          <div class="hidden md:flex items-center gap-2">
            <button type="button" id="player-volume-btn" class="player-btn text-slate-400 hover:text-white w-4 text-xs focus:outline-none cursor-pointer" title="${I18N.ta('common.mute')}">
              <i class="fa-solid fa-volume-high"></i>
            </button>
            <input type="range" id="player-volume" class="player-volume-bar accent-emerald-500 cursor-pointer w-16 md:w-20" min="0" max="1" step="0.01" value="${audio.volume}" />
          </div>
        </div>

        <!-- Mobile : un seul bouton qui ouvre un menu (géré par common.js) -->
        <div class="relative flex md:hidden items-center ml-auto track-dl-dropdown">
          <button id="player-mobile-download-btn" type="button" class="btn-track-dl-toggle player-btn text-zinc-300 hover:text-white p-2 text-base focus:outline-none cursor-pointer" title="${I18N.ta('common.download')}">
            <i class="fa-solid fa-download"></i>
          </button>
          <div id="player-mobile-menu" class="track-dl-menu hidden absolute bottom-full right-0 mb-2 w-48 bg-zinc-900 border border-zinc-700 rounded-lg shadow-xl py-1 z-50 text-xs">
            ${QUALITY_MODES.map((mode) => MusicUI.menuItemHtml(mode, `id="dl-mob-${mode}" data-quality-mode="${mode}"`)).join('')}
          </div>
        </div>
      </div>
    `;

    playerEl.querySelector('#player-play-btn').addEventListener('click', () => {
      if (!currentTrack) return;
      if (audio.paused) audio.play(); else audio.pause();
    });

    playerEl.querySelector('#player-close-btn').addEventListener('click', closePlayer);

    playerEl.querySelector('#player-progress').addEventListener('input', (e) => {
      // Pas de saut dans un flux converti à la volée (durée inconnue du navigateur)
      if (Number.isFinite(audio.duration) && audio.duration) audio.currentTime = (e.target.value / 100) * audio.duration;
    });

    const volumeSlider = playerEl.querySelector('#player-volume');
    const volumeBtn = playerEl.querySelector('#player-volume-btn');
    let volumeBeforeMute = audio.volume > 0 ? audio.volume : 0.8; // valeur rétablie au 2e clic sur l'icône

    function refreshVolumeIcon() {
      const icon = volumeBtn.querySelector('i');
      icon.className = 'fa-solid ' + (audio.volume === 0 ? 'fa-volume-xmark' : (audio.volume < 0.5 ? 'fa-volume-low' : 'fa-volume-high'));
      volumeBtn.title = audio.volume === 0 ? I18N.t('site.unmute') : I18N.t('common.mute');
    }

    volumeSlider.addEventListener('input', (e) => {
      audio.volume = parseFloat(e.target.value);
      if (audio.volume > 0) volumeBeforeMute = audio.volume;
      refreshVolumeIcon();
      try { localStorage.setItem('preview_volume', audio.volume); } catch (err) { /* stockage indisponible */ }
    });

    // Clic sur l'icône : coupe le son (volume 0), un second clic remet le volume d'avant
    volumeBtn.addEventListener('click', () => {
      if (audio.volume > 0) {
        volumeBeforeMute = audio.volume;
        audio.volume = 0;
      } else {
        audio.volume = volumeBeforeMute;
      }
      volumeSlider.value = audio.volume;
      refreshVolumeIcon();
    });
    refreshVolumeIcon();
  }

  // ===========================================================================
  // ÉTAT DE LECTURE
  // ===========================================================================

  /** Durée totale : celle du fichier, ou (flux converti à la volée, sans durée) celle connue du morceau, ou Infinity. */
  const totalDuration = () => (Number.isFinite(audio.duration) ? audio.duration : (currentTrack && Number(currentTrack.duration) > 0 ? Number(currentTrack.duration) : Infinity));

  audio.addEventListener('timeupdate', () => {
    const progressBar = document.getElementById('player-progress');
    if (!progressBar || !audio.duration) return;

    const total = totalDuration();
    const pct = Number.isFinite(total) ? Math.min(100, (audio.currentTime / total) * 100) : 0;
    progressBar.value = pct || 0;
    progressBar.style.background = `linear-gradient(to right, rgb(var(--acc-600)) ${pct}%, rgb(var(--n-600)) ${pct}%)`;

    const timeCur = document.getElementById('player-current-time');
    const timeDur = document.getElementById('player-duration');
    if (timeCur) timeCur.textContent = formatTime(audio.currentTime);
    if (timeDur) timeDur.textContent = formatTime(total);
  });

  audio.addEventListener('play', () => updateButtonsState(true));
  audio.addEventListener('pause', () => updateButtonsState(false));
  audio.addEventListener('ended', () => {
    updateButtonsState(false);
    const progressBar = document.getElementById('player-progress');
    if (progressBar) progressBar.value = 0;
  });

  // Si le chargement d'un extrait échoue (serveur ou CDN momentanément indisponible), on réessaie une fois
  let retriedTrack = null;
  audio.addEventListener('error', () => {
    const track = currentTrack;
    if (!track || hlsInstance) return;
    // Morceau de la bibliothèque dans un format que le navigateur ne lit pas (ALAC, AIFF…) : version convertie en MP3
    if (track.fallbackUrl && !track.usedFallback) {
      track.usedFallback = true;
      // Version convertie par le serveur en flux HLS (Plex) ; si elle échoue, dernier recours : lastResortUrl
      if (isHlsUrl(track.fallbackUrl) && typeof Hls !== 'undefined' && Hls.isSupported()) {
        playHls({ ...track, url: track.fallbackUrl, fallbackUrl: track.lastResortUrl || null });
        return;
      }
      audio.src = track.fallbackUrl; // HLS lu directement par Safari / iPhone, ou version MP3
      playAudio('version convertie');
      return;
    }
    if (retriedTrack === track) return;

    retriedTrack = track;
    setTimeout(() => {
      if (currentTrack !== track) return; // l'utilisateur est passé à autre chose
      audio.src = track.url;
      playAudio('nouvel essai');
    }, 800);
  });

  /** Adresse de l'extrait portée par un bouton de lecture (lue une fois puis gardée). */
  function buttonTrackUrl(btn) {
    if (btn._trackUrl === undefined) {
      try { btn._trackUrl = JSON.parse(btn.dataset.playTrack).url || ''; } catch (e) { btn._trackUrl = ''; }
    }
    return btn._trackUrl;
  }

  /**
   * Met à jour l'icône lecture/pause de la barre et de tous les boutons de lecture de la page
   * (accueil, album, artiste) : seul le bouton du morceau en cours passe en « pause » pendant la lecture.
   */
  function updateButtonsState(isPlaying) {
    const playIcon = document.querySelector('#player-play-btn i');
    if (playIcon) playIcon.className = isPlaying ? 'fa-solid fa-pause' : 'fa-solid fa-play';

    document.querySelectorAll('[data-play-track]').forEach((btn) => {
      const isCurrent = !!currentTrack && buttonTrackUrl(btn) === currentTrack.url;
      btn.classList.toggle('is-active', isCurrent);
      btn.classList.toggle('is-playing', isCurrent && isPlaying);

      const icon = btn.querySelector('i');
      if (icon) {
        icon.classList.toggle('fa-pause', isCurrent && isPlaying);
        icon.classList.toggle('fa-play', !(isCurrent && isPlaying));
      }
    });
  }

  // Les boutons affichés après coup (défilement infini, changement de vue) reprennent l'état en cours
  let refreshTimer = null;
  new MutationObserver(() => {
    clearTimeout(refreshTimer);
    refreshTimer = setTimeout(() => updateButtonsState(!audio.paused), 50);
  }).observe(document.documentElement, { childList: true, subtree: true });

  // ===========================================================================
  // LECTURE D'UN EXTRAIT
  // ===========================================================================

  /** Lecture simple ; une interruption volontaire (AbortError) n'est pas une erreur. */
  function playAudio(label) {
    audio.play().catch((e) => {
      if (e.name !== 'AbortError') console.error(`Erreur lecture (${label}) :`, e);
    });
  }

  /** Lecture d'un flux HLS via hls.js, avec repli sur `fallbackUrl` (Deezer) si SoundCloud refuse la clé. */
  function playHls(data) {
    hlsInstance = new Hls({
      enableWorker: true,
      lowLatencyMode: true,
      // Les clés de chiffrement SoundCloud passent par notre proxy (CORS)
      xhrSetup(xhr, url) {
        // Sauf notre propre serveur (dont le manifeste /api/soundcloud/preview : son adresse contient « soundcloud.com »)
        const isOwnServer = url.startsWith('/') || url.startsWith(location.origin);
        if (!isOwnServer && (url.includes('soundcloud.com') || url.includes('/key/'))) {
          xhr.open('GET', `/api/proxy/hls-key?url=${encodeURIComponent(url)}`, true);
        }
      }
    });

    hlsInstance.loadSource(data.url);
    hlsInstance.attachMedia(audio);
    hlsInstance.on(Hls.Events.MANIFEST_PARSED, () => playAudio(I18N.t('site.hls')));

    const hls = hlsInstance;
    let mediaRecoveries = 0;

    hls.on(Hls.Events.ERROR, (event, err) => {
      if (hlsInstance !== hls) return; // lecteur déjà arrêté ou remplacé : on ignore les erreurs tardives (« aborted »…)
      console.error(`Erreur HLS [Type: ${err.type}, Details: ${err.details}]`, err);

      // Flux inutilisable (clé ou manifeste refusés, erreur fatale) : on abandonne pour ne pas boucler.
      const unusable = err.details === 'keyLoadError' || err.details === 'manifestLoadError' ||
        (err.fatal && err.type !== Hls.ErrorTypes.MEDIA_ERROR);
      if (unusable) {
        hls.destroy();
        hlsInstance = null;
        if (data.fallbackUrl) {
          console.warn('Flux HLS illisible. Basculement sur la version de repli...');
          audio.src = data.fallbackUrl;
          playAudio('repli');
        } else {
          console.warn('Flux HLS illisible et aucune version de repli disponible.');
        }
        return;
      }

      if (err.fatal) {
        if (mediaRecoveries++ < 1) hls.recoverMediaError();
        else { hls.destroy(); hlsInstance = null; }
      }
    });
  }

  /** Donne aux 6 boutons de téléchargement de la barre (3 PC + 3 mobile) les infos du titre en cours. */
  function updateDownloadButtons(data) {
    const query = data.query || `${data.artist || ''} ${data.title || ''}`.trim();
    const meta = data.meta || {
      title: data.title,
      artist: data.artist,
      album: data.album,
      cover: data.cover,
      duration: data.duration
    };

    // Un set (mix) ne se télécharge pas via Soulseek : on masque les boutons de qualité (le téléchargement direct est sur la carte)
    // Morceau déjà dans la bibliothèque (outil Playlists, historique) : rien à télécharger non plus
    const hideDownloads = data.isSet || data.inLibrary ? 'none' : '';
    const desktopDownloads = document.getElementById('player-desktop-downloads');
    const mobileDownloads = document.querySelector('#global-preview-player .track-dl-dropdown');
    if (desktopDownloads) desktopDownloads.style.display = hideDownloads;
    if (mobileDownloads) mobileDownloads.style.display = hideDownloads;

    document.querySelectorAll('#global-preview-player .btn-download').forEach((btn) => {
      btn.setAttribute('data-query', query);
      btn.setAttribute('data-type', data.type || 'track');
      btn.setAttribute('data-meta', JSON.stringify(meta));
    });
  }

  /**
   * Arrête la musique et masque la barre. Un nouveau clic sur un bouton d'extrait
   * la ré-affiche (playTrack) et relance la lecture normalement.
   */
  function closePlayer() {
    audio.pause();
    if (hlsInstance) {
      hlsInstance.destroy();
      hlsInstance = null;
    }
    audio.removeAttribute('src');
    audio.load(); // libère le flux en cours

    currentTrack = null;
    updateButtonsState(false);

    // Remise à zéro de l'affichage (progression, temps, menu mobile)
    const progressBar = document.getElementById('player-progress');
    if (progressBar) {
      progressBar.value = 0;
      progressBar.style.background = '';
    }
    document.getElementById('player-current-time').textContent = '0:00';
    document.getElementById('player-duration').textContent = '0:00';
    document.getElementById('player-mobile-menu')?.classList.add('hidden');

    document.getElementById('global-preview-player')?.classList.add('hidden');
  }

  function playTrack(data) {
    if (!data || !data.url) return;

    createPlayerUI();
    document.getElementById('global-preview-player')?.classList.remove('hidden');

    currentTrack = data;
    updateDownloadButtons(data);

    if (hlsInstance) {
      hlsInstance.destroy();
      hlsInstance = null;
    }

    if (isHlsUrl(data.url) && typeof Hls !== 'undefined' && Hls.isSupported()) {
      playHls(data);
    } else {
      // MP3 classique, ou HLS natif (Safari)
      audio.src = data.url;
      playAudio('natif');
    }

    const coverImg = document.getElementById('player-cover');
    coverImg.onerror = () => { coverImg.onerror = null; coverImg.src = NOTE_ICON(44); }; // pochette introuvable : la note
    coverImg.src = data.cover || NOTE_ICON(44);
    document.getElementById('player-title').textContent = data.title || I18N.t('common.unknown_title');
    document.getElementById('player-artist').textContent = data.artist || I18N.t('common.unknown_artist');
  }

  // ===========================================================================
  // MINIATURE + BOUTON LECTURE (vues album / artiste)
  // ===========================================================================

  /**
   * Choisit l'extrait à lire parmi tous les champs possibles de la piste :
   * SoundCloud (HLS) en priorité, la version Deezer servant de repli.
   */
  function pickPreviewUrls(track) {
    const candidates = [
      track.soundcloud_preview, track.preview_soundcloud,
      track.deezer_preview, track.preview_deezer,
      track.preview, track.preview_url
    ].filter((url) => typeof url === 'string' && url.trim());

    const hls = candidates.find(isHlsUrl);
    const mp3 = candidates.find((url) => !isHlsUrl(url));
    const primary = hls || mp3 || candidates[0] || '';

    return { primary, fallback: primary === hls ? (mp3 || '') : '' };
  }

  function renderTrackCoverHtml(track, coverUrl, artistName) {
    if (!track) return '';

    const { primary, fallback } = pickPreviewUrls(track);
    const cover = coverUrl || track.album?.cover_medium || NOTE_ICON(40);
    const title = track.title || I18N.t('common.unknown_title');
    const artist = artistName || track.artist?.name || I18N.t('common.unknown_artist');

    // Données lues par le gestionnaire de clic délégué (data-play-track)
    const playData = {
      url: primary,
      fallbackUrl: fallback,
      title,
      artist,
      album: typeof track.album === 'string' ? track.album : (track.albumTitle || ''),
      cover,
      duration: track.duration,
      query: `${artist} - ${title}`
    };

    return `
      <div class="track-cover-container">
        <img src="${escapeHtml(cover)}" class="track-cover-img" alt="${I18N.ta('common.cover')}" />
        ${primary ? `
          <button class="preview-play-btn"
                  data-preview-url="${escapeHtml(primary)}"
                  data-play-track="${escapeHtml(JSON.stringify(playData))}"
                  title="${I18N.ta('common.play_a_preview')}">
            <i class="fa-solid fa-play"></i>
          </button>` : ''}
      </div>`;
  }

  window.PreviewPlayer = { playTrack, renderTrackCoverHtml };

  // Clic sur n'importe quel bouton de lecture de la page
  document.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-play-track]');
    if (!btn) return;

    e.preventDefault();
    e.stopPropagation();
    try {
      const data = JSON.parse(btn.dataset.playTrack);
      // Même morceau que celui en cours : le bouton sert de pause / reprise
      if (currentTrack && data.url === currentTrack.url) {
        if (audio.paused) playAudio('reprise'); else audio.pause();
      } else {
        playTrack(data);
      }
    } catch (err) {
      console.error('Données de lecture invalides :', err);
    }
  });

  document.addEventListener('DOMContentLoaded', createPlayerUI);
})();
