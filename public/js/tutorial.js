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

  const appName = () => ((document.getElementById('app-name') || {}).textContent || 'Music App').trim() || 'Music App';
  let serverName = 'ton serveur multimédia';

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
      title: () => `Bienvenue sur ${appName()} !`,
      text: () => 'Un petit tour pour découvrir l\'essentiel, en moins d\'une minute. Tu peux le passer, et le revoir à tout moment depuis Réglages › Apparence.'
    },
    {
      // Pastille d'état et bouton « Veille » ensemble
      target: () => (document.getElementById('status-badge') || {}).parentElement,
      title: () => 'La connexion à Soulseek',
      text: () => 'Ici, l\'état de la connexion à Soulseek (par slskd). Au vert, tout est prêt pour télécharger. Le bouton « Veille » déconnecte slskd de Soulseek : il ne partage plus tes fichiers et laisse ta connexion libre. « Réactiver » le reconnecte.'
    },
    {
      target: q('#text-input-container'),
      title: () => 'Chercher',
      text: () => 'Tape un artiste, un album ou un titre, ou colle un lien (Spotify, Deezer, YouTube…).'
    },
    {
      target: q('#sources-row'),
      title: () => 'Les plateformes',
      text: () => 'Choisis sur quelles plateformes s\'effectuent les recherches.'
    },
    {
      target: () => (document.querySelector('[data-type="all"]') || {}).parentElement,
      title: () => 'Albums ou titres',
      text: () => 'Affiche seulement les albums ou les titres dans les résultats. À droite, l\'affichage en grille ou en liste.'
    },
    {
      target: () => (document.getElementById('sf-toggle') || {}).parentElement,
      title: () => 'Recherche avancée et mode électro',
      text: () => 'Pour être plus précis : artiste, album, label, années… Le mode électro cherche par BPM, tonalité et genre.'
    },
    {
      title: () => 'Télécharger',
      text: () => 'Choisis la qualité de ton téléchargement : Lossless, 320k ou <320k. Le fichier arrive tout seul : tagué, rangé par Beets dans ta bibliothèque, qui est mise à jour automatiquement.'
    },
    {
      target: q('#profile-switch'),
      title: () => 'Profil de bibliothèque',
      text: () => 'Tu as plusieurs bibliothèques : choisis ici celle où arrivent les prochains téléchargements.'
    },
    {
      only: 'desktop',
      target: q('#app-header .nav-desktop a[href="/download"]'),
      title: () => 'Téléchargements',
      text: () => 'Toutes les étapes de tes téléchargements, de la recherche à l\'historique des fichiers téléchargés, mais également les échecs et comment les traiter.'
    },
    {
      only: 'desktop',
      target: q('#app-header .nav-desktop a[href="/import"]'),
      title: () => 'Import',
      text: () => 'Ici, tu pourras télécharger par lots, par playlists ou sets depuis une plateforme en ligne, ou importer des fichiers que tu possèdes pour qu\'ils soient correctement rangés dans ta bibliothèque.'
    },
    {
      only: 'desktop',
      target: q('#app-header .nav-desktop a[href="/outils"]'),
      title: () => 'Outils',
      text: () => 'L\'entretien de ta bibliothèque : doublons, albums éclatés, tags et pochettes, playlists du serveur, actions Beets, diagnostics et logs. Chaque outil analyse d\'abord sans rien changer, puis applique si tu le veux. La page a son propre petit tour.'
    },
    {
      only: 'desktop',
      target: q('#app-header .nav-desktop a[href="/player"]'),
      title: () => 'Lecteur',
      text: () => `Pour écouter ta bibliothèque ${serverName} comme dans une appli de streaming : recherche, file d'attente, lecture automatique en fin de file, cœur pour les titres aimés, playlists gardées sur l'appareil pour une écoute sans réseau. « Trouver en ligne » et la discographie d'un artiste permettent d'ajouter ce qui manque. Il s'installe comme une appli sur le téléphone.`
    },
    {
      only: 'desktop',
      target: q('#settings-link'),
      title: () => 'Réglages',
      text: () => 'Bibliothèques (Plex, Jellyfin ou Navidrome), apparence, sécurité, sources Soulseek, plugins… C\'est aussi là que ce tutoriel se relance.'
    },
    {
      only: 'desktop',
      target: q('#theme-toggle'),
      title: () => 'Clair, sombre ou auto',
      text: () => 'Chaque clic passe de clair à sombre, puis à auto (selon l\'heure), comme dans Réglages › Apparence. La plume, juste à côté, ouvre la version légère du site, pour les connexions lentes.'
    },
    {
      only: 'mobile',
      target: q('#mnav-btn'),
      title: () => 'Le menu',
      text: () => 'Tout le reste est ici : Téléchargements (avancement, file d\'attente, historique), Import, Outils (gestion de la bibliothèque et logs), le Lecteur (écouter ta bibliothèque, aussi sans réseau), Réglages, la version légère et le thème. Le tutoriel se relance depuis Réglages › Apparence.'
    },
    {
      title: () => 'C\'est parti !',
      text: () => 'Lance ta première recherche. Bonne écoute !'
    }
  ];

  const DOWNLOADS_STEPS = [
    {
      target: () => (document.getElementById('tab-btn-downloads') || {}).parentElement,
      title: () => 'Téléchargements',
      text: () => 'Deux onglets : ce qui arrive et ce qui est arrivé, puis les échecs. Petit tour en 4 étapes.'
    },
    {
      target: q('#tab-downloads [data-section="downloads"]'),
      title: () => 'En cours',
      text: () => 'Chaque album ou morceau en cours, avec sa progression. « En file · 3e » : il attend son tour chez la source, à la 3e place. Clique sur une carte pour voir le détail morceau par morceau.'
    },
    {
      target: q('#tab-downloads [data-section="history"]'),
      title: () => 'Historique',
      text: () => 'Ce qui est arrivé et rangé dans ta bibliothèque. Coche des lignes pour les ajouter à une playlist, les changer de bibliothèque, les retirer de la liste ou supprimer leurs fichiers.'
    },
    {
      target: q('#tab-btn-failures'),
      title: () => 'Échecs',
      text: () => 'Ce qui n\'a pas été trouvé ou n\'a pas abouti. Les échecs sont relancés tout seuls de temps en temps ; tu peux aussi corriger la recherche, changer la qualité, relancer tout de suite, ou mettre les relances en pause.'
    }
  ];

  const IMPORT_STEPS = [
    {
      target: () => (document.getElementById('tabbtn-list') || {}).parentElement,
      title: () => 'Import',
      text: () => 'Pour en demander beaucoup d\'un coup, de trois façons. Petit tour en 4 étapes.'
    },
    {
      target: q('#tabbtn-list'),
      title: () => 'Import par liste',
      text: () => 'Colle une liste (une ligne = un morceau, un album ou un lien) ou dépose un fichier .csv, .txt… Chaque ligne est cherchée sur Soulseek et téléchargée ; ce qui n\'est pas trouvé va dans les Échecs.'
    },
    {
      target: q('#tabbtn-sources'),
      title: () => 'Playlists et sets',
      text: () => 'Colle le lien d\'une playlist, d\'un album ou d\'un profil (Deezer, Spotify, SoundCloud…) : choisis les morceaux à importer. Pour un set SoundCloud sans tracklist, les morceaux peuvent être reconnus à l\'écoute.'
    },
    {
      target: q('#tabbtn-upload'),
      title: () => 'Envoyer des fichiers',
      text: () => `Tes propres morceaux ou dossiers d'album : envoyés au serveur, rangés par Beets dans ta bibliothèque, puis ${serverName} est mis à jour. L'envoi continue si tu changes de page.`
    }
  ];

  const TOOLS_STEPS = [
    {
      target: q('#tl-tabs'),
      title: () => 'Outils',
      text: () => 'Les outils sont rangés par but : Playlists, Doublons, Nettoyage, Infos (tags, pochettes), Synchro avec le serveur, Beets et Diagnostic. Un chiffre orange sur un onglet : un résultat attend ta décision.'
    },
    {
      target: () => document.querySelector('#tl-cards .tl-card'),
      title: () => 'Une carte, un outil',
      text: () => 'Chaque carte dit ce qu\'elle fait et où elle agit (fichiers, Beets, serveur). « Analyser » ne modifie rien ; ensuite seulement, « Appliquer » sur le résultat. La plupart des applications ont leur « Annuler ».'
    },
    {
      only: 'desktop',
      target: q('#tl-console'),
      title: () => 'Le suivi',
      text: () => 'Ce que fait l\'outil en cours, en direct, puis son résultat. Les outils qui modifient la bibliothèque attendent la fin des téléchargements en cours.'
    },
    {
      target: () => document.querySelector('#tl-tabs [data-group="diag"]'),
      title: () => 'Diagnostic',
      text: () => 'Pour comprendre un problème : sources de recherche, réseau, liens de plateformes, et « Fichiers restés dans les téléchargements » (lecture seule : il explique, il ne supprime rien).'
    },
    {
      target: q('.dl-tabs a[href="/log"]'),
      title: () => 'Logs',
      text: () => 'Le journal détaillé de l\'application, pour aller plus loin qu\'une étape « Recherches en cours » ou un message d\'erreur.'
    }
  ];

  /** Les tours : page où il s'ouvre, élément qui dit que la page est prête, étapes. */
  const TOURS = {
    home: { path: '/', ready: '#text-input-container', steps: HOME_STEPS },
    downloads: { path: '/download', ready: '#tab-btn-downloads', steps: DOWNLOADS_STEPS },
    import: { path: '/import', ready: '#tabbtn-list', steps: IMPORT_STEPS },
    tools: { path: '/outils', ready: '#tl-cards .tl-card', steps: TOOLS_STEPS }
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
          <button type="button" class="tuto-skip" data-tuto="skip">Passer</button>
          <span class="tuto-grow"></span>
          <button type="button" class="tuto-btn" data-tuto="prev">Précédent</button>
          <button type="button" class="tuto-btn tuto-primary" data-tuto="next">Suivant</button>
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
    root.querySelector('.tuto-count').textContent = `Étape ${pos + 1} sur ${shown.length}`;
    root.querySelector('.tuto-title').textContent = step.title();
    root.querySelector('.tuto-text').textContent = step.text();
    root.querySelector('.tuto-dots').innerHTML = shown.map((_, i) => `<span class="${i === pos ? 'on' : ''}"></span>`).join('');
    const prev = root.querySelector('[data-tuto="prev"]');
    prev.hidden = pos === 0;
    const next = root.querySelector('[data-tuto="next"]');
    next.textContent = pos === shown.length - 1 ? 'Terminer' : 'Suivant';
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
      if (window.location.pathname === path && document.querySelector(ready)) return resolve();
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
      if (d && d.mediaServer) serverName = { jellyfin: 'Jellyfin', navidrome: 'Navidrome' }[d.mediaServer] || 'Plex';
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
      if (!state.pending || (state.seen || []).includes(t)) return;
      state.seen = [...(state.seen || []), t]; // pas deux fois dans la même visite, même s'il est fermé sans réponse du serveur
      setTimeout(() => { if (window.location.pathname === TOURS[t].path && !root) start(t); }, 600); // laisse la page se poser
    } catch (err) { state = null; }
  }
  window.addEventListener('page-loaded', autoStart);
  MOBILE.addEventListener?.('change', () => { if (root) { const keep = list[index]; list = activeSteps(); index = Math.max(0, list.indexOf(keep)); render(false); } });

  window.Tutorial = { start, close };
})();
