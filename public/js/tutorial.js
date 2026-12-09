/**
 * Tutoriel pas à pas : trois tours guidés, un par page (Accueil et menu, Téléchargements, Import). Chaque étape met une
 * zone de la page en lumière (le reste est assombri) et l'explique dans une bulle, avec « Précédent », « Suivant » et « Passer ».
 * Pas de tour pour les Réglages (chaque bloc a déjà son explication) ni pour les Logs (la page se comprend d'elle-même).
 *
 * Quand : chaque tour s'ouvre tout seul à la première visite de sa page après l'assistant d'installation (le serveur le dit :
 * GET /api/tutorial), puis plus jamais tout seul une fois terminé ou fermé (POST /api/tutorial/done { tour }). Relançable à
 * tout moment depuis Réglages › Apparence (« Revoir le tutoriel » : window.Tutorial.start('home' | 'downloads' | 'import')).
 * Une installation existante (mise à jour) ne les voit pas d'elle-même.
 *
 * Une zone absente ou cachée (profil unique, écran de téléphone…) est simplement sautée. Sur téléphone, les liens de
 * l'en-tête sont dans le menu du bas : une seule étape les présente. Clavier : → / Entrée (suivant), ← (précédent),
 * Échap (fermer). Site normal seulement (pas la version légère).
 */
(function () {
  'use strict';

  const MOBILE = window.matchMedia('(max-width: 639px)');
  const PAD = 8; // marge autour de la zone mise en lumière (px)

  const appName = () => ((document.getElementById('app-name') || {}).textContent || I18N.t('common.musicamp')).trim() || I18N.t('common.musicamp');
  let serverName = I18N.t('tour.your_media_server');

  const visible = (el) => {
    if (!el || !el.isConnected) return false;
    const st = getComputedStyle(el);
    if (st.display === 'none' || st.visibility === 'hidden') return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  };
  const q = (sel) => () => document.querySelector(sel);

  /**
   * Étapes. target : fonction qui renvoie l'élément à mettre en lumière (ou rien : bulle au centre).
   * only : 'desktop' / 'mobile' pour une étape propre à un format d'écran.
   */
  const HOME_STEPS = [
    {
      title: () => `${I18N.t('tour.welcome_to_x', appName())}`,
      text: () => I18N.t('tour.a_quick_tour_of_the_essentials')
    },
    {
      // Pastille d'état et bouton « Veille » ensemble
      target: () => (document.getElementById('status-badge') || {}).parentElement,
      title: () => I18N.t('tour.the_soulseek_connection'),
      text: () => I18N.t('tour.here_the_status_of_the_connection')
    },
    {
      target: q('#text-input-container'),
      title: () => I18N.t('common.search'),
      text: () => I18N.t('tour.type_an_artist_an_album_or')
    },
    {
      target: q('#sources-row'),
      title: () => I18N.t('tour.platforms'),
      text: () => I18N.t('tour.choose_which_platforms_the_searches_run')
    },
    {
      target: () => (document.querySelector('[data-type="all"]') || {}).parentElement,
      title: () => I18N.t('tour.albums_or_tracks'),
      text: () => I18N.t('tour.shows_only_albums_or_tracks_in')
    },
    {
      target: () => (document.getElementById('sf-toggle') || {}).parentElement,
      title: () => I18N.t('tour.advanced_search_and_electronic_mode'),
      text: () => I18N.t('tour.to_be_more_precise_artist_album')
    },
    {
      title: () => I18N.t('common.download'),
      text: () => I18N.t('tour.choose_the_quality_of_your_download')
    },
    {
      target: q('#profile-switch'),
      title: () => I18N.t('common.library_profile'),
      text: () => I18N.t('tour.you_have_several_libraries_choose_here')
    },
    {
      only: 'desktop',
      target: q('#app-header .nav-desktop a[href="/download"]'),
      title: () => I18N.t('common.downloads'),
      text: () => I18N.t('tour.every_step_of_your_downloads_from')
    },
    {
      only: 'desktop',
      target: q('#app-header .nav-desktop a[href="/import"]'),
      title: () => I18N.t('common.import'),
      text: () => I18N.t('tour.here_you_can_download_in_batches')
    },
    {
      only: 'desktop',
      target: q('#app-header .nav-desktop a[href="/tools"]'),
      title: () => I18N.t('common.tools'),
      text: () => I18N.t('tour.looking_after_your_library_duplicates_split')
    },
    {
      only: 'desktop',
      target: q('#app-header .nav-desktop a[href="/player"]'),
      title: () => I18N.t('common.player'),
      // Sans serveur multimédia (voir common.js) : le lecteur attend qu'on en branche un
      text: () => (document.documentElement.dataset.library === 'none' ? I18N.t('tour.player_needs_media_server') : `${I18N.t('tour.to_listen_to_your_x_library', serverName)}`)
    },
    {
      only: 'desktop',
      target: q('#settings-link'),
      title: () => I18N.t('common.settings'),
      text: () => I18N.t('tour.libraries_plex_jellyfin_or_navidrome_appearance')
    },
    {
      only: 'desktop',
      target: q('#theme-toggle'),
      title: () => I18N.t('tour.light_dark_or_auto'),
      text: () => I18N.t('tour.each_click_switches_from_light_to')
    },
    {
      only: 'mobile',
      target: q('#mnav-btn'),
      title: () => I18N.t('tour.the_menu'),
      text: () => I18N.t('tour.everything_else_is_here_downloads_progress')
    },
    {
      title: () => I18N.t('tour.let_s_go'),
      text: () => I18N.t('tour.start_your_first_search_enjoy')
    }
  ];

  const DOWNLOADS_STEPS = [
    {
      target: () => (document.getElementById('tab-btn-downloads') || {}).parentElement,
      title: () => I18N.t('common.downloads'),
      text: () => I18N.t('tour.two_tabs_what_s_coming_and')
    },
    {
      target: q('#tab-downloads [data-section="downloads"]'),
      title: () => I18N.t('common.in_progress'),
      text: () => I18N.t('tour.each_album_or_track_in_progress')
    },
    {
      target: q('#tab-downloads [data-section="history"]'),
      title: () => I18N.t('common.history'),
      text: () => I18N.t('tour.what_arrived_and_was_filed_in')
    },
    {
      target: q('#tab-btn-failures'),
      title: () => I18N.t('common.failures'),
      text: () => I18N.t('tour.what_wasn_t_found_or_didn')
    }
  ];

  const IMPORT_STEPS = [
    {
      target: () => (document.getElementById('tabbtn-list') || {}).parentElement,
      title: () => I18N.t('common.import'),
      text: () => I18N.t('tour.to_request_a_lot_at_once')
    },
    {
      target: q('#tabbtn-list'),
      title: () => I18N.t('common.import_from_a_list'),
      text: () => I18N.t('tour.paste_a_list_one_line_one')
    },
    {
      target: q('#tabbtn-sources'),
      title: () => I18N.t('common.playlists_and_sets'),
      text: () => I18N.t('tour.paste_the_link_of_a_playlist')
    },
    {
      target: q('#tabbtn-upload'),
      title: () => I18N.t('common.send_files'),
      text: () => `${I18N.t('tour.your_own_tracks_or_album_folders', serverName)}`
    }
  ];

  const TOOLS_STEPS = [
    {
      target: q('#tl-tabs'),
      title: () => I18N.t('common.tools'),
      text: () => I18N.t('tour.tools_are_grouped_by_purpose_playlists')
    },
    {
      target: () => document.querySelector('#tl-cards .tl-card'),
      title: () => I18N.t('tour.one_card_one_tool'),
      text: () => I18N.t('tour.each_card_says_what_it_does')
    },
    {
      only: 'desktop',
      target: q('#tl-console'),
      title: () => I18N.t('tour.tracking'),
      text: () => I18N.t('tour.what_the_running_tool_is_doing')
    },
    {
      target: () => document.querySelector('#tl-tabs [data-group="diag"]'),
      title: () => I18N.t('common.diagnostics'),
      text: () => I18N.t('tour.to_understand_a_problem_search_sources')
    },
    {
      target: q('.dl-tabs a[href="/log"]'),
      title: () => I18N.t('common.logs'),
      text: () => I18N.t('tour.the_app_s_detailed_log_to')
    }
  ];

  // Lecteur (/player) : ouvert tout seul à sa première ouverture, y compris sur une installation existante
  // Ordinateur ou téléphone : la zone affichée (la mise en page du lecteur ne bascule pas au même seuil que le site)
  const pq = (desk, mob) => () => { const d = document.querySelector(desk); return visible(d) ? d : document.querySelector(mob); };
  const phone = () => visible(document.getElementById('tabs'));
  const PLAYER_STEPS = [
    {
      title: () => I18N.t('tour.welcome_to_the_player'),
      text: () => I18N.t('tour.your_library_to_listen_to_here')
    },
    {
      target: pq('#side .side-nav', '#tabs'),
      title: () => I18N.t('tour.getting_around'),
      text: () => phone()
        ? I18N.t('tour.at_the_bottom_home_search_your')
        : I18N.t('tour.home_search_your_library_music_kept')
    },
    {
      target: q('#view section[data-row]'),
      title: () => I18N.t('tour.home'),
      text: () => I18N.t('tour.recently_played_recommendations_mixes_new_releas')
    },
    {
      target: q('#side .side-head'),
      title: () => I18N.t('common.your_playlists'),
      text: () => I18N.t('tour.the_creates_a_playlist_or_a')
    },
    {
      target: () => { const b = document.getElementById('bar'); return b && !b.classList.contains('is-empty') ? b : null; },
      title: () => I18N.t('tour.playback'),
      text: () => phone()
        ? I18N.t('tour.the_track_playing_tap_it_to')
        : I18N.t('tour.play_shuffle_repeat_queue_sleep_timer')
    },
    {
      target: q('#theme-btn'),
      title: () => I18N.t('tour.light_or_dark'),
      text: () => I18N.t('tour.switch_modes_in_one_click_the')
    },
    {
      target: pq('#settings-btn', '#tab-settings'),
      title: () => I18N.t('tour.player_settings'),
      text: () => I18N.t('tour.crossfade_autoplay_left_handed_mode_home')
    },
    {
      title: () => I18N.t('tour.tip'),
      text: () => I18N.t('tour.a_track_s_or_album_s')
    }
  ];

  /** Les tours : page où il s'ouvre, élément qui dit que la page est prête, étapes. */
  const TOURS = {
    home: { path: '/', ready: '#text-input-container', steps: HOME_STEPS },
    downloads: { path: '/download', ready: '#tab-btn-downloads', steps: DOWNLOADS_STEPS },
    import: { path: '/import', ready: '#tabbtn-list', steps: IMPORT_STEPS },
    tools: { path: '/tools', ready: '#tl-cards .tl-card', steps: TOOLS_STEPS },
    player: { path: '/player', ready: '#view .greeting', steps: PLAYER_STEPS }
  };
  const tourOfPath = (p) => Object.keys(TOURS).find((k) => TOURS[k].path === p) || null;

  let root = null;
  let tour = 'home';   // tour affiché
  let list = [];       // étapes retenues pour ce tour
  let index = 0;
  let current = null;  // élément mis en lumière
  let raf = 0;
  let timer = 0;
  let lastFocus = null;

  function activeSteps() {
    const mobile = MOBILE.matches;
    return TOURS[tour].steps.filter((s) => !s.only || (s.only === 'mobile') === mobile);
  }

  function build() {
    root = document.createElement('div');
    root.className = 'tuto-root';
    root.innerHTML = `
      <div class="tuto-shade" data-tuto-shade></div>
      <div class="tuto-spot" aria-hidden="true"></div>
      <section class="tuto-card" role="dialog" aria-modal="true" aria-labelledby="tuto-title" aria-describedby="tuto-text">
        <p class="tuto-count" aria-live="polite"></p>
        <h2 class="tuto-title" id="tuto-title"></h2>
        <p class="tuto-text" id="tuto-text"></p>
        <div class="tuto-dots" aria-hidden="true"></div>
        <div class="tuto-actions">
          <button type="button" class="tuto-skip" data-tuto="skip">${I18N.t('common.skip')}</button>
          <span class="tuto-grow"></span>
          <button type="button" class="tuto-btn" data-tuto="prev">${I18N.t('common.previous')}</button>
          <button type="button" class="tuto-btn tuto-primary" data-tuto="next">${I18N.t('common.next')}</button>
        </div>
      </section>`;
    root.addEventListener('click', (e) => {
      const act = e.target.closest('[data-tuto]');
      if (act) {
        if (act.dataset.tuto === 'next') go(1);
        else if (act.dataset.tuto === 'prev') go(-1);
        else finish();
        return;
      }
      // Un clic à côté de la bulle ne fait rien (le tour continue) : seules les flèches et « Passer » le pilotent
      e.preventDefault();
      e.stopPropagation();
    });
    document.body.appendChild(root);
  }

  /** Étape suivante (dir = 1) ou précédente (-1), en sautant celles dont la zone est absente ou cachée. */
  function go(dir) {
    let next = index + dir;
    while (next >= 0 && next < list.length) {
      const s = list[next];
      if (!s.target || visible(s.target())) break;
      next += dir;
    }
    if (next >= list.length) return finish();
    if (next < 0) return;
    index = next;
    render(true);
  }

  /** Étapes affichables maintenant (pour le compteur « 3 / 9 ») : celles sans zone, ou dont la zone est visible. */
  const shownSteps = () => list.filter((s) => !s.target || visible(s.target()));

  function render(scroll) {
    const step = list[index];
    current = step.target ? step.target() : null;
    if (current && !visible(current)) current = null;
    const shown = shownSteps();
    const pos = Math.max(0, shown.indexOf(step));
    root.querySelector('.tuto-count').textContent = `${I18N.t('tour.step_x_of_x', pos + 1, shown.length)}`;
    root.querySelector('.tuto-title').textContent = step.title();
    root.querySelector('.tuto-text').textContent = step.text();
    root.querySelector('.tuto-dots').innerHTML = shown.map((_, i) => `<span class="${i === pos ? 'on' : ''}"></span>`).join('');
    const prev = root.querySelector('[data-tuto="prev"]');
    prev.hidden = pos === 0;
    const next = root.querySelector('[data-tuto="next"]');
    next.textContent = pos === shown.length - 1 ? I18N.t('tour.finish') : I18N.t('common.next');
    root.querySelector('[data-tuto="skip"]').hidden = pos === shown.length - 1;
    root.classList.toggle('tuto-centered', !current);
    if (current && scroll) {
      const r = current.getBoundingClientRect();
      const pinned = getComputedStyle(current).position === 'fixed' || current.closest('#app-header');
      if (!pinned && (r.top < 80 || r.bottom > window.innerHeight - 220)) current.scrollIntoView({ block: 'center', behavior: reduceMotion() ? 'auto' : 'smooth' });
    }
    place();
    next.focus({ preventScroll: true });
  }

  const reduceMotion = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  /** Place la zone en lumière et la bulle (à côté de la zone, sans sortir de l'écran). */
  function place() {
    if (!root) return;
    const spot = root.querySelector('.tuto-spot');
    const card = root.querySelector('.tuto-card');
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const margin = 12;
    if (current && !visible(current)) current = null;
    root.classList.toggle('tuto-centered', !current);
    if (!current) {
      spot.style.opacity = '0';
      card.style.left = `${Math.max(margin, (vw - card.offsetWidth) / 2)}px`;
      card.style.top = `${Math.max(margin, (vh - card.offsetHeight) / 2)}px`;
      return;
    }
    const r = current.getBoundingClientRect();
    const box = { left: Math.max(4, r.left - PAD), top: Math.max(4, r.top - PAD), right: Math.min(vw - 4, r.right + PAD), bottom: Math.min(vh - 4, r.bottom + PAD) };
    Object.assign(spot.style, { opacity: '1', left: `${box.left}px`, top: `${box.top}px`, width: `${box.right - box.left}px`, height: `${box.bottom - box.top}px` });

    const cw = card.offsetWidth;
    const ch = card.offsetHeight;
    const below = vh - box.bottom;
    const above = box.top;
    let top;
    if (below >= ch + margin * 2 || below >= above) top = Math.min(box.bottom + margin, vh - ch - margin);
    else top = Math.max(margin, box.top - ch - margin);
    let left = r.left + r.width / 2 - cw / 2;
    left = Math.min(Math.max(margin, left), vw - cw - margin);
    card.style.left = `${left}px`;
    card.style.top = `${Math.max(margin, top)}px`;
  }

  const schedule = () => { cancelAnimationFrame(raf); raf = requestAnimationFrame(place); };

  function onKey(e) {
    if (!root) return;
    if (e.key === 'Escape') { e.preventDefault(); finish(); }
    else if (e.key === 'ArrowRight') { e.preventDefault(); go(1); }
    else if (e.key === 'ArrowLeft') { e.preventDefault(); go(-1); }
    else if (e.key === 'Tab') { // la touche Tab reste dans la bulle
      const items = [...root.querySelectorAll('.tuto-card button:not([hidden])')];
      if (!items.length) return;
      const i = items.indexOf(document.activeElement);
      e.preventDefault();
      items[(i + (e.shiftKey ? -1 : 1) + items.length) % items.length].focus();
    }
  }

  function close() {
    if (!root) return;
    root.remove();
    root = null;
    current = null;
    clearInterval(timer);
    window.removeEventListener('resize', schedule);
    window.removeEventListener('scroll', schedule, true);
    document.removeEventListener('keydown', onKey, true);
    if (lastFocus && lastFocus.isConnected) lastFocus.focus({ preventScroll: true });
  }

  /** Fin du tour (terminé ou passé) : il ne s'ouvrira plus tout seul. */
  function finish() {
    const done = tour;
    close();
    fetch('/api/tutorial/done', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ tour: done }) }).catch(() => { /* sans importance */ });
  }

  /** Attend l'affichage de la page du tour (l'ouvre si elle n'est pas affichée). */
  function onPage(t) {
    const { path, ready } = TOURS[t];
    return new Promise((resolve) => {
      if (window.location.pathname.replace(/\/$/, '') === path && document.querySelector(ready)) return resolve();
      if (path === '/player' && window.location.pathname.indexOf('/player') !== 0) { window.location.href = '/player?visite'; return; } // le lecteur est une autre application
      const onLoaded = (e) => {
        if (e.detail && e.detail.path === path) { window.removeEventListener('page-loaded', onLoaded); setTimeout(resolve, 150); }
      };
      window.addEventListener('page-loaded', onLoaded);
      if (typeof window.navigateTo === 'function') window.navigateTo(path);
      else window.location.href = path;
    });
  }

  /** Ouvre un tour : 'home' (par défaut), 'downloads' ou 'import'. */
  async function start(which) {
    if (root) return;
    tour = TOURS[which] ? which : 'home';
    await onPage(tour);
    try { // nom du serveur du profil actif, pour l'étape « Télécharger »
      const r = await fetch('/api/appearance', { headers: { Accept: 'application/json' } });
      const d = r.ok ? await r.json() : null;
      if (d && d.mediaServer) serverName = { jellyfin: I18N.t('common.jellyfin'), navidrome: I18N.t('common.navidrome') }[d.mediaServer] || I18N.t('common.plex');
    } catch (e) { /* « ton serveur multimédia » */ }
    lastFocus = document.activeElement;
    list = activeSteps();
    index = 0;
    build();
    window.addEventListener('resize', schedule);
    window.addEventListener('scroll', schedule, true);
    document.addEventListener('keydown', onKey, true);
    timer = setInterval(place, 400); // la page peut bouger toute seule (pastilles, profils qui arrivent…)
    render(true);
  }

  // Première visite de chaque page après l'installation : son tour s'ouvre tout seul
  let state = null; // { pending, seen: [...] } lu une fois par chargement du site
  async function autoStart(e) {
    if (root || !e || !e.detail) return;
    const t = tourOfPath(e.detail.path);
    if (!t) return;
    try {
      if (!state) {
        const r = await fetch('/api/tutorial', { headers: { Accept: 'application/json' } });
        state = r.ok ? await r.json() : { pending: false, seen: [] };
      }
      if (t === 'player' ? state.player === true : (!state.pending || (state.seen || []).includes(t))) return;
      if (t === 'player') state.player = true;
      state.seen = [...(state.seen || []), t]; // pas deux fois dans la même visite, même s'il est fermé sans réponse du serveur
      setTimeout(() => { if (window.location.pathname.replace(/\/$/, '') === TOURS[t].path && !root) start(t); }, 600); // laisse la page se poser
    } catch (err) { state = null; }
  }
  window.addEventListener('page-loaded', autoStart);
  MOBILE.addEventListener?.('change', () => { if (root) { const keep = list[index]; list = activeSteps(); index = Math.max(0, list.indexOf(keep)); render(false); } });

  window.Tutorial = { start, close };
})();
