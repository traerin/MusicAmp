/*
 * Lecteur maison (/player) : écouter sa bibliothèque Plex, Jellyfin, Emby ou Navidrome, comme dans Deezer ou Spotify.
 *
 * Une seule page : les vues (Accueil, Rechercher, Bibliothèque, album, artiste, playlist) changent sans recharger,
 * la musique continue. La file d'attente, la position et les réglages (aléatoire, répétition, volume) sont gardés
 * dans le navigateur : on reprend où on en était.
 *
 * Adresses du serveur utilisées :
 *   /api/player/home|albums|artists|artist|album|playlist   parcourir la bibliothèque (src/playerLibrary.js)
 *   /api/player/played                                       écoute terminée : le serveur compte une écoute
 *   /api/playlists/search                                    recherche (la même que l'outil Playlists)
 *   /api/playlists/art?size=big                              pochettes
 *   /api/playlists/stream (?mp3=1), /api/playlists/hls       lecture : le fichier tel quel, sinon converti par le serveur
 */
(() => {
  'use strict';
  // Langue de l'interface (/i18n.js) : tx() traduit un texte qui n'est pas dans la page, LOCALE sert aux dates et aux nombres
  const tx = window.t || ((s, ...a) => s.replace(/\{(\d+)\}/g, (m, i) => (a[i] !== undefined ? a[i] : m)));
  const LOCALE = (window.I18N && I18N.locale) || 'fr-FR';

  // ===========================================================================
  // OUTILS
  // ===========================================================================
  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const enc = encodeURIComponent;
  // Version des fichiers du lecteur (le ?v= de player.js) : affichée dans ⚙, pour vérifier qu'une mise à jour est arrivée
  const PLAYER_VERSION = (/[?&]v=(\d+)/.exec((document.currentScript && document.currentScript.src) || '') || [])[1] || '?';
  const store = {
    get(k, d) { try { const v = localStorage.getItem(`player-${k}`); return v == null ? d : JSON.parse(v); } catch (e) { return d; } },
    set(k, v) { try { localStorage.setItem(`player-${k}`, JSON.stringify(v)); } catch (e) { /* stockage plein ou indisponible */ } }
  };
  /**
   * Taille des cartes, sur ordinateur : un curseur dans la Bibliothèque (ses grilles, et celles des autres pages) et un autre sur
   * l'accueil (ses rangées seulement). Chacun a son réglage, gardé dans ce navigateur : l'un ne change jamais l'autre.
   */
  const CardSize = {
    PLACES: { library: { key: 'card-min', css: '--card-min', base: 170 }, home: { key: 'card-min-home', css: '--card-min-home', base: 180 } },
    apply(place, px) { const { css } = this.PLACES[place]; if (px) document.documentElement.style.setProperty(css, `${px}px`); else document.documentElement.style.removeProperty(css); },
    html(place) {
      const { key, base } = this.PLACES[place];
      return `<label class="card-size" title="${I18N.ta('player.card_size')}"><i class="fa-solid fa-table-cells" aria-hidden="true"></i><input type="range" id="card-size-range" data-place="${place}" min="120" max="300" step="10" value="${Number(store.get(key, 0)) || base}" aria-label="${I18N.ta('player.card_size')}"><i class="fa-solid fa-table-cells-large" aria-hidden="true"></i></label>`;
    },
    bind() {
      const r = document.getElementById('card-size-range'); if (!r) return;
      const place = r.dataset.place; const { key, base } = this.PLACES[place];
      const fill = () => r.style.setProperty('--fill', `${((Number(r.value) - Number(r.min)) / (Number(r.max) - Number(r.min))) * 100}%`);
      fill();
      r.addEventListener('input', () => { store.set(key, Number(r.value)); this.apply(place, Number(r.value)); fill(); });
      r.addEventListener('dblclick', () => { store.set(key, 0); this.apply(place, 0); r.value = base; fill(); });
    }
  };
  for (const [place, { key }] of Object.entries(CardSize.PLACES)) CardSize.apply(place, Number(store.get(key, 0)));
  /**
   * Journal de lecture (diagnostic, page /player/diagnostics) : ce qui a demandé chaque lecture, les sources choisies,
   * les événements de l'élément audio, du réseau et de la page. Seulement noté : rien ici ne change la lecture.
   * Gardé sur l'appareil (les 500 dernières lignes), pour retrouver la cause d'un arrêt ou d'un lancement inattendu
   * même après la fermeture de l'appli. Chaque ligne : { t: date, k: sorte, a: détails } (texte composé à l'affichage,
   * dans la langue du moment).
   */
  const Journal = (() => {
    const MAX = 500;
    let list = (() => { const v = store.get('journal', []); return Array.isArray(v) ? v.slice(-MAX) : []; })();
    let timer = null;
    const flush = () => { clearTimeout(timer); timer = null; store.set('journal', list); };
    function add(k, ...a) {
      list.push({ t: Date.now(), k, a: a.map((x) => (x == null ? '' : String(x).slice(0, 120))) });
      if (list.length > MAX) list = list.slice(-MAX);
      if (!timer) timer = setTimeout(flush, 1500);
    }
    // L'appli peut être fermée par le système sans prévenir (téléphone) : écrit tout de suite quand la page passe en arrière-plan
    addEventListener('pagehide', flush);
    document.addEventListener('visibilitychange', () => { if (document.hidden) flush(); });
    return { add, flush, all: () => list.slice(), clear() { list = []; flush(); } };
  })();
  /**
   * Connexion au serveur et intention de lecture (lot 2 de la 2.1).
   *  - reachable : le SERVEUR répond-il ? navigator.onLine ne suffit pas (en 4G, un serveur joignable seulement à la
   *    maison est injoignable alors que le téléphone a internet). Mis à jour par chaque requête du lecteur et, tant
   *    qu'il ne répond pas, par une petite sonde toutes les 10 s (/api/player/ping ; toute réponse compte, même 401/404).
   *  - wantPlay : la personne veut-elle que ça joue ? Vrai après une demande de lecture, faux après une pause venue
   *    d'elle ou du système (bouton, touche, casque, écran verrouillé, minuterie, autre onglet). Les reprises
   *    automatiques (après une coupure, une saturation du serveur, un extrait, une copie abîmée) ne relancent la
   *    musique que si c'est vrai : un morceau en pause reste en pause.
   */
  const Net = (() => {
    let ok = navigator.onLine !== false; let want = false; let timer = null; let pinging = null;
    const subs = [];
    function set(v, why) {
      if (v === ok) return;
      ok = v; Journal.add('net', v ? 'reachable' : 'unreachable', why || '');
      subs.forEach((f) => { try { f(v); } catch (e) { /* rien */ } });
      if (!v) schedule(); else clearTimeout(timer);
    }
    function ping() {
      if (pinging) return pinging;
      pinging = fetch('/api/player/ping', { cache: 'no-store', headers: { Accept: 'application/json' } })
        .then(() => { set(true, 'ping'); return true; }, () => { set(false, 'ping'); return false; })
        .finally(() => { pinging = null; });
      return pinging;
    }
    // Serveur injoignable : on revérifie toutes les 10 s, seulement si l'appli est à l'écran ou si une écoute attend
    function schedule() { clearTimeout(timer); timer = setTimeout(async () => { if (ok) return; if (!document.hidden || want) await ping(); if (!ok) schedule(); }, 10000); }
    addEventListener('online', () => { ping(); });
    addEventListener('offline', () => set(false, 'offline'));
    document.addEventListener('visibilitychange', () => { if (!document.hidden && !ok) ping(); });
    return {
      reachable: () => ok, set, ping, onChange: (f) => subs.push(f),
      wantPlay: () => want,
      setWant(v, why) { if (want === v) return; want = v; if (!v) Journal.add('want_off', why || ''); }
    };
  })();
  document.documentElement.classList.toggle('lefty', store.get('lefty', false) === true); // mode gaucher (⚙)
  document.documentElement.classList.toggle('no-dl-badge', store.get('downloadBadge', true) === false); // menu sans le nombre de téléchargements (⚙)
  // Application installée (écran d'accueil) : pas de bouton « Retour au site » (voir player.css). iOS : navigator.standalone
  document.documentElement.classList.toggle('is-app', navigator.standalone === true || matchMedia('(display-mode: standalone)').matches);
  /** Préférences partagées entre appareils (enregistrées sur le serveur) : mode gaucher, lecture automatique.
   *  Copie locale pour les appliquer avant la réponse du serveur. */
  const Prefs = {
    get: (k, d) => store.get(k, d),
    async pull() {
      try {
        const r = await fetch('/api/settings/player-prefs', { headers: { Accept: 'application/json' } });
        if (!r.ok) return;
        const { prefs } = await r.json();
        if (!prefs) return;
        store.set('lefty', prefs.lefty === true); store.set('autoplay', prefs.autoplay !== false); store.set('show-missing', prefs.showMissing !== false);
        document.documentElement.classList.toggle('lefty', prefs.lefty === true);
        store.set('downloadBadge', prefs.downloadBadge !== false); document.documentElement.classList.toggle('no-dl-badge', prefs.downloadBadge === false);
        const db = document.getElementById('set-dl-badge'); if (db) db.checked = prefs.downloadBadge !== false;
        const l = document.getElementById('set-lefty'); if (l) l.checked = prefs.lefty === true;
        const a = document.getElementById('set-autoplay'); if (a) a.checked = prefs.autoplay !== false;
        const sm = document.getElementById('set-missing'); if (sm) sm.checked = prefs.showMissing !== false;
        const sameOrder = JSON.stringify(prefs.homeOrder || []) === JSON.stringify(store.get('home-order', []));
        if (Array.isArray(prefs.homeOrder)) store.set('home-order', prefs.homeOrder);
        if (Array.isArray(prefs.homeHidden) && (!sameOrder || JSON.stringify(prefs.homeHidden) !== JSON.stringify(store.get('home-hidden', [])))) {
          store.set('home-hidden', prefs.homeHidden);
          if (/^\/player\/?$/.test(location.pathname) && typeof render === 'function') render(false);
        }
      } catch (e) { /* hors ligne : on garde la copie locale */ }
    },
    set(k, v) {
      store.set(k, v);
      fetch('/api/settings/player-prefs', { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify({ prefs: { [k]: v } }) }).catch(() => {});
    }
  };
  Prefs.pull();

  // Contour des boutons et des liens : seulement quand on se déplace au clavier (Tab), jamais après un clic (voir player.css)
  document.addEventListener('keydown', (e) => { if (e.key === 'Tab') document.documentElement.classList.add('is-kbd'); }, true);
  document.addEventListener('pointerdown', () => document.documentElement.classList.remove('is-kbd'), true);
  // Une pochette ou un lien attrapé par erreur ne part pas avec la souris
  document.addEventListener('dragstart', (e) => { if (e.target.closest && e.target.closest('img, a, button')) e.preventDefault(); });

  /**
   * Bibliothèque écoutée sur CET appareil (profil de bibliothèque). Propre à l'appareil : changer ici ne change ni le profil
   * actif du site ni les autres appareils. null : suivre le profil actif du site (comme avant).
   * Toutes les requêtes du lecteur la transmettent (?profile= ou champ profile) ; chaque titre de la file garde la sienne.
   */
  const Lib = {
    list: [], active: null, // profils (/api/library-profiles) et profil actif du site
    chosen: () => store.get('library', null),
    effective() { const c = this.chosen(); return (c && this.list.some((p) => p.id === c)) || (c && !this.list.length) ? c : this.active; },
    current() { return this.list.find((p) => p.id === this.effective()) || null; },
    async load() {
      const fresh = (async () => {
        try {
          const r = await fetch('/api/library-profiles', { headers: { Accept: 'application/json' }, ...(AbortSignal.timeout ? { signal: AbortSignal.timeout(8000) } : {}) }); // jamais bloquant
          if (!r.ok) return;
          const v = await r.json();
          this.list = (v.profiles || []).map((p) => ({ id: p.id, name: p.name, server: p.serverLabel || p.server, section: p.sectionTitle || '' }));
          this.active = v.active || null;
          store.set('lib-profiles', { list: this.list, active: this.active });
          if (this.chosen() && !this.list.some((p) => p.id === this.chosen())) store.set('library', null); // profil supprimé : on suit le site
        } catch (e) { /* hors ligne : on garde le dernier choix */ }
      })();
      // Profils connus de la dernière visite : pas d'attente du serveur pour ouvrir le lecteur (voir Swr) ; s'il répond
      // autre chose (profil actif changé sur le site), la page est redessinée avec la bonne bibliothèque
      const saved = store.get('lib-profiles', null);
      if (!saved || !Array.isArray(saved.list)) return fresh;
      this.list = saved.list; this.active = saved.active || null;
      const before = this.effective();
      fresh.then(() => { if (this.effective() !== before && renderSeq > 0) render(true, true).catch(() => {}); });
    },
    choose(id) { store.set('library', id || null); }
  };
  const libReady = Lib.load();
  /** Ajoute le profil à une adresse du lecteur (sauf s'il y est déjà). */
  const withProfile = (url, pid = Lib.effective()) => (!pid || /[?&]profile=/.test(url) ? url : `${url}${url.includes('?') ? '&' : '?'}profile=${enc(pid)}`);

  // Dernière action de la personne sur le site (clic, défilement, frappe, page demandée au serveur) : les
  // téléchargements hors ligne lèvent le pied quelques secondes pour ne pas ralentir le site.
  let lastActive = 0;
  const touched = () => { lastActive = Date.now(); };
  ['pointerdown', 'keydown', 'wheel', 'touchstart'].forEach((ev) => addEventListener(ev, touched, { capture: true, passive: true }));
  /**
   * Pages de la bibliothèque gardées sur l'appareil (« stale-while-revalidate ») : l'accueil, un album, un artiste, une
   * playlist s'affichent tout de suite avec la copie de l'appareil, pendant que le serveur est interrogé ; si sa réponse
   * diffère, la page est redessinée (défilement gardé). Sans réseau, la copie reste consultable.
   *   - une copie par adresse, et l'adresse contient la bibliothèque (profil) : rien ne se mélange d'un profil à l'autre ;
   *   - gardées 7 jours, 300 au plus, d'une version du lecteur à l'autre ; FORMAT est à augmenter si la forme des réponses
   *     du serveur change (les anciennes copies sont alors ignorées) ;
   *   - une action qui change la bibliothèque (favori, playlist, tags, suppression, téléchargement arrivé…) les marque
   *     « à vérifier » : la page attend alors la réponse du serveur, un court instant (STALE_WAIT), et n'affiche la copie que
   *     s'il tarde. À la déconnexion, elles sont effacées. Adresse en http (sans Cache Storage) : 30 pages en mémoire.
   * Jamais gardés : états de téléchargement, file, réglages, connexion, flux audio.
   * Cache « lecteur-donnees », à part du cache des fichiers du lecteur : sw.js ne l'efface pas aux mises à jour.
   */
  const Swr = (() => {
    const NAME = 'lecteur-donnees'; const FORMAT = '1'; const MAX = 300; const TTL = 7 * 24 * 3600 * 1000;
    const usable = typeof caches !== 'undefined' && window.isSecureContext !== false;
    let gen = 0; // incrémenté à chaque oubli : une réponse arrivée après un oubli n'est pas gardée
    const open = () => caches.open(NAME);
    const memory = new Map(); // sans Cache Storage
    let staleAt = Number(store.get('swr-stale', 0)) || 0;
    /** -> { data, stale } ou null */
    async function get(url) {
      if (!usable) { const m = memory.get(url); return m ? { data: JSON.parse(m.body), stale: m.at <= staleAt } : null; }
      try {
        const hit = await (await open()).match(url);
        if (!hit || hit.headers.get('X-Player') !== FORMAT || Date.now() - Number(hit.headers.get('X-At') || 0) > TTL) return null;
        return { data: await hit.json(), stale: Number(hit.headers.get('X-At') || 0) <= staleAt };
      } catch (e) { return null; }
    }
    async function put(url, data, g) {
      if (g !== gen) return;
      const body = JSON.stringify(data); // tout de suite : la page peut modifier l'objet ensuite
      if (!usable) { memory.delete(url); memory.set(url, { body, at: Date.now() }); if (memory.size > 30) memory.delete(memory.keys().next().value); return; }
      try {
        const c = await open();
        if (g !== gen) return;
        await c.put(url, new Response(body, { headers: { 'Content-Type': 'application/json', 'X-Player': FORMAT, 'X-At': String(Date.now()) } }));
        const keys = await c.keys();
        for (let i = 0; i < keys.length - MAX; i++) await c.delete(keys[i]); // les plus anciennes d'abord
      } catch (e) { /* stockage plein ou refusé : sans copie */ }
    }
    function forget(why) {
      gen++;
      staleAt = Date.now(); store.set('swr-stale', staleAt);
      if (why !== '401') return;
      memory.clear(); if (usable) caches.delete(NAME).catch(() => {}); // autre compte possible : effacées
    }
    // Écritures qui ne changent pas la bibliothèque (lectures déguisées en POST) : pas d'oubli
    const READS = /^\/api\/(player\/(downloads\/(status|cancel|wait|remove)|online\/failures\/match|played|covers\/preload|smart-shuffle|prompt\/(parse|suggest))|voice\/|ai\/|podcasts\/progress|settings\/(player-prefs|appearance|date-format))\b/;
    return { get, put, forget, gen: () => gen, keepsAfter: (url, method) => method === 'GET' || READS.test(url) };
  })();

  /**
   * Lecture d'une page de la bibliothèque par Swr : la copie de l'appareil tout de suite (si elle existe), le serveur
   * ensuite. `seq` : page qui l'affiche ; si la réponse du serveur diffère, cette page est redessinée (si elle est encore
   * affichée et que rien n'est ouvert par-dessus).
   */
  // Réponses du serveur qui viennent de redessiner une page : la page redessinée les reprend telles quelles, sans
  // redemander au serveur. Sinon, une page dont les données changent à chaque demande (étagère aléatoire…) se
  // redessinerait sans fin (« clignote »). Au plus une mise à jour par page et par minute.
  const STALE_WAIT = 900;
  const swrJust = new Map(); // adresse -> { text, at }
  /**
   * Première visite d'une playlist : ses premiers titres tout de suite (&quick=1, réponse « partial »), la liste entière
   * dès qu'elle arrive ; la page est alors redessinée sur place, et une lecture déjà lancée reçoit les titres suivants.
   */
  async function quickFirst(url, seq, full, fresh) {
    const g = Swr.gen(); const d = await api(`${url}&quick=1`);
    if (!d.partial) { Swr.put(full, d, g); return d; }
    fresh().then((all) => {
      completeQueue(d, all);
      if (seq !== renderSeq) return;
      swrJust.set(full, { text: JSON.stringify(all), at: Date.now() });
      render(true, true).catch(() => {});
    }).catch((err) => { if (seq === renderSeq) toast(err.message); });
    return d;
  }
  /**
   * Page préparée d'avance (voir prefetch) : la réponse déjà demandée est reprise au lieu d'être redemandée.
   * `keep` (apiSwr) : vrai si la page affichée ne doit pas être redessinée (liste déjà déroulée plus loin que son début).
   */
  const ahead = new Map(); // adresse -> { p, at }
  function prefetch(url) {
    libReady.then(() => {
      const full = withProfile(url); const now = Date.now();
      for (const [k, v] of ahead) if (now - v.at > 15000) ahead.delete(k);
      if (ahead.has(full) || !Net.reachable()) return;
      const g = Swr.gen(); const p = api(url).then((d) => { Swr.put(full, d, g); return d; });
      p.catch(() => ahead.delete(full));
      ahead.set(full, { p, at: now, g });
    });
  }
  async function apiSwr(url, seq, { quick = false, keep = null } = {}) {
    await libReady; // bibliothèque de l'appareil connue : elle fait partie de l'adresse gardée
    const full = withProfile(url);
    const just = swrJust.get(full);
    if (just && Date.now() - just.at < 60000) { swrJust.delete(full); return JSON.parse(just.text); }
    const early = ahead.get(full); ahead.delete(full);
    const ask = () => { const g = Swr.gen(); return api(url).then((d) => { Swr.put(full, d, g); return d; }); };
    const fresh = () => (early && early.g === Swr.gen() && Date.now() - early.at < 15000 ? early.p.then((d) => JSON.parse(JSON.stringify(d)), ask) : ask());
    const copy = await Swr.get(full);
    if (!copy) return quick ? quickFirst(url, seq, full, fresh) : fresh();
    const kept = copy.data; const net = fresh();
    if (copy.stale) { // quelque chose a changé depuis : le serveur d'abord, s'il répond vite
      const d = await Promise.race([net.catch(() => null), new Promise((r) => setTimeout(r, STALE_WAIT))]);
      if (d) return d;
    }
    const keptText = JSON.stringify(kept); // avant que la page ne s'en serve (elle peut trier, compléter…)
    net.then((d) => {
      const text = JSON.stringify(d);
      if (text === keptText || seq !== renderSeq || (keep && keep())) return;
      swrJust.set(full, { text, at: Date.now() });
      if (Preview.active() || !$('#confirm').hidden || ($('#settings') && !$('#settings').hidden)) return; // pas sous les doigts : à la prochaine visite
      Journal.add('swr', 'refresh', url.split('?')[0]);
      render(true, true).catch(() => {});
    }).catch(() => { /* hors ligne : la copie reste affichée */ });
    return kept;
  }

  async function api(url, opts = {}) {
    touched();
    const method = String(opts.method || 'GET').toUpperCase();
    if (!Swr.keepsAfter(url, method)) Swr.forget(url.split('?')[0]); // la bibliothèque peut changer : copies oubliées
    if (/^\/api\/(player|playlists)\//.test(url)) {
      await libReady; // la liste des bibliothèques arrive avant la première requête (choix de l'appareil vérifié)
      // Bibliothèque de l'appareil : dans l'adresse, et dans le corps des envois (s'il ne la précise pas déjà)
      if (typeof opts.body === 'string' && Lib.effective()) {
        try { const b = JSON.parse(opts.body); if (b && typeof b === 'object' && !Array.isArray(b) && b.profile === undefined) opts = { ...opts, body: JSON.stringify({ ...b, profile: Lib.effective() }) }; } catch (e) { /* pas du JSON */ }
      }
      url = withProfile(url);
    }
    let res;
    // Délai maximal : une requête restée sans réponse (MusicAmp qui redémarre, connexion morte) finit en erreur au
    // lieu de laisser une page ou les réglages en chargement sans fin. Une requête qui fournit son propre signal le garde.
    const limit = !opts.signal && typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? { signal: AbortSignal.timeout(method === 'GET' ? 45000 : 180000) } : {};
    try { res = await fetch(url, { ...limit, ...opts, headers: { Accept: 'application/json', ...(opts.headers || {}) } }); } catch (e) {
      if (opts.signal && opts.signal.aborted) throw e; // abandon voulu par l'appelant
      Net.set(false, 'api');
      throw Object.assign(new Error(I18N.t('player.no_connection_to_the_server')), { offline: true }); // réseau coupé, serveur injoignable
    }
    Net.set(true, 'api');
    if (!Swr.keepsAfter(url, method)) Swr.forget(); // une page lue pendant l'envoi peut dater d'avant le changement
    if (res.status === 401) {
      // Session expirée ou révoquée : page de connexion, sauf pendant une écoute (on ne la coupe pas ; message à la place)
      let idle = true; try { idle = audio.paused; } catch (e) { /* lecteur pas encore prêt */ }
      Swr.forget('401'); // autre compte possible après reconnexion : aucune page gardée ne doit lui être montrée
      if (idle) location.replace('/login?next=%2Fplayer');
      throw Object.assign(new Error(I18N.t('player.session_expired_sign_in_again')), { auth: true });
    }
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.success === false) throw new Error(data.error || `${I18N.t('common.error_x', res.status)}`);
    return data;
  }
  const post = (url, body) => api(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

  // Tailles : 'card' (cartes, 320 px), true / 'big' (en-têtes, écran « En cours », 600 px), false (listes, 160 px)
  // Version des pochettes corrigées (voir playlistManager.forgetArt) : ajoutée à l'adresse, pour que le navigateur et
  // l'appareil redemandent l'image au lieu de garder l'ancienne
  let ART_REV = {};
  try { ART_REV = JSON.parse(localStorage.getItem('player-art-revs') || '{}') || {}; } catch (e) { ART_REV = {}; }
  fetch('/api/playlists/art-revs', { credentials: 'same-origin' }).then((r) => (r.ok ? r.json() : null)).then((d) => {
    if (!d || typeof d !== 'object') return;
    ART_REV = d; try { localStorage.setItem('player-art-revs', JSON.stringify(d)); } catch (e) { /* stockage plein */ }
  }).catch(() => {});
  /** Téléchargement que le serveur multimédia ne connaît pas encore : lu depuis son fichier (« dl:… »), sans cœur, fiche ni statistiques. */
  const isLoose = (t) => Boolean(t) && String(t.id || '').startsWith('dl:');
  /** Nom affiché d'un album : tag « album » vide → titre de son seul morceau, sinon « Sans album » (voir withNames, côté serveur). */
  const albumName = (a) => (String(a.title || '').trim() ? a.title : a.name || I18N.t('player.no_album_name'));
  const artUrl = (id, size = true, profile) => (id && String(id).startsWith('dl:') ? `/api/history/cover?id=${enc(String(id).slice(3))}&i=0&own=1` : id && String(id).startsWith('pod:') ? `/api/podcasts/art/${enc(String(id).slice(4))}` : id ? withProfile(`/api/playlists/art?id=${enc(id)}${size === 'card' ? '&size=card' : size ? '&size=big' : ''}&g=2${ART_REV[id] ? `&r=${ART_REV[id]}` : ''}`, profile || Lib.effective()) : '');
  const fmt = (s) => { s = Math.max(0, Math.floor(Number(s) || 0)); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; };
  const fmtLong = (s) => { const m = Math.round((Number(s) || 0) / 60); return m >= 60 ? `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, '0')} min` : `${m} min`; };
  const plural = (n, one, many) => `${n} ${n > 1 ? many : one}`;
  /** Nom de l'application (Réglages › Apparence), gardé par js/accent.js ; titre de l'onglet quand rien ne joue. */
  const appName = () => { try { return localStorage.getItem('appName') || I18N.t('common.musicamp'); } catch (e) { return I18N.t('common.musicamp'); } };
  // Nom défini dans les réglages de l'outil (Réglages › Apparence), en haut à gauche à la place de « Lecteur »
  // Le nom s'adapte à la place disponible, quel que soit le thème (police large, majuscules…) ou sa longueur :
  // 1) taille réduite de 20 à 15 px sur une ligne ; 2) sinon deux lignes en 15 px ; 3) sinon « … » et nom complet au survol
  const fitBrand = () => {
    const el = document.querySelector('.side-logo span'); if (!el || !el.offsetParent) return;
    el.classList.remove('two'); let size = 20;
    el.style.fontSize = size + 'px';
    while (size > 15 && el.scrollWidth > el.clientWidth + 1) el.style.fontSize = --size + 'px';
    if (el.scrollWidth > el.clientWidth + 1) { el.classList.add('two'); el.style.fontSize = '15px'; }
    el.title = el.scrollWidth > el.clientWidth + 1 || el.scrollHeight > el.clientHeight + 1 ? el.textContent : '';
  };
  const paintBrand = () => { const el = document.querySelector('.side-logo span'); if (el) { el.textContent = appName(); fitBrand(); } };
  paintBrand();
  // Recalcul quand la police du thème arrive, au changement de thème et quand la colonne change de largeur
  if (document.fonts) { document.fonts.ready.then(fitBrand); document.fonts.addEventListener?.('loadingdone', fitBrand); }
  window.addEventListener('themechange', () => setTimeout(fitBrand, 50));
  window.addEventListener('resize', () => { clearTimeout(fitBrand._t); fitBrand._t = setTimeout(fitBrand, 100); });
  if (window.ResizeObserver) { const side = document.querySelector('#side'); if (side) new ResizeObserver(() => fitBrand()).observe(side); }
  window.addEventListener('appname', () => { paintBrand(); if (!P.queue[P.index]) document.title = `${I18N.t('player.player_x', appName())}`; });

  /** Couleur stable tirée d'un texte : fond des pochettes absentes et des en-têtes. */
  function hue(text) { let h = 0; for (const c of String(text)) h = (h * 31 + c.charCodeAt(0)) % 360; return h; }
  const phHtml = (text, icon) => `<div class="ph${icon ? '' : ' ph-letter'}" style="background:linear-gradient(135deg,hsl(${hue(text)} 55% 45%),hsl(${(hue(text) + 50) % 360} 50% 25%))">${icon ? `<i class="fa-solid ${icon}"></i>` : esc(String(text || '?').trim().charAt(0).toUpperCase())}</div>`;
  /** Image avec repli : si la pochette manque, un dégradé avec une icône ou une initiale. */
  /** Pochette : chargée par la file ci-dessous quand elle approche de l'écran (pas d'attribut src d'emblée). */
  function imgHtml(id, alt, icon, size = 'card', profile) {
    if (!id) return phHtml(alt, icon);
    return `<img data-art="${esc(artUrl(id, size, profile))}" alt="" data-ph="${esc(alt)}" data-icon="${esc(icon || '')}">`;
  }
  function toPlaceholder(img) {
    if (!img.isConnected || img.dataset.ph === undefined) return;
    const tmp = document.createElement('div'); tmp.innerHTML = phHtml(img.dataset.ph, img.dataset.icon || null);
    img.replaceWith(tmp.firstChild);
  }
  document.addEventListener('error', (e) => {
    const img = e.target;
    if (img.tagName === 'IMG' && img.dataset && img.dataset.ph !== undefined) toPlaceholder(img);
  }, true);

  // --- File des pochettes ---------------------------------------------------
  // Une longue liste (Bibliothèque › Titres) en demande des centaines : on ne charge que celles qui approchent de
  // l'écran, 6 à la fois. Si le serveur répond « trop de requêtes » (429), toute la file attend le délai qu'il
  // indique (Retry-After) puis reprend : les pochettes refusées finissent par s'afficher. Une pochette chargée une
  // fois est ensuite reprise du cache du navigateur ; une pochette absente (404) devient l'icône de remplacement.
  const ART = { visible: new WeakSet(), timers: new WeakMap(), queue: [], active: 0, pausedUntil: 0, timer: null, ok: new Set(), missing: new Set(), queued: new WeakSet(), loading: new Map() };
  const ART_PARALLEL = 8; // en HTTPS (HTTP/2), le navigateur peut en demander davantage à la fois
  /**
   * Pochettes déjà reçues sur CET appareil (gardées d'une visite à l'autre, 3 000 au plus) : elles sont dans le cache du
   * navigateur ou du service worker, donc affichées tout de suite, toutes ensemble, sans passer par la file.
   */
  const ART_SEEN_MAX = 3000;
  try { for (const u of JSON.parse(localStorage.getItem('player-art-seen') || '[]')) ART.ok.add(u); } catch (e) { /* rien */ }
  let artSeenTimer = null;
  function rememberArt(url) {
    ART.ok.add(url);
    clearTimeout(artSeenTimer);
    artSeenTimer = setTimeout(() => {
      try { localStorage.setItem('player-art-seen', JSON.stringify([...ART.ok].slice(-ART_SEEN_MAX))); } catch (e) { /* stockage plein : sans importance */ }
    }, 2000);
  }
  // Apparition en fondu (court) : les pochettes arrivent en douceur au lieu de surgir ligne par ligne
  document.addEventListener('load', (e) => { const img = e.target; if (img.tagName === 'IMG' && img.dataset && img.dataset.art) img.classList.add('is-in'); }, true);
  let artHeld = 0; // depuis quand les pochettes attendent (la musique manque de réserve) ; 6 s au plus
  function artPump() {
    if (ART.queue.length && audioNeedsData()) {
      if (!artHeld) artHeld = Date.now();
      if (Date.now() - artHeld < 6000) { if (!ART.timer) ART.timer = setTimeout(() => { ART.timer = null; artPump(); }, 500); return; }
    } else artHeld = 0;
    while (ART.active < ART_PARALLEL && ART.queue.length) {
      const wait = ART.pausedUntil - Date.now();
      if (wait > 0) { if (!ART.timer) ART.timer = setTimeout(() => { ART.timer = null; artPump(); }, wait + 50); return; }
      const img = ART.queue.shift();
      ART.queued.delete(img);
      if (!img.isConnected || !img.dataset.art) continue;
      if (!ART.visible.has(img)) continue; // sortie de l'écran entre-temps : redemandée si elle y revient
      const url = img.dataset.art;
      if (ART.ok.has(url)) { img.src = url; continue; }
      if (ART.missing.has(url)) { toPlaceholder(img); continue; }
      if (ART.loading.has(url)) { ART.loading.get(url).push(img); continue; } // même pochette déjà demandée
      const imgs = [img]; ART.loading.set(url, imgs);
      const requeue = () => imgs.forEach((x) => { ART.queue.unshift(x); ART.queued.add(x); });
      ART.active++;
      fetch(url, { credentials: 'same-origin' }).then(async (r) => {
        if (r.status === 429) {
          const s = Math.min(120, Math.max(2, Number(r.headers.get('Retry-After')) || 10));
          ART.pausedUntil = Math.max(ART.pausedUntil, Date.now() + s * 1000);
          requeue();
          return;
        }
        if (!r.ok) { ART.missing.add(url); imgs.forEach(toPlaceholder); return; }
        await r.blob(); // la réponse reste dans le cache du navigateur : l'image s'affiche sans nouvelle demande
        rememberArt(url); imgs.forEach((x) => { x.src = url; });
        imgs.forEach((x) => artIOs.forEach((io) => io.unobserve(x)));
      }).catch(() => {
        img.dataset.tries = String((Number(img.dataset.tries) || 0) + 1);
        if (Number(img.dataset.tries) < 3) requeue(); else imgs.forEach(toPlaceholder);
      }).finally(() => { ART.loading.delete(url); ART.active--; artPump(); });
    }
  }
  // Une observation par zone qui défile (contenu, file d'attente) : la marge de préchargement s'applique à cette zone
  const artIOs = new Map();
  function artObserver(img) {
    const root = img.closest('#main, #queue') || null;
    if (!artIOs.has(root)) {
      // Une pochette n'est demandée que si elle reste près de l'écran 100 ms : en défilant vite (ou en sautant à une
      // lettre), celles qu'on ne fait que traverser ne sont jamais demandées. Sortie de l'écran avant son tour : retirée.
      const io = new IntersectionObserver((entries) => {
        for (const e of entries) {
          const el = e.target;
          clearTimeout(ART.timers.get(el));
          if (!e.isIntersecting) { ART.visible.delete(el); continue; }
          ART.visible.add(el);
          // Déjà reçue sur cet appareil : tout de suite, sans attendre ni passer par la file
          if (el.dataset.art && ART.ok.has(el.dataset.art) && !el.getAttribute('src')) { el.src = el.dataset.art; io.unobserve(el); continue; }
          ART.timers.set(el, setTimeout(() => {
            if (!ART.visible.has(el) || !el.isConnected) return;
            if (el.getAttribute('src')) { io.unobserve(el); return; }
            if (el.dataset.art && !ART.queued.has(el)) { ART.queue.push(el); ART.queued.add(el); artPump(); }
          }, 100));
        }
      }, { root, rootMargin: '600px' }); // demandées un peu avant d'arriver à l'écran
      artIOs.set(root, io);
    }
    return artIOs.get(root);
  }
  const observeArt = (img) => artObserver(img).observe(img);
  const watchArt = (root) => { if (root.querySelectorAll) root.querySelectorAll('img[data-art]:not([src])').forEach(observeArt); };
  new MutationObserver((muts) => {
    for (const m of muts) for (const n of m.addedNodes) {
      if (n.nodeType !== 1) continue;
      if (n.matches && n.matches('img[data-art]:not([src])')) observeArt(n); else watchArt(n);
    }
  }).observe(document.body, { childList: true, subtree: true });

  let toastTimer = null;
  /** Message bref. `sticky` : reste affiché jusqu'à fermeture (✕) ou hideToast() ; `html` : contenu déjà échappé. */
  function toast(text, { sticky = false, html = false } = {}) {
    const el = $('#toast');
    if (html) el.innerHTML = text; else el.textContent = text;
    el.classList.toggle('is-sticky', sticky);
    if (sticky) el.insertAdjacentHTML('beforeend', `<button type="button" class="toast-x" aria-label="${I18N.ta('common.close')}"><i class="fa-solid fa-xmark"></i></button>`);
    el.classList.add('is-on');
    clearTimeout(toastTimer);
    if (!sticky) toastTimer = setTimeout(() => el.classList.remove('is-on'), 2200);
  }
  function hideToast() { clearTimeout(toastTimer); $('#toast').classList.remove('is-on', 'is-sticky'); }
  document.addEventListener('click', (e) => { if (e.target.closest('#toast .toast-x')) hideToast(); });

  // ===========================================================================
  // LECTEUR : file d'attente, lecture, conversion, écran verrouillé
  // ===========================================================================
  const audio = new Audio();
  audio.preload = 'auto';
  /** Secondes de musique déjà chargées devant la position de lecture. */
  function bufferedAhead() {
    const b = audio.buffered; const now = audio.currentTime || 0;
    for (let i = 0; i < b.length; i++) if (b.start(i) <= now + 0.5 && b.end(i) >= now) return b.end(i) - now;
    return 0;
  }
  /**
   * La lecture manque-t-elle de réserve ? (en train de charger, ou moins de 10 s d'avance) Les pochettes et les
   * téléchargements hors ligne attendent alors leur tour : la musique passe avant l'affichage des pages.
   */
  const audioNeedsData = () => !audio.paused && !audio.ended && (audio.readyState < 3 || (Number.isFinite(audio.duration) && audio.duration - audio.currentTime > 10 && bufferedAhead() < 10));
  let hls = null;
  let SERVER = store.get('server', null); // plex | jellyfin | emby | navidrome (donné par /api/player/home)

  const P = {
    queue: [],        // morceaux { id, title, artist, album, albumId, art, duration, uid }
    index: -1,
    original: null,   // ordre d'origine quand l'aléatoire est actif
    shuffle: store.get('shuffle', false),
    repeat: store.get('repeat', 'off'), // off | all | one
    source: null,     // { label, href } : d'où vient la lecture (album, playlist…)
    scrobbled: false,
    uidSeq: 1
  };
  const current = () => P.queue[P.index] || null;
  /** « Titre — Artiste (id) », pour le journal de diagnostic. */
  const trackLabel = (t) => (t ? `${t.title || ''} — ${t.artist || ''} (${t.id})` : '');
  const withUid = (t) => ({ id: t.id, title: t.title, artist: t.artist || '', album: t.album || '', albumId: t.albumId || '', art: t.art || '', duration: Number(t.duration) || 0, ...(t.auto ? { auto: t.auto } : {}), ...(t.man ? { man: 1 } : {}), ...(t.kind === 'episode' ? { kind: 'episode', epId: t.epId, podcastId: t.podcastId, pos: t.pos || 0, done: !!t.done, posAt: t.posAt || 0 } : {}), profile: t.profile || Lib.effective() || '', uid: P.uidSeq++ });

  function shuffled(list) { const a = list.slice(); for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; }

  /**
   * Mélange intelligent : la file est d'abord mélangée au hasard (la lecture démarre tout de suite), puis le serveur
   * renvoie un ordre « par petits groupes de 3 à 5 morceaux proches » (genre, BPM, année, tonalité, artiste), appliqué
   * aux titres pas encore joués. Pas appliqué si la file a changé entre-temps (titre ajouté, retiré, aléatoire coupé).
   * À partir de 8 titres à venir ; en dessous, le hasard suffit.
   */
  const SmartShuffle = (() => {
    let seq = 0; let retry = null; let tries = 0; let lastUids = null;
    async function apply(again = false) {
      if (!again) { tries = 0; clearTimeout(retry); }
      const cur = current();
      if (!cur || !P.shuffle) return;
      const up = P.queue.slice(P.index + 1).filter((t) => !t.auto);
      // Nouvel essai : seulement si la file n'a pas été touchée depuis (sinon on garderait pas l'ordre choisi à la main)
      if (again && (!lastUids || up.some((t, i) => t.uid !== lastUids[lastUids.length - up.length + i]))) return;
      if (up.length < 8) return;
      const my = ++seq;
      let r;
      try {
        r = await post(withProfile('/api/player/smart-shuffle', cur.profile || Lib.effective()), {
          first: cur.id, firstAlbumId: cur.albumId, firstArtist: cur.artist,
          tracks: up.map((t) => ({ id: t.id, albumId: t.albumId, artist: t.artist }))
        });
      } catch (e) { return; } // serveur injoignable : le hasard reste
      if (my !== seq || !P.shuffle || !r || !Array.isArray(r.order)) return;
      // File inchangée ? (le titre en cours a pu avancer pendant le calcul : les titres restants sont la fin de ceux envoyés)
      const now = P.queue.slice(P.index + 1).filter((t) => !t.auto);
      const tail = up.slice(up.length - now.length);
      if (!now.length || now.some((t, i) => t.uid !== tail[i].uid)) return;
      const byId = new Map(); for (const t of now) { if (!byId.has(t.id)) byId.set(t.id, []); byId.get(t.id).push(t); }
      const ordered = [];
      for (const id of r.order) { const l = byId.get(String(id)); if (l && l.length) ordered.push(l.shift()); }
      for (const l of byId.values()) ordered.push(...l); // oubliés par le serveur : à la fin
      const autos = P.queue.slice(P.index + 1).filter((t) => t.auto);
      P.queue = [...P.queue.slice(0, P.index + 1), ...ordered, ...autos];
      P.smart = { known: r.known || 0, total: r.total || ordered.length };
      lastUids = ordered.map((t) => t.uid);
      saveState(); renderQueue();
      // Une partie des titres n'était pas encore analysée : le serveur continue ; on redemande l'ordre dans 20 s
      // (5 fois au plus), et les titres pas encore joués sont rangés de mieux en mieux
      clearTimeout(retry);
      if (r.total && r.known < r.total * 0.9 && tries < 5) { tries++; retry = setTimeout(() => { if (my === seq) apply(true); }, 20000); }
    }
    return { apply };
  })();

  /** Lance une liste de morceaux à partir de `start` (en aléatoire si demandé). */
  /**
   * Même album ? Le catalogue (Deezer) et les tags écrivent souvent un titre autrement :
   * « Into The Wild (Music For The Motion Picture) » / « Into the Wild: Music for the Motion Picture »,
   * « Janis Joplin's Greatest Hits » / « Janis Joplin’s Greatest Hits », « Pearl » / « Pearl (Legacy Edition) ».
   * Règles générales (pas de cas par cas), de la plus sûre à la plus souple :
   *  1. mêmes lettres et chiffres (ponctuation, accents, casse, « & » = « and » ignorés) ;
   *  2. même titre principal (avant « ( », « [ », « : », « - ») : le reste est un sous-titre ou une édition, sauf s'il
   *     désigne un autre volume (Vol. 2, Part II, Disc 3…) ;
   *  3. mêmes mots une fois retirés ceux d'édition (deluxe, remastered, édition, bonus, anniversaire…) et les années ;
   *  4. presque les mêmes lettres (fautes de frappe : 92 % de ressemblance, titres d'au moins 8 lettres).
   */
  const Match = (() => {
    const clean = (x) => String(x || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[’‘`´]/g, "'").replace(/&/g, ' and ').replace(/'/g, '');
    const words = (x) => clean(x).split(/[^\p{L}\p{N}]+/u).filter(Boolean);
    const compact = (x) => words(x).join('');
    const SEP = /\s*(?:[([:]|\s[-–—]\s)/;
    const core = (x) => compact(String(x || '').split(SEP)[0]);
    const rest = (x) => { const m = SEP.exec(String(x || '')); return m ? clean(String(x).slice(m.index)) : ''; };
    const OTHER_PART = /\b(vol|volume|part|pt|chapter|chapitre|book|disc|disque|cd|episode|act)\b|\b(ii|iii|iv|vi|vii|viii|ix)\b|\b\d{1,2}\b/;
    const EDITION = new Set(['deluxe', 'edition', 'version', 'remaster', 'remastered', 'remasterise', 'expanded', 'anniversary', 'anniversaire', 'bonus', 'track', 'tracks', 'special', 'collectors', 'collector', 'extended', 'complete', 'legacy', 'super', 'reissue', 'explicit', 'clean', 'mono', 'stereo', 'hd', 'hi', 'res', 'the']);
    const meaningful = (x) => words(x).filter((w) => !EDITION.has(w) && !/^(19|20)\d\d$/.test(w) && !/^\d+(th|e|eme)$/.test(w));
    function lev(a, b) {
      if (Math.abs(a.length - b.length) > 3) return 99;
      let prev = Array.from({ length: b.length + 1 }, (v, i) => i);
      for (let i = 1; i <= a.length; i++) {
        const cur = [i];
        for (let j = 1; j <= b.length; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
        prev = cur;
      }
      return prev[b.length];
    }
    function album(a, b) {
      const ca = compact(a); const cb = compact(b);
      if (!ca || !cb) return false;
      if (ca === cb) return true;
      const ka = core(a); const kb = core(b);
      if (ka && ka === kb && ka.length >= 3 && !OTHER_PART.test(rest(a)) && !OTHER_PART.test(rest(b))) return true;
      const ma = meaningful(a); const mb = meaningful(b);
      if (ma.length && ma.join(' ') === mb.join(' ')) return true;
      const long = Math.max(ca.length, cb.length);
      return Math.min(ca.length, cb.length) >= 8 && 1 - lev(ca, cb) / long >= 0.92;
    }
    /** Même artiste : mêmes lettres, ou l'un contient l'autre en entier (« Janis Joplin » / « Janis Joplin & Big Brother… »). */
    function artist(a, b) {
      const ca = compact(a); const cb = compact(b);
      if (!ca || !cb) return false;
      if (ca === cb) return true;
      const wa = ` ${words(a).join(' ')} `; const wb = ` ${words(b).join(' ')} `;
      return Math.min(ca.length, cb.length) >= 4 && (wa.includes(wb) || wb.includes(wa));
    }
    /** Le titre principal, sans ponctuation : à chercher dans la bibliothèque (sa recherche compare le texte tel quel). */
    const query = (x) => words(String(x || '').split(SEP)[0]).join(' ');
    return { album, artist, query };
  })();

  /**
   * Titres et albums supprimés depuis le lecteur : cachés partout (listes, cartes, lecture) le temps que le serveur
   * rescanne et les oublie (15 min, gardé au rechargement).
   */
  const Gone = (() => {
    const load = () => { const v = store.get('gone', {}); const now = Date.now(); for (const k of Object.keys(v)) if (now - v[k] > 15 * 60 * 1000) delete v[k]; return v; };
    return { has: (id) => Boolean(id) && Object.prototype.hasOwnProperty.call(load(), String(id)), add: (list) => { const v = load(); list.forEach((id) => { v[String(id)] = Date.now(); }); store.set('gone', v); } };
  })();
  function playList(tracks, start = 0, { source = null, shuffle = null } = {}) {
    P.partial = tracks.partial && source ? source.href : null; // playlist encore incomplète : voir completeQueue
    if (tracks[start] && Gone.has(tracks[start].id)) start = 0;
    const startTrack = tracks[start];
    tracks = tracks.filter((t) => t && !Gone.has(t.id));
    start = Math.max(0, tracks.indexOf(startTrack));
    const list = tracks.filter((t) => t && t.id).map(withUid);
    if (!list.length) return;
    if (shuffle !== null) { P.shuffle = shuffle; store.set('shuffle', P.shuffle); }
    P.source = source; P.radio = false;
    if (P.shuffle) {
      const first = shuffle === true && start === 0 ? list[Math.floor(Math.random() * list.length)] : list[start];
      P.original = list;
      P.queue = [first, ...shuffled(list.filter((t) => t !== first))];
      P.index = 0;
    } else {
      P.original = null; P.queue = list; P.index = Math.min(Math.max(0, start), list.length - 1);
    }
    load(true, 0, 'list');
    P.smart = null;
    if (P.shuffle) SmartShuffle.apply();
  }

  /** Lecture lancée sur les premiers titres d'une playlist : la suite (all), arrivée depuis, rejoint la file. */
  function completeQueue(first, all) {
    const href = `/player/playlist/${enc(first.playlist.id)}`;
    if (P.partial !== href || !P.source || P.source.href !== href || !current()) return;
    P.partial = null;
    const had = new Set(first.tracks.map((t) => t.entry || t.id));
    const rest = all.tracks.filter((t) => t.id && !had.has(t.entry || t.id) && !Gone.has(t.id)).map(withUid);
    if (!rest.length) return;
    if (P.shuffle && P.original) {
      P.original.push(...rest);
      P.queue = [...P.queue.slice(0, P.index + 1), ...shuffled([...P.queue.slice(P.index + 1), ...rest])];
      P.smart = null; SmartShuffle.apply();
    } else P.queue.push(...rest);
    saveState(); renderQueue();
  }

  /**
   * Playlist en cours d'écoute (`href`) triée autrement : la suite de la file prend ce nouvel ordre à partir du titre en
   * cours, comme s'il venait d'être lancé depuis la page. Les titres ajoutés à la main restent où ils sont : « lire
   * ensuite » juste après le titre en cours, les autres (et la lecture automatique) à la fin. En aléatoire, la file ne
   * bouge pas : le nouvel ordre servira quand l'aléatoire sera coupé.
   */
  function reorderQueue(href, tracks) {
    if (!current() || !P.source || String(P.source.href).split('?')[0] !== href) return;
    const free = new Map(); // titre -> ses places dans la playlist (il peut y être deux fois)
    tracks.forEach((t, i) => { const k = String(t.id); if (free.has(k)) free.get(k).push(i); else free.set(k, [i]); });
    const list = P.original || P.queue; const pos = new Map();
    const claim = (t) => { const f = !t.auto && !t.man && free.get(String(t.id)); if (f && f.length) pos.set(t.uid, f.pop()); };
    const cur = current(); claim(cur);
    list.forEach((t) => { if (t.uid !== cur.uid) claim(t); });
    const own = (t) => pos.has(t.uid);
    const sorted = list.filter((t) => own(t) && t.uid !== cur.uid).sort((a, b) => pos.get(a.uid) - pos.get(b.uid));
    if (P.original) {
      const s = own(cur) ? [...sorted, cur].sort((a, b) => pos.get(a.uid) - pos.get(b.uid)) : sorted;
      P.original = [...s, ...list.filter((t) => !own(t))];
    } else {
      const before = list.slice(0, P.index); const after = list.slice(P.index + 1);
      // Titre en cours ajouté à la main : la suite reprend après le dernier titre de la playlist joué avant lui
      const from = own(cur) ? cur : before.slice().reverse().find(own);
      const at = from ? pos.get(from.uid) : -1;
      let n = 0; while (n < after.length && !own(after[n]) && !after[n].auto) n++;
      const head = [...before.filter((t) => !own(t)), ...sorted.filter((t) => pos.get(t.uid) <= at)];
      P.queue = [...head, cur, ...after.slice(0, n), ...sorted.filter((t) => pos.get(t.uid) > at), ...after.slice(n).filter((t) => !own(t))];
      P.index = head.length;
    }
    saveState(); renderQueue();
  }

  function setShuffle(on) {
    P.shuffle = on; store.set('shuffle', on);
    const cur = current();
    if (cur) {
      if (on) {
        P.smart = null;
        P.original = P.queue.slice();
        P.queue = [...P.queue.slice(0, P.index + 1), ...shuffled(P.queue.slice(P.index + 1))];
        setTimeout(() => SmartShuffle.apply(), 0);
      } else if (P.original) {
        // Déjà joués (dans l'ordre où ils l'ont été), titre en cours, puis TOUS les titres pas encore joués, dans
        // l'ordre d'origine : aucun titre de la file n'est perdu, même ceux placés avant le titre en cours à l'origine.
        const played = P.queue.slice(0, P.index);
        const upcoming = P.queue.slice(P.index + 1);
        const left = new Set(upcoming.map((t) => t.uid));
        const back = P.original.filter((t) => left.has(t.uid));
        const inBack = new Set(back.map((t) => t.uid));
        const extra = upcoming.filter((t) => !inBack.has(t.uid)); // ajoutés pendant l'aléatoire : à la fin
        P.queue = [...played, cur, ...back, ...extra]; P.index = played.length; P.original = null;
      }
    }
    saveState(); renderControls(); renderQueue();
  }

  function cycleRepeat() {
    P.repeat = { off: 'all', all: 'one', one: 'off' }[P.repeat] || 'off';
    store.set('repeat', P.repeat); renderControls();
  }

  function playNext(tracks) {
    const list = tracks.map((t) => ({ ...withUid(t), man: 1 })); // man : ajouté à la main (voir reorderQueue)
    if (!current()) return playList(tracks, 0);
    P.queue.splice(P.index + 1, 0, ...list);
    if (P.original) P.original.push(...list);
    saveState(); renderQueue(); toast(list.length > 1 ? `${I18N.t('player.x_tracks_played_next', list.length)}` : I18N.t('player.playing_next'));
  }
  function addToQueue(tracks) {
    const list = tracks.map((t) => ({ ...withUid(t), man: 1 })); // man : ajouté à la main (voir reorderQueue)
    if (!current()) return playList(tracks, 0);
    P.queue.push(...list);
    if (P.original) P.original.push(...list);
    saveState(); renderQueue(); toast(list.length > 1 ? `${I18N.t('player.x_tracks_added_to_the_queue', list.length)}` : I18N.t('player.added_to_the_queue'));
  }

  // --- Playlists hors ligne : leurs morceaux gardés sur l'appareil (Cache Storage), lus par le service worker ---
  // Chaque morceau est gardé une fois (sous /player/hors-ligne/<id>), même s'il est dans plusieurs playlists. Le fichier
  // d'origine s'il est lisible ici, sinon la version MP3 du serveur. La liste des playlists (id → titre, morceaux) est
  // dans localStorage ; leur contenu (pour les ouvrir sans réseau) est gardé avec les morceaux.
  const Offline = (() => {
    const CACHE = 'lecteur-hors-ligne';
    const trackKey = (id) => `/player/hors-ligne/${enc(id)}`;
    const listKey = (pid) => `/player/hors-ligne/playlist/${enc(pid)}`;
    const all = () => store.get('offline', {});
    const save = (v) => store.set('offline', v);
    const progress = {}; // pid → { done, total, failed, running }
    let busy = Promise.resolve();
    const open = () => caches.open(CACHE);
    const supported = () => 'caches' in window && 'serviceWorker' in navigator;
    async function has(id) { return Boolean(await (await open()).match(trackKey(id))); }
    /** Le navigateur sait-il lire ce fichier ? (« audio/mp4 » peut être de l'ALAC, illisible hors Safari) */
    function playable(blob) {
      return new Promise((resolve) => {
        const a = new Audio(); const url = URL.createObjectURL(blob);
        const done = (ok) => { clearTimeout(timer); a.removeAttribute('src'); a.load(); URL.revokeObjectURL(url); resolve(ok); };
        // Délai dépassé ≠ illisible (navigateur occupé, gros fichier) : seule une vraie erreur de lecture fait convertir
        const timer = setTimeout(() => done(true), 5000);
        a.preload = 'metadata'; a.muted = true;
        a.addEventListener('loadedmetadata', () => done(Number.isFinite(a.duration) || a.duration === Infinity), { once: true });
        a.addEventListener('error', () => done(false), { once: true });
        a.src = url;
      });
    }
    /** Prévient le service worker : il ne sert depuis l'appareil que les morceaux qui y sont gardés. */
    let swTimer = null;
    function notifySW() {
      clearTimeout(swTimer);
      swTimer = setTimeout(() => { try { const c = navigator.serviceWorker && navigator.serviceWorker.controller; if (c) c.postMessage({ type: 'offline-changed' }); } catch (e) { /* rien */ } }, 300);
    }
    /** Erreur de contrôle d'un morceau (incomplet, trop court) : le morceau n'est pas gardé, il est redemandé. */
    const integrity = (why) => Object.assign(new Error(why), { integrity: true });
    /** Taille annoncée par le serveur (null si inconnue : flux converti, réponse compressée). */
    const announced = (res) => { const n = Number(res.headers.get('content-length')); return n > 0 && !res.headers.get('content-encoding') ? n : null; };
    async function download(url) {
      const res = await fetch(url);
      if (res.status === 429) { const e = new Error(I18N.t('player.too_many_requests')); e.retryAfter = Number(res.headers.get('Retry-After')) || 30; throw e; }
      if (!res.ok) throw new Error(`${I18N.t('common.error_x', res.status)}`);
      const blob = await res.blob();
      if (!blob.size) throw new Error('fichier vide');
      const len = announced(res);
      if (len && blob.size !== len) throw integrity(`taille ${blob.size} au lieu de ${len}`);
      return { blob, type: (res.headers.get('content-type') || '').split(';')[0] || 'audio/mpeg', len };
    }
    /** Durée que le navigateur lit dans un fichier : nombre, NaN (illisible) ou null (pas de réponse à temps). */
    function durationOf(blob) {
      return new Promise((resolve) => {
        const a = new Audio(); const url = URL.createObjectURL(blob); let over = false;
        const done = (v) => { if (over) return; over = true; clearTimeout(timer); a.removeAttribute('src'); a.load(); URL.revokeObjectURL(url); resolve(v); };
        const timer = setTimeout(() => done(null), 8000);
        a.preload = 'metadata'; a.muted = true;
        a.addEventListener('loadedmetadata', () => done(a.duration), { once: true });
        a.addEventListener('error', () => done(NaN), { once: true });
        a.src = url;
      });
    }
    /** Durée lue nettement plus courte que celle de la bibliothèque (au moins 10 % et 5 s de moins) ? */
    const tooShort = (d, expect) => expect > 30 && Number.isFinite(d) && d > 0 && d < expect * 0.9 && expect - d > 5;
    /**
     * Contrôle par la durée, pour les formats dont la durée se déduit de la taille (MP3, AAC : une version tronquée
     * annonce une durée plus courte) et pour toute version convertie (sa taille n'est jamais annoncée).
     */
    async function checkDuration(blob, type, expect, converted) {
      if (!(expect > 30) || !(converted || type === 'audio/mpeg' || type === 'audio/aac')) return null;
      const d = await durationOf(blob);
      if (Number.isNaN(d)) throw integrity('illisible');
      if (tooShort(d, expect)) throw integrity(`durée ${Math.round(d)} s au lieu de ${Math.round(expect)} s`);
      return Number.isFinite(d) ? d : null;
    }
    /** Vrai format d'un fichier, d'après ses premiers octets (le type annoncé par le serveur n'est pas toujours fiable). */
    async function sniff(blob) {
      const b = new Uint8Array(await blob.slice(0, 12).arrayBuffer().catch(() => new ArrayBuffer(0)));
      const s = String.fromCharCode(...b);
      if (s.startsWith('fLaC')) return 'audio/flac';
      if (s.slice(4, 8) === 'ftyp') return 'audio/mp4';
      if (s.startsWith('OggS')) return 'audio/ogg';
      if (s.startsWith('RIFF') && s.slice(8, 12) === 'WAVE') return 'audio/wav';
      if (s.startsWith('ID3')) return 'audio/mpeg';
      if (b[0] === 0xFF && (b[1] & 0xE0) === 0xE0) return (b[1] & 0x06) === 0 ? 'audio/aac' : 'audio/mpeg'; // ADTS (AAC) ou MP3
      return '';
    }
    /**
     * Télécharge un morceau et le garde, après contrôle : taille annoncée par le serveur, et durée comparée à celle de
     * la bibliothèque (`expect`, en secondes) quand la taille ne suffit pas. Un morceau qui échoue au contrôle n'est pas
     * gardé (erreur `integrity`), il sera redemandé.
     * `safe` (réparation d'un morceau déjà gardé) : le nouveau fichier est vérifié avant de remplacer l'ancien.
     */
    async function fetchTrack(id, profile, pr, expect = 0, { safe = false } = {}) {
      // Adresse avec « / » final : jamais servie par le service worker, donc toujours le fichier du serveur (sinon la
      // réparation d'un morceau déjà gardé relirait la copie abîmée de l'appareil)
      const url = withProfile(`/api/playlists/stream/?id=${enc(id)}`, profile || Lib.effective());
      const t0 = performance.now();
      // Format reconnu d'après les premiers octets, avant de tout télécharger : un fichier que l'appareil ne sait pas
      // lire part directement en version MP3 (avant : téléchargé en entier pour rien, puis une seconde fois converti)
      const head = await peek(url);
      if (head && !audio.canPlayType(head)) {
        const f2 = await download(`${url}&mp3=1`); if (pr) pr.mp3 = (pr.mp3 || 0) + 1;
        f2.type = 'audio/mpeg'; f2.dur = await checkDuration(f2.blob, f2.type, expect, true);
        return store2(id, f2, performance.now() - t0, pr, { orig: head, converted: true });
      }
      // Format sûr et lisible ici : écrit dans le stockage au fil de l'arrivée, sans copie en mémoire (avant : le morceau
      // entier gardé en mémoire puis recopié, des écritures de 3 à 50 s qui se gênaient entre elles)
      if (!safe && head && STREAMABLE.includes(head) && streamOk) {
        try { return await streamTo(id, url, head, t0, pr, expect); } catch (e) {
          if (e.retryAfter || e.integrity) throw e;
          if (e instanceof TypeError) streamOk = false; // écriture au fil de l'eau pas prise en charge ici : méthode d'avant
        }
      }
      let f = await download(url).catch((e) => { if (e.retryAfter || e.integrity) throw e; return null; });
      if (f) { const real = await sniff(f.blob); if (real) f.type = real; }
      const orig = f ? f.type : head;
      const can = f ? audio.canPlayType(f.type) : '';
      // « probably » : lisible sans vérifier ; « maybe » : on essaie de le lire ; rien : version MP3 du serveur
      let netMs = performance.now() - t0; let converted = false;
      if (!f || !can || (can !== 'probably' && !(await playable(f.blob)))) { const t1 = performance.now(); f = await download(`${url}&mp3=1`); f.type = 'audio/mpeg'; converted = true; netMs += performance.now() - t1; if (pr) pr.mp3 = (pr.mp3 || 0) + 1; }
      f.dur = await checkDuration(f.blob, f.type, expect, converted);
      return store2(id, f, netMs, pr, { orig, converted });
    }
    /** Premiers octets d'un morceau → son format (ou '' si inconnu / pas de réponse) ; le reste n'est pas téléchargé. */
    async function peek(url) {
      const ctrl = new AbortController();
      try {
        const res = await fetch(url, { headers: { Range: 'bytes=0-15' }, signal: ctrl.signal });
        if (!res.ok || !res.body) { ctrl.abort(); return ''; }
        const rd = res.body.getReader(); const { value } = await rd.read(); ctrl.abort();
        return value ? await sniff(new Blob([value])) : '';
      } catch (e) { ctrl.abort(); return ''; }
    }
    // Formats dont l'en-tête suffit à savoir qu'ils se liront (le M4A peut cacher de l'ALAC : vérifié après téléchargement)
    const STREAMABLE = ['audio/mpeg', 'audio/flac', 'audio/wav', 'audio/aac'];
    let streamOk = typeof TransformStream === 'function';
    async function streamTo(id, url, type, t0, pr, expect) {
      const res = await fetch(url);
      if (res.status === 429) { const e = new Error(I18N.t('player.too_many_requests')); e.retryAfter = Number(res.headers.get('Retry-After')) || 30; throw e; }
      if (!res.ok || !res.body) throw new Error(`${I18N.t('common.error_x', res.status)}`);
      let n = 0;
      const body = res.body.pipeThrough(new TransformStream({ transform(chunk, ctl) { n += chunk.byteLength; ctl.enqueue(chunk); } }));
      const len = announced(res);
      // Écriture d'un seul tenant : si le réseau coupe en route, rien n'est gardé (le morceau sera repris plus tard).
      // La taille notée est celle réellement reçue.
      const c = await open();
      await c.put(trackKey(id), new Response(body, { headers: { 'Content-Type': type } }));
      if (!n) { await c.delete(trackKey(id)); throw new Error('fichier vide'); }
      // Contrôle après coup (morceau qui n'était pas encore gardé : le retirer ne perd rien)
      let dur = null;
      try {
        if (len && n !== len) throw integrity(`taille ${n} au lieu de ${len}`);
        if (expect > 30 && (type === 'audio/mpeg' || type === 'audio/aac')) { const hit = await c.match(trackKey(id)); dur = hit ? await checkDuration(await hit.blob(), type, expect, false) : null; }
      } catch (e) { await c.delete(trackKey(id)); throw e; }
      setMeta(id, { f: type, o: type, s: n, e: len || 0, d: dur ? Math.round(dur) : 0 });
      repairs.delete(String(id)); keepRepairs();
      sizeMemo.set(String(id), n); keepMemo();
      notifySW();
      if (pr) { (pr.timing = pr.timing || []).push([n, performance.now() - t0, null]); if (pr.timing.length > 12) pr.timing.shift(); }
      return n;
    }
    async function store2(id, f, netMs, pr, { orig = '', converted = false } = {}) {
      const t2 = performance.now();
      await (await open()).put(trackKey(id), new Response(f.blob, { headers: { 'Content-Type': f.type, 'Content-Length': String(f.blob.size) } }));
      setMeta(id, { f: f.type, o: orig || f.type, c: converted ? 1 : 0, s: f.blob.size, e: f.len || 0, d: f.dur ? Math.round(f.dur) : 0 });
      repairs.delete(String(id)); keepRepairs();
      sizeMemo.set(String(id), f.blob.size); keepMemo();
      notifySW();
      // Où passe le temps : réseau (serveur → appareil) ou enregistrement sur l'appareil
      if (pr) { (pr.timing = pr.timing || []).push([f.blob.size, netMs, performance.now() - t2]); if (pr.timing.length > 12) pr.timing.shift(); }
      return f.blob.size;
    }
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    function emit(pid) { document.dispatchEvent(new CustomEvent('offline-progress', { detail: { pid, ...progress[pid] } })); }
    /**
     * Télécharge les morceaux de la playlist qui manquent, sans gêner le reste : 3 à la fois seulement quand rien ne
     * joue et que personne n'utilise le site ; pendant l'écoute ou la navigation, un seul à la fois ; et rien du tout
     * tant que la lecture charge (mise en mémoire), pour qu'elle ne soit jamais ralentie.
     * Si le serveur demande d'attendre (429), le morceau est repris après le délai indiqué (3 essais au plus).
     */
    const PARALLEL = 3;
    const listening = () => !audio.paused && !audio.ended;
    // Lecture qui charge, rattrape son retard ou n'a presque plus d'avance : tout attend, la lecture passe avant
    const buffering = () => audioNeedsData();
    const userActive = () => Date.now() - lastActive < 5000;
    function sync(pid) {
      busy = busy.then(async () => {
        const rec = all()[pid]; if (!rec) return;
        const c = await open();
        const onDevice = new Set((await c.keys()).map((r) => { const m = /\/player\/hors-ligne\/([^/]+)$/.exec(new URL(r.url).pathname); return m ? decodeURIComponent(m[1]) : null; }).filter(Boolean));
        const missing = rec.ids.filter((id) => !onDevice.has(id));
        const data = await saved(pid).catch(() => null); // durées de la bibliothèque, pour le contrôle des morceaux
        const expectOf = new Map(((data && data.tracks) || []).map((t) => [String(t.id), Number(t.duration) || 0]));
        progress[pid] = { done: rec.ids.length - missing.length, total: rec.ids.length, failed: 0, running: missing.length > 0 && !rec.paused, paused: !!rec.paused, recent: [] };
        emit(pid);
        if (rec.paused) return; // en pause : rien à télécharger tant qu'on ne reprend pas
        let next = 0;
        const worker = async (n) => {
          const going = () => { const r = all()[pid]; return !!r && !r.paused; }; // retirée ou mise en pause : on s'arrête
          while (next < missing.length && going()) {
            if (buffering()) { await wait(1000); continue; }
            // Écoute en cours, ou site en cours d'utilisation : un seul téléchargement continue
            if (n > 0 && (listening() || userActive())) { await wait(1000); continue; }
            const id = missing[next++];
            let ok = false;
            for (let attempt = 0; attempt < 3 && !ok; attempt++) {
              try {
                const n0 = await fetchTrack(id, rec.profile, progress[pid], expectOf.get(String(id)) || 0); ok = true;
                // Débit réel (60 dernières secondes), affiché à côté de l'avancement
                const now = Date.now(); const rc = progress[pid].recent; rc.push([now, n0 || 0]);
                while (rc.length > 1 && now - rc[0][0] > 60000) rc.shift();
              } catch (e) {
                // Serveur qui demande d'attendre : on attend ; morceau incomplet : nouvel essai ; autre erreur : abandon
                if (e.integrity) { Journal.add('off_reject', id, e.message); await wait(2000); continue; }
                if (!e.retryAfter) break;
                await wait(e.retryAfter * 1000 + 500);
              }
            }
            if (ok) progress[pid].done++; else progress[pid].failed++;
            emit(pid);
            if (listening()) await wait(1000); // respiration entre deux morceaux pendant l'écoute
          }
        };
        await Promise.all(Array.from({ length: PARALLEL }, (_, n) => worker(n)));
        progress[pid].running = false; progress[pid].paused = !!(all()[pid] || {}).paused; emit(pid);
      }).catch(() => {});
      return busy;
    }
    /**
     * Pause / reprise du téléchargement d'une playlist. La pause est retenue (rechargement, redémarrage de l'appli) ;
     * les morceaux déjà en cours se terminent, aucun autre ne démarre. Les morceaux gardés restent écoutables.
     */
    const paused = (pid) => !!(all()[pid] || {}).paused;
    /** Débit et rythme actuels, pour l'affichage : « 0,6 Mo/s · 1 à la fois (écoute en cours) ». */
    function speedText(pid) {
      const pr = progress[pid]; if (!pr || !pr.running || pr.paused) return '';
      const rc = pr.recent || []; const parts = [];
      if (rc.length >= 2) { const secs = (Date.now() - rc[0][0]) / 1000; const bytes = rc.slice(1).reduce((n, x) => n + x[1], 0); if (secs > 0) parts.push(I18N.t('player.per_second_x', fmtBytes(bytes / secs))); }
      const tm = pr.timing || [];
      if (tm.length) {
        // Morceaux écrits au fil de l'eau : réseau et enregistrement ne font qu'un (pas de temps d'enregistrement à part)
        const b = tm.reduce((n, x) => n + x[0], 0); const net = tm.reduce((n, x) => n + x[1], 0) / 1000;
        const sv = tm.filter((x) => x[2] != null);
        if (net > 0) parts.push(I18N.t('player.network_x_per_track', fmtBytes(b / net)));
        if (sv.length) parts.push(I18N.t('player.saving_x_s_per_track', (sv.reduce((n, x) => n + x[2], 0) / 1000 / sv.length).toFixed(1)));
      }
      if (pr.mp3) parts.push(I18N.t('player.x_converted_to_mp3', pr.mp3));
      parts.push(listening() ? I18N.t('player.one_at_a_time_listening') : userActive() ? I18N.t('player.one_at_a_time_using') : I18N.t('player.x_at_a_time', PARALLEL));
      return ` · ${parts.join(' · ')}`;
    }
    function pause(pid) {
      const v = all(); if (!v[pid]) return;
      v[pid] = { ...v[pid], paused: true }; save(v);
      if (progress[pid]) { progress[pid].paused = true; emit(pid); }
    }
    function resume(pid) {
      const v = all(); if (!v[pid]) return;
      const { paused: _p, ...rest } = v[pid]; v[pid] = rest; save(v);
      if (progress[pid]) { progress[pid].paused = false; emit(pid); }
      return sync(pid);
    }
    async function enable(pid, data) {
      if (!supported()) throw new Error(I18N.t('player.this_device_can_t_keep_music'));
      if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
      const lib = Lib.current();
      const v = all(); v[pid] = { title: data.playlist.title, ids: [...new Set(data.tracks.map((t) => t.id))], at: Date.now(), profile: Lib.effective() || null, profileName: lib ? lib.name : '' }; save(v);
      savedMemo.set(pid, data);
      await (await open()).put(listKey(pid), new Response(JSON.stringify(data), { headers: { 'Content-Type': 'application/json' } }));
      sync(pid);
    }
    async function disable(pid) {
      const v = all(); const rec = v[pid]; delete v[pid]; save(v);
      delete progress[pid]; savedMemo.delete(pid);
      if (!rec) return;
      const kept = new Set(Object.values(v).flatMap((r) => r.ids));
      const c = await open();
      for (const id of rec.ids) if (!kept.has(id)) { await c.delete(trackKey(id)); forgetSize(id); dropMeta(id); repairs.delete(String(id)); }
      keepRepairs();
      await c.delete(listKey(pid));
      notifySW();
    }
    /** Playlist ouverte avec le réseau : sa liste de morceaux suit celle du serveur (ajouts téléchargés, retraits effacés). */
    async function refresh(pid, data) {
      const v = all(); const rec = v[pid]; if (!rec) return;
      const ids = [...new Set(data.tracks.map((t) => t.id))];
      const gone = rec.ids.filter((id) => !ids.includes(id));
      v[pid] = { ...rec, title: data.playlist.title, ids }; save(v);
      const c = await open();
      savedMemo.set(pid, data);
      await c.put(listKey(pid), new Response(JSON.stringify(data), { headers: { 'Content-Type': 'application/json' } }));
      const kept = new Set(Object.values(v).flatMap((r) => r.ids));
      for (const id of gone) if (!kept.has(id)) { await c.delete(trackKey(id)); forgetSize(id); dropMeta(id); }
      if (gone.length) notifySW();
      sync(pid);
    }
    /**
     * Morceaux réellement présents sur l'appareil (fichier téléchargé), avec leurs infos, tirés des playlists gardées.
     * Sert à la recherche et à « Bibliothèque › Titres » sans réseau, et au filtre « Disponibles hors ligne ».
     */
    async function tracksOnDevice() {
      if (!supported()) return [];
      const keys = await (await open()).keys();
      const cached = new Set(keys.map((r) => { const m = /\/player\/hors-ligne\/([^/]+)$/.exec(new URL(r.url).pathname); return m ? decodeURIComponent(m[1]) : null; }).filter(Boolean));
      const byId = new Map(); const recs = all();
      for (const pid of Object.keys(recs)) {
        const d = await saved(pid).catch(() => null);
        // Épisodes de podcasts gardés : pas des titres de musique (ni Titres, ni recherche)
        if (d) for (const t of d.tracks || []) if (t.kind !== 'episode' && cached.has(t.id) && !byId.has(t.id)) byId.set(t.id, { ...t, profile: t.profile || recs[pid].profile || '' });
      }
      return [...byId.values()];
    }
    /** Contenu gardé d'une playlist hors ligne (pour l'ouvrir sans réseau), ou null. */
    // Contenu des playlists gardées, retenu en mémoire : la page « Sur l'appareil » n'attend pas le stockage, occupé
    // par les morceaux en cours d'enregistrement pendant un téléchargement
    const savedMemo = new Map();
    async function saved(pid) {
      if (!supported() || !all()[pid]) return null;
      if (savedMemo.has(pid)) return savedMemo.get(pid);
      const hit = await (await open()).match(listKey(pid));
      const d = hit ? await hit.json() : null;
      if (d) savedMemo.set(pid, d);
      return d;
    }
    const savedNow = (pid) => savedMemo.get(pid);
    async function size() {
      if (!supported()) return { tracks: 0, bytes: 0 };
      const c = await open(); let bytes = 0; let tracks = 0;
      for (const req of await c.keys()) {
        if (/\/playlist\//.test(req.url)) continue;
        tracks++; bytes += Number((await c.match(req)).headers.get('content-length')) || 0;
      }
      return { tracks, bytes };
    }
    async function clear() { sizeMemo.clear(); savedMemo.clear(); store.set('offline-sizes', {}); store.set('offline-sizes-full', true); save({}); Object.keys(metaMemo).forEach((k) => delete metaMemo[k]); store.set('offline-meta', {}); repairs.clear(); keepRepairs(); for (const k of Object.keys(progress)) delete progress[k]; if (supported()) await caches.delete(CACHE); notifySW(); }
    /**
     * Taille de chaque morceau gardé : Map id → octets. Les tailles déjà lues sont retenues (un fichier gardé ne change
     * pas) : seuls les nouveaux morceaux sont lus, par lots, sinon le décompte d'une grosse playlist (plus de mille
     * titres) prend plusieurs secondes et la page « Sur l'appareil » ne suit plus pendant un téléchargement.
     */
    /**
     * Fiche de chaque morceau gardé (localStorage « player-offline-meta », depuis la version 2.1) : f format gardé,
     * o format d'origine, c version MP3 convertie (1), s taille gardée, e taille annoncée par le serveur, d durée lue au
     * contrôle, at date. Les morceaux gardés avant la 2.1 n'en ont pas : rien ne change pour eux, la page Diagnostic et
     * la lecture les contrôlent.
     */
    const metaMemo = store.get('offline-meta', {});
    let metaTimer = null;
    const keepMeta = () => { clearTimeout(metaTimer); metaTimer = setTimeout(() => store.set('offline-meta', metaMemo), 2000); };
    function setMeta(id, m) { metaMemo[String(id)] = { ...m, at: Date.now() }; keepMeta(); }
    function dropMeta(id) { if (metaMemo[String(id)]) { delete metaMemo[String(id)]; keepMeta(); } }
    const meta = (id) => metaMemo[String(id)] || null;
    /**
     * Morceaux gardés à retélécharger (version reconnue incomplète à la lecture, ou choisis dans la page Diagnostic).
     * Retenus jusqu'à ce qu'une bonne copie les remplace ; l'ancienne copie reste en place d'ici là.
     */
    const repairs = new Set(store.get('offline-repair', []).map(String));
    const keepRepairs = () => store.set('offline-repair', [...repairs]);
    /** Infos d'un morceau gardé (titre, durée de la bibliothèque, profil), tirées des playlists gardées. */
    async function infoOf(id) {
      const recs = all();
      for (const pid of Object.keys(recs)) {
        const d = await saved(pid).catch(() => null);
        const t = d && (d.tracks || []).find((x) => String(x.id) === String(id));
        if (t) return { ...t, profile: t.profile || recs[pid].profile || '' };
      }
      return null;
    }
    let repairing = null;
    /**
     * Retélécharge les morceaux à réparer, un par un, sans gêner l'écoute (même règles que les téléchargements) :
     * le nouveau fichier est vérifié avant de remplacer l'ancien. Rien n'est effacé si le serveur ne répond pas.
     */
    function repair(ids = []) {
      ids.forEach((id) => repairs.add(String(id))); keepRepairs();
      if (repairing) return repairing;
      repairing = (async () => {
        let done = 0; let failed = 0;
        for (const id of [...repairs]) {
          while (buffering()) await wait(1000);
          const info = await infoOf(id);
          if (!info) { repairs.delete(id); keepRepairs(); continue; } // plus dans aucune playlist gardée
          try {
            await fetchTrack(id, info.profile, null, Number(info.duration) || 0, { safe: true });
            done++; Journal.add('off_repaired', trackLabel(info));
          } catch (e) {
            failed++; Journal.add('off_reject', id, e.message);
            if (!e.integrity) break; // serveur injoignable : on reprendra plus tard
          }
          document.dispatchEvent(new CustomEvent('offline-repair', { detail: { done, failed, left: repairs.size } }));
        }
        return { done, failed, left: repairs.size };
      })().finally(() => { repairing = null; });
      return repairing;
    }
    // Réparations en attente : reprises au retour du réseau, et peu après l'ouverture
    addEventListener('online', () => { if (repairs.size) setTimeout(() => repair(), 5000); });
    setTimeout(() => { if (repairs.size && navigator.onLine) repair(); }, 20000);
    // Retenues aussi d'une visite à l'autre (écrites au téléchargement) : la page « Sur l'appareil » s'affiche tout de suite
    const sizeMemo = new Map(Object.entries(store.get('offline-sizes', {})).map(([k, v]) => [k, Number(v) || 0]));
    let memoTimer = null;
    const keepMemo = () => { clearTimeout(memoTimer); memoTimer = setTimeout(() => store.set('offline-sizes', Object.fromEntries(sizeMemo)), 2000); };
    const forgetSize = (id) => { if (sizeMemo.delete(String(id))) keepMemo(); };
    // Relevé complet déjà fait une fois : la liste retenue suffit (tenue à jour à chaque ajout ou retrait)
    let fullScan = store.get('offline-sizes-full', false) === true;
    /** Tailles connues, sans toucher au stockage (instantané). partial : relevé complet jamais fait sur cet appareil. */
    let quickIds = null; // morceaux présents (relevé rapide, tailles pas encore lues)
    function sizesNow() {
      const m = new Map(sizeMemo);
      if (!fullScan && quickIds) for (const id of quickIds) if (!m.has(id)) m.set(id, undefined);
      m.partial = !fullScan; return m;
    }
    /** quick : sans lire les tailles inconnues (morceau présent, taille undefined ; out.partial = true). */
    async function sizes({ quick = false } = {}) {
      const out = new Map(); if (!supported()) return out;
      const c = await open();
      const todo = [];
      for (const req of await c.keys()) {
        const m = /\/player\/hors-ligne\/([^/]+)$/.exec(new URL(req.url).pathname);
        if (!m) continue;
        const id = decodeURIComponent(m[1]);
        if (sizeMemo.has(id)) out.set(id, sizeMemo.get(id)); else todo.push([id, req]);
      }
      if (quick && todo.length) { for (const [id] of todo) out.set(id, undefined); out.partial = true; quickIds = new Set(todo.map(([id]) => id)); return out; }
      for (let i = 0; i < todo.length; i += 50) {
        await Promise.all(todo.slice(i, i + 50).map(async ([id, req]) => {
          const r = await c.match(req).catch(() => null); if (!r) return;
          const n = Number(r.headers.get('content-length')) || 0; sizeMemo.set(id, n); out.set(id, n);
        }));
      }
      let changed = todo.length > 0;
      for (const id of [...sizeMemo.keys()]) if (!out.has(id)) { sizeMemo.delete(id); changed = true; } // retirés de l'appareil
      if (changed) keepMemo();
      if (!fullScan) { fullScan = true; store.set('offline-sizes-full', true); }
      return out;
    }
    /** Titres supprimés de la bibliothèque : retirés de l'appareil et des playlists gardées hors ligne. */
    async function forget(ids) {
      if (!supported()) return;
      const v = all(); let changed = false;
      for (const pid of Object.keys(v)) { const keep = v[pid].ids.filter((x) => !ids.includes(String(x))); if (keep.length !== v[pid].ids.length) { v[pid] = { ...v[pid], ids: keep }; changed = true; } }
      if (changed) save(v);
      const c = await open();
      for (const id of ids) { await c.delete(trackKey(id)); forgetSize(id); dropMeta(id); }
      notifySW();
    }
    /** Morceau gardé sur l'appareil, d'après la liste retenue (sans lire le stockage) : pour le journal de diagnostic. */
    const keptNow = (id) => sizeMemo.has(String(id)) || Boolean(quickIds && quickIds.has(String(id)));
    return { all, enable, disable, refresh, saved, tracksOnDevice, sync, size, sizes, clear, progress, supported, has, forget, pause, resume, paused, speedText, sizesNow, savedNow, keptNow, sniff, CACHE, trackKey, meta, repair, repairing: () => repairing, toRepair: () => repairs.size, tooShort };
  })();

  const streamUrl = (t) => withProfile(`/api/playlists/stream?id=${enc(t.id)}`, t.profile || Lib.effective());
  const hlsUrl = (t) => withProfile(`/api/playlists/hls?id=${enc(t.id)}`, t.profile || Lib.effective());

  // Fichier du serveur sans passer par le service worker (adresse avec « / » final, qu'il ne sert jamais depuis
  // l'appareil) : quand la copie gardée sur l'appareil est reconnue incomplète.
  const serverDirectUrl = (t) => withProfile(`/api/playlists/stream/?id=${enc(t.id)}`, t.profile || Lib.effective());
  /**
   * Copie gardée sur l'appareil reconnue incomplète pendant l'écoute (trop courte, arrêt avant la fin, illisible) :
   * le morceau est remis à retélécharger (l'ancienne copie reste jusqu'à son remplacement par une bonne) et, si le
   * serveur répond, l'écoute continue depuis lui, au même endroit. Vrai si la lecture a été reprise ici.
   */
  function offlineBad(t, pos, why) {
    if (t.badHandled) return false;
    t.badHandled = true;
    Journal.add('off_bad', why, trackLabel(t));
    Offline.repair([t.id]);
    if (!Net.reachable()) { toast(I18N.t('player.offline_copy_incomplete_later')); return false; }
    const resume = Net.wantPlay();
    srcGen++; t.src = 'server-direct'; audio.src = serverDirectUrl(t);
    Journal.add('src', 'direct', trackLabel(t));
    if (pos > 1) seekWhenReady(t, pos);
    toast(I18N.t('player.offline_copy_incomplete_server'));
    if (resume) play('offline_bad');
    return true;
  }
  function stopHls() { if (hls) { hls.destroy(); hls = null; } }

  /** Charge le morceau courant ; `autoplay` : lance la lecture. `at` : position de reprise (secondes). */
  /**
   * Position à reprendre dès que le morceau `t` est chargé. Seulement pour lui : avant, si ce morceau ne se chargeait
   * pas (serveur injoignable au démarrage), la reprise s'appliquait au morceau suivant, qui sautait à sa fin.
   */
  function seekWhenReady(t, pos, after) {
    if (!(pos > 0)) return;
    const uid = t && t.uid; let gen = srcGen;
    const go = () => { if (srcGen !== gen) return; audio.removeEventListener('loadedmetadata', go); if (current() && current().uid === uid) { try { ownSeek = true; audio.currentTime = pos; } catch (e) { /* flux sans saut */ } if (after) after(); } };
    audio.addEventListener('loadedmetadata', go);
    // Certains navigateurs (Safari, iOS) acceptent ce saut avant que le son ne parte, puis jouent depuis le début (ou
    // l'inverse) : la barre et le son ne correspondent plus, et la fin du morceau n'est jamais signalée. Le saut est donc
    // vérifié une fois la lecture vraiment partie, et refait s'il n'a pas pris (voir checkSeek).
    pendingSeek = { uid, gen: srcGen, at: pos, tries: 0, ok: 0 };
    // Source changée avant le chargement : la reprise est oubliée
    const forget = () => { if (srcGen !== gen) { audio.removeEventListener('loadedmetadata', go); audio.removeEventListener('emptied', forget); } };
    audio.addEventListener('emptied', forget);
    gen = srcGen;
  }
  let srcGen = 0; // change à chaque nouvelle source
  let pendingSeek = null; // saut demandé avant la lecture, à vérifier quand le son part (seekWhenReady)
  function checkSeek() {
    const p = pendingSeek; const t = current();
    if (!p || !t || t.uid !== p.uid || p.gen !== srcGen) { pendingSeek = null; return; }
    if (audio.paused || audio.readyState < 2) return;
    if (Math.abs((audio.currentTime || 0) - p.at) <= 2.5 || audio.currentTime > p.at) { if (++p.ok >= 2) pendingSeek = null; return; }
    if (p.tries >= 3) { Journal.add('reseek_give_up', fmt(audio.currentTime), fmt(p.at)); pendingSeek = null; return; }
    p.tries++; Journal.add('reseek', fmt(audio.currentTime), fmt(p.at));
    try { ownSeek = true; audio.currentTime = p.at; } catch (e) { pendingSeek = null; }
  }
  // Saut fait par la personne (barre, écran verrouillé, raccourci) : la vérification ci-dessus ne doit pas le défaire
  let ownSeek = false;
  audio.addEventListener('seeking', () => { if (ownSeek) ownSeek = false; else pendingSeek = null; });
  audio.addEventListener('playing', () => setTimeout(checkSeek, 250));
  audio.addEventListener('timeupdate', () => { if (pendingSeek) checkSeek(); });
  /** Pose la source du morceau (fichier de l'appareil s'il y est gardé, sinon le serveur) et note laquelle. */
  function setSource(t) {
    srcGen++;
    // Épisode de podcast : commandes propres (−15 s, +30 s, vitesse), vitesse choisie ; musique : vitesse normale
    const ep = t.kind === 'episode';
    document.body.classList.toggle('is-episode', ep);
    const rate = ep ? Episodes.speed() : 1;
    if (ep) Episodes.paintSpeed();
    audio.defaultPlaybackRate = rate; audio.playbackRate = rate;
    audio.src = streamUrl(t);
    t.src = Offline.keptNow(t.id) ? 'offline' : 'server'; t.badHandled = false; t.firstRetry = false; // source réelle (contrôles, journal)
  }
  /** `origin` : ce qui a demandé la lecture (journal de diagnostic seulement). */
  function load(autoplay, at = 0, origin = '') {
    const t = current();
    stopHls();
    if (!t) { audio.removeAttribute('src'); audio.load(); renderAll(); return; }
    t.conv = 0; // 0 : fichier d'origine, 1 : converti par le serveur, 2 : dernier recours
    P.scrobbled = false;
    blocked = null; if (retryTimer !== null) { clearInterval(retryTimer); retryTimer = null; hideToast(); } // nouvelle source : plus d'attente en cours
    setSource(t);
    Journal.add('src', t.src === 'offline' ? 'offline' : 'original', trackLabel(t));
    // Épisode : reprise là où on s'était arrêté (sauf s'il est fini)
    seekWhenReady(t, at || (t.kind === 'episode' ? Episodes.resumeAt(t) : 0));
    if (autoplay) play(origin);
    renderAll(); saveState();
  }

  /** Le navigateur ne lit pas le fichier (ALAC, AIFF…) : version convertie par le serveur. */
  function useConverted(t) {
    const resume = audio.currentTime > 1 ? audio.currentTime : 0;
    t.conv = (t.conv || 0) + 1;
    stopHls();
    if (SERVER === 'plex' && t.conv === 1 && !isLoose(t)) {
      // Plex convertit en flux HLS : on peut avancer dans le morceau
      if (audio.canPlayType('application/vnd.apple.mpegurl')) { srcGen++; audio.src = hlsUrl(t); t.src = 'hls'; Journal.add('src', 'hls', trackLabel(t)); play('converted'); return; } // Safari, iPhone
      if (window.Hls && window.Hls.isSupported()) {
        hls = new window.Hls({ enableWorker: true });
        hls.on(window.Hls.Events.ERROR, (ev, err) => { if (err.fatal && current() === t) { stopHls(); useConverted(t); } });
        hls.on(window.Hls.Events.MANIFEST_PARSED, () => { if (resume) audio.currentTime = resume; play('converted'); });
        hls.loadSource(hlsUrl(t)); hls.attachMedia(audio); t.src = 'hls'; Journal.add('src', 'hls', trackLabel(t));
        return;
      }
      t.conv = 2;
    }
    if (t.conv <= 2) { srcGen++; audio.src = `${streamUrl(t)}&mp3=1`; t.src = 'mp3'; Journal.add('src', 'mp3', trackLabel(t)); play('converted'); return; }
    console.warn('[lecteur] titre illisible :', t.title, '—', t.id);
    // Plusieurs titres de suite illisibles (serveur injoignable, trop de requêtes…) : on s'arrête au lieu de
    // parcourir toute la file en demandant chaque titre au serveur
    P.failStreak = (P.failStreak || 0) + 1;
    if (P.failStreak >= 3) { P.failStreak = 0; pauseNow(); renderAll(); toast(I18N.t('player.playback_stopped_several_tracks_in_a'), { sticky: true }); return; }
    toast(I18N.t('player.this_track_can_t_be_played'));
    next(true);
  }

  /**
   * Reprises automatiques : elles ne relancent la musique que si la personne veut toujours qu'elle joue (Net.wantPlay).
   * Avant, une reprise après une saturation du serveur, une erreur ou un extrait relançait la musique même mise en pause.
   */
  const AUTO_ORIGINS = new Set(['converted', 'retry_429', 'preview_end', 'offline_bad', 'recover', 'autoplay_more']);
  /** `origin` : ce qui demande la lecture, noté dans le journal (un refus du navigateur aussi). */
  function play(origin = '') {
    if (AUTO_ORIGINS.has(origin) && !Net.wantPlay()) { Journal.add('skip_auto', origin); renderPlayState(); return; }
    Net.setWant(true);
    Journal.add('ask', origin || '?');
    audio.play().catch((e) => {
      Journal.add('refused', e.name, origin || '?');
      // Refus du navigateur (téléphone en arrière-plan, lecture automatique interdite) : on le dit, le bouton ▶ reprend
      if (e.name === 'NotAllowedError') { renderPlayState(); if (!document.hidden) toast(origin === 'interrupt_end' ? I18N.t('player.interrupted_press_play_x', fmt(audio.currentTime || 0)) : I18N.t('player.playback_blocked_by_the_browser')); return; }
      // Source en échec : le prochain appui sur ▶ la recharge
      if (e.name === 'NotSupportedError') { const t = current(); if (t) { t.needReload = true; if (!t.errPos) t.errPos = audio.currentTime || 0; } renderPlayState(); return; }
      if (e.name !== 'AbortError') console.warn('Lecture impossible :', e);
    });
  }
  /** Pause décidée par le lecteur lui-même (coupure réseau, extrait) : la personne veut toujours que ça joue. */
  let quietPausing = false;
  function quietPause() { if (!audio.paused) { quietPausing = true; audio.pause(); } }
  /**
   * Pause voulue (bouton, écran verrouillé, minuterie, fin de file, autre onglet, erreur…) : jamais reprise toute seule.
   * Toute autre pause vient de l'extérieur (appel, message vocal, autre application) : voir Interrupt.
   */
  let intendedPause = false;
  function pauseNow() { if (!audio.paused) { intendedPause = true; audio.pause(); } }
  /** Reprise en attente (serveur saturé ou injoignable) que la personne n'a pas annulée : affichée comme « en lecture ». */
  const resumePending = () => Net.wantPlay() && (retryTimer !== null || blocked !== null);
  function toggle(origin = 'button') {
    const t = current();
    if (!t) return;
    // Pendant une attente (⏸ affiché) : l'appui l'annule ; la musique ne repartira pas toute seule
    if (resumePending()) {
      clearInterval(retryTimer); retryTimer = null; blocked = null; hideToast();
      t.needReload = true; Net.setWant(false, origin); renderPlayState(); return;
    }
    // Source jamais chargée, en échec, ou à recharger (erreur survenue en pause) : rechargée là où on en était.
    // Avant, après une coupure, ▶ ne faisait plus rien tant qu'on ne changeait pas de titre.
    if ((!audio.src && !hls) || (audio.error && !hls) || t.needReload) {
      const pos = audio.src ? (t.errPos || audio.currentTime || 0) : 0;
      t.needReload = false; Journal.add('reload', fmt(pos));
      load(true, pos, origin); return;
    }
    if (audio.paused) play(origin); else { Journal.add('pause_by', origin); pauseNow(); }
  }

  /**
   * Lecture automatique (⚙, activée par défaut) : quand le dernier titre de la file commence, on demande la suite au
   * serveur (/api/player/autoplay) et on l'ajoute à la file. Rien ne s'arrête : la suite est là avant la fin du titre.
   * Jamais avec « Répéter ». Les titres ajoutés portent la marque `auto` (affichée dans la file).
   */
  const Autoplay = (() => {
    let pending = null; let lastSeed = null;
    const on = () => (store.get('autoplay', true) !== false || P.radio) && P.repeat === 'off'; // une radio continue toujours
    function prepare() {
      const t = current();
      if (!on() || !t || P.index < P.queue.length - 1 || pending || lastSeed === t.uid) return pending;
      lastSeed = t.uid;
      const exclude = [...new Set(P.queue.slice(-200).map((x) => x.id))].join(',');
      pending = api(withProfile(`/api/player/autoplay?seed=${enc(t.id)}&seedAlbum=${enc(t.albumId || '')}&seedArtist=${enc(t.artist || '')}&count=10&exclude=${enc(exclude)}`, t.profile || Lib.effective()))
        .then((r) => {
          const add = (r.tracks || []).map((x) => withUid({ ...x, art: x.art || x.albumId }));
          if (add.length) { P.queue.push(...add); if (P.shuffle && P.original) P.original.push(...add); saveState(); renderAll(); }
          return add.length;
        })
        .catch(() => 0)
        .finally(() => { pending = null; });
      return pending;
    }
    return { prepare, on, get pending() { return pending; } };
  })();

  /**
   * Fondu enchaîné : les dernières secondes d'un morceau se mêlent au début du suivant. Un second lecteur (fantôme)
   * reprend la fin du morceau en cours pendant que le lecteur principal passe au suivant ; les volumes se croisent.
   * Réglage propre à l'appareil (0 = désactivé). Impossible sur iPhone / iPad : Safari n'y laisse pas régler le volume.
   * Pas de fondu : titre répété, flux sans durée (converti, HLS), titre trop court, fin de file sans suite.
   */
  const Fade = (() => {
    const ghost = new Audio(); ghost.preload = 'auto';
    const supported = (() => { try { const a = new Audio(); a.volume = 0.5; return a.volume === 0.5; } catch (e) { return false; } })();
    let busy = false; let timer = null; let vol = 1;
    const secs = () => (supported ? Number(store.get('crossfade', 0)) || 0 : 0);
    function finish() {
      clearInterval(timer); timer = null;
      ghost.pause(); ghost.removeAttribute('src');
      if (busy) audio.volume = vol;
      busy = false;
    }
    function check() {
      const F = secs();
      if (!F || busy || audio.paused || hls || P.repeat === 'one') return;
      const t = current(); const d = audio.duration;
      if (!t || t.conv || !Number.isFinite(d) || d < F * 3 || d - audio.currentTime > F) return;
      const nx = P.queue[P.index + 1];
      if (t.kind === 'episode' || (nx && nx.kind === 'episode')) return; // pas de fondu avec un épisode de podcast
      if (!(P.index < P.queue.length - 1 || P.repeat === 'all')) return; // la suite doit être déjà là
      busy = true; vol = audio.volume;
      const from = audio.currentTime;
      ghost.src = audio.currentSrc; ghost.muted = audio.muted; ghost.volume = vol;
      ghost.addEventListener('loadedmetadata', () => { try { ghost.currentTime = audio.currentTime || from; } catch (e) { /* rien */ } }, { once: true });
      Journal.add('fade');
      ghost.play().then(() => {
        // Pause demandée pendant le démarrage du fondu : il s'arrête là (avant : le titre suivant partait quand même)
        if (!busy || !Net.wantPlay() || audio.paused) { ghost.pause(); finish(); return; }
        audio.volume = 0;
        next(true); // le lecteur principal passe au titre suivant (compté, affiché, etc. comme d'habitude)
        const t0 = Date.now(); const len = Math.max(1, (d - from) * 1000);
        timer = setInterval(() => {
          const k = Math.min(1, (Date.now() - t0) / len);
          audio.volume = vol * k; ghost.volume = vol * (1 - k);
          if (k >= 1) finish();
        }, 80);
      }).catch(() => finish());
    }
    audio.addEventListener('timeupdate', check);
    audio.addEventListener('pause', () => { if (busy && timer) finish(); }); // pause pendant le fondu : tout s'arrête
    return { supported, secs, active: () => busy, ghost };
  })();

  /**
   * Égaliseur (10 bandes, ±12 dB), propre à cet appareil : préréglages fournis et préréglages à soi (enregistrer, modifier,
   * renommer, supprimer). Le son passe par Web Audio seulement une fois l'égaliseur allumé (avant : rien ne change) ;
   * le lecteur principal et celui du fondu enchaîné passent tous deux par les mêmes filtres. Un gain d'entrée baisse le
   * volume d'autant que la bande la plus poussée, pour éviter la saturation. Pas sur iPhone / iPad (le son s'y coupe
   * écran verrouillé quand il passe par Web Audio).
   */
  const EQ = (() => {
    const FREQS = [32, 64, 125, 250, 500, 1000, 2000, 4000, 8000, 16000];
    const MAX = 12;
    const BUILTIN = {
      flat: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
      bass: [6, 5.5, 4.5, 2.5, 0.5, 0, 0, 0, 0, 0],
      bass_cut: [-6, -5, -3.5, -2, -0.5, 0, 0, 0, 0, 0],
      treble: [0, 0, 0, 0, 0, 0.5, 2, 4, 5.5, 6],
      treble_cut: [0, 0, 0, 0, 0, -0.5, -2, -4, -5.5, -6],
      vocal: [-2, -2, -1, 1, 3.5, 4, 3, 1.5, 0, -1],
      loudness: [5, 4, 2, 0, -1, -1, 0, 1.5, 3.5, 4.5],
      rock: [4.5, 3.5, 2, 0.5, -1, -0.5, 1, 2.5, 3.5, 4],
      pop: [-1, 0, 1.5, 3, 4, 3, 1.5, 0, -0.5, -1],
      electronic: [5, 4.5, 2, 0, -1.5, 1, 0.5, 1.5, 4, 5],
      hiphop: [5.5, 5, 2.5, 3, -1, -1, 1, -0.5, 1.5, 2.5],
      jazz: [3.5, 2.5, 1, 2, -1.5, -1.5, 0, 1.5, 2.5, 3.5],
      classical: [4, 3, 2.5, 1.5, -1, -1, 0, 2, 3, 3.5],
      acoustic: [3.5, 3.5, 2.5, 1, 1.5, 1.5, 2.5, 3, 2.5, 1.5],
      night: [-3, -2, -1, 0, 1, 2, 2, 1, 0, -1]
    };
    const AC = window.AudioContext || window.webkitAudioContext;
    const ios = /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
    const supported = Boolean(AC) && Fade.supported && !ios;
    const clamp = (v) => Math.max(-MAX, Math.min(MAX, Math.round(Number(v) * 2) / 2 || 0));
    const valid = (g) => Array.isArray(g) && g.length === FREQS.length ? g.map(clamp) : null;
    let state = (() => { const s = store.get('eq', null) || {}; return { on: Boolean(s.on) && supported, preset: s.preset || 'flat', gains: valid(s.gains) || BUILTIN.flat.slice() }; })();
    let custom = (store.get('eq-custom', []) || []).filter((p) => p && p.id && p.name && valid(p.gains)).map((p) => ({ id: String(p.id), name: String(p.name).slice(0, 40), gains: valid(p.gains) }));
    let ctx = null; let pre = null; let filters = null; const hooked = new WeakSet();
    const save = () => { store.set('eq', state); store.set('eq-custom', custom); };
    function makeFilters(c) {
      return FREQS.map((f, i) => { const b = c.createBiquadFilter(); b.type = i === 0 ? 'lowshelf' : i === FREQS.length - 1 ? 'highshelf' : 'peaking'; b.frequency.value = f; b.Q.value = 1.1; b.gain.value = 0; return b; });
    }
    function hook(el) { if (!ctx || !el || hooked.has(el)) return; try { ctx.createMediaElementSource(el).connect(pre); hooked.add(el); } catch (e) { /* déjà relié */ } }
    function graph() {
      if (ctx || !supported) return;
      ctx = new AC(); pre = ctx.createGain(); filters = makeFilters(ctx);
      [pre, ...filters].reduce((a, b) => { a.connect(b); return b; }).connect(ctx.destination);
      hook(audio); hook(Fade.ghost);
    }
    function apply() {
      if (!state.on && !ctx) return; // éteint et jamais allumé : le son ne passe pas par Web Audio
      graph();
      const g = state.on ? state.gains : BUILTIN.flat;
      filters.forEach((f, i) => f.gain.setTargetAtTime(g[i], ctx.currentTime, 0.03));
      const peak = Math.max(0, ...g);
      pre.gain.setTargetAtTime(10 ** (-peak * 0.75 / 20), ctx.currentTime, 0.03);
      if (ctx.state === 'suspended' && !audio.paused) ctx.resume().catch(() => {});
    }
    audio.addEventListener('play', () => { if (ctx && ctx.state === 'suspended') ctx.resume().catch(() => {}); });
    if (state.on) audio.addEventListener('play', () => apply(), { once: true }); // au premier « lecture » (geste de l'utilisateur)
    /** Courbe de réponse (dB) aux fréquences données, calculée avec de vrais filtres (contexte hors ligne si besoin). */
    let offline = null;
    function response(gains, freqs) {
      // Toujours des filtres à part (contexte hors ligne) : toucher aux filtres en service changerait le son
      if (!offline) { try { offline = { c: new (window.OfflineAudioContext || window.webkitOfflineAudioContext)(1, 128, 44100) }; offline.fs = makeFilters(offline.c); } catch (e) { return freqs.map(() => 0); } }
      const fs = offline.fs;
      const f32 = new Float32Array(freqs); const out = new Float32Array(freqs.length).fill(0); const mag = new Float32Array(freqs.length); const ph = new Float32Array(freqs.length);
      fs.forEach((f, i) => { const keep = f.gain.value; f.gain.value = gains[i]; f.getFrequencyResponse(f32, mag, ph); f.gain.value = keep; for (let k = 0; k < mag.length; k++) out[k] += 20 * Math.log10(mag[k] || 1e-6); });
      return [...out];
    }
    const nameOf = (id) => (BUILTIN[id] ? I18N.t(`player.eq_${id}`) : (custom.find((c) => `c:${c.id}` === id) || {}).name || I18N.t('player.eq_custom'));
    const presetGains = (id) => (BUILTIN[id] ? BUILTIN[id].slice() : ((custom.find((c) => `c:${c.id}` === id) || {}).gains || null));
    const modified = () => { const g = presetGains(state.preset); return !g || g.some((v, i) => v !== state.gains[i]); };
    return {
      FREQS, MAX, BUILTIN, supported, response, nameOf, modified,
      get state() { return state; }, get custom() { return custom; },
      setOn(on) { state.on = Boolean(on) && supported; save(); apply(); },
      choose(id) { const g = presetGains(id); if (!g) return; state.preset = id; state.gains = g; save(); apply(); },
      setGain(i, v) { state.gains[i] = clamp(v); save(); apply(); },
      saveAs(name) { const c = { id: Date.now().toString(36), name: String(name).trim().slice(0, 40), gains: state.gains.slice() }; custom.push(c); state.preset = `c:${c.id}`; save(); return c; },
      update() { const c = custom.find((x) => `c:${x.id}` === state.preset); if (c) { c.gains = state.gains.slice(); save(); } },
      rename(name) { const c = custom.find((x) => `c:${x.id}` === state.preset); if (c && String(name).trim()) { c.name = String(name).trim().slice(0, 40); save(); } },
      remove() { custom = custom.filter((x) => `c:${x.id}` !== state.preset); state.preset = 'flat'; state.gains = BUILTIN.flat.slice(); save(); apply(); }
    };
  })();

  function next(auto = false) {
    if (!P.queue.length) return;
    const why = auto ? 'next_auto' : 'next';
    if (P.index < P.queue.length - 1) { P.index++; load(true, 0, why); return; }
    if (P.repeat === 'all') { P.index = 0; load(true, 0, why); return; }
    // Fin de la file : la lecture automatique a normalement déjà ajouté la suite ; sinon on l'attend
    if (auto && Autoplay.on() && !(current() && current().kind === 'episode')) {
      const wait = Autoplay.pending || Autoplay.prepare();
      if (wait) { wait.then((n) => { if (n && P.index < P.queue.length - 1) { P.index++; load(true, 0, 'autoplay_more'); } else { pauseNow(); Net.setWant(false, 'queue_end'); renderAll(); } }); return; }
    }
    if (auto) { pauseNow(); Net.setWant(false, 'queue_end'); try { audio.currentTime = 0; } catch (e) { /* rien */ } renderAll(); return; } // fin de la file
  }
  function prev() {
    if (!P.queue.length) return;
    if (audio.currentTime > 3 || P.index === 0) { try { audio.currentTime = 0; } catch (e) { /* rien */ } play('prev'); return; }
    P.index--; load(true, 0, 'prev');
  }
  function jump(i) { if (i >= 0 && i < P.queue.length) { P.index = i; load(true, 0, 'queue_pick'); } }

  /** Durée : celle du fichier, sinon (flux converti sans durée) celle connue du morceau. */
  const duration = () => (Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : (current() ? current().duration : 0));
  const canSeek = () => Number.isFinite(audio.duration) && audio.duration > 0;
  function seekTo(ratio) { if (canSeek()) audio.currentTime = Math.max(0, Math.min(1, ratio)) * audio.duration; }

  audio.addEventListener('error', () => {
    const t = current();
    if (!t || !audio.src || hls) return;
    if (!audio.error || audio.error.code === 1) return; // lecture interrompue volontairement
    const code = audio.error.code; const pos = audio.currentTime || 0;
    Journal.add('err', code, Net.wantPlay() ? 'playing' : 'paused', trackLabel(t));
    t.errPos = pos;
    if (t.src === 'offline' && offlineBad(t, pos, 'error')) return; // copie de l'appareil illisible : suite depuis le serveur
    // En pause : rien à faire tout de suite (avant : passage à une version convertie et relance de la musique) ; la
    // source sera rechargée au prochain appui sur ▶
    if (!Net.wantPlay()) { t.needReload = true; return; }
    onPlayError(t, audio.src, pos, code);
  });
  /** Même source, nouvelle requête, au même endroit (coupure passagère). `origin` vide : rechargée sans jouer. */
  function reloadAt(t, pos, origin) {
    const src = audio.src;
    srcGen++; audio.src = src;
    if (pos > 1) seekWhenReady(t, pos);
    if (origin) play(origin);
  }
  /** Prochain titre de la file gardé sur l'appareil (-1 s'il n'y en a pas). */
  function nextKept() { for (let i = P.index + 1; i < P.queue.length; i++) if (Offline.keptNow(P.queue[i].id)) return i; return -1; }
  /**
   * Serveur injoignable pendant l'écoute : on passe au prochain titre gardé sur l'appareil s'il y en a un ; sinon la
   * lecture attend, et reprend toute seule au même endroit quand le serveur répond de nouveau (si on n'a pas mis en
   * pause entre-temps).
   */
  let blocked = null; // { uid, pos } : titre qui attend le retour du serveur
  function unreachable(t, pos) {
    const k = nextKept();
    if (k >= 0) { Journal.add('skip_offline', trackLabel(t)); toast(I18N.t('player.not_kept_offline_skipping')); P.index = k; load(true, 0, 'skip_offline'); return; }
    blocked = { uid: t.uid, pos };
    quietPause(); renderAll(); // ⏸ reste affiché : la lecture attend le serveur (un appui annule l'attente)
    toast(navigator.onLine === false ? I18N.t('player.no_network_waiting') : I18N.t('player.server_unreachable_waiting'), { sticky: true });
  }
  Net.onChange((up) => {
    if (!up || !blocked) return;
    const t = current(); const b = blocked; blocked = null;
    if (!t || t.uid !== b.uid) return; // autre titre choisi entre-temps
    hideToast(); Journal.add('recover_net', trackLabel(t));
    load(Net.wantPlay(), b.pos, 'recover');
  });
  // Lecture bloquée sur « chargement » plus de 20 s : nouvelle requête au même endroit (ou attente du serveur)
  let stallTimer = null;
  audio.addEventListener('waiting', () => {
    clearTimeout(stallTimer);
    stallTimer = setTimeout(async () => {
      const t = current();
      if (!t || audio.paused || audio.readyState >= 3 || hls || t.src === 'mp3' || !Net.wantPlay()) return;
      Journal.add('stall', fmt(audio.currentTime));
      if (!(await Net.ping())) { if (current() === t) unreachable(t, audio.currentTime); return; }
      t.stalls = (t.stalls || 0) + 1;
      if (t.stalls <= 3 && current() === t) reloadAt(t, audio.currentTime, 'recover');
    }, 20000);
  });
  ['playing', 'pause', 'emptied', 'canplay'].forEach((ev) => audio.addEventListener(ev, () => clearTimeout(stallTimer)));

  /** L'élément audio ne donne pas la réponse du serveur : une petite sonde (2 octets) la demande, pour distinguer
   *  « trop de requêtes » (on attend puis on reprend le même titre), « session expirée », « pas de réseau » et
   *  « fichier illisible ici » (version convertie). */
  async function probe(url) {
    try {
      const r = await fetch(url, { headers: { Range: 'bytes=0-1' }, cache: 'no-store' });
      try { r.body && r.body.cancel(); } catch (e) { /* rien */ }
      return { status: r.status, retryAfter: Number(r.headers.get('Retry-After')) || 0 };
    } catch (e) { return { status: 0 }; }
  }
  let retryTimer = null;
  async function onPlayError(t, src, pos, code) {
    const d = await probe(src);
    if (current() !== t) return; // l'utilisateur a changé de titre entre-temps
    console.warn(`[lecteur] échec de lecture : ${t.title} — réponse ${d.status || 'aucune'} — ${src}`);
    Journal.add('probe', d.status || 0);
    if (d.status === 429) { waitAndRetry(t, src, pos, d.retryAfter || 30); return; }
    if (d.status === 401) { pauseNow(); renderAll(); toast(`${I18N.t('player.session_expired_2')} <a href="/login?next=%2Fplayer">se reconnecter</a>`, { sticky: true, html: true }); return; }
    if (d.status === 0) { Net.set(false, 'playback'); unreachable(t, pos); return; }
    Net.set(true, 'playback');
    // 404 : le morceau n'existe plus sous ce numéro (fichier déplacé : informations modifiées, rangement Beets…). Ce n'est
    // pas un format illisible : on le retrouve sous son nouveau numéro au lieu de passer aux versions converties.
    if (d.status === 404 && t.kind !== 'episode') { relocateTrack(t, pos); return; }
    // Serveur multimédia en difficulté (5xx) : même titre, au même endroit, après une courte attente
    if (d.status >= 500) { waitAndRetry(t, src, pos, 10, 'player.media_server_error_resuming_x_x', d.status); return; }
    // Le serveur répond. Coupure passagère (erreur réseau, ou refus après le début du morceau) : même source, au même
    // endroit, 2 fois au plus. Seul un fichier illisible dès le départ fait passer à une version convertie (avant :
    // toute coupure faisait convertir, et une version MP3 repartait du début).
    const network = code === 2 || (code === 4 && pos > 1);
    if (network) {
      t.netRetries = (t.netRetries || 0) + 1;
      if (t.netRetries <= 2) { Journal.add('reload', fmt(pos)); reloadAt(t, pos, 'recover'); return; }
      t.needReload = true; quietPause(); renderAll(); toast(I18N.t('player.server_unreachable_try_again_in_a')); return;
    }
    // Refus dès le début, mais le serveur répond maintenant (saturation passagère, connexion perdue) : un nouvel essai
    // du même fichier avant de conclure qu'il est illisible ici (un vrai format illisible échoue de nouveau aussitôt)
    if (code === 4 && !t.firstRetry && t.src !== 'hls' && t.src !== 'mp3') { t.firstRetry = true; Journal.add('reload', fmt(pos)); reloadAt(t, pos, 'recover'); return; }
    useConverted(t);
  }
  /**
   * Morceau introuvable sous son numéro (404) : le serveur le retrouve par titre, artiste et album (nouveau numéro donné
   * par le serveur multimédia après un déplacement du fichier). Pas encore rescanné : nouvel essai toutes les 15 s,
   * 2 minutes au plus, puis titre suivant comme pour un titre illisible.
   */
  async function relocateTrack(t, pos) {
    t.relocTries = (t.relocTries || 0) + 1;
    Journal.add('relocate', t.relocTries, trackLabel(t));
    let found = null;
    try {
      const q = new URLSearchParams({ title: t.title || '', artist: t.artist || '', album: t.album || '', albumArtist: t.albumArtist || '' });
      const prof = t.profile || Lib.effective(); if (prof) q.set('profile', prof);
      found = (await api(`/api/player/relocate?${q}`)).track;
    } catch (e) { found = null; }
    if (current() !== t) return;
    if (found && String(found.id) !== String(t.id)) {
      const old = String(t.id);
      ['id', 'albumId', 'artistId', 'art', 'album', 'albumArtist', 'duration'].forEach((k) => { if (found[k] !== undefined && found[k] !== '') t[k] = found[k]; });
      // Même morceau ailleurs dans la file (ou la file d'origine du mode aléatoire) : nouveau numéro aussi
      [...P.queue, ...(P.original || [])].forEach((x) => { if (x !== t && String(x.id) === old) Object.assign(x, { id: t.id, albumId: t.albumId, art: t.art }); });
      t.relocTries = 0; hideToast(); Journal.add('relocated', old, t.id);
      saveState(); load(Net.wantPlay(), pos, 'recover'); return;
    }
    if (t.relocTries <= 8) {
      toast(I18N.t('player.track_moved_waiting'), { sticky: true });
      clearInterval(retryTimer);
      retryTimer = setTimeout(() => { retryTimer = null; if (current() === t) relocateTrack(t, pos); }, 15000);
      setTimeout(renderPlayState, 0);
      return;
    }
    t.relocTries = 0; hideToast();
    t.conv = 3; useConverted(t); // plus aucune version à essayer : compte comme un titre illisible (suivant, ou arrêt)
  }
  /** Le serveur limite les écoutes : on attend le délai qu'il indique, puis on reprend le même titre, au même endroit.
   *  Ce n'est pas un échec du morceau : on ne passe pas au suivant. `msgKey` : autre message (serveur multimédia en panne). */
  function waitAndRetry(t, src, pos, secs, msgKey = '', code = '') {
    clearInterval(retryTimer);
    t.waits = (t.waits || 0) + 1;
    if (t.waits > 4) { t.waits = 0; pauseNow(); renderAll(); toast(I18N.t('player.the_server_is_still_refusing_plays'), { sticky: true }); return; }
    let left = Math.min(Math.max(secs, 2), 120);
    Journal.add('retry', left);
    setTimeout(renderPlayState, 0); // ⏸ : une reprise est en attente
    const show = () => toast(msgKey ? I18N.t(msgKey, code, left) : `${I18N.t('player.the_server_is_limiting_plays_resuming', left)}`, { sticky: true });
    show();
    retryTimer = setInterval(() => {
      if (current() !== t) { clearInterval(retryTimer); retryTimer = null; renderPlayState(); return; }
      left--; if (left > 0) { show(); return; }
      clearInterval(retryTimer); retryTimer = null; hideToast();
      srcGen++; audio.src = src;
      if (pos > 1) seekWhenReady(t, pos);
      play('retry_429');
    }, 1000);
  }
  /**
   * Interruption par le téléphone (appel, message vocal, autre application qui prend le son). Le navigateur ne dit pas
   * « appel » : c'est une pause que ni la personne ni le lecteur n'ont demandée (voir pauseNow, userAct). Reprise :
   *   - Android relance souvent le son lui-même à la fin d'un appel court : rien à faire, l'état suit (événement play) ;
   *   - sinon, quand on revient sur l'application dans les 10 minutes, la lecture repart au même endroit, si le
   *     navigateur l'accepte (iPhone : souvent refusé sans appui ; un message dit d'appuyer sur ▶, rien de plus) ;
   *   - seulement si l'application est passée en arrière-plan pendant la coupure (cas d'un appel) : un casque débranché
   *     l'application ouverte ne fait jamais repartir la musique dans le haut-parleur ; un changement de sortie audio
   *     (casque, Bluetooth) au même moment annule aussi la reprise ;
   *   - une pause voulue (bouton, écran verrouillé, casque, minuterie) n'est jamais reprise.
   */
  const Interrupt = (() => {
    const MAX_MS = 10 * 60 * 1000;
    let it = null; let devAt = 0;
    try { navigator.mediaDevices && navigator.mediaDevices.addEventListener && navigator.mediaDevices.addEventListener('devicechange', () => { devAt = Date.now(); if (it && Date.now() - it.at < 5000) { Journal.add('interrupt', 'device_change'); it = null; } }); } catch (e) { /* non pris en charge */ }
    function paused() {
      const t = current();
      if (!t || userAct.recent() || Date.now() - devAt < 5000) { it = null; return; }
      it = { at: Date.now(), uid: t.uid, pos: audio.currentTime || 0, away: document.hidden };
      Journal.add('interrupt', fmt(it.pos), document.hidden ? 'hidden' : 'visible');
    }
    function back() {
      if (!it || !audio.paused) return;
      const t = current();
      if (!t || t.uid !== it.uid || Date.now() - it.at > MAX_MS || !it.away) { if (it && Date.now() - it.at > MAX_MS) Journal.add('interrupt', 'too_old'); it = null; return; }
      Journal.add('interrupt', 'resume', fmt(it.pos));
      if (Math.abs((audio.currentTime || 0) - it.pos) > 2) { try { audio.currentTime = it.pos; } catch (e) { /* plus tard */ } }
      it = null;
      play('interrupt_end');
    }
    // L'application passe en arrière-plan juste après la coupure (écran d'appel) : c'est bien un appel ou un vocal
    document.addEventListener('visibilitychange', () => { if (document.hidden) { if (it && Date.now() - it.at < 4000) it.away = true; } else setTimeout(back, 400); });
    window.addEventListener('pageshow', () => setTimeout(back, 400));
    return { paused, clear() { it = null; }, active: () => Boolean(it) };
  })();
  /**
   * Dernier geste de la personne (appui, clavier, commande de l'écran verrouillé ou du casque). Une pause qui suit un
   * geste de près est voulue ; une pause sans geste vient d'ailleurs (appel, message vocal, autre application, système).
   */
  const userAct = (() => {
    let at = 0;
    const mark = () => { at = Date.now(); };
    ['pointerdown', 'keydown', 'touchstart'].forEach((ev) => document.addEventListener(ev, mark, { capture: true, passive: true }));
    return { mark, recent: (ms = 2000) => Date.now() - at < ms };
  })();
  let endedFor = 0; // srcGen du dernier morceau terminé : une fin n'est traitée qu'une fois (événement + filet)
  function onTrackEnd(via) {
    if (endedFor === srcGen) return;
    endedFor = srcGen;
    if (via !== 'ended') Journal.add('end_' + via, fmt(audio.currentTime || 0), fmt(audio.duration || 0));
    // Copie de l'appareil qui s'arrête avant sa fin (fichier tronqué) : la suite vient du serveur
    const t = current();
    if (t && t.src === 'offline' && Number.isFinite(audio.duration) && audio.duration - audio.currentTime > 5 && offlineBad(t, audio.currentTime, 'early_end')) { endedFor = 0; return; }
    markPlayed(true);
    if (Sleep.atTrackEnd()) return; // minuterie « à la fin du titre »
    if (P.repeat === 'one') { endedFor = 0; audio.currentTime = 0; play('repeat_one'); return; }
    next(true);
  }
  audio.addEventListener('ended', () => onTrackEnd('ended'));
  // Filet : morceau arrivé à sa fin sans événement « ended » (vu sur téléphone après une reprise : la lecture s'arrête
  // à quelques dixièmes de la fin, la position ne bouge plus, et la file ne repartait jamais). Le lecteur voulait jouer,
  // la position est à moins d'une seconde de la fin et n'avance plus depuis 3 s : c'est une fin de morceau.
  {
    let lastPos = -1; let still = 0;
    setInterval(() => {
      const d = audio.duration; const c = audio.currentTime || 0;
      if (!Number.isFinite(d) || d < 5 || !current() || endedFor === srcGen || audio.ended) { still = 0; lastPos = c; return; }
      const nearEnd = d - c < 1;
      if (nearEnd && Net.wantPlay() && Math.abs(c - lastPos) < 0.05) { if (++still >= 3) { still = 0; onTrackEnd('stuck'); } } else still = 0;
      lastPos = c;
    }, 1000);
    // Pause signalée tout au bout du morceau, sans fin (iOS) : même chose, mais seulement si on ne l'a pas demandée
    audio.addEventListener('pause', () => {
      const d = audio.duration;
      if (!audio.ended && Number.isFinite(d) && d - (audio.currentTime || 0) < 0.6 && Net.wantPlay() && !userAct.recent()) setTimeout(() => { if (audio.paused && !audio.ended && endedFor !== srcGen) { Net.setWant(true, 'end'); onTrackEnd('pause_at_end'); } }, 300);
    });
  }
  audio.addEventListener('play', () => {
    intendedPause = false;
    // Lecture relancée par le système (Android, après un appel) ou ailleurs : l'intention suit ce qui joue vraiment
    if (!Net.wantPlay()) Net.setWant(true, 'playing');
    Interrupt.clear();
    renderPlayState();
  });
  audio.addEventListener('playing', () => { P.failStreak = 0; const t = current(); if (t) { t.waits = 0; t.netRetries = 0; } blocked = null; Autoplay.prepare(); });
  // Pause venue de la personne ou du système (bouton, casque, écran verrouillé, minuterie, autre onglet) : plus de
  // reprise automatique. Pas pour la fin d'un morceau, une erreur, ni une pause décidée par le lecteur (quietPause).
  audio.addEventListener('pause', () => {
    const intended = intendedPause; intendedPause = false;
    if (quietPausing) quietPausing = false;
    else if (!audio.ended && !audio.error) { if (!intended) Interrupt.paused(); Net.setWant(false, 'pause'); }
    renderPlayState(); saveState();
  });
  audio.addEventListener('timeupdate', () => { renderProgress(); markPlayed(false); savePosition(); Episodes.tick(); });
  audio.addEventListener('pause', () => Episodes.save(false));
  audio.addEventListener('ended', () => Episodes.save(true));
  audio.addEventListener('durationchange', renderProgress);
  audio.addEventListener('progress', renderProgress); // la partie chargée avance aussi en pause

  // Journal de diagnostic : événements de l'élément audio, du réseau et de la page (notés, sans effet sur la lecture)
  {
    const at = () => fmt(audio.currentTime || 0);
    let lastWait = 0;
    ['play', 'playing', 'pause', 'ended', 'stalled', 'emptied'].forEach((ev) => audio.addEventListener(ev, () => Journal.add('ev', ev, at())));
    audio.addEventListener('waiting', () => { if (Date.now() - lastWait > 5000) Journal.add('ev', 'waiting', at()); lastWait = Date.now(); });
    // Durée lue dans le fichier, comparée à celle de la bibliothèque (une version hors ligne incomplète se voit ici)
    audio.addEventListener('loadedmetadata', () => {
      const t = current(); if (!t) return;
      const d = audio.duration;
      Journal.add('dur', Number.isFinite(d) ? fmt(d) : '∞', t.duration ? fmt(t.duration) : '?', trackLabel(t));
      if (t.src === 'offline' && Offline.tooShort(d, t.duration)) offlineBad(t, audio.currentTime, 'short');
      TrackInfo.repaint(); // qualité de la source réellement chargée
    });
    addEventListener('online', () => Journal.add('net', 'online'));
    addEventListener('offline', () => Journal.add('net', 'offline'));
    document.addEventListener('visibilitychange', () => { Journal.add('vis', document.hidden ? 'hidden' : 'visible'); if (document.hidden) Journal.flush(); });
    addEventListener('pageshow', (e) => { if (e.persisted) Journal.add('vis', 'pageshow'); });
    document.addEventListener('freeze', () => Journal.add('vis', 'freeze'));
    document.addEventListener('resume', () => Journal.add('vis', 'resume'));
    if ('serviceWorker' in navigator) {
      // Nouvelle version de MusicAmp : nouvelle page (service worker, message « shell-updated ») ou nouveau service worker
      // (controllerchange ; pas au tout premier, qui ne change rien). Rechargement seulement quand rien ne joue (SafeReload),
      // ou tout de suite si la page vient de s'ouvrir et que rien n'a encore joué.
      const hadController = Boolean(navigator.serviceWorker.controller);
      const openedAt = Date.now(); let played = false;
      audio.addEventListener('play', () => { played = true; }, { once: true });
      const update = (why, v) => {
        if (v && v === PLAYER_VERSION) { Journal.add('sw', why, 'same'); return; } // déjà la bonne version : rien à recharger
        Journal.add('sw', why);
        if (Date.now() - openedAt < 8000 && !played && audio.paused && !resumePending()) { saveState(); savePosition(true); location.reload(); return; }
        SafeReload.want('update');
      };
      // Nouveau service worker : on lui demande sa version (réponse « sw-version » ci-dessous)
      navigator.serviceWorker.addEventListener('controllerchange', () => {
        if (!hadController) { Journal.add('sw'); return; }
        const c = navigator.serviceWorker.controller;
        if (c) c.postMessage({ type: 'version?' }); else update('new-worker');
      });
      navigator.serviceWorker.addEventListener('message', (e) => {
        if (!e.data) return;
        if (e.data.type === 'shell-updated') update('new-page', e.data.v);
        if (e.data.type === 'sw-version') update('new-worker', e.data.v);
      });
    }
    Journal.add('open', PLAYER_VERSION, navigator.onLine ? 'online' : 'offline');
  }

  /** Écoute comptée par le serveur : plus de la moitié du morceau, ou 4 minutes (comme Last.fm). */
  function markPlayed(ended) {
    const t = current();
    if (!t || P.scrobbled) return;
    if (t.kind === 'episode' || isLoose(t)) return; // épisode : ni statistiques, ni recommandations (sa position est gardée à part)
    const d = duration(); const pos = audio.currentTime;
    if (!ended && !(d > 30 && (pos >= d / 2 || pos >= 240))) return;
    P.scrobbled = true;
    sendPlayed(t);
  }

  // Volume
  const vol = $('#volume');
  audio.volume = Math.min(1, Math.max(0, store.get('volume', 1)));
  audio.muted = store.get('muted', false);
  vol.value = Math.round(audio.volume * 100);
  /** Ce que règle le curseur : l'extrait tant qu'on en écoute un, sinon la musique (son volume, gardé, n'est jamais touché par un extrait). */
  const sounding = () => Preview.sound() || audio;
  const musicVolume = () => Math.min(1, Math.max(0, store.get('volume', 1)));
  function setVolume(v) {
    const a = sounding(); a.volume = v; a.muted = false;
    if (a === audio) { store.set('volume', v); store.set('muted', false); }
    renderVolume();
  }
  function setMuted(on) { const a = sounding(); a.muted = on; if (a === audio) store.set('muted', on); renderVolume(); }
  vol.addEventListener('input', () => setVolume(vol.value / 100));
  function renderVolume() {
    const a = sounding(); const level = a === audio ? musicVolume() : a.volume; const v = a.muted ? 0 : level;
    vol.value = Math.round(level * 100);
    const name = I18N.t(a === audio ? 'player.volume' : 'player.preview_volume'); vol.setAttribute('aria-label', name); vol.title = a === audio ? '' : name;
    vol.style.setProperty('--fill', `${v * 100}%`);
    const btn = $('#bar [data-act="mute"] i');
    btn.className = `fa-solid ${v === 0 ? 'fa-volume-xmark' : v < 0.5 ? 'fa-volume-low' : 'fa-volume-high'}`;
  }

  // Sauvegarde : on reprend où on en était (file, morceau, position)
  function saveState() {
    const queue = P.queue.slice(0, 2000);
    // Ordre d'origine (aléatoire actif) : gardé sous forme de positions dans la file, pour survivre à un rechargement
    const pos = new Map(queue.map((t, i) => [t.uid, i]));
    const order = P.shuffle && P.original ? P.original.map((t) => pos.get(t.uid)).filter((i) => i !== undefined) : null;
    store.set('state', { queue: queue.map(({ uid, conv, waits, ...t }) => t), index: P.index, source: P.source, order });
  }
  let lastPosSave = 0;
  function savePosition(force) {
    // Toutes les secondes pendant la lecture : un téléphone peut fermer la page sans prévenir (appel, mémoire), la reprise
    // se fait alors à une seconde près
    if (!force && Date.now() - lastPosSave < 1000) return;
    lastPosSave = Date.now(); store.set('pos', { index: P.index, at: audio.currentTime || 0 });
  }
  window.addEventListener('pagehide', () => savePosition(true));
  document.addEventListener('visibilitychange', () => { if (document.hidden) savePosition(true); });
  function restore() {
    const s = store.get('state', null);
    if (!s || !Array.isArray(s.queue) || !s.queue.length) return;
    P.queue = s.queue.map(withUid);
    P.index = Math.min(Math.max(0, Number(s.index) || 0), P.queue.length - 1);
    P.source = upgradeSource(s.source || null);
    // Ordre d'origine gardé : désactiver l'aléatoire après un rechargement remet bien la file dans l'ordre
    P.original = P.shuffle && Array.isArray(s.order) ? s.order.map((i) => P.queue[i]).filter(Boolean) : null;
    if (P.shuffle && P.original && !P.original.length) P.original = null;
    const pos = store.get('pos', null);
    const at = pos && pos.index === P.index ? Number(pos.at) || 0 : 0;
    const t = current();
    t.conv = 0;
    setSource(t);
    Journal.add('restore', trackLabel(t));
    seekWhenReady(t, at, renderProgress);
    renderAll();
  }

  /**
   * Rechargement de la page sans couper la musique : seulement quand rien ne joue (pause depuis 20 s, ou pause et page
   * cachée). Sert après un changement de langue (les quelques textes gardés en mémoire par le code se remettent dans la
   * nouvelle langue) ; la file, le morceau et la position sont restaurés au rechargement (restore).
   */
  const SafeReload = (() => {
    let reason = null; let timer = null;
    const idle = () => audio.paused && !resumePending() && !(current() && Net.wantPlay() && retryTimer !== null);
    function go() {
      if (!reason || !idle()) return;
      Journal.add('reload', reason); Journal.flush && Journal.flush();
      saveState(); savePosition(true);
      location.reload();
    }
    function arm() { clearTimeout(timer); if (reason && idle()) timer = setTimeout(go, document.hidden ? 500 : 20000); }
    audio.addEventListener('pause', arm);
    audio.addEventListener('ended', arm);
    audio.addEventListener('play', () => clearTimeout(timer));
    document.addEventListener('visibilitychange', arm);
    return { want(why) { reason = why; arm(); }, pending: () => Boolean(reason) };
  })();

  /**
   * Changer de langue. Rien ne joue : la page est rechargée (file et position restaurées). Musique en cours : la page
   * n'est PAS rechargée (l'élément audio vivrait sinon un arrêt) ; la langue est appliquée sur place (textes fixes, page,
   * barre de lecture, réglages), et un rechargement discret est prévu pour le prochain moment sans musique.
   */
  /** Page du lecteur gardée par le service worker oubliée : elle est traduite par le serveur (langue, nom de l'appli). */
  async function forgetShellPage() {
    try {
      if (typeof caches === 'undefined') return;
      const keys = (await caches.keys()).filter((k) => /^lecteur-v\d+$/.test(k));
      await Promise.all(keys.map((k) => caches.open(k).then((c) => c.delete('/player'))));
    } catch (e) { /* sans cache : rien à oublier */ }
  }

  const dateFormatRow = () => `<div class="set-row"><div><b>${I18N.t('settings.date_format')}</b><div class="set-note">${I18N.t('player.date_format_sub')}</div></div>
          <select class="set-select" id="set-datefmt" aria-label="${I18N.ta('settings.date_format')}">${I18N.dateFormats().map(([k, ex]) => `<option value="${k}"${k === I18N.dateFormat ? ' selected' : ''}>${esc(k === 'auto' ? I18N.t('settings.date_format_auto') : ex)}</option>`).join('')}</select></div>`;

  async function changeLanguage(code) {
    await post('/api/settings/language', { language: code });
    await forgetShellPage(); // sinon la copie gardée de la page (ancienne langue) serait montrée au prochain chargement
    if (audio.paused && !resumePending()) { saveState(); savePosition(true); location.reload(); return; }
    const data = await api(`/i18n.json?lang=${enc(code)}`);
    I18N.switchTo(data);
    Journal.add('lang', code, 'live');
    renderAll(); NetInd.repaint();
    render(true).catch(() => {});
    if (!$('#settings').hidden) openSettings('lang');
    SafeReload.want('language');
  }

  /**
   * Plusieurs onglets du lecteur ouverts : un seul joue, les autres montrent la même chose (titre, pochette, cœur, file
   * d'attente). La file et la position sont déjà gardées dans le stockage du navigateur (saveState, savePosition) :
   * l'événement « storage » prévient les autres onglets. Un onglet qui se met à jouer met les autres en pause.
   */
  const TabSync = (() => {
    const me = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const passive = () => audio.paused;
    function applyState(s) {
      if (!s || !Array.isArray(s.queue) || !s.queue.length) return;
      const before = current();
      P.queue = s.queue.map(withUid);
      P.index = Math.min(Math.max(0, Number(s.index) || 0), P.queue.length - 1);
      P.source = upgradeSource(s.source || null);
      P.original = P.shuffle && Array.isArray(s.order) ? s.order.map((i) => P.queue[i]).filter(Boolean) : null;
      if (P.shuffle && P.original && !P.original.length) P.original = null;
      const t = current();
      if (!before || String(before.id) !== String(t.id)) { t.conv = 0; setSource(t); Journal.add('tab', 'track', trackLabel(t)); } // titre changé : chargé, sans jouer
      renderAll();
    }
    window.addEventListener('storage', (e) => {
      if (!e.key || !e.newValue) return;
      let v; try { v = JSON.parse(e.newValue); } catch (err) { return; }
      if (e.key === 'player-playing') { if (v.tab !== me && !audio.paused) { Journal.add('tab', 'pause'); pauseNow(); } return; }
      if (!passive()) return; // l'onglet qui joue garde la main sur sa file
      if (e.key === 'player-state') applyState(v);
      else if (e.key === 'player-pos' && v && v.index === P.index && audio.readyState >= 1) { try { audio.currentTime = Number(v.at) || 0; renderProgress(); } catch (err) { /* rien */ } }
      else if (e.key === 'player-like' && v) TrackInfo.likedElsewhere(v.id, v.on);
    });
    audio.addEventListener('play', () => store.set('playing', { tab: me, at: Date.now() }));
    // Avant de jouer dans un onglet resté passif : reprendre où l'autre onglet en était
    audio.addEventListener('loadedmetadata', () => { if (!passive()) return; const pos = store.get('pos', null); if (pos && pos.index === P.index && pos.at > 0) { try { audio.currentTime = pos.at; } catch (err) { /* rien */ } } });
    return { me };
  })();

  /**
   * Pochette absente : la même image que dans les listes (dégradé tiré du nom de l'album, note de musique), dessinée
   * en PNG pour l'écran verrouillé, le mini-lecteur et l'écran « En cours ». Gardée par texte.
   */
  const phCache = new Map();
  function phImage(text) {
    const key = String(text || '');
    if (phCache.has(key)) return phCache.get(key);
    const c = document.createElement('canvas'); c.width = c.height = 512;
    const g = c.getContext('2d'); const h = hue(key);
    const grad = g.createLinearGradient(0, 0, 512, 512);
    grad.addColorStop(0, `hsl(${h} 55% 45%)`); grad.addColorStop(1, `hsl(${(h + 50) % 360} 50% 25%)`);
    g.fillStyle = grad; g.fillRect(0, 0, 512, 512);
    // Note de musique (deux croches liées), dessinée : pas besoin de police
    g.fillStyle = 'rgba(255,255,255,.92)';
    g.beginPath(); // une seule forme (têtes, hampes, barre) : pas de surépaisseur là où elles se touchent
    g.ellipse(200, 344, 46, 35, -0.35, 0, Math.PI * 2);
    g.moveTo(384, 316); g.ellipse(338, 316, 46, 35, -0.35, 0, Math.PI * 2);
    g.rect(228, 172, 18, 168); g.rect(366, 144, 18, 168);
    g.moveTo(228, 160); g.lineTo(384, 132); g.lineTo(384, 176); g.lineTo(228, 204); g.closePath();
    g.fill('nonzero');
    let url = '';
    try { url = c.toDataURL('image/png'); } catch (e) { url = ''; }
    phCache.set(key, url);
    return url;
  }
  const phTextOf = (t) => (t ? t.album || t.title : '');
  let artMissing = null; // uid du titre en cours dont la pochette manque sur le serveur

  // Écran verrouillé, notifications, touches multimédia (Media Session)
  function updateMediaSession() {
    if (!('mediaSession' in navigator)) return;
    const t = current();
    if (!t) { navigator.mediaSession.metadata = null; return; }
    const missing = !t.art || artMissing === t.uid;
    const src = missing ? phImage(phTextOf(t)) : new URL(artUrl(t.art, true, t.profile), location.href).href;
    try {
      navigator.mediaSession.metadata = new MediaMetadata({
        title: t.title, artist: t.artist, album: t.album,
        artwork: src ? [missing ? { src, sizes: '512x512', type: 'image/png' } : { src, sizes: '600x600' }] : []
      });
    } catch (e) { /* navigateur sans MediaMetadata */ }
  }
  // iPhone / iPad : l'écran verrouillé montre « −10 s / +10 s » à la place de « précédent / suivant » dès que les
  // actions de saut existent. On ne les déclare donc pas sur iOS (on les efface même, au cas où), et on redéclare les
  // actions à chaque lecture : iOS ne prend parfois en compte que celles posées une fois le son lancé.
  const IOS = /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  function registerMediaActions() {
    if (!('mediaSession' in navigator)) return;
    const ms = navigator.mediaSession;
    const on = (action, fn) => { try { ms.setActionHandler(action, fn); } catch (e) { /* action non prise en charge */ } };
    on('play', () => { userAct.mark(); Journal.add('sys', 'play'); play('system'); });
    on('pause', () => { userAct.mark(); Journal.add('sys', 'pause'); pauseNow(); });
    on('previoustrack', () => { Journal.add('sys', 'previoustrack'); prev(); });
    on('nexttrack', () => { Journal.add('sys', 'nexttrack'); next(); });
    on('seekto', (d) => { if (canSeek() && d.seekTime != null) audio.currentTime = d.seekTime; });
    if (IOS) { on('seekbackward', null); on('seekforward', null); } else {
      const isEp = () => Boolean(current() && current().kind === 'episode');
      on('seekbackward', (d) => { if (canSeek()) audio.currentTime = Math.max(0, audio.currentTime - (d.seekOffset || (isEp() ? 15 : 10))); });
      on('seekforward', (d) => { if (canSeek()) audio.currentTime = Math.min(audio.duration, audio.currentTime + (d.seekOffset || (isEp() ? 30 : 10))); });
    }
  }
  registerMediaActions();
  audio.addEventListener('playing', registerMediaActions);
  function updatePositionState() {
    if (!('mediaSession' in navigator) || !navigator.mediaSession.setPositionState || !canSeek()) return;
    try { navigator.mediaSession.setPositionState({ duration: audio.duration, position: Math.min(audio.currentTime, audio.duration), playbackRate: audio.playbackRate }); } catch (e) { /* rien */ }
  }

  // ===========================================================================
  // AFFICHAGE DU LECTEUR (barre, écran « En cours », file d'attente)
  // ===========================================================================
  function renderAll() { renderTrack(); renderControls(); renderPlayState(); renderProgress(); renderQueue(); markCurrent(); updateMediaSession(); }

  /** Qualité du fichier et lien vers l'artiste : une requête par titre (/api/player/track-info), gardée en mémoire. */
  // Cœur d'une liste (like-hearts.js) : celui de l'écran « En cours » suit, les pages gardées (Titres aimés) sont oubliées
  window.addEventListener('musicamp:liked', (e) => {
    const d = e.detail || {}; if (d.from === 'player') return;
    TrackInfo.likedElsewhere(d.id, d.liked);
    Swr.forget();
    toast(d.liked ? I18N.t('player.added_to_liked_tracks') : I18N.t('player.removed_from_liked_tracks'));
  });
  if (!window.showToast) window.showToast = (m) => toast(m); // erreurs des cœurs des listes

  const TrackInfo = (() => {
    const cache = new Map();
    const label = (q) => {
      if (!q || !q.codec) return '';
      const parts = [q.codec];
      if (q.lossless && q.bitDepth && q.sampleRate) parts.push(`${I18N.t('player.x_bits_x_khz', q.bitDepth, (q.sampleRate / 1000).toLocaleString(LOCALE))}`);
      else if (q.bitrate) parts.push(`${Math.round(q.bitrate)} kbps`);
      return parts.join(' · ');
    };
    /** Cœur : état du titre en cours (null = inconnu : cœur masqué, par exemple serveur injoignable). */
    function paintLike(liked) {
      $$('[data-act="like"]').forEach((b) => {
        b.hidden = liked == null;
        b.classList.toggle('is-on', !!liked);
        b.setAttribute('aria-pressed', String(!!liked));
        const label = liked ? I18N.t('player.remove_from_liked_tracks') : I18N.t('player.add_to_liked_tracks');
        b.setAttribute('aria-label', label); b.title = label;
        b.innerHTML = `<i class="fa-${liked ? 'solid' : 'regular'} fa-heart"></i>`;
      });
    }
    async function toggleLike() {
      const t = current(); const info = t && cache.get(t.id);
      if (!t || !info || info.liked == null) return;
      const on = !info.liked;
      info.liked = on; paintLike(on); // tout de suite ; annulé si le serveur refuse
      try {
        const r = await api('/api/player/like', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: t.id, on, profile: t.profile || Lib.effective() || undefined }) });
        toast(on ? I18N.t('player.added_to_liked_tracks') : I18N.t('player.removed_from_liked_tracks'));
        window.dispatchEvent(new CustomEvent('musicamp:liked', { detail: { id: String(t.id), liked: on, from: 'player' } })); // cœurs des listes
        store.set('like', { id: String(t.id), on, at: Date.now() }); // autres onglets du lecteur : même cœur (TabSync)
      } catch (err) { info.liked = !on; if (current() === t) paintLike(!on); toast(err.message); }
    }
    /**
     * Qualité de ce qui est réellement lu, et non seulement celle du fichier dans la bibliothèque : une version convertie
     * (conversion Plex, MP3 du serveur) ou une copie MP3 gardée sur l'appareil n'a pas la qualité de l'original.
     * Renvoie { text, lossless }.
     */
    function sourceQuality(t, info) {
      const orig = info && info.quality;
      const meta = t.src === 'offline' ? Offline.meta(t.id) : null;
      if (t.src === 'hls') return { text: I18N.t('player.q_converted_plex'), lossless: false };
      if (t.src === 'mp3' || (meta && meta.c)) return { text: `MP3 · 320 kbps · ${t.src === 'mp3' ? I18N.t('player.q_converted_server') : I18N.t('player.q_converted_device')}`, lossless: false };
      const base = label(orig);
      if (!base) return { text: t.src === 'offline' ? I18N.t('player.q_on_device') : '', lossless: false };
      return { text: t.src === 'offline' ? `${base} · ${I18N.t('player.q_on_device')}` : base, lossless: !!orig.lossless };
    }
    function paintQuality(t, info) {
      const q = sourceQuality(t, info);
      $$('#np-quality, #bar-quality').forEach((el) => { el.textContent = q.text; el.hidden = !q.text; el.classList.toggle('is-lossless', q.lossless); });
    }
    function paint(t, info) {
      if (current() !== t) return;
      paintLike(info ? info.liked : null);
      paintQuality(t, info);
      if (info && info.artistId && t.artist) { // artistName : sur une compilation, l'artiste du serveur est « Various Artists », pas celui du titre
        const a = `<a data-go href="${artistHref(t.artist, info.artistId, info.artistName)}">${esc(t.artist)}</a>`;
        $('#np-artist').innerHTML = a; $('#bar-artist').innerHTML = a;
      }
    }
    function show(t) {
      $$('#np-quality, #bar-quality').forEach((el) => { el.textContent = ''; el.hidden = true; });
      if (t && (t.kind === 'episode' || isLoose(t))) { paintLike(null); return; } // épisode de podcast : pas de cœur, pas de fiche
      paintLike(null);
      if (!t || !t.id) return;
      const hit = cache.get(t.id); // (identifiants : uniques par serveur)
      if (hit) paint(t, hit);
      // Gardé 30 s : au-delà, on redemande (le cœur a pu changer ailleurs, par exemple dans Plex)
      if (hit && Date.now() - hit.at < 30000) return;
      api(withProfile(`/api/player/track-info?id=${enc(t.id)}`, t.profile || Lib.effective())).then((info) => { info.at = Date.now(); cache.delete(t.id); cache.set(t.id, info); if (cache.size > 300) cache.delete(cache.keys().next().value); paint(t, info); }).catch(() => {});
    }
    /** Playlist modifiée depuis le lecteur : les cœurs gardés en mémoire sont redemandés (et celui du titre en cours tout de suite). */
    function forget() { cache.clear(); show(current()); }
    /** Cœur changé dans un autre onglet. */
    function likedElsewhere(id, on) {
      const info = cache.get(id); if (info) info.liked = on;
      const t = current(); if (t && String(t.id) === String(id)) paintLike(on);
    }
    /** Source changée (conversion, copie de l'appareil, fichier du serveur) : qualité affichée remise à jour. */
    function repaint() { const t = current(); if (t) paintQuality(t, cache.get(t.id)); }
    return { show, toggleLike, forget, likedElsewhere, repaint, label, sourceQuality, cached: (id) => cache.get(id) };
  })();

  // Album grisé (pas dans la bibliothèque) : ouvre sa page du catalogue, sauf clic sur un bouton de qualité
  document.addEventListener('click', (e) => {
    const c = e.target.closest('.card[data-catalog]');
    if (c && !e.target.closest('button, a, [data-on-act] span')) go(c.dataset.catalog);
  });
  document.addEventListener('click', (e) => {
    const b = e.target.closest('[data-src-info]');
    if (b) toast(`${I18N.t('player.this_album_s_track_list_was', b.dataset.srcInfo)}`);
  });

  function renderTrack() {
    const t = current();
    $('#bar').classList.toggle('is-empty', !t);
    // Pochette absente sur le serveur : la même image de repli que dans les listes (dégradé et note), partout
    const ph = t ? phImage(phTextOf(t)) : '';
    const set = (img, id) => {
      img.onerror = () => {
        img.onerror = null;
        if (ph) img.src = ph; else img.removeAttribute('src');
        if (t && artMissing !== t.uid) { artMissing = t.uid; updateMediaSession(); }
      };
      if (id) img.src = artUrl(id, true, t && t.profile); else if (ph) img.src = ph; else img.removeAttribute('src');
    };
    set($('#bar-art'), t && t.art);
    $('#bar-title').innerHTML = t ? (t.albumId ? `<a data-go href="/player/album/${enc(t.albumId)}">${esc(t.title)}</a>` : esc(t.title)) : tx('player.nothing_playing');
    $('#bar-artist').textContent = t ? t.artist : '';
    set($('#np-art'), t && t.art); set($('#np-bg'), t && t.art);
    $('#np-title').textContent = t ? t.title : '';
    $('#np-title').setAttribute('href', t && t.albumId ? `/player/album/${enc(t.albumId)}` : '/player');
    $('#np-artist').textContent = t ? t.artist : '';
    TrackInfo.show(t);
    const src = P.source;
    $('#np-source').textContent = src ? src.label : (t ? t.album : '');
    $('#np-source').setAttribute('href', src ? src.href : '/player');
    document.title = t ? `${I18N.t('player.x_x_player', t.title, t.artist)}` : `${I18N.t('player.player_x', appName())}`;
    placeAz(); // barre # A … Z (téléphone) : s'arrête au-dessus du mini-lecteur quand il apparaît
  }

  function renderControls() {
    $$('[data-act="shuffle"]').forEach((b) => { b.classList.toggle('is-on', P.shuffle); b.setAttribute('aria-pressed', String(P.shuffle)); });
    $$('[data-act="repeat"]').forEach((b) => {
      b.classList.toggle('is-on', P.repeat !== 'off');
      b.innerHTML = `<i class="fa-solid fa-repeat"></i>${P.repeat === 'one' ? '<span class="one">1</span>' : ''}`;
      b.title = { off: I18N.t('player.repeat'), all: I18N.t('player.repeat_the_queue'), one: I18N.t('player.repeat_the_track') }[P.repeat];
      b.setAttribute('aria-label', b.title);
    });
    $$('[data-act="prev"]').forEach((b) => { b.disabled = !current(); });
    $$('[data-act="next"]').forEach((b) => { b.disabled = !current() || (P.index >= P.queue.length - 1 && P.repeat !== 'all'); });
  }

  /**
   * Le morceau en cours vient-il de cette page (album, playlist, artiste) ? Pas s'il a été enchaîné par la lecture automatique ou ajouté à
   * la main dans la file : P.source, elle, ne change qu'au lancement suivant.
   */
  const playingFrom = (href) => { const t = current(); return Boolean(t && !t.auto && !t.man && P.source && P.source.href === href); };
  /** Carte dont ▶ devient ⏸ : celle d'un titre (data-play-from), si c'est lui le morceau en cours ; les autres, s'il vient d'elles. */
  const cardIsCurrent = (c) => (c.dataset.playFrom ? Boolean(current()) && String(current().id) === c.dataset.playFrom : playingFrom(c.dataset.playHref));
  function renderPlayState() {
    // Un élément en erreur se dit « pas en pause » : il ne joue pourtant rien
    const playing = ((!audio.paused && !audio.error) || resumePending()) && !!current();
    document.body.classList.toggle('is-paused', !playing);
    $$('[data-act="play"]').forEach((b) => {
      b.innerHTML = `<i class="fa-solid ${playing ? 'fa-pause' : 'fa-play'}"></i>`;
      b.setAttribute('aria-label', playing ? I18N.t('common.pause') : I18N.t('player.play_2')); b.title = playing ? I18N.t('common.pause') : I18N.t('player.play_2');
    });
    // Bouton ▶ de la page affichée (album, playlist…) : pause si c'est elle qui joue
    $$('[data-play-page]').forEach((b) => {
      const mine = playing && playingFrom(b.dataset.playPage);
      b.innerHTML = `<i class="fa-solid ${mine ? 'fa-pause' : 'fa-play'}"></i>`;
    });
    $$('.card[data-play-href]').forEach((c) => {
      const mine = playing && cardIsCurrent(c);
      c.classList.toggle('is-playing', mine);
      const i = c.querySelector('.card-play i'); if (i) i.className = `fa-solid ${mine ? 'fa-pause' : 'fa-play'}`;
    });
    $$('[data-on-play]').forEach((b) => { // rangée téléchargée d'ici : pause si c'est elle qui joue
      const row = b.closest('[data-on]'); const t = row && row._track; const mine = Boolean(playing && t && String(current().id) === String(t.id));
      b.innerHTML = `<i class="fa-solid ${mine ? 'fa-pause' : 'fa-play'}"></i>`; if (row) row.classList.toggle('is-playing', mine);
    });
    if ('mediaSession' in navigator) navigator.mediaSession.playbackState = current() ? (playing ? 'playing' : 'paused') : 'none';
  }

  let seeking = false;
  /**
   * Parties du morceau déjà chargées (audio.buffered), en dégradé pour le fond de la barre de progression. Rien quand
   * la durée n'est pas connue du navigateur (conversion MP3 à la volée) : on n'invente pas de progression.
   */
  function bufferedStops(d) {
    const b = audio.buffered;
    if (!current() || !b || !b.length || !(d > 0) || !Number.isFinite(audio.duration)) return '';
    // Plages chargées en % ; deux plages presque jointives n'en font qu'une, et une plage minuscule loin de la lecture
    // (le navigateur lit quelques octets plus loin pour la durée ou un saut) n'est pas dessinée : elle faisait un trait
    // isolé au milieu de la barre
    const pos = ((audio.currentTime || 0) / d) * 100;
    const ranges = [];
    for (let i = 0; i < b.length; i++) {
      const a = Math.max(0, Math.min(100, (b.start(i) / d) * 100)); const z = Math.max(0, Math.min(100, (b.end(i) / d) * 100));
      const last = ranges[ranges.length - 1];
      if (last && a - last[1] < 1) last[1] = Math.max(last[1], z); else ranges.push([a, z]);
    }
    const parts = ranges.filter(([a, z]) => z - a >= 2 || (pos >= a - 0.5 && pos <= z + 0.5))
      .map(([a, z]) => `transparent ${a.toFixed(2)}%, var(--buf-c) ${a.toFixed(2)}%, var(--buf-c) ${z.toFixed(2)}%, transparent ${z.toFixed(2)}%`);
    return parts.length ? `linear-gradient(to right, transparent 0%, ${parts.join(', ')}, transparent 100%)` : '';
  }
  function renderProgress() {
    const d = duration();
    // Reprise en attente (saut pas encore pris, en pause) : la barre montre l'endroit où la lecture reprendra, pas 0:00
    const waitingSeek = pendingSeek && audio.paused && current() && pendingSeek.uid === current().uid && (audio.currentTime || 0) < 0.5;
    const pos = waitingSeek ? pendingSeek.at : (audio.currentTime || 0);
    const pct = d > 0 ? Math.min(100, (pos / d) * 100) : 0;
    const buf = bufferedStops(d);
    $$('.seek').forEach((s) => {
      if (!seeking) s.value = Math.round(pct * 10);
      s.style.setProperty('--fill', `${seeking ? s.value / 10 : pct}%`);
      if (buf) s.style.setProperty('--buf', buf); else s.style.removeProperty('--buf');
      s.disabled = !current();
      s.title = current() && !canSeek() ? I18N.t('player.this_track_is_converted_while_playing') : '';
    });
    $$('[data-time="cur"]').forEach((e) => { e.textContent = fmt(seeking ? ($('.seek').value / 1000) * d : pos); });
    $$('[data-time="dur"]').forEach((e) => { e.textContent = d > 0 ? fmt(d) : '–:––'; });
    $('.bar-line-fill').style.width = `${pct}%`;
    updatePositionState();
  }
  $$('.seek').forEach((s) => {
    s.addEventListener('input', () => { seeking = true; s.style.setProperty('--fill', `${s.value / 10}%`); $$('[data-time="cur"]').forEach((e) => { e.textContent = fmt((s.value / 1000) * duration()); }); });
    s.addEventListener('change', () => { seeking = false; seekTo(s.value / 1000); renderProgress(); });
  });

  /** Lignes de titres de la page affichée : celle du morceau en cours en couleur. */
  function markCurrent() {
    const t = current();
    $$('.trow').forEach((r) => r.classList.toggle('is-current', !!t && r.dataset.id === t.id));
    $$('#side-playlists a').forEach((a) => a.classList.toggle('is-active', a.getAttribute('href') === location.pathname));
  }

  // File d'attente
  function qrowHtml(t, i, isCurrent) {
    return `<div class="qrow${isCurrent ? ' is-current' : ''}" data-q="${i}">
      ${imgHtml(t.art, t.album || t.title, 'fa-music', false)}
      <div class="qrow-text"><div class="qrow-title">${esc(t.title)}</div><div class="qrow-artist">${esc(t.artist)}</div></div>
      ${isCurrent ? '' : `<button type="button" class="q-rm" data-q-rm="${i}" aria-label="${I18N.ta('player.remove_from_the_queue')}" title="${I18N.ta('player.remove_from_the_queue')}"><i class="fa-solid fa-xmark"></i></button>
      <button type="button" class="q-drag" data-q-drag="${i}" aria-label="${I18N.ta('common.move')}" title="${I18N.ta('player.drag_to_move')}"><i class="fa-solid fa-grip-lines"></i></button>`}
    </div>`;
  }
  function renderQueue() {
    const body = $('#queue-body');
    if ($('#queue').hidden) return;
    const t = current();
    if (!t) { body.innerHTML = `<p class="q-empty">${I18N.t('player.the_queue_is_empty_start_an')}</p>`; return; }
    const upcoming = P.queue.slice(P.index + 1, P.index + 301);
    // « À suivre » : rien de plus, sauf quand la suite vient de la lecture automatique (dès le premier titre à suivre,
    // y compris après plusieurs séries) ; si des titres à toi passent avant, le repère s'affiche là où elle commence
    const autoNext = upcoming.length > 0 && !!upcoming[0].auto;
    body.innerHTML = `<div class="q-label">${I18N.t('common.in_progress')}</div>${qrowHtml(t, P.index, true)}
      <div class="q-label"><span>${I18N.t('player.up_next_x', autoNext ? ` · <i class="fa-solid fa-wand-magic-sparkles q-auto-ic"></i> ${I18N.t('player.autoplay')}` : '')}</span>${upcoming.length ? `<button type="button" data-q-clear>${I18N.t('common.empty')}</button>` : ''}</div>
      ${upcoming.length ? upcoming.map((x, k) => `${k && x.auto && !upcoming[k - 1].auto ? `<div class="q-label q-sub"><span><i class="fa-solid fa-wand-magic-sparkles q-auto-ic"></i> ${I18N.t('player.autoplay')}</span></div>` : ''}${qrowHtml(x, P.index + 1 + k, false)}`).join('') : `<p class="q-empty">${Autoplay.on() ? I18N.t('player.nothing_after_this_track_autoplay_will') : I18N.t('player.nothing_after_this_track')}</p>`}
      ${P.queue.length - P.index - 1 > upcoming.length ? `<p class="q-empty">${I18N.t('player.and_x_more_tracks', P.queue.length - P.index - 1 - upcoming.length)}</p>` : ''}`;
  }
  function openQueue(open) {
    const q = $('#queue');
    q.hidden = open === undefined ? !q.hidden : !open;
    $$('[data-act="queue"]').forEach((b) => b.classList.toggle('is-on', !q.hidden));
    requestAnimationFrame(() => { if (typeof placeAz === 'function') placeAz(); });
    renderQueue();
  }
  $('#queue-close').addEventListener('click', () => openQueue(false));
  $('#queue').addEventListener('click', (e) => { if (e.target.closest('[data-queue-close]')) openQueue(false); }); // croix du bas (téléphone)
  /**
   * Remonter en haut en touchant la barre du haut (hors boutons), comme le toucher de la barre d'état sur iPhone.
   * Le geste du système ne peut pas servir ici : il ne fait remonter que la page entière, alors que le lecteur fait
   * défiler sa zone centrale (#main), et le web ne voit pas ce toucher. Même chose pour l'en-tête de la file.
   */
  $('#topbar').addEventListener('click', (e) => { if (!e.target.closest('button, a, input')) $('#main').scrollTo({ top: 0, behavior: 'smooth' }); });
  $('.queue-head').addEventListener('click', (e) => { if (!e.target.closest('button, a')) $('#queue').scrollTo({ top: 0, behavior: 'smooth' }); });
  $('#queue-body').addEventListener('click', (e) => {
    const rm = e.target.closest('[data-q-rm]');
    if (rm) { const i = Number(rm.dataset.qRm); P.queue.splice(i, 1); if (i < P.index) P.index--; saveState(); renderQueue(); renderControls(); return; }
    if (e.target.closest('[data-q-clear]')) { P.queue.splice(P.index + 1); saveState(); renderQueue(); renderControls(); return; }
    if (e.target.closest('[data-q-drag]')) return;
    const row = e.target.closest('[data-q]');
    if (row) jump(Number(row.dataset.q));
  });
  // Réordonner : on fait glisser la poignée (souris ou doigt)
  $('#queue-body').addEventListener('pointerdown', (e) => {
    const handle = e.target.closest('[data-q-drag]');
    if (!handle) return;
    e.preventDefault();
    const row = handle.closest('.qrow'); const from = Number(handle.dataset.qDrag);
    const rows = $$('.qrow[data-q]', $('#queue-body')).filter((r) => Number(r.dataset.q) > P.index);
    const h = row.offsetHeight; const startY = e.clientY; let to = from;
    row.classList.add('is-dragging'); handle.setPointerCapture(e.pointerId);
    const move = (ev) => {
      const dy = ev.clientY - startY; row.style.transform = `translateY(${dy}px)`;
      const first = Number(rows[0].dataset.q); const last = Number(rows[rows.length - 1].dataset.q);
      to = Math.max(first, Math.min(last, from + Math.round(dy / h)));
      rows.forEach((r) => { const q = Number(r.dataset.q); if (r === row) return; r.style.transform = (from < q && q <= to) ? `translateY(${-h}px)` : (to <= q && q < from) ? `translateY(${h}px)` : ''; });
    };
    const up = () => {
      handle.removeEventListener('pointermove', move); handle.removeEventListener('pointerup', up); handle.removeEventListener('pointercancel', up);
      if (to !== from) { const [t] = P.queue.splice(from, 1); P.queue.splice(to, 0, t); saveState(); }
      renderQueue(); renderControls();
    };
    handle.addEventListener('pointermove', move); handle.addEventListener('pointerup', up); handle.addEventListener('pointercancel', up);
  });

  // Écran « En cours »
  /**
   * Écran « En cours » : il s'ouvre depuis le mini-lecteur (l'écran grandit depuis la barre, la pochette passe de la petite
   * à la grande) et s'y referme à l'envers. Sans animation si l'appareil demande moins de mouvements.
   */
  let npAnim = null;
  function npMotion(open) {
    const np = $('#np'); const bar = $('#bar').getBoundingClientRect(); const W = innerWidth; const H = innerHeight;
    const from = `inset(${Math.max(0, bar.top)}px ${Math.max(0, W - bar.right)}px ${Math.max(0, H - bar.bottom)}px ${Math.max(0, bar.left)}px round 12px)`;
    const to = 'inset(0px 0px 0px 0px round 0px)';
    const opts = { duration: open ? 240 : 180, easing: open ? 'cubic-bezier(.2, .9, .25, 1)' : 'cubic-bezier(.4, 0, .9, .6)', fill: 'both' };
    const anims = [np.animate({ clipPath: open ? [from, to] : [to, from] }, opts)];
    const inner = np.querySelector('.np-inner');
    anims.push(inner.animate({ opacity: open ? [0, 1] : [1, 0] }, { ...opts, duration: open ? 300 : 200, delay: open ? 80 : 0 }));
    // La pochette : de celle du mini-lecteur à la grande (et retour)
    const small = $('.bar-cover').getBoundingClientRect(); const art = $('#np-art'); const big = art.getBoundingClientRect();
    if (big.width && small.width) {
      const k = small.width / big.width;
      const t = `translate(${small.left + small.width / 2 - (big.left + big.width / 2)}px, ${small.top + small.height / 2 - (big.top + big.height / 2)}px) scale(${k})`;
      anims.push(art.animate({ transform: open ? [t, 'none'] : ['none', t], borderRadius: open ? [`${8 / k}px`, '10px'] : ['10px', `${8 / k}px`] }, opts));
    }
    return Promise.all(anims.map((a) => a.finished.catch(() => {}))).then(() => anims);
  }
  /**
   * Téléphone : l'écran « En cours » glisse verticalement, sur toute la largeur (plus de réduction vers le coin du
   * mini-lecteur). `fromY` : position de départ en px (geste de fermeture déjà commencé : l'animation part du doigt).
   * La durée suit la distance qui reste, pour une vitesse constante.
   */
  const npPhone = () => matchMedia('(max-width: 899px)').matches;
  function npSlide(open, fromY = null) {
    const np = $('#np'); const H = innerHeight || 800;
    const start = fromY != null ? fromY : open ? H : 0; const end = open ? 0 : H;
    const duration = Math.max(140, Math.round(280 * Math.abs(end - start) / H));
    const a = np.animate({ transform: [`translateY(${start}px)`, `translateY(${end}px)`] },
      { duration, easing: open ? 'cubic-bezier(.2, .9, .25, 1)' : 'cubic-bezier(.3, 0, .8, .4)', fill: 'both' });
    return a.finished.catch(() => {}).then(() => [a]);
  }
  function openNowPlaying(open, fromY = null) {
    const np = $('#np');
    if (open && !current()) return;
    if (open === !np.hidden && !npAnim && fromY == null) return;
    const still = matchMedia('(prefers-reduced-motion: reduce)').matches;
    const seq = (npAnim = {});
    const motion = npPhone() ? (o) => npSlide(o, fromY) : npMotion;
    np.style.transform = ''; // fin d'un glissement du doigt : l'animation prend le relais
    if (open) {
      np.hidden = false; openQueue(false);
      if (still) { npAnim = null; return; }
      motion(true).then((anims) => { anims.forEach((a) => a.cancel()); if (npAnim === seq) npAnim = null; });
    } else {
      if (still) { np.hidden = true; npAnim = null; return; }
      motion(false).then((anims) => { if (npAnim === seq) { np.hidden = true; npAnim = null; } anims.forEach((a) => a.cancel()); });
    }
  }
  $('#bar-open').addEventListener('click', () => openNowPlaying(true));
  $('#np-close').addEventListener('click', () => openNowPlaying(false));
  // Téléphone : un toucher sur le mini-lecteur (ailleurs que sur ses boutons) ouvre l'écran « En cours »
  $('#bar').addEventListener('click', (e) => {
    if (!window.matchMedia('(max-width: 899px)').matches) return;
    if (e.target.closest('.bar-track') || !e.target.closest('button, a, input')) { e.preventDefault(); e.stopPropagation(); openNowPlaying(true); }
  }, true);
  // Glisser vers le bas pour refermer l'écran « En cours » (téléphone) : l'écran suit le doigt, verticalement. Relâché
  // au-delà d'un tiers de l'écran ou d'un geste rapide vers le bas, il se referme (depuis là où il est) ; sinon il revient.
  // Le geste ne part pas d'un curseur (progression, volume), ni d'une liste défilée (file, paroles) qui n'est pas en haut,
  // et un glissement surtout horizontal est laissé tranquille.
  (() => {
    const np = $('#np');
    let g = null; // { x0, y0, t0, dy, on, last: [t, y] }
    const scrolledParent = (el) => { for (let n = el; n && n !== np; n = n.parentElement) if (n.scrollHeight > n.clientHeight + 2 && n.scrollTop > 0) return true; return false; };
    np.addEventListener('touchstart', (e) => {
      if (!npPhone() || npAnim || e.touches.length !== 1 || e.target.closest('input, [role="slider"], .np-seek, .seek') || scrolledParent(e.target)) { g = null; return; }
      const t = e.touches[0]; g = { x0: t.clientX, y0: t.clientY, t0: performance.now(), dy: 0, on: false, last: [performance.now(), t.clientY] };
    }, { passive: true });
    np.addEventListener('touchmove', (e) => {
      if (!g) return;
      const t = e.touches[0]; const dx = t.clientX - g.x0; const dy = t.clientY - g.y0;
      if (!g.on) {
        if (Math.abs(dx) > 12 && Math.abs(dx) > Math.abs(dy)) { g = null; return; } // geste horizontal : pas pour nous
        if (dy < 10) return;
        g.on = true;
      }
      g.dy = Math.max(0, dy); g.last = [performance.now(), t.clientY];
      np.style.transform = `translateY(${g.dy}px)`;
      if (e.cancelable) e.preventDefault(); // la page derrière ne défile pas pendant le geste
    }, { passive: false });
    const end = (e) => {
      if (!g || !g.on) { g = null; return; }
      const t = e.changedTouches ? e.changedTouches[0] : null;
      const now = performance.now(); const [lt, ly] = g.last;
      const speed = t ? (t.clientY - ly) / Math.max(1, now - lt) : 0; // px/ms au dernier mouvement
      const dy = g.dy; g = null;
      if (dy > innerHeight / 3 || (speed > 0.5 && dy > 40)) { openNowPlaying(false, dy); return; }
      // Retour en place
      np.style.transform = '';
      const a = np.animate({ transform: [`translateY(${dy}px)`, 'translateY(0px)'] }, { duration: Math.max(120, Math.round(dy * 0.8)), easing: 'cubic-bezier(.2, .9, .25, 1)' });
      a.finished.catch(() => {});
    };
    np.addEventListener('touchend', end, { passive: true });
    np.addEventListener('touchcancel', end, { passive: true });
  })();

  /**
   * Minuterie de sommeil (écran « En cours », barre du bas sur ordinateur) : arrêter la lecture dans 15 à 60 minutes, ou
   * à la fin du titre (pratique pour un podcast). Le son baisse doucement les 8 dernières secondes ; le volume revient
   * ensuite à son réglage. Le temps restant s'affiche sur le bouton. Propre à cet appareil, non gardée au rechargement.
   */
  const Sleep = (() => {
    const FADE = 8000;
    let until = 0; let endOfTrack = false; let tick = null; let fading = null; let baseVol = null;
    const active = () => Boolean(until || endOfTrack);
    function paint() {
      const left = until ? Math.max(0, Math.ceil((until - Date.now()) / 60000)) : 0;
      const text = endOfTrack ? I18N.t('player.end_of_the_track') : until ? `${left} min` : '';
      $$('.sleep-left').forEach((el) => { el.textContent = text || (el.closest('.np-queue-btn') ? I18N.t('player.timer') : ''); });
      $$('[data-act="sleep"]').forEach((b) => { b.classList.toggle('is-on', active()); b.title = active() ? `${I18N.t('player.timer_x', text)}` : I18N.t('player.sleep_timer'); });
    }
    function clear() {
      clearInterval(tick); tick = null; clearInterval(fading); fading = null;
      if (baseVol != null) { audio.volume = baseVol; baseVol = null; }
      until = 0; endOfTrack = false; paint();
    }
    function stopNow() { pauseNow(); clear(); toast(I18N.t('player.timer_playback_stopped')); }
    function fadeOut() {
      if (fading) return;
      baseVol = audio.volume; const start = Date.now();
      fading = setInterval(() => {
        const k = Math.min(1, (Date.now() - start) / FADE);
        audio.volume = Math.max(0, baseVol * (1 - k));
        if (k >= 1) stopNow();
      }, 200);
    }
    function set(minutes) {
      clear();
      if (minutes === 'track') endOfTrack = true;
      else {
        until = Date.now() + minutes * 60000;
        tick = setInterval(() => { if (until - Date.now() <= FADE) fadeOut(); paint(); }, 1000);
      }
      paint();
      toast(minutes === 'track' ? I18N.t('player.playback_will_stop_at_the_end') : `${I18N.t('player.playback_will_stop_in_x_min', minutes)}`);
    }
    return {
      menu(btn) {
        const MINS = [15, 30, 45, 60];
        const items = [
          ...MINS.map((m) => ({ label: `${I18N.t('player.in_x_minutes', m)}`, run: () => set(m) })),
          { label: I18N.t('player.at_the_end_of_the_track'), run: () => set('track') },
          ...(active() ? [{ label: I18N.t('player.stop_the_timer'), run: () => { clear(); toast(I18N.t('player.timer_stopped')); } }] : [])
        ];
        // Carte : titre, état, quatre durées en grosses tuiles, « fin du titre » en large, « arrêter » en lien discret
        const left = until ? Math.max(0, Math.ceil((until - Date.now()) / 60000)) : 0;
        const state = endOfTrack ? I18N.t('player.sleep_stops_at_track_end') : until ? I18N.t('player.sleep_stops_in_x_min', left) : I18N.t('player.sleep_pick_when');
        openMenu(btn, items, {
          className: 'sleep-pop',
          html: () => `<div class="sp-head"><div class="sp-title">${I18N.t('player.sleep_timer')}</div><div class="sp-state${active() ? ' is-on' : ''}">${esc(state)}</div></div>
            <div class="sp-grid">${MINS.map((m, i) => `<button type="button" data-mi="${i}" class="sp-tile"><span class="sp-n">${m}</span><span class="sp-u">${I18N.t('player.min_short')}</span></button>`).join('')}</div>
            <button type="button" data-mi="4" class="sp-wide${endOfTrack ? ' is-on' : ''}">${esc(I18N.t('player.at_the_end_of_the_track'))}</button>
            ${active() ? `<button type="button" data-mi="5" class="sp-stop">${esc(I18N.t('player.stop_the_timer'))}</button>` : ''}`
        });
      },
      /** Fin d'un titre : true si la minuterie « fin du titre » arrête la lecture ici. */
      atTrackEnd() { if (!endOfTrack) return false; clear(); toast(I18N.t('player.timer_playback_stopped')); renderPlayState(); return true; }
    };
  })();

  // Boutons du lecteur (barre et écran « En cours »)
  document.addEventListener('click', (e) => {
    const b = e.target.closest('[data-act]');
    if (!b) return;
    const act = b.dataset.act;
    if (act === 'play') toggle('button');
    else if (act === 'back15') Episodes.skip(-15);
    else if (act === 'fwd30') Episodes.skip(30);
    else if (act === 'speed') Episodes.cycleSpeed();
    else if (act === 'next') next();
    else if (act === 'prev') prev();
    else if (act === 'shuffle') setShuffle(!P.shuffle);
    else if (act === 'repeat') cycleRepeat();
    else if (act === 'queue') { if (!$('#np').hidden) openNowPlaying(false); openQueue(); }
    else if (act === 'like') TrackInfo.toggleLike();
    else if (act === 'sleep') Sleep.menu(b);
    else if (act === 'share') { const t = current(); if (t && window.ShareCard) shareCard(t); }
    else if (act === 'mute') setMuted(!sounding().muted);
  });

  // Clavier (ordinateur) : la liste est aussi affichée par « ? »
  const KEYS = [
    [I18N.t('player.space'), I18N.t('player.play_pause')], ['→ / ←', I18N.t('player.skip_forward_back_10_s')], [I18N.t('player.shift_shift'), I18N.t('player.next_previous_track')],
    ['N / P', I18N.t('player.next_previous_track')], ['↑ / ↓', I18N.t('player.volume_up_down')], ['M', I18N.t('player.mute_unmute')],
    ['L', I18N.t('player.like_unlike_the_track')], ['S', I18N.t('player.shuffle')], ['R', I18N.t('player.repeat_2')], ['Q', I18N.t('player.queue')],
    ['/', I18N.t('player.search')], ['?', I18N.t('player.this_help')], [I18N.t('player.esc'), I18N.t('common.close')]
  ];
  function keysHelp() {
    let box = $('#kbd-help');
    if (box) { box.remove(); return; }
    box = document.createElement('div'); box.id = 'kbd-help'; box.setAttribute('role', 'dialog'); box.setAttribute('aria-label', I18N.t('player.keyboard_shortcuts'));
    box.innerHTML = `<div class="kbd-card"><div class="kbd-head"><h2>${I18N.t('player.keyboard_shortcuts')}</h2><button type="button" class="round" data-kbd-close aria-label="${I18N.ta('common.close')}"><i class="fa-solid fa-xmark"></i></button></div>
      <dl>${KEYS.map(([k, l]) => `<dt>${k.split(' / ').map((x) => x.split(' + ').map((y) => `<kbd>${esc(y)}</kbd>`).join(' + ')).join(' / ')}</dt><dd>${esc(l)}</dd>`).join('')}</dl></div>`;
    box.addEventListener('click', (e) => { if (e.target === box || e.target.closest('[data-kbd-close]')) box.remove(); });
    document.body.appendChild(box);
  }
  document.addEventListener('click', (e) => { if (e.target.closest('[data-kbd-open]')) { closeSettings(); keysHelp(); } });
  // Réglages › Visite guidée : retour à l'accueil (les zones présentées y sont), puis le tour
  document.addEventListener('click', (e) => { if (!e.target.closest('#set-tour')) return; closeSettings(); if (location.pathname.replace(/\/$/, '') === '/player' && $('#view .greeting')) window.Tutorial?.start('player'); else { history.pushState(null, '', '/player?visite'); window.dispatchEvent(new PopStateEvent('popstate')); } });
  const clickAct = (act) => { const b = [...document.querySelectorAll(`[data-act="${act}"]`)].find((x) => x.offsetParent) || document.querySelector(`[data-act="${act}"]`); if (b) b.click(); };
  document.addEventListener('keydown', (e) => {
    if (e.target.closest('input, textarea, select, [contenteditable]') || e.ctrlKey || e.metaKey || e.altKey) return;
    const k = e.key.length === 1 ? e.key.toLowerCase() : e.key;
    const nudge = (sec) => { if (canSeek()) audio.currentTime = Math.max(0, Math.min(audio.duration - 0.5, audio.currentTime + sec)); };
    const volBy = (d) => { const v = Math.max(0, Math.min(1, Math.round(((sounding() === audio ? musicVolume() : sounding().volume) + d) * 10) / 10)); setVolume(v); toast(`${I18N.t('player.volume_x', Math.round(v * 100))}`); };
    if (e.code === 'Space') { e.preventDefault(); toggle('key_space'); }
    else if (e.shiftKey && e.key === 'ArrowRight') next();
    else if (e.shiftKey && e.key === 'ArrowLeft') prev();
    else if (e.key === 'ArrowRight') { e.preventDefault(); nudge(10); }
    else if (e.key === 'ArrowLeft') { e.preventDefault(); nudge(-10); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); volBy(0.1); }
    else if (e.key === 'ArrowDown') { e.preventDefault(); volBy(-0.1); }
    else if (k === 'n') next();
    else if (k === 'p') prev();
    else if (k === 'm') clickAct('mute');
    else if (k === 'l') TrackInfo.toggleLike();
    else if (k === 's') clickAct('shuffle');
    else if (k === 'r') clickAct('repeat');
    else if (k === 'q') clickAct('queue');
    else if (k === '/') { e.preventDefault(); go('/player/search'); setTimeout(() => { const i = $('#view input[type="search"]'); if (i) i.focus(); }, 300); }
    else if (k === '?') keysHelp();
    else if (e.key === 'Escape') { if ($('#kbd-help')) { $('#kbd-help').remove(); return; } openNowPlaying(false); closeMenu(); closePlaylistPop(); closeConfirm(false); if (!$('#settings').hidden) closeSettings(); }
  });

  // ===========================================================================
  // MENU « … » D'UN TITRE OU D'UN ALBUM
  // ===========================================================================
  let menuItems = null;
  /**
   * Place une petite fenêtre près de son bouton (`r`) : dessous si elle y tient (hauteur `h`), sinon au-dessus, sinon du côté
   * qui a le plus de place, avec défilement à l'intérieur. Au-dessus, c'est son bas qui est fixé : si elle grandit ensuite
   * (liste chargée après l'ouverture), elle reste collée au bouton et ne sort pas de l'écran.
   */
  function placeNear(el, r, h, max = Infinity) { // max : hauteur maximale prévue par la feuille de style
    const GAP = 4; const EDGE = 8; const W = window.innerWidth; const H = window.innerHeight;
    const top = Math.min(Math.max(r.top, EDGE), H - EDGE); const bottom = Math.min(Math.max(r.bottom, EDGE), H - EDGE); // bouton en partie hors de l'écran
    const below = H - bottom - GAP - EDGE; const above = top - GAP - EDGE;
    const up = h > below && above > below; const room = up ? above : below;
    el.style.left = `${Math.max(EDGE, Math.min(W - el.offsetWidth - EDGE, r.right - el.offsetWidth))}px`;
    el.style.top = up ? 'auto' : `${bottom + GAP}px`; el.style.bottom = up ? `${H - top + GAP}px` : 'auto';
    el.style.maxHeight = `${Math.min(max, Math.max(120, room))}px`;
    return h <= room; // faux : le contenu doit défiler
  }
  let menuAnchor = null; // bouton qui a ouvert le menu : un nouveau clic dessus le referme
  function openMenu(anchor, items, opts = {}) {
    const m = $('#menu');
    if (!m.hidden && menuAnchor === anchor) { closeMenu(); return; }
    menuAnchor = anchor;
    menuItems = items;
    m.className = opts.className || ''; // présentation propre à un menu (minuterie de sommeil…)
    m.innerHTML = opts.html ? opts.html(items) : items.map((it, i) => (it.href ? `<a data-go href="${esc(it.href)}" data-mi="${i}">${it.icon ? `<i class="fa-solid ${it.icon}"></i>` : ''}${esc(it.label)}</a>` : `<button type="button" data-mi="${i}"${it.danger ? ' class="is-danger"' : ''}>${it.icon ? `<i class="fa-solid ${it.icon}"></i>` : ''}${esc(it.label)}</button>`)).join('');
    m.hidden = false;
    m.style.maxHeight = ''; m.style.overflowY = ''; m.scrollTop = 0;
    if (!placeNear(m, anchor.getBoundingClientRect(), m.offsetHeight)) m.style.overflowY = 'auto'; // écran très bas : le menu défile
  }
  function closeMenu() { $('#menu').hidden = true; $('#menu').className = ''; menuItems = null; menuAnchor = null; $$('[data-card-more][aria-expanded="true"]').forEach((b) => b.setAttribute('aria-expanded', 'false')); }
  $('#menu').addEventListener('click', (e) => {
    const el = e.target.closest('[data-mi]');
    if (!el || !menuItems) return;
    const it = menuItems[Number(el.dataset.mi)];
    if (it.run) it.run();
    closeMenu();
  });
  // Clic ailleurs : le menu se ferme. Sur son propre bouton, c'est le clic qui le referme (openMenu) ; sur un autre « … », il s'ouvre là.
  document.addEventListener('pointerdown', (e) => { if (!$('#menu').hidden && !e.target.closest('#menu') && !(menuAnchor && menuAnchor.contains(e.target))) closeMenu(); });
  document.addEventListener('scroll', (e) => { if (!(e.target.closest && e.target.closest('#menu'))) closeMenu(); }, true); // sauf le défilement du menu lui-même

  /** Ajoute des lignes à un menu, avant celles qui suppriment. */
  const withExtra = (list, extra) => { const k = list.findIndex((x) => x.danger); return k < 0 ? [...list, ...extra] : [...list.slice(0, k), ...extra, ...list.slice(k)]; };
  function trackMenu(anchor, t, extra = []) {
    const inPlaylist = location.pathname.startsWith('/player/playlist/') && t.entry;
    openMenu(anchor, withExtra([
      { icon: 'fa-forward', label: I18N.t('player.play_after_the_current_track'), run: () => playNext([t]) },
      { icon: 'fa-list-ul', label: I18N.t('player.add_to_the_end_of_the'), run: () => addToQueue([t]) },
      { icon: 'fa-tower-broadcast', label: I18N.t('player.start_a_radio'), run: () => startRadio(t, t.title) },
      { icon: 'fa-plus', label: I18N.t('player.add_to_a_playlist'), run: () => openPlaylistPop(anchor, [t], t.title) },
      ...(inPlaylist ? [{ icon: 'fa-minus', label: I18N.t('player.remove_from_this_playlist'), run: () => removeFromPlaylist(t) }] : []),
      ...(t.albumId && location.pathname !== `/player/album/${enc(t.albumId)}` ? [{ icon: 'fa-compact-disc', label: I18N.t('player.view_the_album'), href: `/player/album/${enc(t.albumId)}` }] : []),
      { icon: 'fa-circle-info', label: I18N.t('player.track_info'), run: () => showTrackDetails(t) },
      ...(window.ShareCard ? [{ icon: 'fa-share-nodes', label: I18N.t('player.share_image'), run: () => shareCard(t) }] : []),
      ...(IS_COMP.test(String(t.albumArtist || '').trim()) ? [{ icon: 'fa-arrow-right-from-bracket', label: I18N.t('player.comp_out'), run: () => outOfCompilation(t) }] : []),
      { icon: 'fa-thumbs-down', label: I18N.t('player.wrong_track'), run: () => wrongTrack(t) },
      { icon: 'fa-trash-can', label: I18N.t('player.delete_the_file'), danger: true, run: () => deleteFromLibrary('track', t.id, t.title, t.profile) }
    ], extra));
  }

  /**
   * Partager le morceau en image (menu « … ») : carte dessinée sur l'appareil (public/player/share-card.js), au format
   * carré (écran « En cours »), story ou horizontal (mini-lecteur), clair ou foncé, aux couleurs de la pochette. Aperçu, puis
   * le partage du téléphone (Web Share, avec le fichier) quand il existe ; sinon une liste d'applications, à la place de
   * l'aperçu (SHARE_APPS). « Artiste - Titre » est aussi proposé en texte à copier. Rien n'est envoyé au serveur.
   */
  // Sans partage du navigateur : aucun site n'accepte une image par un lien. L'image est donc copiée (ou téléchargée si la
  // copie est impossible), puis l'application s'ouvre, avec le texte déjà écrit quand elle le permet.
  const SHARE_APPS = [
    { id: 'whatsapp', icon: 'fa-brands fa-whatsapp', label: 'WhatsApp', url: (x) => `https://wa.me/?text=${enc(x)}` },
    { id: 'telegram', icon: 'fa-brands fa-telegram', label: 'Telegram', url: () => 'https://web.telegram.org/' },
    { id: 'messenger', icon: 'fa-brands fa-facebook-messenger', label: 'Messenger', url: () => 'https://www.messenger.com/' },
    { id: 'discord', icon: 'fa-brands fa-discord', label: 'Discord', url: () => 'https://discord.com/channels/@me' },
    { id: 'instagram', icon: 'fa-brands fa-instagram', label: 'Instagram', url: () => 'https://www.instagram.com/direct/inbox/' },
    { id: 'x', icon: 'fa-brands fa-x-twitter', label: 'X', url: (x) => `https://x.com/intent/post?text=${enc(x)}` },
    { id: 'bluesky', icon: 'fa-brands fa-bluesky', label: 'Bluesky', url: (x) => `https://bsky.app/intent/compose?text=${enc(x)}` },
    { id: 'email', icon: 'fa-solid fa-envelope', label: I18N.t('player.share_email'), url: (x) => `mailto:?subject=${enc(x)}&body=${enc(x)}` }
  ];
  async function shareCard(t) {
    const el = $('#confirm');
    if (confirmResolve) closeConfirm(false);
    el.classList.add('is-share');
    let fmt = ['compact', 'story'].includes(store.get('share-format', 'full')) ? store.get('share-format', 'full') : 'full';
    let theme = store.get('share-theme', 'dark') === 'light' ? 'light' : 'dark';
    const text = [t.artist, t.title].filter(Boolean).join(' - ');
    let img = null;
    try { // pochette du même site : le canvas reste exportable
      const r = await fetch(artUrl(t.art, true, t.profile), { credentials: 'same-origin' });
      if (r.ok) img = await createImageBitmap(await r.blob());
    } catch (e) { /* sans pochette : fond neutre */ }
    const font = getComputedStyle(document.body).fontFamily;
    const name = `${[t.artist, t.title].filter(Boolean).join(' - ')}`.replace(/[\\/:*?"<>|#&']+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 100) || 'MusicAmp';
    const canCopy = Boolean(window.ClipboardItem && navigator.clipboard && navigator.clipboard.write && window.isSecureContext);
    const canvas = document.createElement('canvas');
    // Image préparée DÈS l'affichage (et à chaque changement de format) : sur iPhone, l'écran de partage ne s'ouvre que
    // si navigator.share() est appelé tout de suite au toucher, sans attente (la fabrication du PNG en serait une).
    let file = null; let fileFor = null; let ready = Promise.resolve(); // ready : image prête (clic arrivé trop tôt : on l'attend)
    const prepare = () => {
      const want = `${fmt} ${theme}`; file = null; fileFor = want;
      ready = new Promise((done) => canvas.toBlob((b) => { if (b && fileFor === want) file = new File([b], `${name}.png`, { type: 'image/png' }); done(); }, 'image/png'));
    };
    // Fenêtre construite une fois ; changer de format ne remplace que l'image et l'état des boutons. L'aperçu est dans
    // un cadre de taille fixe : la fenêtre ne change pas de forme et les boutons de format ne bougent pas.
    el.innerHTML = `<div class="ti-head"><h2>${I18N.t('player.share_image')}</h2><span class="share-size" aria-live="polite"></span><button type="button" class="round" data-confirm="0" aria-label="${I18N.ta('common.close')}" title="${I18N.ta('common.close')}"><i class="fa-solid fa-xmark"></i></button></div>
        <div class="share-options"><div class="seg share-seg" role="radiogroup" aria-label="${I18N.ta('player.share_format')}">${[['full', 'fa-square', I18N.t('player.share_full')], ['story', 'fa-mobile-screen', I18N.t('player.share_story')], ['compact', 'fa-grip-lines', I18N.t('player.share_compact')]].map(([id, icon, label]) =>
          `<button type="button" role="radio" data-share-fmt="${id}" class="chip"><i class="fa-solid ${icon}"></i> ${label}</button>`).join('')}</div>
          <button type="button" class="round share-theme" data-share-theme></button></div>
        <div class="share-stage"><img class="share-preview" alt="${I18N.ta('player.share_preview_x', esc(t.title))}">
          <div class="share-apps" hidden><div class="share-apps-head"><b>${I18N.t('player.share_to')}</b><button type="button" class="round" data-share-back aria-label="${I18N.ta('player.share_back')}" title="${I18N.ta('player.share_back')}"><i class="fa-solid fa-arrow-left"></i></button></div>
            <div class="share-apps-grid">${SHARE_APPS.map((a) => `<button type="button" data-share-app="${a.id}"><i class="${a.icon}"></i><span>${a.label}</span></button>`).join('')}</div>
            <p class="muted">${I18N.t(canCopy ? 'player.share_to_hint_copy' : 'player.share_to_hint_download')}</p></div></div>
        <div class="share-text"><input type="text" readonly value="${esc(text)}" aria-label="${I18N.ta('player.share_text')}"><button type="button" data-share-text aria-label="${I18N.ta('player.share_copy_text')}" title="${I18N.ta('player.share_copy_text')}"><i class="fa-solid fa-copy"></i></button></div>
        <div class="confirm-actions share-actions">
          ${canCopy ? `<button type="button" class="chip" data-share-copy><i class="fa-solid fa-copy"></i> ${I18N.t('player.share_copy')}</button>` : ''}
          <button type="button" class="chip" data-share-dl><i class="fa-solid fa-download"></i> ${I18N.t('player.share_download')}</button>
          <button type="button" class="btn-accent" data-share-go><i class="fa-solid fa-share-nodes"></i> ${I18N.t('player.share')}</button></div>`;
    const paint = () => {
      ShareCard.draw(canvas, { format: fmt, theme, title: t.title, artist: t.artist, cover: img, font });
      prepare();
      el.querySelectorAll('[data-share-fmt]').forEach((b) => { const on = b.dataset.shareFmt === fmt; b.classList.toggle('is-on', on); b.setAttribute('aria-checked', String(on)); });
      const th = el.querySelector('[data-share-theme]'); const thLabel = I18N.t(theme === 'light' ? 'player.share_dark' : 'player.share_light');
      th.innerHTML = `<i class="fa-solid ${theme === 'light' ? 'fa-moon' : 'fa-sun'}"></i>`; th.title = thLabel; th.setAttribute('aria-label', thLabel);
      el.querySelector('.share-size').innerHTML = `<i class="fa-solid fa-expand" aria-hidden="true"></i>${canvas.width} × ${canvas.height} px`; // taille réelle de l'image
      el.querySelector('.share-preview').src = canvas.toDataURL('image/png'); // l'ancienne image reste jusqu'à ce que la nouvelle soit prête
    };
    paint();
    el.hidden = false; $('#sheet-bg').hidden = false;
    // Copier l'image dans le presse-papiers (à coller dans une conversation, un document…). Appelé tout de suite au
    // clic, avec l'image déjà prête : Safari refuse sinon. Navigateur sans copie d'image : pas de bouton.
    const copy = () => {
      if (!file) { ready.then(() => { if (file) copy(); }); return; }
      navigator.clipboard.write([new ClipboardItem({ 'image/png': file })])
        .then(() => toast(I18N.t('player.share_copied')))
        .catch(() => toast(I18N.t('player.share_copy_failed')));
    };
    const download = () => {
      if (!file) { ready.then(() => { if (file) download(); }); return; }
      const a = document.createElement('a'); a.href = URL.createObjectURL(file); a.download = file.name; a.click(); // lien hors de la page : le routeur du lecteur ne le voit pas
      setTimeout(() => URL.revokeObjectURL(a.href), 4000);
    };
    /** Liste d'applications, par-dessus l'aperçu (la fenêtre garde sa forme). */
    const showApps = (on) => { el.querySelector('.share-apps').hidden = !on; el.querySelector('.share-preview').style.visibility = on ? 'hidden' : ''; };
    const copyText = () => {
      const field = el.querySelector('.share-text input'); field.focus({ preventScroll: true }); field.select();
      const byHand = () => { let ok = false; try { ok = document.execCommand('copy'); } catch (e) { /* refusé */ } toast(I18N.t(ok ? 'player.share_text_copied' : 'player.share_text_copy_failed')); };
      if (!navigator.clipboard || !window.isSecureContext) { byHand(); return; } // adresse en http : ancienne méthode
      navigator.clipboard.writeText(text).then(() => toast(I18N.t('player.share_text_copied'))).catch(byHand);
    };
    const openApp = async (a) => {
      if (!file) await ready;
      if (!file) return;
      // Copie d'abord : le navigateur la refuse une fois qu'un autre onglet est devant
      let copied = false;
      if (canCopy) { try { await Promise.race([navigator.clipboard.write([new ClipboardItem({ 'image/png': file })]), new Promise((r, no) => setTimeout(no, 2500))]); copied = true; } catch (e) { /* refusée ou sans réponse : téléchargée */ } }
      if (!copied) download();
      const url = a.url(text);
      if (url.startsWith('mailto:')) { const l = document.createElement('a'); l.href = url; l.click(); } else {
        const w = window.open(url, '_blank');
        if (!w) { toast(I18N.t('player.share_popup_blocked', a.label)); return; }
        try { w.opener = null; } catch (e) { /* déjà coupé */ }
      }
      toast(I18N.t(copied ? 'player.share_opened_paste_x' : 'player.share_opened_attach_x', a.label));
    };
    const onClick = (e) => {
      const f = e.target.closest('[data-share-fmt]');
      if (f) { fmt = f.dataset.shareFmt; store.set('share-format', fmt); showApps(false); paint(); return; }
      if (e.target.closest('[data-share-theme]')) { theme = theme === 'light' ? 'dark' : 'light'; store.set('share-theme', theme); showApps(false); paint(); return; }
      if (e.target.closest('[data-share-text]')) { copyText(); return; }
      if (e.target.closest('[data-share-back]')) { showApps(false); return; }
      const app = e.target.closest('[data-share-app]');
      if (app) { openApp(SHARE_APPS.find((a) => a.id === app.dataset.shareApp)); return; }
      if (e.target.closest('[data-share-dl]')) { download(); return; }
      if (e.target.closest('[data-share-copy]')) { copy(); return; }
      if (e.target.closest('[data-share-go]')) {
        // Écran de partage du téléphone / navigateur, avec l'image : appelé sans attente dès qu'elle est prête (voir prepare)
        const share = () => {
          if (!file) return;
          if (navigator.canShare && !navigator.canShare({ files: [file] })) { showApps(true); return; }
          navigator.share({ files: [file], title: text, text }).catch((err) => { if (err && err.name !== 'AbortError') showApps(true); });
        };
        // Navigateur sans partage (Firefox sur ordinateur, adresse en http…) : notre liste d'applications
        if (!navigator.share) showApps(el.querySelector('.share-apps').hidden);
        else if (file) share(); else ready.then(share);
      }
    };
    el.addEventListener('click', onClick);
    new Promise((resolve) => { confirmResolve = resolve; }).then(() => { el.classList.remove('is-share'); el.removeEventListener('click', onClick); if (img && img.close) img.close(); });
  }

  /**
   * Informations sur le morceau (menu « … ») : le morceau dans la bibliothèque, son fichier d'origine (format, qualité,
   * taille, emplacements réels), sa copie sur cet appareil et, s'il est en cours, ce qui est réellement lu. Les deux
   * fichiers sont distingués : une copie gardée peut être une version MP3 convertie. Champ inconnu : pas affiché.
   * Fenêtre au centre (ordinateur) ; sur téléphone, même fenêtre, défilante.
   */
  async function showTrackDetails(t) {
    const el = $('#confirm');
    if (confirmResolve) closeConfirm(false);
    el.classList.add('is-info');
    el.innerHTML = `<div class="ti-head"><h2>${I18N.t('player.track_info')}</h2><button type="button" class="round ti-edit" data-ti-edit hidden aria-label="${I18N.ta('player.tag_edit')}" title="${I18N.ta('player.tag_edit')}"><i class="fa-solid fa-pen"></i></button><button type="button" class="round" data-confirm="0" aria-label="${I18N.ta('common.close')}" title="${I18N.ta('common.close')}"><i class="fa-solid fa-xmark"></i></button></div><div class="ti-body">${loading('small')}</div>`;
    el.hidden = false; $('#sheet-bg').hidden = false;
    new Promise((resolve) => { confirmResolve = resolve; }).then(() => el.classList.remove('is-info'));
    let d = null; let failed = false;
    try { d = await api(withProfile(`/api/player/track-details?id=${enc(t.id)}`, t.profile || Lib.effective())); } catch (e) { failed = true; }
    if (el.hidden || !el.classList.contains('is-info')) return; // fermée entre-temps
    d = d || {};
    const row = (k, v, cls = '') => (v === undefined || v === null || v === '' ? '' : `<div class="ti-row"><dt>${k}</dt><dd${cls ? ` class="${cls}"` : ''}>${v}</dd></div>`);
    const group = (title, rows) => (rows.trim() ? `<section class="ti-group"><h3>${title}</h3><dl>${rows}</dl></section>` : '');
    const date = (x) => { const v = new Date(x); return Number.isNaN(v.getTime()) ? '' : I18N.date(v, { day: 'numeric', month: 'long', year: 'numeric' }); };
    const FMT = { 'audio/flac': 'FLAC', 'audio/mpeg': 'MP3', 'audio/mp4': 'M4A', 'audio/ogg': 'OGG', 'audio/wav': 'WAV', 'audio/aac': 'AAC' };
    const chan = (n) => (n === 1 ? I18N.t('player.ti_mono') : n === 2 ? I18N.t('player.ti_stereo') : n ? I18N.t('player.ti_channels_x', n) : '');
    const artist = d.artist || t.artist; const albumArtist = d.albumArtist && d.albumArtist !== artist ? d.albumArtist : '';
    const trackNo = d.trackNo ? (d.discNo > 1 ? `${d.discNo}-${d.trackNo}` : String(d.trackNo)) : '';
    const song = group(I18N.t('player.ti_track'), row(I18N.t('common.title'), esc(d.title || t.title)) + row(I18N.t('common.artist'), esc(artist || ''))
      + row(I18N.t('player.ti_album_artist'), esc(albumArtist)) + row(I18N.t('common.album'), esc(d.album || t.album || '')) + row(I18N.t('player.ti_year'), d.year ? esc(String(d.year)) : '')
      + row(I18N.t('player.ti_track_no'), esc(trackNo)) + row(I18N.t('player.ti_duration'), (d.duration || t.duration) ? fmt(d.duration || t.duration) : '')
      + row(I18N.t('player.ti_genres'), esc((d.genres || []).join(', '))) + row(I18N.t('player.ti_added'), d.added ? date(d.added) : ''));
    const SERVERS = { plex: 'Plex', jellyfin: 'Jellyfin', emby: 'Emby', navidrome: 'Navidrome' };
    const file = group(I18N.t('player.ti_original_file'), row(I18N.t('player.ti_format'), d.format ? esc(String(d.format).toUpperCase()) : '')
      + row(I18N.t('player.ti_quality'), esc(TrackInfo.label(d.quality) || '')) + row(I18N.t('player.ti_channels'), chan(d.channels))
      + row(I18N.t('player.ti_size'), d.size ? fmtBytes(d.size) : '') + row(I18N.t('player.ti_server'), SERVERS[d.server] || '')
      // Même chemin pour le serveur et pour MusicAmp (même dossier monté au même endroit) : une seule ligne. Deux lignes quand
      // ils diffèrent (conteneurs montés autrement, serveur sur une autre machine) ou que MusicAmp ne retrouve pas le fichier.
      + (d.serverPath && d.localPath && d.serverPath === d.localPath
        ? row(I18N.t('player.ti_path'), esc(d.serverPath), 'ti-path')
        : row(I18N.t('player.ti_server_path'), d.serverPath ? esc(d.serverPath) : '', 'ti-path')
          + row(I18N.t('player.ti_local_path'), d.localPath ? esc(d.localPath) : d.serverPath ? `<span class="muted">${I18N.t('player.ti_local_path_missing')}</span>` : '', d.localPath ? 'ti-path' : '')));
    // Copie sur cet appareil (hors ligne)
    const kept = Offline.keptNow(t.id); const m = Offline.meta(t.id);
    const keptSize = (m && m.s) || Offline.sizesNow().get(String(t.id));
    const version = !m ? I18N.t('player.ti_kept_before_21') : m.c ? I18N.t('player.ti_kept_mp3', FMT[m.o] || m.o || '?') : I18N.t('player.ti_kept_original', FMT[m.f] || m.f || '?');
    const device = Offline.supported() ? group(I18N.t('player.ti_device'), row(I18N.t('player.ti_offline'), kept ? `<i class="fa-solid fa-circle-down trow-kept"></i>${I18N.t('player.ti_yes')}` : I18N.t('player.ti_no'))
      + (kept ? row(I18N.t('player.ti_kept_version'), esc(version)) + row(I18N.t('player.ti_size'), keptSize ? fmtBytes(keptSize) : '')
        + row(I18N.t('player.ti_kept_on'), m && m.at ? date(m.at) : '') + row(I18N.t('player.ti_checked_duration'), m && m.d ? fmt(m.d) : '') : '')) : '';
    // Ce qui est lu en ce moment (si c'est ce morceau)
    const cur = current(); let now = '';
    if (cur && String(cur.id) === String(t.id)) {
      const q = TrackInfo.sourceQuality(cur, TrackInfo.cached(cur.id));
      const SRC = { offline: JR_SRC.offline, server: JR_SRC.original, 'server-direct': JR_SRC.direct, hls: JR_SRC.hls, mp3: JR_SRC.mp3 };
      now = group(I18N.t('player.ti_now'), row(I18N.t('player.ti_source'), SRC[cur.src] ? esc(SRC[cur.src]()) : '') + row(I18N.t('player.ti_quality'), esc(q.text)));
    }
    $('.ti-body', el).innerHTML = (failed ? `<p class="set-note"><i class="fa-solid fa-plane"></i> ${I18N.t('player.ti_server_unavailable')}</p>` : '') + now + song + file + device;
    // Crayon : modifier les informations du morceau (tags du fichier, par Beets)
    const pen = $('[data-ti-edit]', el);
    if (pen && !failed && !String(t.id).startsWith('pod')) {
      pen.hidden = false;
      pen.addEventListener('click', () => TagEdit.open('track', t.id, t.profile, {
        title: d.title || t.title || '', artist: artist || '', albumArtist: d.albumArtist || artist || '', album: d.album || t.album || '',
        year: d.year || '', trackNo: d.trackNo || '', discNo: d.discNo || '', genre: (d.genres || [])[0] || ''
      }));
    }
  }

  /**
   * Modifier les informations d'un morceau ou d'un album (crayon de « Informations », menu « … » d'un album). Les tags des
   * fichiers sont réécrits par Beets, qui range aussi les fichiers ; le serveur multimédia est rescanné, et la page se
   * recharge quand il a pris en compte la modification. Artiste : suggestions des artistes de la bibliothèque (flèches,
   * Entrée, clic), pour reprendre exactement la même graphie (« Orelsan » plutôt que « OrelSan »).
   */
  const TagEdit = (() => {
    const FIELDS = {
      track: [['title', 'player.tag_title'], ['artist', 'player.tag_artist', 'artist'], ['albumArtist', 'player.tag_albumArtist', 'artist'], ['album', 'player.tag_album'], ['year', 'player.tag_year', 'num'], ['trackNo', 'player.tag_trackNo', 'num'], ['discNo', 'player.tag_discNo', 'num'], ['genre', 'player.tag_genre']],
      album: [['album', 'player.tag_album'], ['albumArtist', 'player.tag_albumArtist', 'artist'], ['year', 'player.tag_year', 'num'], ['genre', 'player.tag_genre']]
    };
    function suggest(input) {
      const box = document.createElement('ul'); box.className = 'ac-list'; box.setAttribute('role', 'listbox'); box.hidden = true;
      box.id = `ac-${Math.random().toString(36).slice(2, 8)}`;
      input.setAttribute('role', 'combobox'); input.setAttribute('aria-autocomplete', 'list'); input.setAttribute('aria-controls', box.id); input.setAttribute('aria-expanded', 'false');
      input.after(box);
      let items = []; let cur = -1; let timer = 0; let asked = '';
      const close = () => { box.hidden = true; input.setAttribute('aria-expanded', 'false'); cur = -1; };
      const paint = () => {
        box.innerHTML = items.map((a, i) => `<li role="option" id="${box.id}-${i}" aria-selected="${i === cur}" class="${i === cur ? 'is-cur' : ''}" data-i="${i}">${esc(a.name)}</li>`).join('');
        box.hidden = !items.length; input.setAttribute('aria-expanded', String(!!items.length));
        if (cur >= 0) input.setAttribute('aria-activedescendant', `${box.id}-${cur}`); else input.removeAttribute('aria-activedescendant');
      };
      const pick = (i) => { if (!items[i]) return; input.value = items[i].name; input.dispatchEvent(new Event('input', { bubbles: true, cancelable: true })); close(); items = []; };
      input.addEventListener('input', (e) => {
        if (!e.isTrusted) return; // valeur choisie dans la liste : pas de nouvelle recherche
        clearTimeout(timer);
        const q = input.value.trim();
        if (!q) { items = []; close(); return; }
        timer = setTimeout(async () => {
          asked = q;
          let r; try { r = await api(`/api/player/artist-suggest?q=${enc(q)}`); } catch (err) { return; }
          if (asked !== input.value.trim()) return;
          items = r.items || []; cur = -1; paint(); // le nom identique reste affiché : il confirme l'orthographe exacte de la bibliothèque
        }, 180);
      });
      input.addEventListener('keydown', (e) => {
        if (box.hidden) return;
        if (e.key === 'ArrowDown') { e.preventDefault(); cur = (cur + 1) % items.length; paint(); }
        else if (e.key === 'ArrowUp') { e.preventDefault(); cur = (cur - 1 + items.length) % items.length; paint(); }
        else if (e.key === 'Enter' && cur >= 0) { e.preventDefault(); pick(cur); }
        else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); }
      });
      box.addEventListener('mousedown', (e) => { const li = e.target.closest('[data-i]'); if (li) { e.preventDefault(); pick(Number(li.dataset.i)); } });
      input.addEventListener('blur', () => setTimeout(close, 120));
    }
    /** File d'attente et titre en cours : les nouvelles informations aussi (la file est gardée telle qu'elle a été lancée). */
    function inQueue(kind, id, changes) {
      const next = kind === 'track' ? { title: changes.title, artist: changes.artist, album: changes.album, albumArtist: changes.albumArtist } : { album: changes.album, albumArtist: changes.albumArtist };
      const list = Object.entries(next).filter(([, v]) => v); let n = 0; if (!list.length) return;
      for (const t of new Set([...P.queue, ...(P.original || [])])) {
        if (t.kind === 'episode' || String(kind === 'track' ? t.id : t.albumId) !== String(id)) continue;
        for (const [k, v] of list) t[k] = v; n++;
      }
      if (n) { saveState(); renderAll(); }
    }
    function open(kind, id, profile, values) {
      const el = $('#confirm');
      if (confirmResolve) closeConfirm(false);
      el.classList.add('is-info');
      const fields = FIELDS[kind];
      el.innerHTML = `<div class="ti-head"><h2>${I18N.t(kind === 'album' ? 'player.tag_edit_album' : 'player.tag_edit_track')}</h2><button type="button" class="round" data-confirm="0" aria-label="${I18N.ta('common.close')}" title="${I18N.ta('common.close')}"><i class="fa-solid fa-xmark"></i></button></div>
        <form class="ti-body tag-form" novalidate>
          ${fields.map(([k, label, type]) => `<label class="tag-field${type === 'num' ? ' is-num' : ''}"><span>${I18N.t(label)}</span><span class="tag-input"><input name="${k}" ${type === 'num' ? 'inputmode="numeric" pattern="[0-9]*" maxlength="4"' : 'maxlength="300"'} autocomplete="off" value="${esc(String(values[k] ?? ''))}"></span></label>`).join('')}
          <p class="set-note">${I18N.t('player.tag_edit_note')}</p>
          <p class="tag-msg" role="status"></p>
          <div class="tag-actions"><button type="button" class="btn-ghost" data-confirm="0">${I18N.t('common.cancel')}</button><button type="submit" class="btn-accent">${I18N.t('common.save')}</button></div>
        </form>`;
      el.hidden = false; $('#sheet-bg').hidden = false;
      new Promise((resolve) => { confirmResolve = resolve; }).then(() => el.classList.remove('is-info'));
      fields.filter(([, , type]) => type === 'artist').forEach(([k]) => suggest($(`input[name="${k}"]`, el)));
      const form = $('form', el); const msg = $('.tag-msg', form);
      setTimeout(() => { const first = $('input', form); if (first) first.focus(); }, 50);
      form.addEventListener('submit', async (e) => {
        e.preventDefault();
        const changes = {};
        for (const [k] of fields) { const v = form.elements[k].value.trim(); if (v !== String(values[k] ?? '').trim()) changes[k] = v; }
        if (!Object.keys(changes).length) { closeConfirm(false); return; }
        const btn = $('button[type="submit"]', form); btn.disabled = true; msg.textContent = I18N.t('player.tag_saving');
        try {
          await post('/api/player/edit-tags', { kind, id, changes, profile: profile || Lib.effective() || undefined });
        } catch (err) { msg.textContent = err.message; btn.disabled = false; return; }
        closeConfirm(true); inQueue(kind, id, changes);
        toast(I18N.t('player.tag_saved'));
        // Le serveur multimédia relit les fichiers (scan lancé par le serveur) : la page est rechargée quand c'est fait
        const here = location.pathname + location.search;
        Arrivals.note();
        for (const wait of [10000, 25000, 50000, 90000]) setTimeout(() => { if (location.pathname + location.search === here && $('#confirm').hidden) render(true); }, wait);
      });
    }
    /**
     * Renommer un artiste : sa fiche, l'« artiste de l'album » de tous ses fichiers, et l'artiste des morceaux cochés (un duo garde le sien).
     * Le serveur travaille en arrière-plan ; la fiche du nouveau nom est ouverte à la fin.
     */
    async function renameArtist(id, name) {
      const sent = Lib.effective() || undefined; let d;
      try { d = await api(`/api/player/artist-tracks?id=${enc(id)}`); } catch (err) { toast(err.message); return; }
      const same = d.tracks.filter((t) => sameName(t.artist, name));
      const el = $('#confirm'); if (confirmResolve) closeConfirm(false);
      el.classList.add('is-info');
      el.innerHTML = `<div class="ti-head"><h2>${I18N.t('player.rename_artist')}</h2><button type="button" class="round" data-confirm="0" aria-label="${I18N.ta('common.close')}" title="${I18N.ta('common.close')}"><i class="fa-solid fa-xmark"></i></button></div>
        <form class="ti-body tag-form" novalidate>
          <label class="tag-field"><span>${I18N.t('player.tag_artist')}</span><span class="tag-input"><input name="artist" maxlength="200" autocomplete="off" value="${esc(name)}"></span></label>
          <p class="set-note">${I18N.t('player.rename_artist_note', d.tracks.length)}</p>
          ${same.length ? `<fieldset class="ren-list"><legend>${I18N.t('player.rename_artist_tracks')}</legend>${same.length > 1 ? `<label class="plpop-row ren-all"><input type="checkbox" data-ren-all checked> <span class="plpop-name">${I18N.t('player.rename_artist_all')}</span><span class="plpop-count" data-ren-n></span></label>` : ''}<div class="ren-scroll">${same.map((t) => `<label class="plpop-row"><input type="checkbox" name="track" value="${esc(t.id)}" checked> <span class="plpop-name">${esc(t.title)}</span>${t.album && !sameName(t.album, t.title) ? `<span class="plpop-count">${esc(t.album)}</span>` : ''}</label>`).join('')}</div></fieldset>` : ''}
          <p class="tag-msg" role="status"></p>
          <div class="tag-actions"><button type="button" class="btn-ghost" data-confirm="0">${I18N.t('common.cancel')}</button><button type="submit" class="btn-accent">${I18N.t('player.rename')}</button></div>
        </form>`;
      el.hidden = false; $('#sheet-bg').hidden = false;
      new Promise((resolve) => { confirmResolve = resolve; }).then(() => el.classList.remove('is-info'));
      const form = $('form', el); const input = form.elements.artist; const msg = $('.tag-msg', form); suggest(input);
      // « Tout cocher » : coché, vide, ou à moitié quand seuls certains morceaux le sont
      const boxes = $$('.ren-list input[name="track"]', form); const all = $('[data-ren-all]', form);
      const count = () => { const n = boxes.filter((x) => x.checked).length; if (!all) return; all.checked = n === boxes.length; all.indeterminate = n > 0 && n < boxes.length; $('[data-ren-n]', form).textContent = `${n} / ${boxes.length}`; };
      form.addEventListener('change', (e) => { if (e.target === all) boxes.forEach((x) => { x.checked = all.checked; }); if (e.target === all || boxes.includes(e.target)) count(); });
      count();
      setTimeout(() => { input.focus(); input.select(); }, 50);
      form.addEventListener('submit', async (e) => {
        e.preventDefault();
        const to = input.value.trim(); if (!to || to === name) { closeConfirm(false); return; }
        const chosen = boxes.filter((x) => x.checked).map((x) => x.value);
        const btn = $('button[type="submit"]', form); btn.disabled = true; msg.textContent = I18N.t('player.rename_artist_running');
        try {
          await post('/api/player/rename-artist', { id, name: to, tracks: chosen, profile: sent });
          let s; do { await new Promise((r) => setTimeout(r, 1500)); s = await api('/api/player/rename-artist').catch(() => ({ status: 'running' })); } while (s.status === 'running');
          if (s.status !== 'done') throw new Error(s.message || I18N.t('common.failed'));
          const here = location.pathname; if (form.isConnected && !el.hidden) closeConfirm(true);
          toast(s.message ? esc(s.message) : I18N.t('player.rename_artist_done'), s.message ? { sticky: true, html: true } : undefined);
          Arrivals.note();
          for (const wait of [1500, 20000, 50000, 90000]) setTimeout(() => { if (location.pathname === here && $('#confirm').hidden) showRenamed(id, to, here); }, wait);
        } catch (err) { msg.textContent = err.message; btn.disabled = false; }
      });
    }
    /** La fiche peut avoir changé de numéro (réunie avec une autre, ou refaite par le serveur) : ouverte par son nom. */
    async function showRenamed(id, to, here) {
      let a = null; try { a = ((await api(`/api/player/artist-suggest?q=${enc(to)}`)).items || []).find((x) => x.name === to); } catch (e) { /* au prochain passage */ }
      if (location.pathname !== here) return;
      if (a && String(a.id) !== String(id)) go(`/player/artist/${enc(a.id)}`); else render(true).catch(() => {});
    }
    return { open, renameArtist };
  })();

  /**
   * Supprimer un titre ou un album : ses fichiers sont effacés du disque (pas de corbeille), son entrée Beets retirée et
   * le serveur rescanné ; il disparaît aussi des playlists et des titres aimés. Dans le lecteur, il est retiré tout de suite
   * de la file d'attente, de l'appareil (hors ligne) et des pages.
   */
  /**
   * « Ce n'est pas le bon morceau » : le fichier Soulseek d'où il vient est écarté pour de bon, le mauvais fichier est mis de
   * côté (« .a-supprimer »), et le morceau est redemandé tout de suite (même suivi que « Trouver en ligne »).
   */
  async function wrongTrack(t) {
    const name = [t.artist, t.title].filter(Boolean).join(' – ');
    const ok = await askConfirm(`${I18N.t('player.wrong_track_confirm_x', `<b>${esc(name)}</b>`)}<br><span class="muted">${I18N.t('player.wrong_track_confirm_note')}</span>`, I18N.t('player.wrong_track_go'));
    if (!ok) return;
    let r;
    try { r = await post('/api/player/wrong-track', { id: t.id, profile: t.profile || Lib.effective() || undefined, title: t.title, artist: t.artist, album: t.album, year: t.year }); } catch (err) { toast(err.message); return; }
    const ids = [String(t.id)];
    Gone.add(ids);
    const cur = current();
    for (let i = P.queue.length - 1; i >= 0; i--) {
      if (ids.includes(String(P.queue[i].id)) && P.queue[i] !== cur) { P.queue.splice(i, 1); if (i < P.index) P.index--; }
    }
    if (P.original) P.original = P.original.filter((x) => !ids.includes(String(x.id)) || x === cur);
    saveState(); renderQueue(); renderControls();
    Offline.forget(ids).catch(() => {});
    $$('.trow[data-id]').forEach((el) => { if (Gone.has(el.dataset.id)) el.hidden = true; });
    Arrivals.note();
    const who = (r.sources || []).map((x) => x.username).filter(Boolean);
    toast(who.length ? I18N.t('player.wrong_track_done_x', who.join(', ')) : I18N.t('player.wrong_track_done_unknown'));
  }

  /** « Sortir de la compilation » : le serveur dit d'abord ce qui sera fait (un single, ou l'album de l'artiste où il manque), puis on confirme. */
  const IS_COMP = /^(various( artists)?|va|v\.a\.|divers|artistes divers|artistes vari[ée]s|compilations?)$/i;
  async function outOfCompilation(t) {
    const profile = t.profile || Lib.effective() || undefined; let p;
    toast(I18N.t('player.comp_out_looking'));
    try { p = await api(withProfile(`/api/player/out-of-compilation?id=${enc(t.id)}`, profile)); } catch (err) { toast(err.message); return; }
    if (p.kind === 'exists') { toast(I18N.t('player.comp_out_exists_x', p.album)); return; }
    const single = { value: 'single', label: I18N.t('player.comp_out_single'), sub: esc(I18N.t('player.comp_out_single_x_x', p.title, p.artist)), primary: p.kind === 'single' };
    const pick = await askChoice(I18N.t('player.comp_out_ask_x_x', `<b>${esc(p.title)}</b>`, `<b>${esc(p.from)}</b>`), I18N.t('player.comp_out_note'),
      p.kind === 'album' ? [{ value: 'album', label: I18N.t('player.comp_out_album'), sub: esc(I18N.t('player.comp_out_album_x_x', p.album, p.track)), primary: true }, single] : [single]);
    if (!pick) return;
    toast(I18N.t('player.comp_out_running'));
    try { const r = await post('/api/player/out-of-compilation', { id: t.id, profile, single: pick === 'single' }); toast(I18N.t('player.comp_out_done_x', r.album)); Arrivals.note(); } catch (err) { toast(err.message); }
  }

  async function deleteFromLibrary(kind, id, name, profile) {
    const album = kind === 'album';
    const ok = await askConfirm(`${I18N.t('player.permanently_delete_x', album ? I18N.t('common.the_album') : I18N.t('player.the_track'))} <b>${esc(name || '')}</b> ?<br><span class="muted">${I18N.t('player.x_from_the_disk_no_recycle', album ? I18N.t('player.all_its_files_will_be_deleted') : I18N.t('player.its_file_will_be_deleted'), album ? I18N.t('player.its_tracks_will_disappear') : I18N.t('player.it_will_disappear'))}</span>`, I18N.t('common.delete'));
    if (!ok) return;
    let r;
    try { r = await post('/api/player/delete', { kind, ids: [id], profile: profile || Lib.effective() || undefined }); } catch (err) { toast(err.message); return; }
    const ids = [...new Set([String(id), ...(r.ids || []).map(String)])];
    Gone.add(ids);
    // File d'attente : retirés (le titre en cours finit ou passe au suivant s'il ne se lit plus)
    const cur = current();
    for (let i = P.queue.length - 1; i >= 0; i--) {
      if (ids.includes(String(P.queue[i].id)) && P.queue[i] !== cur) { P.queue.splice(i, 1); if (i < P.index) P.index--; }
    }
    if (P.original) P.original = P.original.filter((t) => !ids.includes(String(t.id)) || t === cur);
    saveState(); renderQueue(); renderControls();
    Offline.forget(ids).catch(() => {});
    toast(album ? `${I18N.t('player.album_deleted_x', I18N.n('common.count_files', r.deleted))}` : I18N.t('player.track_deleted'));
    if (album && location.pathname === `/player/album/${enc(id)}`) { if (history.length > 1) history.back(); else go('/player/library', { replace: true }); return; }
    $$('.trow[data-id], .card[data-play-album]').forEach((el) => { if (Gone.has(el.dataset.id || el.dataset.playAlbum)) el.hidden = true; });
  }

  // ===========================================================================
  // PLAYLISTS : ajouter des titres (une case par playlist), créer, supprimer
  // Mêmes adresses que l'outil Playlists : /api/playlists (liste et contenu), /set, /delete, /remove-entry.
  // ===========================================================================
  const PL = { list: null, members: {}, loading: null };
  const fold = (x) => String(x || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().trim();
  const byRecent = (a, b) => (b.touchedAt || 0) - (a.touchedAt || 0) || (b.updatedAt || 0) - (a.updatedAt || 0);

  function loadPlaylists(force) {
    if (PL.list && !force) return Promise.resolve(PL);
    if (!PL.loading) {
      PL.loading = api('/api/playlists').then((r) => { PL.list = r.playlists.slice().sort(byRecent); PL.members = r.members || {}; return PL; })
        .finally(() => { PL.loading = null; });
    }
    return PL.loading;
  }
  /** Relit les playlists sur le serveur puis met à jour la colonne de gauche et l'accueil (après création, suppression…). */
  async function refreshPlaylists() { try { await loadPlaylists(true); playlistsChanged(); } catch (e) { /* liste gardée */ } }
  /** Après un changement : colonne de gauche, accueil et bibliothèque à jour (dernière modification en tête). */
  function playlistsChanged() {
    if (!PL.list) return;
    PL.list.sort(byRecent);
    const lists = PL.list.map((p) => ({ ...p }));
    if (homeData) homeData.playlists = lists;
    renderSidePlaylists(lists);
  }

  // --- Mini-fenêtre « Ajouter à une playlist » ---
  let pop = null; // { tracks, ids, label, order, busy: Map, filter, creating, error, anchor }
  const popEl = () => $('#plpop');
  const isPhone = () => window.matchMedia('(max-width: 899px)').matches;

  /** État d'une playlist pour les titres visés : tous dedans (true), aucun (false), une partie ('some'). */
  function stateOf(pid) {
    const m = new Set(PL.members[pid] || []);
    const n = pop.ids.filter((id) => m.has(id)).length;
    return n === 0 ? false : n === pop.ids.length ? true : 'some';
  }

  async function openPlaylistPop(anchor, tracks, label) {
    const list = tracks.filter((t) => t && t.id);
    if (!list.length) { toast(I18N.t('player.nothing_to_add')); return; }
    closeMenu();
    pop = { tracks: list, ids: [...new Set(list.map((t) => t.id))], label, order: [], busy: new Map(), filter: '', creating: false, error: '', anchor };
    renderPop(true);
    try { await loadPlaylists(true); } catch (err) { if (pop) { pop.error = err.message; renderPop(); } return; }
    if (!pop) return;
    // Ordre figé tant que la fenêtre est ouverte : une playlist cochée ne saute pas sous le doigt
    pop.order = PL.list.map((p) => p.id);
    renderPop();
  }
  function closePlaylistPop() {
    if (!pop) return;
    pop = null; popEl().hidden = true; $('#sheet-bg').hidden = true;
  }

  function renderPop(loadingList) {
    const el = popEl();
    const f = fold(pop.filter);
    // Playlists préparées (pas encore sur le serveur) en tête, puis les autres dans l'ordre figé
    const rows = [...(PL.list ? DRAFTS.map((d) => ({ id: `d:${d}`, title: d, count: 'vide', draft: true })) : []),
      ...(pop.order || []).map((id) => PL.list && PL.list.find((p) => p.id === id)).filter(Boolean)];
    const what = pop.ids.length > 1 ? `${I18N.t('stored.x_tracks', pop.ids.length)}` : (pop.label || pop.tracks[0].title);
    const rowHtml = (p) => {
      const busy = pop.busy.has(p.id);
      const st = busy ? pop.busy.get(p.id) : stateOf(p.id);
      return `<label class="plpop-row${busy ? ' is-busy' : ''}" data-row="${esc(fold(p.title))}"${f && !fold(p.title).includes(f) ? ' style="display:none"' : ''}>
        <input type="checkbox" data-pl-check="${esc(p.id)}"${st === true ? ' checked' : ''}${busy ? ' disabled' : ''}>
        <span class="plpop-name">${esc(p.title)}</span><span class="plpop-count${p.draft ? ' is-draft' : ''}">${p.count}</span></label>`;
    };
    const create = pop.creating
      ? `<form class="plpop-new-form" data-pl-create><input type="text" id="plpop-name" maxlength="120" placeholder="${I18N.ta('common.name_of_the_new_playlist')}" autocomplete="off" aria-label="${I18N.ta('common.name_of_the_new_playlist')}" required>
          <button type="submit" class="plpop-create">${I18N.t('common.create')}</button></form>`
      : `<button type="button" class="plpop-new" data-pl-new><span class="plpop-plus"><i class="fa-solid fa-plus"></i></span>${I18N.t('common.new_playlist')}</button>`;
    el.innerHTML = `<div class="plpop-head"><div><div class="plpop-title" id="plpop-title">${I18N.t('player.add_to_a_playlist')}</div><div class="plpop-sub">${esc(what)}</div></div>
        <button type="button" class="round" data-pl-close aria-label="${I18N.ta('common.close')}"><i class="fa-solid fa-xmark"></i></button></div>
      <div class="plpop-search"><i class="fa-solid fa-magnifying-glass"></i>
        <input type="text" id="plpop-filter" value="${esc(pop.filter)}" placeholder="${I18N.ta('player.search_for_a_playlist')}" autocomplete="off" aria-label="${I18N.ta('player.search_for_a_playlist')}">
        <button type="button" class="plpop-clear" data-pl-clear aria-label="${I18N.ta('common.empty')}"${pop.filter ? '' : ' hidden'}><i class="fa-solid fa-xmark"></i></button></div>
      ${create}
      ${pop.error ? `<p class="plpop-error">${esc(pop.error)}</p>` : ''}
      <div class="plpop-list">${loadingList && !PL.list ? loading('small') : rows.map(rowHtml).join('')}
        <p class="plpop-none"${rows.some((p) => !f || fold(p.title).includes(f)) || !rows.length ? ' hidden' : ''}>${I18N.t('common.no_playlist_matches')}</p>
        ${PL.list && !rows.length ? `<p class="plpop-none">${I18N.t('player.no_playlists_yet_create_the_first')}</p>` : ''}</div>`;
    // Cases « en partie » : quelques titres seulement sont déjà dans la playlist
    $$('[data-pl-check]', el).forEach((c) => { if (!pop.busy.has(c.dataset.plCheck) && stateOf(c.dataset.plCheck) === 'some') c.indeterminate = true; });
    const wasHidden = el.hidden;
    el.hidden = false;
    if (isPhone()) { $('#sheet-bg').hidden = false; el.classList.add('is-sheet'); el.style.left = el.style.top = el.style.bottom = el.style.maxHeight = ''; }
    else {
      $('#sheet-bg').hidden = true; el.classList.remove('is-sheet');
      if (wasHidden) {
        const r = pop.anchor && document.contains(pop.anchor) ? pop.anchor.getBoundingClientRect() : { left: window.innerWidth / 2, right: window.innerWidth / 2, top: 120, bottom: 120 };
        // Liste pas encore chargée : place prévue pour la fenêtre pleine (460 px, voir player.css)
        el.style.maxHeight = ''; placeNear(el, r, PL.list ? el.offsetHeight : 460, 460);
      }
    }
    const name = $('#plpop-name', el);
    if (name) name.focus();
  }
  function applyPopFilter() {
    const el = popEl(); const f = fold(pop.filter); let any = false;
    $$('.plpop-row', el).forEach((row) => { const ok = !f || row.dataset.row.includes(f); row.style.display = ok ? '' : 'none'; any = any || ok; });
    const none = $('.plpop-none', el); if (none && PL.list && PL.list.length) none.hidden = any;
    $('[data-pl-clear]', el).hidden = !pop.filter;
  }

  /** Case cochée : ajoute les titres à la playlist ; décochée : les retire. */
  async function togglePlaylist(pid, on) {
    if (!pop || pop.busy.has(pid)) return;
    if (pid.startsWith('d:')) return createPlaylist(pid.slice(2), pid); // playlist préparée : créée maintenant, avec ces titres
    const cur = pop;
    cur.busy.set(pid, on); cur.error = ''; renderPop();
    try {
      const r = await post('/api/playlists/set', { playlistId: pid, tracks: cur.ids, on }); TrackInfo.forget();
      const p = PL.list.find((x) => x.id === pid);
      const m = new Set(PL.members[pid] || []);
      cur.ids.forEach((id) => (on ? m.add(id) : m.delete(id)));
      PL.members[pid] = [...m];
      if (p) { p.count = Math.max(0, p.count + r.added - r.removed); p.updatedAt = Date.now(); p.touchedAt = Date.now(); }
      playlistsChanged();
      if (location.pathname === `/player/playlist/${enc(pid)}`) render(false);
    } catch (err) { cur.error = err.message; }
    cur.busy.delete(pid);
    if (pop === cur) renderPop();
  }

  /** « Nouvelle playlist » : créée avec les titres visés, en tête de la liste (c'est la dernière modifiée). */
  async function createPlaylist(title, draftKey) {
    const cur = pop; const name = String(title || '').trim();
    if (!name || cur.creatingBusy) return;
    cur.creatingBusy = true; cur.error = '';
    if (draftKey) { cur.busy.set(draftKey, true); renderPop(); }
    const btn = $('.plpop-create', popEl()); if (btn) { btn.disabled = true; btn.textContent = I18N.t('common.creating'); }
    try {
      const r = await post('/api/playlists/set', { title: name, tracks: cur.ids, on: true }); TrackInfo.forget();
      const p = { id: r.playlist.id, title: r.playlist.title, count: r.added, updatedAt: Date.now(), touchedAt: Date.now() };
      PL.list.unshift(p); PL.members[p.id] = cur.ids.slice();
      cur.order.unshift(p.id); cur.creating = false; cur.filter = '';
      if (draftKey) { const k = DRAFTS.indexOf(name); if (k >= 0) DRAFTS.splice(k, 1); saveDrafts(); }
      playlistsChanged();
      toast(`${I18N.t('player.playlist_x_created', p.title)}`);
    } catch (err) { cur.error = err.message; }
    if (draftKey) cur.busy.delete(draftKey);
    cur.creatingBusy = false;
    if (pop === cur) renderPop();
  }

  $('#plpop').addEventListener('click', (e) => {
    if (e.target.closest('[data-pl-close]')) { closePlaylistPop(); return; }
    if (e.target.closest('[data-pl-new]')) { pop.creating = true; pop.error = ''; renderPop(); return; }
    if (e.target.closest('[data-pl-clear]')) { pop.filter = ''; $('#plpop-filter').value = ''; applyPopFilter(); $('#plpop-filter').focus(); }
  });
  $('#plpop').addEventListener('change', (e) => {
    const c = e.target.closest('[data-pl-check]');
    if (c) togglePlaylist(c.dataset.plCheck, c.checked);
  });
  $('#plpop').addEventListener('input', (e) => { if (e.target.id === 'plpop-filter') { pop.filter = e.target.value; applyPopFilter(); } });
  $('#plpop').addEventListener('submit', (e) => { e.preventDefault(); if (e.target.closest('[data-pl-create]')) createPlaylist($('#plpop-name').value); });
  $('#plpop').addEventListener('keydown', (e) => { if (e.key === 'Escape' && pop && pop.creating) { e.stopPropagation(); pop.creating = false; renderPop(); } });
  $('#sheet-bg').addEventListener('click', () => { closePlaylistPop(); closeConfirm(false); if (!$('#settings').hidden) closeSettings(); });
  document.addEventListener('pointerdown', (e) => { if (pop && !isPhone() && !e.target.closest('#plpop, #menu, #confirm')) closePlaylistPop(); });

  // --- Confirmation (supprimer une playlist) ---
  let confirmResolve = null;
  function askConfirm(text, okLabel) {
    const el = $('#confirm');
    el.innerHTML = `<p id="confirm-text">${text}</p><div class="confirm-actions"><button type="button" class="chip" data-confirm="0">${I18N.t('common.cancel')}</button><button type="button" class="btn-danger" data-confirm="1">${esc(okLabel)}</button></div>`;
    el.hidden = false; $('#sheet-bg').hidden = false;
    $('[data-confirm="0"]', el).focus();
    return new Promise((resolve) => { confirmResolve = resolve; });
  }
  function closeConfirm(ok) {
    if (!confirmResolve) return;
    $('#confirm').hidden = true; if (!pop || !isPhone()) $('#sheet-bg').hidden = true;
    const r = confirmResolve; confirmResolve = null; r(ok);
  }
  $('#confirm').addEventListener('click', (e) => { const b = e.target.closest('[data-confirm]'); if (b) closeConfirm(b.dataset.confirm === '1'); });
  /**
   * Choix parmi quelques réponses, dans la même fenêtre que les confirmations (centrée ; bas de l'écran sur téléphone).
   * choices : [{ label, sub?, value, primary? }] → la valeur choisie, ou null (Annuler, Échap, clic à côté).
   */
  let choiceValues = [];
  function askChoice(text, note, choices) {
    const el = $('#confirm');
    choiceValues = choices.map((c) => c.value);
    el.innerHTML = `<p id="confirm-text">${text}${note ? `<br><span class="muted">${note}</span>` : ''}</p>
      <div class="choice-list">${choices.map((c, i) => `<button type="button" class="choice${c.primary ? ' is-primary' : ''}" data-choice="${i}"><span class="choice-main">${c.label}</span>${c.sub ? `<span class="choice-sub">${c.sub}</span>` : ''}</button>`).join('')}</div>
      <div class="confirm-actions"><button type="button" class="chip" data-confirm="0">${I18N.t('common.cancel')}</button></div>`;
    el.hidden = false; $('#sheet-bg').hidden = false;
    ($('.choice.is-primary', el) || $('.choice', el)).focus();
    return new Promise((resolve) => { confirmResolve = (v) => resolve(v === false || v === true ? null : v); });
  }
  $('#confirm').addEventListener('click', (e) => { const b = e.target.closest('[data-choice]'); if (b) closeConfirm(choiceValues[Number(b.dataset.choice)]); });

  /**
   * Titres en échec demandés n'importe où dans MusicAmp (site, import par lot, Telegram, lecteur) : le serveur les retrouve
   * (même identifiant catalogue, ou même artiste et même titre exacts : voir failedStore.findMatching). Au clic sur un
   * bouton de téléchargement, l'entrée « Échecs » est relancée au lieu d'une nouvelle demande : choix si plusieurs
   * correspondent, et choix de la qualité si elle diffère de celle cliquée.
   */
  const FailMatch = (() => {
    const QLABEL = { flac: I18N.t('common.lossless_2'), 320: I18N.t('common.mp3_320_kbps'), mp3: I18N.t('player.mp3_under_320_kbps') };
    const loc = I18N.locale || undefined;
    const hm = (d) => d.toLocaleTimeString(loc, { hour: '2-digit', minute: '2-digit' });
    /**
     * Prochain essai, toujours sans ambiguïté : déjà passé → « imminent » ; aujourd'hui → l'heure ; demain → « demain » ;
     * dans les 6 jours → le jour de la semaine ; au-delà → la date (avec l'année si ce n'est pas celle-ci).
     */
    function nextText(ts) {
      const d = new Date(ts); const now = new Date();
      if (!(ts > 0) || ts - Date.now() < 60 * 1000) return I18N.t('player.next_attempt_soon');
      const days = Math.round((new Date(d.getFullYear(), d.getMonth(), d.getDate()) - new Date(now.getFullYear(), now.getMonth(), now.getDate())) / 86400000);
      if (days === 0) return I18N.t('player.next_attempt_today_x', hm(d));
      if (days === 1) return I18N.t('player.next_attempt_tomorrow_x', hm(d));
      if (days < 7) return I18N.t('player.next_attempt_day_x_x', I18N.date(d, { weekday: 'long', day: 'numeric', month: 'long' }), hm(d));
      const date = I18N.date(d, { day: 'numeric', month: 'short', ...(d.getFullYear() !== now.getFullYear() ? { year: 'numeric' } : {}) });
      return I18N.t('player.next_attempt_date_x_x', date, hm(d));
    }
    /** État d'une entrée, en quelques mots (prochain essai, recherche en cours…). */
    function stateText(f) {
      if (f.status === 'retrying') return I18N.t('common.searching');
      if (f.status === 'downloading') return I18N.t('player.downloading_2');
      return f.nextAttemptAt ? nextText(f.nextAttemptAt) : I18N.t('player.in_failures');
    }
    async function lookup(items) {
      if (!items.length) return {};
      try { return (await post('/api/player/online/failures/match', { items })).matches || {}; } catch (e) { return {}; }
    }
    /**
     * item : { kind, artist, title, album?, source?, id? } ; quality : flac, 320 ou mp3.
     * → null : rien dans les échecs (demande normale) ; 'cancel' : l'utilisateur a annulé ; sinon la demande qui suit la relance.
     */
    async function decide(item, quality) {
      const found = (await lookup([{ ref: 'x', ...item }])).x || [];
      if (!found.length) return null;
      let e = found[0];
      if (found.length > 1) {
        const name = (f) => esc([f.artist, f.title].filter(Boolean).join(' – '));
        e = await askChoice(I18N.t('player.fail_choose_title'), '', [
          ...found.map((f) => ({ label: name(f), sub: esc([f.kind === 'album' ? '' : f.album, QLABEL[f.quality] || f.qualityLabel, stateText(f)].filter(Boolean).join(' · ')), value: f })),
          { label: I18N.t('player.fail_new_request'), sub: I18N.t('player.fail_new_request_sub'), value: 'new' }
        ]);
        if (!e) return 'cancel';
        if (e === 'new') return null;
      }
      let q = e.quality;
      if (q !== quality) {
        q = await askChoice(I18N.t('player.fail_exists_in_quality_x', `<b>${esc(QLABEL[e.quality] || e.qualityLabel)}</b>`), I18N.t('player.fail_which_format'), [
          { label: esc(QLABEL[e.quality] || e.qualityLabel), sub: I18N.t('player.fail_keep_quality'), value: e.quality },
          { label: esc(QLABEL[quality] || quality), sub: I18N.t('player.fail_switch_quality'), value: quality, primary: true }
        ]);
        if (!q) return 'cancel';
      }
      const d = await api('/api/player/online/failures/relaunch', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ failureId: e.id, quality: q }) });
      toast(I18N.t('player.fail_relaunched'));
      Arrivals.note();
      return d.request;
    }
    return { lookup, decide, stateText };
  })();
  const QID = { greater: 'flac', exact: '320', lower: 'mp3' }; // qualités des titres grisés → identifiants de l'API du lecteur

  async function deletePlaylist(id, title) {
    const ok = await askConfirm(`${I18N.t('player.delete_the_playlist')} <b>${esc(title || I18N.t('common.untitled_lower'))}</b> ?<br><span class="muted">${I18N.t('player.it_will_be_deleted_from_the')}</span>`, I18N.t('common.delete'));
    if (!ok) return;
    try {
      await post('/api/playlists/delete', { id }); TrackInfo.forget();
      if (PL.list) { PL.list = PL.list.filter((p) => p.id !== id); delete PL.members[id]; }
      if (homeData) homeData.playlists = homeData.playlists.filter((p) => p.id !== id);
      renderSidePlaylists(homeData ? homeData.playlists : (PL.list || [])); refreshPlaylists();
      toast(`${I18N.t('player.playlist_x_deleted', title)}`);
      if (location.pathname === `/player/playlist/${enc(id)}`) go('/player/library?tab=playlists', { replace: true });
      else $$(`.card[data-play-playlist="${CSS.escape(id)}"]`).forEach((c) => c.remove());
    } catch (err) { toast(err.message); }
  }

  /** Page d'une playlist : retirer un titre (cette entrée-là, même si le titre y est deux fois). */
  async function removeFromPlaylist(t) {
    const pid = decodeURIComponent(location.pathname.split('/').pop());
    try {
      await post('/api/playlists/remove-entry', { id: pid, entry: t.entry, key: t.id }); TrackInfo.forget();
      PL.list = null; // listes et contenus relus à la prochaine ouverture de la mini-fenêtre
      if (homeData) { const h = homeData.playlists.find((x) => x.id === pid); if (h) { h.count = Math.max(0, h.count - 1); h.updatedAt = Date.now(); h.touchedAt = Date.now(); homeData.playlists.sort(byRecent); renderSidePlaylists(homeData.playlists); } }
      toast(I18N.t('player.removed_from_the_playlist'));
      render(false);
    } catch (err) { toast(err.message); }
  }

  // ===========================================================================
  // VUES
  // ===========================================================================
  const view = $('#view');
  let renderSeq = 0;        // une vue plus récente annule l'affichage d'une plus ancienne
  let pageTracks = [];      // titres de la page affichée (pour les lancer d'un clic)
  let pageSource = null;    // { label, href } de la page affichée
  let homeData = null;

  /**
   * Nom d'artiste cliquable (cartes, lignes de titres) : sa page dans la bibliothèque. Sur un titre, l'identifiant est
   * celui de l'artiste de l'album : s'il ne s'agit pas du même (compilation « Various Artists »), la page du nom affiché
   * (viewCatalogArtist), plutôt qu'une mauvaise page. « A feat. B » sur un album de A : la page de A. Le clic sur le lien n'ouvre ni ne lit la carte.
   */
  const sameName = (a, b) => String(a || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim() === String(b || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim();
  const mainArtist = (name) => String(name || '').split(/\s*[([]?\s*\b(?:feat|ft|featuring)\b\.?/i)[0].trim() || String(name || '').trim();
  const artistHref = (name, id, idName) => (id && (idName === undefined || sameName(name, idName) || sameName(mainArtist(name), idName)) ? `/player/artist/${enc(id)}` : `/player/catalog/artist?q=${enc(name)}`);
  function artistLink(name, id, albumArtist) {
    if (!name) return '';
    const href = artistHref(name, id, albumArtist);
    return `<a class="artist-link" data-go href="${href}" title="${I18N.ta('player.view_the_artist')}">${esc(name)}</a>`;
  }
  /** Style de musique d'une proposition, en pastille : sur la pochette d'une carte, dans le texte d'une ligne. */
  const discoStyle = (x) => (x.discoStyle ? `<span class="disco-style" title="${I18N.ta('player.style_x', esc(x.discoStyle))}">${esc(x.discoStyle)}</span>` : '');
  const cardHtml = {
    /** Un titre (rangées « Recommandés », « Il y a un an ») : `i`, sa place dans pageTracks ; toucher la carte le lit. */
    track: (t, i) => `<div class="card" data-play-track="${i}"${Gone.has(t.id) ? ' hidden' : ''} role="button" tabindex="0" title="${I18N.ta('player.play_x_3', esc(t.title))}">
      <div class="card-cover">${imgHtml(t.art, t.album || t.title, 'fa-music')}<button type="button" class="card-play" aria-label="${I18N.ta('player.play_x_3', esc(t.title))}"><i class="fa-solid fa-play"></i></button><button type="button" class="card-more" data-more="${i}" aria-label="${I18N.ta('player.more_options_for_x', esc(t.title))}" aria-haspopup="menu" title="${I18N.ta('player.more_options')}"><i class="fa-solid fa-ellipsis"></i></button></div>
      <div class="card-title" translate="no" title="${esc(t.title)}">${esc(t.title)}</div><div class="card-sub">${artistLink(t.artist, t.artistId, t.albumArtist || '')}</div></div>`,
    /** Un titre qu'on n'a pas (« Recommandés pour toi ») : la carte ouvre la page de son album ou de son single, comme celle d'un album ; l'extrait est là-bas, devant chaque morceau (album inconnu : ▶ sur la carte). */
    disco: (x) => `<div class="card is-disco" data-on="${esc(x.key)}"${x.albumId ? ` data-catalog="/player/catalog/${enc(x.albumId)}?type=${enc(x.release)}&track=${enc(x.id)}" role="link" title="${I18N.ta('player.view_the_album_and_its_tracks')}"` : ` role="button" title="${I18N.ta('common.play_a_preview')}"`} tabindex="0">
      <div class="card-cover">${x.coverLocal ? `<img src="${esc(x.coverLocal)}" alt="" loading="lazy">` : phHtml(x.title, 'fa-music')}${x.isNew ? `<span class="disco-new">${I18N.t('player.disco_new')}</span>` : ''}${discoStyle(x)}${x.albumId ? '' : `<button type="button" class="card-play pv" data-on-pv aria-label="${I18N.ta('common.play_a_preview_of_x', esc(x.title))}"><i class="fa-solid fa-play"></i></button>`}<button type="button" class="card-more" data-disco-more="track" data-id="${esc(x.artistId)}" data-name="${esc(x.artist)}" aria-label="${I18N.ta('player.more_options_for_x', esc(x.title))}" aria-haspopup="menu"><i class="fa-solid fa-ellipsis"></i></button></div>
      <div class="card-title" translate="no" title="${esc(x.title)}">${esc(x.title)}</div><div class="card-sub"><span class="on-badge">${I18N.t('common.track_kind')}</span><a class="artist-link" data-go href="/player/catalog/artist?id=${enc(x.artistId)}" title="${I18N.ta('player.view_the_artist')}">${esc(x.artist)}</a></div>
      ${x.day ? `<div class="card-sub disco-date${x.isNew ? ' is-new' : ''}" title="${esc(x.released)}">${esc(x.day)}</div>` : ''}<div class="card-sub disco-why" title="${esc(x.note)}">${esc(x.note)}</div><div class="card-dl" data-on-act></div></div>`,
    /** Un album ou un EP qu'on n'a pas : toucher la carte ouvre sa page (liste des titres, extraits) ; « … » : télécharger, écarter l'artiste. */
    discoAlbum: (x) => `<div class="card is-disco-album" data-on="${esc(x.key)}" data-catalog="/player/catalog/${enc(x.id)}${x.release ? `?type=${enc(x.release)}` : ''}" role="link" tabindex="0" title="${I18N.ta('player.view_the_album_and_its_tracks')}">
      <div class="card-cover">${x.coverLocal ? `<img src="${esc(x.coverLocal)}" alt="" loading="lazy">` : phHtml(x.title, 'fa-compact-disc')}${x.isNew ? `<span class="disco-new">${I18N.t('player.disco_new')}</span>` : ''}${discoStyle(x)}<button type="button" class="card-more" data-disco-more="album" data-id="${esc(x.artistId)}" data-name="${esc(x.artist)}" aria-label="${I18N.ta('player.more_options_for_x', esc(x.title))}" aria-haspopup="menu"><i class="fa-solid fa-ellipsis"></i></button></div>
      <div class="card-title" translate="no" title="${esc(x.title)}">${esc(x.title)}</div><div class="card-sub">${x.rtype === 'single' ? `<span class="on-badge">${I18N.t('common.track_kind')}</span>` : x.release ? `<span class="on-badge is-album">${esc(x.release)}</span>` : ''}<a class="artist-link" data-go href="/player/catalog/artist?${x.artistId ? `id=${enc(x.artistId)}` : `q=${enc(x.artist)}`}" title="${I18N.ta('player.view_the_artist')}">${esc(x.artist)}</a></div>
      ${x.day ? `<div class="card-sub disco-date${x.isNew ? ' is-new' : ''}" title="${esc(x.released)}">${esc(x.day)}</div>` : ''}<div class="card-sub disco-why" title="${esc(x.note)}">${esc(x.note)}</div><div class="card-dl" data-on-act></div></div>`,
    discoArtist: (a) => `<div class="card is-round" data-href="/player/catalog/artist?id=${enc(a.id)}">
      <div class="card-cover">${a.picture ? `<img src="${esc(a.picture)}" alt="" loading="lazy">` : phHtml(a.name, 'fa-user')}<button type="button" class="card-more" data-disco-more="artist" data-id="${esc(a.id)}" data-name="${esc(a.name)}" aria-label="${I18N.ta('player.more_options_for_x', esc(a.name))}" aria-haspopup="menu"><i class="fa-solid fa-ellipsis"></i></button></div>
      <div class="card-title" translate="no">${esc(a.name)}</div><div class="card-sub disco-why">${esc(discoWhy(a))}</div></div>`,
    /** Une sortie du catalogue (« Nouveautés de tes artistes ») : dans la bibliothèque, sa carte ; sinon grisée, vers sa page. */
    release: (a) => (a.libId ? cardHtml.album({ id: a.libId, title: a.title, art: a.art, artist: a.artist, year: fmtRelease(a.date) })
      : `<div class="card is-missing is-soft" data-catalog="/player/catalog/${enc(a.catalogId)}?type=${enc(a.type === 'ep' ? I18N.t('common.ep') : a.type === 'single' ? I18N.t('common.single') : I18N.t('common.album'))}" role="link" tabindex="0" title="${I18N.ta('player.not_in_your_library_see_the')}">
      <div class="card-cover">${a.cover ? `<img data-art="${esc(a.cover)}" alt="" data-ph="${esc(a.title)}" data-icon="fa-compact-disc">` : phHtml(a.title, 'fa-compact-disc')}</div>
      <div class="card-title" translate="no" title="${esc(a.title)}">${esc(a.title)}</div><div class="card-sub">${esc([fmtRelease(a.date), a.artist, (a.sources || []).includes('beatport') && !(a.sources || []).includes('deezer') ? I18N.t('common.beatport') : ''].filter(Boolean).join(' · '))}</div></div>`),
    album: (a) => `<div class="card"${Gone.has(a.id) ? ' hidden' : ''} data-href="/player/album/${enc(a.id)}" data-play-href="/player/album/${enc(a.id)}" data-play-album="${esc(a.id)}">
      <div class="card-cover">${imgHtml(a.art, albumName(a), 'fa-compact-disc')}<button type="button" class="card-play" aria-label="${I18N.ta('player.play_x_3', esc(albumName(a)))}"><i class="fa-solid fa-play"></i></button><button type="button" class="card-more" data-card-more aria-label="${I18N.ta('player.more_options_for_x', esc(albumName(a)))}" aria-haspopup="menu" title="${I18N.ta('player.more_options')}"><i class="fa-solid fa-ellipsis"></i></button></div>
      <div class="card-title" translate="no" title="${esc(albumName(a))}">${esc(albumName(a))}</div><div class="card-sub">${[a.year ? esc(a.year) : '', artistLink(a.artist, a.artistId)].filter(Boolean).join(' · ')}</div></div>`,
    artist: (a) => `<div class="card is-round" data-href="/player/artist/${enc(a.id)}" data-play-href="/player/artist/${enc(a.id)}" data-play-artist="${esc(a.id)}">
      <div class="card-cover">${imgHtml(a.art, a.name, null)}<button type="button" class="card-play" aria-label="${I18N.ta('player.play_x_3', esc(a.name))}"><i class="fa-solid fa-play"></i></button><button type="button" class="card-more" data-card-more aria-label="${I18N.ta('player.more_options_for_x', esc(a.name))}" aria-haspopup="menu" title="${I18N.ta('player.more_options')}"><i class="fa-solid fa-ellipsis"></i></button></div>
      <div class="card-title" translate="no">${esc(a.name)}</div><div class="card-sub">${I18N.t('common.artist')}</div></div>`,
    playlist: (p) => `<div class="card" data-href="/player/playlist/${enc(p.id)}" data-play-href="/player/playlist/${enc(p.id)}" data-play-playlist="${esc(p.id)}">
      <div class="card-cover">${p.art ? imgHtml(p.art, p.title, 'fa-list') : phHtml(p.title, 'fa-list')}<button type="button" class="card-play" aria-label="${I18N.ta('player.play_x_3', esc(p.title))}"><i class="fa-solid fa-play"></i></button><button type="button" class="card-more" data-card-more aria-label="${I18N.ta('player.more_options_for_x', esc(p.title))}" aria-haspopup="menu" title="${I18N.ta('player.more_options')}"><i class="fa-solid fa-ellipsis"></i></button></div>
      <div class="card-title" translate="no">${esc(p.title)}</div><div class="card-sub">${esc(I18N.n('common.count_titles', p.count || 0))}</div></div>`
  };
  /** Carte d'un mix (accueil) : 4 pochettes du mix en mosaïque, nom du mix par-dessus. */
  cardHtml.newMix = () => `<a class="card card-mix card-newmix" data-go href="/player/custom?mix=new" title="${I18N.ta('player.create_a_mix_with_your_own')}">
      <div class="card-cover mix-cover newmix-cover"><i class="fa-solid fa-plus"></i></div><div class="card-title" translate="no">${tx('player.new_mix')}</div><div class="card-sub">${I18N.t('player.your_criteria')}</div></a>`;
  cardHtml.mix = (m) => `<div class="card card-mix${m.custom ? ' is-custom' : ''}" data-play-mix="${esc(m.id)}" data-mix-title="${esc(m.title)}" data-mix-custom="${m.custom ? '1' : ''}" title="${I18N.ta('player.play_x', esc(m.title))}">
      <div class="card-cover mix-cover" style="--hero:hsl(${hue(m.title)} 45% 35%)">${(m.arts || []).length >= 4 ? `<div class="mix-grid">${m.arts.slice(0, 4).map((a) => imgHtml(a, m.title, 'fa-music')).join('')}</div>` : (m.arts || [])[0] ? imgHtml(m.arts[0], m.title, 'fa-music') : phHtml(m.title, 'fa-shuffle')}
        <div class="mix-name">${esc(m.title.replace(/^Mix /, ''))}</div><button type="button" class="card-play" aria-label="${I18N.ta('player.play_x', esc(m.title))}"><i class="fa-solid fa-play"></i></button>
        <button type="button" class="mix-more" data-mix-more="${esc(m.id)}" aria-label="${I18N.ta('player.edit_or_hide_x', esc(m.title))}" title="${I18N.ta('player.edit_hide')}"><i class="fa-solid fa-ellipsis"></i></button></div>
      <div class="card-title" translate="no">${esc(tx(m.title))}</div><div class="card-sub">${esc(m.sub || '')}</div></div>`;
  /**
   * Radio : le titre de départ, puis 20 titres proches (lecture automatique : titres similaires du serveur, même
   * artiste, rangés par proximité) ; la suite s'ajoute toute seule, même si la lecture automatique est coupée.
   */
  async function startRadio(seed, label) {
    if (!seed || !seed.id) return;
    try {
      const r = await api(withProfile(`/api/player/autoplay?seed=${enc(seed.id)}&seedAlbum=${enc(seed.albumId || '')}&seedArtist=${enc(seed.artist || '')}&count=20&exclude=${enc(seed.id)}`, seed.profile || Lib.effective()));
      const list = [seed, ...(r.tracks || []).map((x) => ({ ...x, art: x.art || x.albumId }))];
      playList(list, 0, { source: { label: `${I18N.t('player.radio_x', label)}`, href: null } });
      P.radio = true;
      toast(`${I18N.t('player.x_radio_more_tracks_are_added', label)}`);
    } catch (err) { toast(err.message); }
  }
  /** Radio d'un artiste : à partir d'un de ses titres, tiré au hasard. */
  async function artistRadio(id, name) {
    try {
      const { tracks } = await tracksOf('artist', id);
      if (!tracks.length) { toast(I18N.t('player.nothing_to_play_here')); return; }
      startRadio(tracks[Math.floor(Math.random() * tracks.length)], name);
    } catch (err) { toast(err.message); }
  }
  /** Lance un mix : 60 titres tirés dans le style ou la tranche de BPM, déjà rangés par proximité par le serveur. */
  async function playMix(id, title) {
    try {
      const d = await api(withProfile(`/api/player/mix?id=${enc(id)}`));
      if (!d.tracks || !d.tracks.length) { toast(I18N.t('player.nothing_to_play_in_this_mix')); return; }
      playList(d.tracks, 0, { source: { label: d.title || title, href: null } });
      toast(`${d.title || title} : ${I18N.n('common.count_titles', d.tracks.length)}`);
    } catch (err) { toast(err.message); }
  }
  /** Menu d'un mix : personnaliser / modifier, masquer (automatique) ou supprimer (personnalisé). */
  function mixMenu(btn, id, title, custom) {
    const edit = `/player/custom?mix=${enc(id)}&title=${enc(title || '')}`;
    setTimeout(() => openMenu(btn, custom ? [
      { icon: 'fa-pen', label: I18N.t('player.edit_the_mix_2'), href: edit },
      { icon: 'fa-trash-can', label: I18N.t('player.delete_this_mix'), danger: true, run: async () => {
        if (!await askConfirm(`${I18N.t('player.delete_the_mix_x', esc(title))}<br><span class="muted">${I18N.t('player.only_its_criteria_are_deleted_no')}</span>`, I18N.t('common.delete'))) return;
        try { await api(withProfile(`/api/player/mixes/${enc(id)}`), { method: 'DELETE' }); toast(I18N.t('player.mix_deleted')); render(false); } catch (e) { toast(e.message); }
      } }
    ] : [
      { icon: 'fa-sliders', label: I18N.t('player.customize_this_mix'), href: edit },
      { icon: 'fa-eye-slash', label: I18N.t('player.hide_this_mix'), run: async () => { try { await post(withProfile('/api/player/mixes/hidden'), { id, hidden: true }); toast(tx('player.x_hidden', tx(title))); render(false); } catch (e) { toast(e.message); } } }
    ]), 0);
  }
  let mixHiddenCount = 0;
  const shelfHtml = (title, html, more, row) => (html ? `<section class="section"${row ? ` data-row="${row}"` : ''}><div class="section-head"><h2>${esc(title)}</h2><span class="section-tools">${more ? `<a data-go href="${esc(more)}">${I18N.t('player.show_all')}</a>` : ''}${row ? `<button type="button" class="row-more" data-row-more="${row}" aria-label="${esc(tx('player.options_for_the_x_row', tx(title)))}" title="${I18N.ta('player.row_options')}"><i class="fa-solid fa-ellipsis"></i></button>` : ''}</span></div><div class="shelf">${html}</div></section>` : '');

  /** Petite icône devant le titre d'un morceau gardé sur l'appareil (écoutable hors connexion). */
  const keptBadge = `<i class="fa-solid fa-circle-down trow-kept" role="img" aria-label="${I18N.ta('player.kept_offline_badge')}" title="${I18N.ta('player.kept_offline_badge')}"></i>`;
  /** Une ligne de titre ; `i` : sa place dans les titres de la page (pageTracks). */
  /**
   * Cœur « Titres aimés » d'une ligne de titre (js/like-hearts.js, partagé avec le site) : seulement pour un titre de la
   * bibliothèque (pas un titre manquant, du catalogue, ni un épisode de podcast). L'état « aimé » est demandé pour toute
   * la page en une fois ; un clic aime / n'aime plus, sans lancer la lecture.
   */
  const hasHeart = (t) => !!(window.LikeHearts && t && t.id && !t.missing && !t.catalog && !String(t.id).startsWith('pod:') && !isLoose(t) && !deviceOnly());
  function rowHeart(t) {
    if (!hasHeart(t)) return '';
    return LikeHearts.html({ id: t.id, artist: t.artist, title: t.title, profile: t.profile || Lib.effective() || '' });
  }
  /** Cœurs de tous les titres de la page, en une requête, juste après leur affichage (lignes pas encore dessinées comprises). */
  function primeHearts() {
    if (!window.LikeHearts || !LikeHearts.prime || !pageTracks.length) return;
    LikeHearts.prime(pageTracks.filter(hasHeart).map((t) => ({ id: String(t.id), profile: t.profile || Lib.effective() || '' })));
  }

  /**
   * Un observateur ne prévient qu'à l'ENTRÉE dans sa zone : si le repère y est encore une fois la page chargée (grand écran, défilement rapide
   * jusqu'en bas), il ne dit plus rien et la liste reste bloquée. Le reposer redonne sa position actuelle, à l'image suivante.
   */
  const lookAgain = (io, mark) => { io.unobserve(mark); if (mark.isConnected) io.observe(mark); };
  // Longues listes (playlists) : les premières lignes tout de suite, les suivantes au fil du défilement, comme
  // Bibliothèque › Titres. Toutes les données sont déjà là (lecture, aléatoire, menus : la liste entière).
  const ROWS_FIRST = 150; const ROWS_MORE = 300;
  let fillTo = null; // retour sur la page : dessine assez de lignes pour retrouver la position
  const fillRows = (box, tracks) => { box.innerHTML = tracks.slice(0, ROWS_FIRST).map((t, i) => trackRowHtml(t, i)).join(''); progressiveRows(box, tracks); }; // box : .tracks
  function progressiveRows(box, tracks, opts = {}) {
    let shown = Math.min(tracks.length, ROWS_FIRST);
    if (!box || shown >= tracks.length) return;
    const main = $('#main');
    const sentinel = document.createElement('div'); sentinel.className = 'rows-more'; sentinel.style.height = '1px'; sentinel.setAttribute('aria-hidden', 'true');
    box.after(sentinel);
    const io = new IntersectionObserver((entries) => { if (entries.some((e) => e.isIntersecting)) more(); }, { root: main, rootMargin: '1500px 0px' });
    const more = () => {
      if (shown >= tracks.length || !box.isConnected) return;
      const next = Math.min(tracks.length, shown + ROWS_MORE);
      box.insertAdjacentHTML('beforeend', tracks.slice(shown, next).map((t, k) => trackRowHtml(t, shown + k, opts)).join(''));
      shown = next;
      if (shown >= tracks.length) { io.disconnect(); sentinel.remove(); } else lookAgain(io, sentinel);
      markCurrent(); renderPlayState();
    };
    io.observe(sentinel);
    const prev = cleanup;
    cleanup = () => { if (prev) prev(); io.disconnect(); fillTo = null; };
    fillTo = (y) => {
      let guard = 0;
      while (shown < tracks.length && guard++ < 100 && box.getBoundingClientRect().bottom - main.getBoundingClientRect().top + main.scrollTop < y + main.clientHeight + 600) more();
    };
  }
  function trackRowHtml(t, i, { numbered = false, showArt = true, showAlbum = true, pos = null, posOf = null } = {}) {
    if (posOf) pos = posOf(t); // liste filtrée : le numéro reste la place dans la playlist entière
    return `<div class="trow${numbered ? ' numbered' : ''}" data-i="${i}" data-id="${esc(t.id)}"${Gone.has(t.id) ? ' hidden' : ''}>
        <div class="trow-no"><span class="n">${numbered ? (t.no || i + 1) : (pos || i + 1)}</span><span class="p"><i class="fa-solid fa-play"></i></span><span class="eq"><b></b><b></b><b></b></span></div>
        <div class="trow-main">${showArt ? imgHtml(t.art, t.album || t.title, 'fa-music', false, t.profile) : ''}<div class="trow-text"><div class="trow-title" translate="no">${Offline.keptNow(t.id) ? keptBadge : ''}${esc(t.title)}</div><div class="trow-artist" translate="no">${artistLink(t.artist, t.artistId, t.albumArtist || '')}</div></div>${rowHeart(t)}</div>
        ${showAlbum ? `<div class="trow-album" translate="no">${t.albumId ? `<a data-go href="/player/album/${enc(t.albumId)}">${esc(t.album)}</a>` : esc(t.album)}</div>` : ''}
        <div class="trow-dur">${t.duration ? fmt(t.duration) : ''}</div>
        <button type="button" class="trow-more" data-more="${i}" aria-label="${I18N.ta('player.more_options')}" title="${I18N.ta('player.more_options')}"><i class="fa-solid fa-ellipsis"></i></button>
      </div>`;
  }
  function trackRowsHtml(tracks, { numbered = false, showArt = true, showAlbum = true, discs = false, limit = Infinity, posOf = null } = {}) {
    let lastDisc = null;
    const multiDisc = discs && new Set(tracks.map((t) => t.disc)).size > 1;
    const rows = tracks.slice(0, limit).map((t, i) => {
      let head = '';
      if (multiDisc && t.disc !== lastDisc) { lastDisc = t.disc; head = `<div class="disc"><i class="fa-solid fa-compact-disc"></i>${I18N.t('player.disc_x', t.disc)}</div>`; }
      return head + trackRowHtml(t, i, { posOf, numbered, showArt, showAlbum });
    }).join('');
    return `<div class="tracks${showAlbum ? '' : ' no-album'}${numbered ? ' numbered' : ''}">
      <div class="tracks-head"><span style="text-align:right">#</span><span>${I18N.t('common.title')}</span>${showAlbum ? `<span>${I18N.t('common.album')}</span>` : ''}<span style="text-align:right"><i class="fa-regular fa-clock"></i></span><span></span></div>
      ${rows}</div>`;
  }

  // Chargement : squelette de la page à venir (formes grises animées), plutôt qu'un rond qui tourne
  //   list : liste de titres · grid : grille de cartes · home : rangées de cartes · hero : en-tête (album, artiste,
  //   playlist) puis titres · small : quelques lignes (fenêtres, zones de résultats) · spin : ancien rond
  const skRows = (n) => Array.from({ length: n }, (_, i) => `<div class="sk-row"><span class="sk sk-thumb"></span><span class="sk-lines"><span class="sk sk-line" style="width:${48 + ((i * 37) % 35)}%"></span><span class="sk sk-line sk-sub" style="width:${24 + ((i * 23) % 25)}%"></span></span></div>`).join('');
  const skCards = (n) => Array.from({ length: n }, (_, i) => `<div class="sk-card"><span class="sk sk-cover"></span><span class="sk sk-line" style="width:${60 + ((i * 29) % 30)}%"></span><span class="sk sk-line sk-sub" style="width:${35 + ((i * 17) % 25)}%"></span></div>`).join('');
  let quietSeq = 0;
  const loading = (kind = 'list') => {
    // Rendu « silencieux » (page redessinée avec des données plus récentes) : la page actuelle reste affichée jusqu'au
    // nouveau contenu, pas de squelette entre les deux (sinon la page « clignote »)
    // (seulement le premier appel de ce rendu : le squelette de la page ; les fenêtres gardent le leur)
    if (quietSeq && quietSeq === renderSeq && view.innerHTML) { quietSeq = 0; return view.innerHTML; }
    const a = 'role="status" aria-label="Chargement" aria-busy="true"';
    if (kind === 'spin') return `<div class="spinner" ${a}></div>`;
    if (kind === 'small') return `<div class="sk-wrap" ${a}>${skRows(4)}</div>`;
    if (kind === 'grid') return `<div class="sk-wrap" ${a}><span class="sk sk-title"></span><div class="sk-grid">${skCards(10)}</div></div>`;
    if (kind === 'cards' || kind === 'artists') return `<div class="grid sk-more${kind === 'artists' ? ' is-round' : ''}" ${a}>${skCards(12)}</div>`; // suite d'une grille : mêmes colonnes que ses cartes
    if (kind === 'home') return `<div class="sk-wrap" ${a}><span class="sk sk-title sk-big"></span>${[0, 1, 2].map(() => `<span class="sk sk-title"></span><div class="sk-shelf">${skCards(6)}</div>`).join('')}</div>`;
    if (kind === 'hero') return `<div class="sk-wrap" ${a}><div class="sk-hero"><span class="sk sk-art"></span><span class="sk-lines"><span class="sk sk-line sk-sub" style="width:18%"></span><span class="sk sk-title sk-big" style="width:60%"></span><span class="sk sk-line" style="width:34%"></span></span></div>${skRows(8)}</div>`;
    return `<div class="sk-wrap" ${a}><span class="sk sk-title"></span>${skRows(10)}</div>`;
  };
  // Sans réseau : la musique gardée sur l'appareil reste écoutable ; session expirée : lien pour se reconnecter
  // (?connexion : la page est alors demandée au serveur, jamais reprise de l'appareil)
  /** Filtre « Disponibles hors ligne » de Bibliothèque › Titres (propre à l'appareil). Sans réseau, la recherche et Titres
   *  cherchent de toute façon sur l'appareil. */
  const deviceOnly = () => store.get('offline-only', false) === true;

  /**
   * Repère de connexion du lecteur (barre du haut). États :
   *   ok          vert, icône seule         internet et serveur MusicAmp joignables
   *   back        vert, « Reconnecté »      retour à la normale (5 s, puis ok)
   *   mode        orange, « Hors ligne »    mode hors ligne choisi (seulement la musique de l'appareil)
   *   no-internet rouge, « Pas d'internet »  l'appareil n'a pas de réseau
   *   no-server   rouge, « Serveur injoignable » internet fonctionne mais MusicAmp ne répond pas
   * Pas de clignotement : un changement venu du réseau ne s'affiche qu'après 15 s sans nouveau changement (un choix de
   * l'utilisateur, le mode hors ligne, s'affiche tout de suite). Un appui explique l'état. À ne pas confondre avec l'état
   * de slskd (site, barre du haut), qui ne concerne que les téléchargements.
   */
  const NetInd = (() => {
    const STABLE_MS = 15000; const BACK_MS = 5000;
    const LOOK = {
      ok: ['fa-wifi', 'player.net_ok', 'player.net_ok_long'],
      back: ['fa-circle-check', 'player.net_back', 'player.net_ok_long'],
      mode: ['fa-circle-down', 'player.net_offline_mode', 'player.net_offline_mode_long'],
      'no-internet': ['fa-plane', 'player.net_no_internet', 'player.net_no_internet_long'],
      'no-server': ['fa-server', 'player.net_no_server', 'player.net_no_server_long']
    };
    let shown = null; let pending = null; let timer = null; let backTimer = null;
    const raw = () => (deviceOnly() ? 'mode' : navigator.onLine === false ? 'no-internet' : !Net.reachable() ? 'no-server' : 'ok');
    function paint(state) {
      const el = $('#net-ind'); if (!el) return;
      const [icon, label, long] = LOOK[state];
      el.hidden = false; el.dataset.state = state;
      el.innerHTML = `<i class="fa-solid ${icon}" aria-hidden="true"></i><span class="net-label">${I18N.t(label)}</span>`;
      el.title = I18N.t(long);
      el.setAttribute('aria-label', I18N.t('player.net_status_x', I18N.t(long)));
      const live = $('#net-live'); if (live && state !== 'ok') live.textContent = I18N.t(long);
    }
    function show(state) {
      const was = shown; shown = state; clearTimeout(backTimer);
      if (state === 'ok' && was && was !== 'ok' && was !== 'back') {
        paint('back'); Journal.add('net_ind', 'back');
        backTimer = setTimeout(() => { if (shown === 'ok') paint('ok'); }, BACK_MS);
        return;
      }
      if (was !== state) Journal.add('net_ind', state);
      paint(state);
    }
    function update() {
      const now = raw();
      if (shown === null || now === 'mode' || (shown === 'mode' && now !== 'mode' && pending === null && !timer)) {
        // premier affichage, ou choix de l'utilisateur : tout de suite
        clearTimeout(timer); timer = null; pending = null; show(now); return;
      }
      if (now === shown) { clearTimeout(timer); timer = null; pending = null; return; } // revenu à l'état affiché : rien ne bouge
      if (now === pending) return; // déjà en attente de stabilité
      pending = now; clearTimeout(timer);
      timer = setTimeout(() => { timer = null; const p = pending; pending = null; if (raw() === p) show(p); else update(); }, STABLE_MS);
    }
    document.addEventListener('click', (e) => { if (e.target.closest('#net-ind') && shown) toast(I18N.t(LOOK[shown === 'back' ? 'ok' : shown][2])); });
    window.addEventListener('musicamp:lang', () => shown && paint(shown));
    return { update, repaint: () => shown && paint(shown), state: () => shown };
  })();
  /** Réglage partagé « Afficher ce qui manque » (albums grisés d'un artiste, morceaux manquants d'un album). */
  const showMissing = () => store.get('show-missing', true) !== false;
  /**
   * Arrivées : un titre ou un album demandé depuis le lecteur met quelques minutes à apparaître dans la bibliothèque
   * (téléchargement, Beets, puis indexation par le serveur multimédia). Tant qu'un téléchargement est en cours ou vient de
   * finir (30 min), les pages concernées (artiste, sortie du catalogue) relisent la bibliothèque toutes les 20 s et se
   * mettent à jour d'elles-mêmes : l'album rejoint ceux qu'on a, le titre redevient une ligne normale qu'on peut écouter.
   */
  const Arrivals = {
    until: 0,
    note() { Arrivals.until = Date.now() + 30 * 60 * 1000; Swr.forget('arrivals'); DlCount.soon(); }, // un téléchargement arrive : pages gardées oubliées
    active: () => Date.now() < Arrivals.until,
    /** Appelle tick() toutes les 20 s tant que la page `seq` est affichée (et seulement pendant une période d'arrivées). */
    watch(seq, tick) {
      let busy = false;
      const h = setInterval(async () => {
        if (seq !== renderSeq) { clearInterval(h); return; }
        if (!Arrivals.active() || busy || document.hidden) return;
        busy = true;
        try { await tick(); } catch (e) { /* hors ligne : au prochain tour */ } finally { busy = false; }
      }, 20000);
    }
  };
  const offlineToggleHtml = () => `<label class="off-only"><input type="checkbox" id="off-only"${deviceOnly() ? ' checked' : ''}> <i class="fa-solid fa-circle-down"></i> ${I18N.t('player.available_offline')}</label>`;
  function bindOfflineToggle(onChange) {
    const cb = $('#off-only'); if (!cb) return;
    cb.addEventListener('change', () => { store.set('offline-only', cb.checked); NetInd.update(); onChange(); });
  }
  const foldTxt = (x) => String(x || '').toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '');
  /** Morceaux de l'appareil qui contiennent tous les mots de `q` (titre, artiste, album). */
  function matchDevice(tracks, q) {
    const words = foldTxt(q).split(/\s+/).filter(Boolean);
    if (!words.length) return tracks;
    return tracks.filter((t) => { const hay = foldTxt(`${t.title} ${t.artist} ${t.album}`); return words.every((w) => hay.includes(w)); });
  }
  const sortDevice = (list, sort) => {
    const by = { artist: (t) => `${t.artist}\u0000${t.album}\u0000${t.title}`, album: (t) => `${t.album}\u0000${t.title}` }[sort] || ((t) => t.title);
    const out = list.slice().sort((a, b) => by(a).localeCompare(by(b), 'fr', { sensitivity: 'base' }));
    return sort === 'title-desc' ? out.reverse() : out;
  };
  const errorHtml = (err) => (err && err.offline
    ? `<div class="off-warn"><i class="fa-solid fa-plane"></i><div><b>${I18N.t('player.no_connection')}</b><p>${I18N.t('player.this_page_needs_the_server_music')} <a href="/player/offline" data-go>${I18N.t('player.on_this_device_2')}</a>, ${I18N.t('player.or')} <a href="/player/library?tab=titres" data-go>${I18N.t('player.its_tracks')}</a> ${I18N.t('player.search_included')}</p></div></div>`
    : err && err.auth
      ? `<div class="off-warn"><i class="fa-solid fa-key"></i><div><b>${I18N.t('player.session_expired')}</b><p><a href="/login?next=%2Fplayer">${I18N.t('player.sign_in_again')}</a></p></div></div>`
      : `<p class="error"><i class="fa-solid fa-triangle-exclamation"></i> ${esc(err.message || err)}</p>`);

  function setTitle(text) { $('#topbar-title').textContent = text || ''; }

  // --- Accueil ---
  /** Pastilles « bibliothèque » de l'accueil (plusieurs profils seulement) : le choix vaut pour cet appareil. */
  function libChipsHtml() {
    if (Lib.list.length < 2) return '';
    const cur = Lib.effective();
    return `<div class="lib-chips" role="tablist" aria-label="${I18N.ta('player.library_played_on_this_device')}">${Lib.list.map((p) => `<button type="button" class="chip${p.id === cur ? ' is-on' : ''}" role="tab" aria-selected="${p.id === cur}" data-lib="${esc(p.id)}" title="${esc(`${p.server}${p.section ? ` · ${p.section}` : ''}`)}">${esc(p.name)}</button>`).join('')}</div>`;
  }
  function switchLibrary(id) {
    if (id === Lib.effective()) return;
    Lib.choose(id === Lib.active ? null : id); // le profil actif du site : on le suit (il pourra changer)
    homeData = null;
    const p = Lib.current();
    toast(`${I18N.t('player.library_x_on_this_device_the', p ? p.name : '')}`);
    go('/player', { replace: location.pathname === '/player' });
    api('/api/player/home').then((d) => { homeData = d; renderSidePlaylists(d.playlists); }).catch(() => renderSidePlaylists([]));
  }
  document.addEventListener('click', (e) => { const b = e.target.closest('[data-lib]'); if (b) switchLibrary(b.dataset.lib); });

  async function viewHome(seq) {
    await libReady;
    view.classList.add('no-hero'); setTitle(''); // la page commence déjà par sa salutation : pas de titre en haut
    view.innerHTML = loading('home');
    const d = homeData = await apiSwr('/api/player/home', seq);
    if (seq !== renderSeq) return;
    if (d.server !== SERVER) { SERVER = d.server; store.set('server', SERVER); }
    renderSidePlaylists(d.playlists);
    const h = new Date().getHours();
    const hello = h < 5 ? I18N.t('player.good_night') : h < 18 ? I18N.t('player.hello') : I18N.t('player.good_evening');
    const nothing = !d.recent.length && !d.played.length && !d.random.length;
    pageTracks = []; pageSource = { label: I18N.t('common.home'), href: '/player' };
    const rows = {
      played: () => shelfHtml(I18N.t('player.recently_played'), d.played.map(cardHtml.album).join(''), '/player/library?tab=albums&sort=played', 'played'),
      playlists: () => shelfHtml(I18N.t('common.your_playlists'), d.playlists.slice(0, 20).map(cardHtml.playlist).join(''), '/player/library?tab=playlists', 'playlists'),
      recent: () => shelfHtml(I18N.t('player.recently_added'), d.recent.map(cardHtml.album).join(''), '/player/library?tab=albums&sort=recent', 'recent'),
      random: () => shelfHtml(I18N.t('player.rediscover'), d.random.map(cardHtml.album).join(''), '/player/rediscover', 'random'),
      reco: () => `<div id="home-reco">${discoverySkeleton()}</div>`, news: () => '<div id="home-news"></div>', latest: () => `<div id="home-latest">${latestFrame(rowSkeleton())}</div>`, yearago: () => '<div id="home-yearago"></div>',
      mixstyle: () => '<div id="home-mixstyle"></div>', mixenergy: () => '<div id="home-mixenergy"></div>'
    };
    const shown = homeRows().filter(([id]) => rowShown(id));
    // Récap de l'année : bannière du 1er décembre au 15 janvier, qu'on peut fermer (on le retrouve dans les statistiques)
    const rs = recapSeason(); const nowD = new Date();
    const recapBanner = rs && !(nowD.getMonth() === 0 && nowD.getDate() > 15) && !store.get(`recap-closed-${rs}`, false)
      ? `<div class="recap-banner"><a class="recap-link" data-go href="/player/recap/${rs}"><i class="fa-solid fa-gift"></i><span><b>${I18N.t('player.your_x_recap_is_ready', rs)}</b><small>${I18N.t('player.your_year_in_music_in_a')}</small></span><i class="fa-solid fa-chevron-right"></i></a><button type="button" class="recap-close" data-recap-close="${rs}" aria-label="${I18N.ta('player.close_the_recap_stays_in_your')}" title="${I18N.ta('player.close_the_recap_stays_in_your_2')}"><i class="fa-solid fa-xmark"></i></button></div>` : '';
    view.innerHTML = `<div class="home-head"><h1 class="greeting">${hello}</h1>${shown.length && !nothing ? CardSize.html('home') : ''}</div>${recapBanner}${libChipsHtml()}
      ${nothing ? `<p class="empty">${I18N.t('player.no_album_found_in_your_x', esc(d.label))}</p>` : ''}
      ${shown.map(([id]) => rows[id]()).join('')}
      ${!shown.length ? `<p class="empty home-empty">${I18N.t('player.minimal_home_all_rows_are_hidden')} <button type="button" class="chip" data-home-all>${I18N.t('player.show_all')}</button></p>` : ''}`;
    renderPlayState();
    CardSize.bind();
    homeExtras(seq);
    // Tutoriel du lecteur (js/tutorial.js) : ouvert tout seul à la première ouverture, ou demandé (?visite)
    if (new URLSearchParams(location.search).has('visite')) { history.replaceState(null, '', '/player'); setTimeout(() => window.Tutorial?.start('player'), 500); }
    else window.dispatchEvent(new CustomEvent('page-loaded', { detail: { path: '/player' } }));
  }

  /** Pourquoi cet artiste ou ce titre est proposé (src/discovery.js) : proche d'une écoute récente, d'un ancien favori, d'un titre aimé, ou dans un style préféré. */
  const discoWhy = (x) => (x.why === 'track' ? I18N.t('player.disco_because_track_x', x.because) : I18N.t({ loved: 'player.disco_because_loved_x', liked: 'player.disco_because_liked_x', style: 'player.disco_because_style_x', own: 'player.disco_because_own', feed: x.because ? 'player.disco_because_feed_x' : 'player.disco_because_feed' }[x.kind] || 'player.disco_because_artist_x', x.because));
  /** Date de sortie en entier : « 12 déc. 2026 ». */
  const fmtReleased = (d) => { const t = Date.parse(d || ''); return t ? I18N.date(t, { day: 'numeric', month: 'short', year: 'numeric' }) : ''; };
  const fmtRelease = (d) => { const t = Date.parse(d || ''); return t ? I18N.date(t, { day: 'numeric', month: 'short' }) : ''; };

  /**
   * Rangées de l'accueil, chacune masquable (⚙ › Accueil, ou « … » à côté de son titre). Réglage partagé entre appareils.
   * Les trois dernières partent du journal des écoutes et sont chargées après le reste de la page.
   */
  const HOME_ROWS = [['played', I18N.t('player.recently_played')], ['reco', I18N.t('player.recommended_for_you')], ['playlists', I18N.t('common.your_playlists')], ['news', I18N.t('player.new_from_your_artists')], ['latest', I18N.t('player.latest_releases')],
    ['recent', I18N.t('player.recently_added')], ['mixstyle', I18N.t('player.your_mixes')], ['mixenergy', I18N.t('player.by_energy')], ['yearago', I18N.t('player.a_year_ago_you_were_listening')], ['random', I18N.t('player.rediscover')]];
  const homeHidden = () => store.get('home-hidden', []);
  /** Rangées dans l'ordre choisi (⚙ › Accueil, on les fait glisser) ; une rangée nouvelle se place à sa place par défaut. */
  function homeRows() {
    const order = store.get('home-order', []);
    const known = HOME_ROWS.filter(([id]) => order.includes(id)).sort((a, b) => order.indexOf(a[0]) - order.indexOf(b[0]));
    return [...known, ...HOME_ROWS.filter(([id]) => !order.includes(id))];
  }
  function setHomeOrder(ids) {
    Prefs.set('homeOrder', ids); store.set('home-order', ids);
    if (location.pathname === '/player' || location.pathname === '/player/') render(false);
  }
  const rowShown = (id) => !homeHidden().includes(id);
  function setHomeHidden(list) {
    Prefs.set('homeHidden', list); store.set('home-hidden', list);
    if (location.pathname === '/player' || location.pathname === '/player/') render(false);
    if (!$('#settings').hidden) paintHomeRows();
  }
  function paintHomeRows() {
    const box = $('#set-home'); if (!box) return;
    box.innerHTML = homeRows().map(([id, label], i) => `<div class="set-row home-row" data-home-i="${i}"><button type="button" class="q-drag home-drag" data-home-drag="${i}" aria-label="${I18N.ta('player.move_x', esc(label))}" title="${I18N.ta('player.drag_to_move')}"><i class="fa-solid fa-grip-lines"></i></button><div class="home-row-label"><b>${esc(label)}</b></div>
      <label class="switch"><input type="checkbox" role="switch" data-home-row="${id}" ${rowShown(id) ? 'checked' : ''}><span class="switch-track"><span class="switch-knob"></span></span></label></div>`).join('')
      + `<div class="set-home-actions"><button type="button" class="chip" data-home-minimal><i class="fa-solid fa-minimize"></i> ${I18N.t('player.minimal_home')}</button><button type="button" class="chip" data-home-all><i class="fa-solid fa-maximize"></i> ${I18N.t('player.show_all')}</button></div>`;
  }
  // Réordonner les rangées : on fait glisser la poignée (souris ou doigt), comme dans la file d'attente
  document.addEventListener('pointerdown', (e) => {
    const handle = e.target.closest('[data-home-drag]');
    if (!handle) return;
    e.preventDefault();
    const row = handle.closest('.home-row'); const rows = $$('#set-home .home-row'); const from = Number(handle.dataset.homeDrag);
    const h = row.offsetHeight; const startY = e.clientY; let to = from;
    row.classList.add('is-dragging'); handle.setPointerCapture(e.pointerId);
    const move = (ev) => {
      const dy = ev.clientY - startY; row.style.transform = `translateY(${dy}px)`;
      to = Math.max(0, Math.min(rows.length - 1, from + Math.round(dy / h)));
      rows.forEach((r, q) => { if (r === row) return; r.style.transform = (from < q && q <= to) ? `translateY(${-h}px)` : (to <= q && q < from) ? `translateY(${h}px)` : ''; });
    };
    const up = () => {
      handle.removeEventListener('pointermove', move); handle.removeEventListener('pointerup', up); handle.removeEventListener('pointercancel', up);
      const ids = homeRows().map(([id]) => id);
      if (to !== from) { const [x] = ids.splice(from, 1); ids.splice(to, 0, x); setHomeOrder(ids); }
      paintHomeRows();
    };
    handle.addEventListener('pointermove', move); handle.addEventListener('pointerup', up); handle.addEventListener('pointercancel', up);
  });
  document.addEventListener('change', (e) => {
    const r = e.target.closest('[data-home-row]'); if (!r) return;
    const set = new Set(homeHidden()); if (r.checked) set.delete(r.dataset.homeRow); else set.add(r.dataset.homeRow);
    setHomeHidden([...set]);
  });
  document.addEventListener('click', (e) => {
    if (e.target.closest('[data-home-minimal]')) { setHomeHidden(HOME_ROWS.map(([id]) => id).filter((id) => id !== 'playlists')); toast(I18N.t('player.minimal_home_only_your_playlists_remain')); return; }
    if (e.target.closest('[data-home-all]')) { setHomeHidden([]); return; }
    const b = e.target.closest('[data-row-more]'); if (!b) return;
    e.stopPropagation();
    const id = b.dataset.rowMore; const label = (HOME_ROWS.find(([k]) => k === id) || [])[1] || '';
    setTimeout(() => openMenu(b, [ // après les autres gestionnaires du clic (l'un d'eux referme les menus)
      ...((id === 'mixstyle' || id === 'mixenergy') ? [{ icon: 'fa-plus', label: I18N.t('player.new_mix_2'), href: '/player/custom?mix=new' }] : []),
      ...((id === 'mixstyle' || id === 'mixenergy') && mixHiddenCount ? [{ icon: 'fa-eye', label: `${I18N.t('player.show_hidden_mixes_x', mixHiddenCount)}`, run: async () => { try { await post(withProfile('/api/player/mixes/hidden'), { id: '*', hidden: false }); render(false); } catch (err) { toast(err.message); } } }] : []),
      { icon: 'fa-eye-slash', label: I18N.t('player.hide_this_row'), run: () => { setHomeHidden([...homeHidden(), id]); toast(tx('player.x_hidden_home_to_bring_it', tx(label))); } },
      { icon: 'fa-sliders', label: I18N.t('player.choose_rows'), run: () => openSettings('home') }
    ]), 0);
  });
  async function homeExtras(seq) {
    const fill = async (row, url, build) => {
      const box = $(`#home-${row}`); if (!box || !rowShown(row)) return;
      let d; try { d = await api(url); } catch (e) { return; }
      if (seq !== renderSeq || !box.isConnected) return;
      box.outerHTML = build(d) || '';
    };
    const tracksRow = (row, title, more = '') => (d) => {
      if (!d.tracks || !d.tracks.length) return '';
      const start = pageTracks.length; pageTracks = pageTracks.concat(d.tracks);
      return shelfHtml(title, d.tracks.map((t, k) => cardHtml.track(t, start + k)).join(''), more, row);
    };
    await Promise.all([
      discoveryRow(seq),
      // « À redécouvrir » : les titres recommandés de la bibliothèque se glissent entre les albums déjà affichés
      rowShown('random') && api(withProfile(`/api/player/home/recommended?mode=${recoMode()}`)).then((d) => {
        const shelf = $('[data-row="random"] .shelf'); if (seq !== renderSeq || !shelf || !d.tracks || !d.tracks.length) return;
        const start = pageTracks.length; pageTracks = pageTracks.concat(d.tracks);
        const cards = d.tracks.map((t, k) => cardHtml.track(t, start + k)); const albums = [...shelf.children];
        const moved = shelf.scrollLeft > 0; // rangée déjà parcourue : les titres vont au bout, rien ne bouge sous le doigt
        cards.forEach((html, k) => { if (albums[k] && !moved) albums[k].insertAdjacentHTML('beforebegin', html); else shelf.insertAdjacentHTML('beforeend', html); });
        if (!moved) shelf.scrollLeft = 0;
        markCurrent();
      }).catch(() => {}),
      fill('yearago', '/api/player/home/year-ago', tracksRow('yearago', I18N.t('player.a_year_ago_you_were_listening'))),
      (rowShown('mixstyle') || rowShown('mixenergy')) && api(withProfile('/api/player/home/mixes')).then((d) => {
        if (seq !== renderSeq) return;
        const put = (row, title, list, extra = '', more = '') => { const box = $(`#home-${row}`); if (box && box.isConnected) box.outerHTML = (list && list.length) || extra ? shelfHtml(title, list.map(cardHtml.mix).join('') + extra, more, row) : ''; };
        mixHiddenCount = d.hiddenCount || 0;
        // Tes mixes : les tiens d'abord, puis ceux par style, et « Nouveau mix » au bout
        if (rowShown('mixstyle')) put('mixstyle', I18N.t('player.your_mixes'), [...(d.custom || []), ...(d.styles || [])], cardHtml.newMix(), '/player/mixes');
        if (rowShown('mixenergy')) put('mixenergy', I18N.t('player.by_energy'), d.energies, '', '/player/mixes');
      }).catch(() => {}),
      fill('news', '/api/player/home/new-releases', (d) => (d.albums && d.albums.length ? shelfHtml(I18N.t('player.new_from_your_artists'), d.albums.map(cardHtml.release).join(''), '/player/new-releases', 'news') : '')),
      // « Dernières sorties » : dans les genres qu'on écoute (tous, tant qu'on ne les connaît pas)
      latestRow(seq)
    ]);
    renderPlayState();
  }

  /** Rangée de l'accueil sans ses cartes (« Recommandés pour toi », « Dernières sorties ») : le même titre et les mêmes liens, autour de `inner`. */
  const rowFrame = (row, title, href, inner) => `<section class="section" data-row="${row}"><div class="section-head"><h2>${title}</h2><span class="section-tools"><a data-go href="${href}">${I18N.t('player.show_all')}</a><button type="button" class="row-more" data-row-more="${row}" aria-label="${I18N.ta('player.row_options')}" title="${I18N.ta('player.row_options')}"><i class="fa-solid fa-ellipsis"></i></button></span></div>${inner}</section>`;
  const discoveryFrame = (inner) => rowFrame('reco', I18N.t('player.recommended_for_you'), '/player/recommended', inner);
  const latestFrame = (inner) => rowFrame('latest', I18N.t('player.latest_releases'), '/player/releases?genre=mine', inner);
  /** Squelette d'une de ces rangées : même place et même taille de cartes que la vraie, rien ne bouge quand elle arrive. `note` : la première liste, longue à faire. */
  const rowSkeleton = (note = '') => `${note ? `<p class="muted disco-state">${note}</p>` : ''}<div class="shelf disco-sk" role="status" aria-busy="true" aria-label="${I18N.ta('common.loading')}">${skCards(10)}</div>`;
  const discoverySkeleton = (note = '') => discoveryFrame(rowSkeleton(note));
  /** Rangée « Dernières sorties ». Toute première fois, la liste se construit (une demi-minute par genre) : squelette et avancement, puis les cartes dès qu'il y a de quoi remplir la rangée. */
  async function latestRow(seq) {
    const box = $('#home-latest'); if (!box || !rowShown('latest')) return; const gone = () => seq !== renderSeq || !box.isConnected;
    const say = (icon, text) => { box.innerHTML = latestFrame(`<p class="muted disco-state"><i class="fa-solid ${icon}"></i> ${text}</p>`); };
    let d = null;
    for (let k = 0, lost = 0; k < 75; k++) {
      try { d = await api(withProfile('/api/player/releases?genre=mine&limit=24')); lost = 0; } catch (e) { if (gone()) return; if (!d || ++lost > 1) return say('fa-triangle-exclamation', I18N.t('player.releases_error_x', esc(e.message))); }
      if (gone()) return; if (!d.busy || d.items.length >= 24) break;
      const text = I18N.t('player.releases_busy_x', d.busy.percent); const note = $('.disco-state', box); if (note) note.textContent = text; else box.innerHTML = latestFrame(rowSkeleton(text));
      await new Promise((res) => setTimeout(res, 4000)); if (gone()) return;
    }
    if (!d.items.length) return say('fa-circle-info', I18N.t('player.releases_none'));
    const items = d.items.map(Online.fromLatest); box.outerHTML = shelfHtml(I18N.t('player.latest_releases'), items.map(cardHtml.discoAlbum).join(''), `/player/releases${d.genre === 'mine' ? '?genre=mine' : ''}`, 'latest');
    const shelf = $('[data-row="latest"] .shelf'); if (shelf) { shelf.setAttribute('data-on-list', ''); Online.followReco(shelf, items, seq); }
  }
  /** Rangée « Recommandés pour toi » : titres qu'on n'a pas, et une sortie récente de ses artistes tous les trois titres. */
  async function discoveryRow(seq, tries = 0) {
    const box = $('#home-reco'); if (!box || !rowShown('reco')) return;
    // Rien à montrer : la rangée reste, avec la raison (pas assez d'écoutes, source injoignable) et le lien vers sa page
    const say = (icon, text) => { box.innerHTML = discoveryFrame(`<p class="muted disco-state"><i class="fa-solid ${icon}"></i> ${text}</p>`); };
    let d; try { d = await api(withProfile('/api/player/discovery')); } catch (e) { if (seq === renderSeq && box.isConnected) say('fa-triangle-exclamation', esc(I18N.t('player.disco_error_x', e.message))); return; }
    if (seq !== renderSeq || !box.isConnected) return;
    if (d.building && !d.tracks.length && !(d.albums || []).length) { // première fois : la rangée se remplit quand la liste est prête
      if (!tries) box.innerHTML = discoverySkeleton(I18N.t('player.disco_first_time'));
      if (tries < 100) setTimeout(() => { if (seq === renderSeq) discoveryRow(seq, tries + 1); }, 6000);
      return;
    }
    // Titres et albums mêlés : un album ou un EP tous les deux titres, jamais deux fois le même artiste à la suite
    const tr = d.tracks.slice(0, 16).map(Online.fromDiscovery); const al = (d.albums || []).filter((a) => !a.spare).slice(0, 10).map(Online.fromAlbum); const items = [];
    while (tr.length || al.length) {
      const last = items.slice(-2).map((x) => x.artist); const from = al.length && (items.length % 3 === 0 || !tr.length) ? al : tr; if (!from.length) break;
      const k = from.findIndex((x) => !last.includes(x.artist)); items.push(from.splice(Math.max(0, k), 1)[0]);
    }
    const news = (d.releases || []).slice(0, 6).map(Online.fromRelease);
    const cards = items.map((x) => (x.type === 'album' ? cardHtml.discoAlbum(x) : cardHtml.disco(x))); news.forEach((a, k) => cards.splice(Math.min(cards.length, k * 4 + 3), 0, cardHtml.discoAlbum(a)));
    if (!cards.length) { if (d.error) say('fa-triangle-exclamation', esc(I18N.t('player.disco_error_x', d.error))); else say('fa-circle-info', I18N.t(d.empty ? 'player.not_enough_plays_yet_to_recommend' : 'player.disco_nothing')); return; }
    box.outerHTML = shelfHtml(I18N.t('player.recommended_for_you'), cards.join(''), '/player/recommended', 'reco');
    const shelf = $('[data-row="reco"] .shelf'); if (shelf) { shelf.setAttribute('data-on-list', ''); Online.followReco(shelf, [...items, ...news], seq); shelf._pool = [...d.tracks.slice(16).map(Online.fromDiscovery), ...(d.albums || []).filter((a) => !a.spare).slice(10).map(Online.fromAlbum), ...(d.albums || []).filter((a) => a.spare).map(Online.fromAlbum)]; }
  }

  /**
   * « Nouveautés de tes artistes », tout afficher : 6 mois de sorties pour davantage d'artistes, avec des filtres
   * (texte, type, style, artiste, période, seulement celles qu'on n'a pas). Filtres appliqués sur la page, sans recharger.
   */
  /**
   * Liste déroulante avec champ de recherche, comme le mode électro et la recherche avancée du site : le <select> reste
   * la source des valeurs (masqué) ; un bouton ouvre un panneau « recherche + liste » (groupes <optgroup> gardés).
   * refresh() après avoir changé les options du <select>.
   */
  function nfCombo(select) {
    const fold = (x) => String(x || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
    const MAX_SHOWN = 200;
    select.hidden = true; select.tabIndex = -1;
    const box = document.createElement('div'); box.className = 'nf-combo-box';
    box.innerHTML = `<div class="nf-combo-row"><button type="button" class="nf-combo" aria-haspopup="listbox" aria-expanded="false"><span></span><i class="fa-solid fa-chevron-down"></i></button>
      <button type="button" class="nf-combo-clear" aria-label="${I18N.ta('common.reset_this_filter')}" title="${I18N.ta('common.reset')}" hidden><i class="fa-solid fa-xmark"></i></button></div>
      <div class="nf-combo-panel" hidden><input type="search" autocomplete="off" placeholder="${I18N.ta('player.search_2')}" aria-label="${I18N.ta('common.search_the_list')}"><ul role="listbox"></ul></div>`;
    select.after(box);
    const btn = box.querySelector('.nf-combo'); const clear = box.querySelector('.nf-combo-clear');
    const panel = box.querySelector('.nf-combo-panel'); const search = panel.querySelector('input'); const ul = panel.querySelector('ul');
    let shown = []; let active = 0;
    const refresh = () => {
      btn.firstElementChild.textContent = (select.selectedOptions[0] || select.options[0] || {}).text || '';
      clear.hidden = !select.value;
    };
    const render = () => {
      const want = fold(search.value.trim());
      shown = []; let html = ''; let more = 0;
      const add = (o) => { if (want && !fold(o.text).includes(want)) return ''; if (shown.length >= MAX_SHOWN) { more++; return ''; } shown.push(o); return `<li role="option" data-i="${shown.length - 1}" class="lvl-${o.dataset.lvl || (o.parentElement.tagName === 'OPTGROUP' ? 1 : 0)}${o.value === select.value ? ' is-sel' : ''}">${esc(o.text)}</li>`; };
      for (const el of select.children) {
        if (el.tagName === 'OPTGROUP') { const inner = [...el.children].map(add).join(''); if (inner) html += `<li class="nf-combo-group" role="presentation">${esc(el.label)}</li>${inner}`; }
        else html += add(el);
      }
      ul.innerHTML = html || `<li class="nf-combo-empty">${I18N.t('common.no_results')}</li>`;
      if (more) ul.insertAdjacentHTML('beforeend', `<li class="nf-combo-empty">${I18N.t('common.x_more_refine_your_search', more)}</li>`);
      active = want ? 0 : Math.max(0, shown.findIndex((o) => o.value === select.value)); light();
    };
    const light = () => ul.querySelectorAll('[data-i]').forEach((li) => { const on = Number(li.dataset.i) === active; li.classList.toggle('is-on', on); if (on) li.scrollIntoView({ block: 'nearest' }); });
    const close = () => { panel.hidden = true; btn.setAttribute('aria-expanded', 'false'); };
    const open = () => { document.querySelectorAll('.nf-combo-panel:not([hidden])').forEach((p) => { p.hidden = true; }); search.value = ''; render(); panel.hidden = false; btn.setAttribute('aria-expanded', 'true'); search.focus(); };
    const choose = (i) => { const o = shown[i]; if (!o) return; close(); if (select.value !== o.value) { select.value = o.value; select.dispatchEvent(new Event('change', { bubbles: true })); } refresh(); btn.focus(); };
    btn.addEventListener('click', () => (panel.hidden ? open() : close()));
    clear.addEventListener('click', () => { select.value = ''; select.dispatchEvent(new Event('change', { bubbles: true })); refresh(); });
    search.addEventListener('input', render);
    search.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowDown') { e.preventDefault(); active = Math.min(active + 1, shown.length - 1); light(); }
      else if (e.key === 'ArrowUp') { e.preventDefault(); active = Math.max(active - 1, 0); light(); }
      else if (e.key === 'Enter') { e.preventDefault(); choose(active); }
      else if (e.key === 'Escape') { close(); btn.focus(); }
    });
    ul.addEventListener('mousedown', (e) => e.preventDefault()); // garder le focus dans le champ
    ul.addEventListener('click', (e) => { const li = e.target.closest('[data-i]'); if (li) choose(Number(li.dataset.i)); });
    const outside = (e) => { if (!box.isConnected) { document.removeEventListener('click', outside); return; } if (!box.contains(e.target)) close(); };
    document.addEventListener('click', outside);
    refresh();
    return { refresh };
  }

  // Mêmes classes que les boutons de l'accueil du site (public/views/home.html) : les thèmes et le style Apple les
  // reconnaissent (.filter-btn, .source-btn, bg-slate-8…, border-teal-5…) ; l'apparence de base est dans player.css (.nf-btn)
  const HOME_BTN = {
    filterOn: 'nf-btn is-full filter-btn bg-teal-600 text-onacc',
    filterOff: 'nf-btn is-off filter-btn bg-slate-800 text-slate-400 border border-slate-700/60',
    srcOn: 'nf-btn is-tint source-btn bg-teal-600/20 text-teal-300 border-teal-500/60',
    srcOff: 'nf-btn is-off is-dim source-btn bg-slate-800 text-slate-500 border-slate-700/60',
    allOn: 'nf-btn is-full source-btn bg-teal-600 text-onacc border-teal-600',
    allOff: 'nf-btn is-off source-btn bg-slate-800 text-slate-300 border-slate-600'
  };

  /** En haut des deux pages de sorties : celles de ses artistes, ou toutes. */
  const releasesSwitch = (on) => `<div class="rel-switch">${[['mine', '/player/new-releases', I18N.t('player.releases_mine')], ['all', '/player/releases', I18N.t('player.releases_all')]].map(([id, href, label]) => `<a class="chip${id === on ? ' is-on' : ''}" data-go href="${href}"${id === on ? ' aria-current="page"' : ''}>${label}</a>`).join('')}</div>`;
  /**
   * « Dernières sorties » (/player/releases?genre=116) : tout ce qui vient de sortir (Deezer), par genre, les genres qu'on écoute d'abord. Mêmes
   * cartes que les recommandations : la page de l'album au clic, « … » pour télécharger, l'état de ce qu'on a déjà ou qu'on télécharge.
   */
  let relGenres = []; // boutons des genres, gardés d'une visite à l'autre : ils restent en place pendant le chargement
  async function viewReleases(seq) {
    view.classList.add('no-hero'); setTitle(I18N.t('player.latest_releases')); const quiet = quietSeq && quietSeq === renderSeq; const same = loading('grid');
    const asked = new URLSearchParams(location.search).get('genre'); const genre = asked === 'mine' ? 'mine' : Number(asked) || 0;
    const load = (index) => api(withProfile(`/api/player/releases?genre=${genre}&index=${index}`));
    const head = (genres) => `<h1 class="greeting">${I18N.t('player.latest_releases')}</h1>${releasesSwitch('all')}
      ${genres.length ? `<div class="rel-genres" role="navigation" aria-label="${I18N.ta('player.filter_by_genre')}">${[...(genres.some((g) => g.mine) ? [{ id: 'mine', name: I18N.t('player.your_genres') }] : []), { id: 0, name: I18N.t('player.all_genres') }, ...genres].map((g) => `<a class="chip${g.id === genre ? ' is-on' : ''}" data-go href="/player/releases${g.id ? `?genre=${g.id}` : ''}"${g.id === genre ? ' aria-current="true"' : ''}>${esc(g.name)}</a>`).join('')}</div>` : ''}`;
    // Squelette : la vraie page (titre, genres), avec des cartes grises à la place des sorties
    const skGrid = `<div class="grid disco-sk" role="status" aria-busy="true" aria-label="${I18N.ta('common.loading')}">${skCards(18)}</div>`;
    const skChips = `<div class="rel-genres" aria-hidden="true">${Array.from({ length: 24 }, (_, i) => `<span class="sk sk-chip" style="width:${64 + ((i * 37) % 74)}px"></span>`).join('')}</div>`;
    const centre = () => { const bar = $('.rel-genres'); const on = bar && $('.is-on', bar); if (on) bar.scrollLeft = Math.max(0, on.offsetLeft - bar.clientWidth / 2 + on.offsetWidth / 2); };
    view.innerHTML = quiet ? same : `${head(relGenres)}${relGenres.length ? '' : skChips}${skGrid}`; centre();
    let d; try { d = await load(0); } catch (e) { if (seq === renderSeq) view.innerHTML = `${head([])}<p class="empty">${I18N.t('player.releases_error_x', esc(e.message))}</p>`; return; }
    if (seq !== renderSeq) return;
    relGenres = d.genres || [];
    const busyHtml = () => `<p class="muted rel-busy" role="status"><i class="fa-solid fa-circle-notch fa-spin" aria-hidden="true"></i> <span>${I18N.t('player.releases_busy_x', d.busy.percent)}</span></p>`;
    const wait = d.busy; // premier passage dans ce genre : le début de la liste dès qu'il y a de quoi remplir la page, le reste une fois la recherche finie
    if (wait) {
      view.innerHTML = `${head(d.genres || [])}${busyHtml()}<div id="rel-body">${skGrid}</div>`; centre(); let shown = false; let fails = 0;
      while (d.busy) {
        if (!shown && d.items.length >= 24) { shown = true; const early = d.items.map(Online.fromLatest); const body = $('#rel-body'); body.innerHTML = `<div class="grid" data-on-list>${early.map(cardHtml.discoAlbum).join('')}</div>`; Online.followReco(body.firstElementChild, early, seq); }
        await new Promise((r) => setTimeout(r, 2500)); if (seq !== renderSeq) return;
        try { d = await load(0); fails = 0; } catch (e) { if (++fails < 4) continue; if (seq === renderSeq) view.innerHTML = `${head(d.genres || [])}<p class="empty">${I18N.t('player.releases_error_x', esc(e.message))}</p>`; return; }
        if (seq !== renderSeq) return; const label = $('.rel-busy span'); if (label && d.busy) label.textContent = I18N.t('player.releases_busy_x', d.busy.percent);
      }
    }
    const known = new Set(); const toItems = (l) => l.filter((x) => !known.has(x.id) && known.add(x.id)).map(Online.fromLatest);
    const items = toItems(d.items); const top = wait ? $('#main').scrollTop : 0;
    view.innerHTML = `${head(d.genres || [])}${items.length ? `<div class="grid" id="rel-grid" data-on-list>${items.map(cardHtml.discoAlbum).join('')}</div><div class="disco-more" id="rel-more"></div>` : `<p class="empty">${I18N.t('player.releases_none')}</p>`}`;
    if (top) $('#main').scrollTop = top;
    centre();
    const grid = $('#rel-grid'); if (!grid) return;
    Online.followReco(grid, items, seq);
    const more = $('#rel-more'); let next = d.next;
    const paint = (busy) => { more.innerHTML = next == null ? '' : `<button type="button" class="chip"${busy ? ' disabled' : ''}><i class="fa-solid ${busy ? 'fa-circle-notch fa-spin' : 'fa-chevron-down'}"></i> ${I18N.t('player.show_more')}</button>`; };
    paint();
    more.addEventListener('click', async (e) => {
      if (!e.target.closest('button')) return; paint(true);
      try { const r = await load(next); if (seq !== renderSeq) return; next = r.next; Online.append(grid, toItems(r.items)); } catch (err) { toast(err.message); }
      if (seq === renderSeq) paint();
    });
  }
  async function viewNews(seq) {
    view.classList.add('no-hero'); setTitle(I18N.t('player.new_from_your_artists'));
    view.innerHTML = loading('grid');
    let d = await api('/api/player/home/new-releases?full=1');
    if (seq !== renderSeq) return;
    let albums = d.albums || []; let genres = d.genres || {};
    const artistsOf = () => [...new Set(albums.map((a) => a.artist))].sort((a, b) => a.localeCompare(b, 'fr', { sensitivity: 'base' }));
    // Styles : larges (Deezer, et la famille des sorties Beatport) puis précis (Beatport), en deux groupes
    const genreIdsOf = () => [...new Set(albums.flatMap((a) => a.styles || []).filter((g) => genres[g]))].sort((a, b) => genres[a].localeCompare(genres[b], 'fr'));
    // Plusieurs styles possibles (OU), comme le mode électro : styles larges, puis chaque genre Beatport avec ses sous-genres
    const genreOptions = () => {
      const ids = genreIdsOf().filter((g) => !f.genres.includes(g));
      const opt = (g, label, lvl = 1) => `<option value="${esc(g)}" data-lvl="${lvl}">${esc(label)}</option>`;
      const wide = ids.filter((g) => !g.startsWith('bp')).map((g) => opt(g, genres[g])).join('');
      const bpGenres = [...new Set(genreIdsOf().filter((g) => g.startsWith('bp')).map((g) => (g.startsWith('bpsub:') ? g.slice(6).split('|')[0] : g.slice(3))))].sort((a, b) => a.localeCompare(b, 'fr'));
      const groups = bpGenres.map((name) => {
        const inner = [ids.includes(`bp:${name}`) ? opt(`bp:${name}`, `${I18N.t('player.x_all', name)}`) : '', ...ids.filter((g) => g.startsWith(`bpsub:${name}|`)).map((g) => opt(g, genres[g], 2))].join('');
        return inner ? `<optgroup label="${esc(name)}">${inner}</optgroup>` : '';
      }).join('');
      return `<option value="">${f.genres.length ? I18N.t('player.add_a_style_2') : I18N.t('player.all_styles')}</option>${groups ? `<optgroup label="${I18N.ta('player.styles')}">${wide}</optgroup>${groups}` : wide}`;
    };
    let genreCombo = null; let artistCombo = null;
    const paintGenreChips = () => {
      $('#news-genre-chips').innerHTML = f.genres.map((g) => `<button type="button" class="${HOME_BTN.srcOn}" data-rm-genre="${esc(g)}" title="${I18N.ta('player.remove_this_style')}">${esc(g.startsWith('bpsub:') ? `${g.slice(6).split('|')[0]} › ${genres[g]}` : genres[g] || g)} <i class="fa-solid fa-xmark"></i></button>`).join('');
      const sel = $('#news-genre'); sel.innerHTML = genreOptions(); sel.value = '';
      if (genreCombo) genreCombo.refresh();
    };
    const artistOptions = () => `<option value="">${I18N.t('player.all_artists')}</option>${artistsOf().map((a) => `<option>${esc(a)}</option>`).join('')}`;
    const SOURCES = [['deezer', I18N.t('common.deezer')], ['beatport', I18N.t('common.beatport')]];
    const DEFAULTS = () => ({ q: '', type: '', genres: [], artist: '', months: 6, since: '', missing: false, sources: SOURCES.map(([k]) => k), bpmMin: 0, bpmMax: 0, bpmStrict: true, sort: 'date' });
    const f = DEFAULTS();
    const PERIODS = [[1, I18N.t('player.last_month')], [3, I18N.t('player.last_x_months', 3)], [6, I18N.t('player.last_x_months', 6)], [12, I18N.t('player.last_year')], [24, I18N.t('player.last_2_years')], [0, I18N.t('player.since')]];
    const TYPES = [['', I18N.t('player.all')], ['album', I18N.t('common.albums')], ['ep', I18N.t('common.ep')], ['single', I18N.t('player.singles')]];
    view.innerHTML = `<h1 class="greeting">${I18N.t('player.new_from_your_artists')}</h1>${releasesSwitch('mine')}
      <div class="searchbox news-sb"><i class="fa-solid fa-magnifying-glass"></i><input type="search" id="news-q" placeholder="${I18N.ta('player.title_or_artist')}" autocomplete="off" aria-label="${I18N.ta('player.filter_by_title_or_artist')}"></div>
      <details class="news-panel" id="news-panel"${isPhone() ? '' : ' open'}>
        <summary><i class="fa-solid fa-sliders"></i> ${I18N.t('player.filters_and_sorting')} <span class="news-active" id="news-active"></span></summary>
        <div class="news-grid-f">
          ${d.beatport ? `<div class="nf nf-wide"><span class="nf-label">${I18N.t('player.sources')}</span><div class="nf-btns" id="news-sources" role="group" aria-label="${I18N.ta('player.sources')}">
            <button type="button" class="${HOME_BTN.allOn}" data-src="all" aria-pressed="true"><i class="fa-solid fa-layer-group"></i><span>${I18N.t('common.all_2')}</span></button><span class="nf-sep" aria-hidden="true"></span>
            ${SOURCES.map(([k, l]) => `<button type="button" class="${HOME_BTN.srcOn}" data-src="${k}" aria-pressed="true"><i class="fa-solid fa-check"></i><span>${l}</span></button>`).join('')}</div></div>` : ''}
          <div class="nf nf-wide"><span class="nf-label">${I18N.t('common.type')}</span>
            <div class="nf-btns" id="news-type">${TYPES.map(([k, l]) => `<button type="button" class="${k ? HOME_BTN.filterOff : HOME_BTN.filterOn}" data-type="${k}">${l}</button>`).join('')}</div></div>
          <div class="nf"><span class="nf-label">${I18N.t('common.style')} <span class="nf-hint">· ${I18N.t('common.several_possible_or')}</span></span><select id="news-genre" aria-label="${I18N.ta('player.add_a_style')}">${genreOptions()}</select><div class="nf-btns nf-chips" id="news-genre-chips"></div></div>
          <div class="nf"><span class="nf-label">${I18N.t('common.artist')}</span><select id="news-artist" aria-label="${I18N.ta('common.artist')}">${artistOptions()}</select></div>
          <div class="nf"><span class="nf-label">${I18N.t('common.bpm')} <span class="nf-hint" id="news-bpm-hint"></span></span>
            <div class="nf-range"><input type="number" id="news-bpm-min" min="40" max="250" inputmode="numeric" placeholder="${I18N.ta('common.from')}" aria-label="${I18N.ta('common.minimum_bpm')}"><span>–</span><input type="number" id="news-bpm-max" min="40" max="250" inputmode="numeric" placeholder="${I18N.ta('common.to_upper')}" aria-label="${I18N.ta('common.maximum_bpm')}"></div></div>
          <div class="nf"><span class="nf-label">${I18N.t('player.period')}</span>
            <div class="nf-range"><select id="news-months" aria-label="${I18N.ta('player.period')}">${PERIODS.map(([m, l]) => `<option value="${m}"${m === 6 ? ' selected' : ''}>${l}</option>`).join('')}</select><input type="date" id="news-since" aria-label="${I18N.ta('player.releases_since')}" hidden></div></div>
          <label class="nf"><span class="nf-label">${I18N.t('common.sort_by')}</span><select id="news-sort"><option value="date">${I18N.t('player.date_newest_first')}</option><option value="bpm-asc">${I18N.t('common.bpm_slowest_first')}</option><option value="bpm-desc">${I18N.t('common.bpm_fastest_first')}</option><option value="artist">${I18N.t('common.artist_a_z')}</option></select></label>
          <label class="nf-check nf-wide"><input type="checkbox" id="news-bpm-strict" checked><span><b>${I18N.t('player.hide_releases_with_an_unknown_bpm')}</b></span></label>
          <label class="nf-check nf-wide"><input type="checkbox" id="news-missing"><span><b>${I18N.t('player.not_in_my_library')}</b></span></label>
          <div class="nf-wide nf-foot"><button type="button" class="${HOME_BTN.filterOff} nf-reset" id="news-reset" hidden><i class="fa-solid fa-rotate-left"></i> ${I18N.t('player.reset_filters')}</button></div>
        </div>
      </details>
      <p class="muted news-count" id="news-count"></p>
      <div class="grid" id="news-grid"></div>
      <div id="news-more" class="news-more" aria-hidden="true"></div>
      <p class="muted stats-note" id="news-note"></p>`;
    genreCombo = nfCombo($('#news-genre')); artistCombo = nfCombo($('#news-artist'));
    const note = () => {
      $('#news-note').textContent = d.scanning
        ? `${I18N.t('player.checking_x_of_x_artists_the', d.checked, d.artists)}`
        : `${I18N.t('player.releases_from_the_last_2_years', d.beatport ? I18N.t('player.deezer_and_beatport_no_duplicates_a') : I18N.t('player.the_catalog_deezer'), d.artists)}`;
    };
    const bpmHint = () => {
      const nb = albums.filter((a) => a.bpmMin).length;
      if (nb) return `· ${I18N.n('player.count_releases_with_bpm', nb)}`;
      if (!d.beatport) return `· ${I18N.t('player.beatport_is_not_set_up_site')}`;
      if ((d.bpChecked || 0) < d.artists) return `· ${I18N.t('player.checking_beatport_x_of_x_artists', d.bpChecked || 0, d.artists)}`;
      return `· ${I18N.t('player.none_of_these_releases_are_on')}`;
    };
    const fold = (x) => String(x || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
    // Chargement au fil du défilement : 40 cartes, puis 40 de plus quand on approche du bas
    const PAGE = 40; let list = []; let shown = 0;
    const more = () => {
      if (shown >= list.length) return;
      $('#news-grid').insertAdjacentHTML('beforeend', list.slice(shown, shown + PAGE).map(cardHtml.release).join(''));
      shown = Math.min(shown + PAGE, list.length);
      // Grand écran : tant que le bas est encore proche, on continue (l'observateur ne se redéclenche pas tout seul)
      requestAnimationFrame(() => { const m = $('#news-more'); if (seq === renderSeq && m && m.getBoundingClientRect().top < innerHeight + 800) more(); else if (seq === renderSeq && m) lookAgain(io, m); });
    };
    const io = new IntersectionObserver((es) => { if (seq === renderSeq && es.some((e) => e.isIntersecting)) more(); }, { rootMargin: '800px 0px' });
    io.observe($('#news-more'));
    const isDefault = () => { const z = DEFAULTS(); return !f.q && Object.keys(z).every((k) => (Array.isArray(z[k]) ? z[k].join() === f[k].join() : z[k] === f[k])); };
    const paint = () => {
      const since = f.months ? Date.now() - f.months * 30.44 * 24 * 3600 * 1000 : (Date.parse(f.since) || 0);
      const allSrc = !d.beatport || f.sources.length === SOURCES.length;
      list = albums.filter((a) => (!f.q || fold(`${a.title} ${a.artist}`).includes(fold(f.q)))
        && (!f.type || (f.type === 'album' ? !['ep', 'single'].includes(a.type) : a.type === f.type))
        && (!f.genres.length || f.genres.some((g) => (a.styles || []).includes(g))) && (!f.artist || a.artist === f.artist)
        && (!(f.bpmMin || f.bpmMax) || (a.bpmMin ? (!f.bpmMin || a.bpmMax >= f.bpmMin) && (!f.bpmMax || a.bpmMin <= f.bpmMax) : !f.bpmStrict))
        && Date.parse(a.date) >= since && (!f.missing || !a.libId) && (allSrc || (a.sources || ['deezer']).some((s) => f.sources.includes(s))));
      const bpmOf = (a) => (a.bpmMin ? (a.bpmMin + a.bpmMax) / 2 : null);
      if (f.sort === 'artist') list.sort((a, b) => a.artist.localeCompare(b.artist, 'fr', { sensitivity: 'base' }) || (a.date < b.date ? 1 : -1));
      else if (f.sort.startsWith('bpm')) list.sort((a, b) => (bpmOf(a) == null) - (bpmOf(b) == null) || (f.sort === 'bpm-asc' ? bpmOf(a) - bpmOf(b) : bpmOf(b) - bpmOf(a))); // sans BPM : à la fin
      $('#news-grid').innerHTML = ''; shown = 0; more();
      $('#news-bpm-hint').textContent = bpmHint();
      const active = [f.type, f.genres.length, f.artist, f.bpmMin || f.bpmMax, f.months !== 6, f.missing, f.sort !== 'date', !f.bpmStrict].filter(Boolean).length;
      $('#news-active').textContent = active ? `· ${I18N.n('player.count_active', active)}` : '';
      $('#news-reset').hidden = isDefault();
      $('#news-count').textContent = list.length ? I18N.n('player.count_releases', list.length) : (albums.length ? I18N.t('player.no_releases_with_these_filters') : d.scanning ? I18N.t('player.checking_your_artists') : I18N.t('player.no_recent_releases_found_for_your'));
    };
    // Frappe (recherche, BPM) : on attend une courte pause avant de refaire la liste
    let typing = null; const paintSoon = () => { clearTimeout(typing); typing = setTimeout(paint, 180); };
    const syncInputs = () => {
      $('#news-q').value = f.q; $('#news-bpm-min').value = f.bpmMin || ''; $('#news-bpm-max').value = f.bpmMax || '';
      $$('#news-type [data-type]').forEach((x) => { x.className = x.dataset.type === f.type ? HOME_BTN.filterOn : HOME_BTN.filterOff; });
      $('#news-artist').value = f.artist; artistCombo.refresh(); paintGenreChips();
      $('#news-months').value = String(f.months); $('#news-since').value = f.since; $('#news-since').hidden = f.months !== 0;
      $('#news-sort').value = f.sort; $('#news-bpm-strict').checked = f.bpmStrict; $('#news-missing').checked = f.missing;
      const all = f.sources.length === SOURCES.length;
      $$('#news-sources [data-src]').forEach((b) => {
        const on = b.dataset.src === 'all' ? all : f.sources.includes(b.dataset.src);
        b.className = b.dataset.src === 'all' ? (on ? HOME_BTN.allOn : HOME_BTN.allOff) : (on ? HOME_BTN.srcOn : HOME_BTN.srcOff);
        b.setAttribute('aria-pressed', on);
      });
    };
    $('#news-reset').addEventListener('click', () => { Object.assign(f, DEFAULTS()); syncInputs(); paint(); });
    if ($('#news-sources')) $('#news-sources').addEventListener('click', (e) => {
      const b = e.target.closest('[data-src]'); if (!b) return;
      const k = b.dataset.src;
      if (k === 'all') f.sources = SOURCES.map(([x]) => x);
      else if (f.sources.includes(k)) { if (f.sources.length === 1) return; f.sources = f.sources.filter((s) => s !== k); } else f.sources = [...f.sources, k]; // au moins une source
      syncInputs(); paint();
    });
    $('#news-q').addEventListener('input', (e) => { f.q = e.target.value.trim(); paintSoon(); });
    $('#news-type').addEventListener('click', (e) => { const b = e.target.closest('[data-type]'); if (!b) return; f.type = b.dataset.type; syncInputs(); paint(); });
    $('#news-genre').addEventListener('change', (e) => { if (e.target.value && !f.genres.includes(e.target.value)) f.genres.push(e.target.value); paintGenreChips(); paint(); });
    $('#news-genre-chips').addEventListener('click', (e) => { const b = e.target.closest('[data-rm-genre]'); if (!b) return; f.genres = f.genres.filter((g) => g !== b.dataset.rmGenre); paintGenreChips(); paint(); });
    $('#news-bpm-strict').addEventListener('change', (e) => { f.bpmStrict = e.target.checked; paint(); });
    $('#news-artist').addEventListener('change', (e) => { f.artist = e.target.value; paint(); });
    $('#news-months').addEventListener('change', (e) => {
      f.months = Number(e.target.value); $('#news-since').hidden = f.months !== 0;
      if (!f.months && !f.since) { const d0 = new Date(Date.now() - 365 * 24 * 3600 * 1000); f.since = d0.toISOString().slice(0, 10); $('#news-since').value = f.since; }
      paint();
    });
    $('#news-since').addEventListener('change', (e) => { f.since = e.target.value; paint(); });
    $('#news-sort').addEventListener('change', (e) => { f.sort = e.target.value; paint(); });
    $('#news-bpm-min').addEventListener('input', (e) => { f.bpmMin = Number(e.target.value) || 0; paintSoon(); });
    $('#news-bpm-max').addEventListener('input', (e) => { f.bpmMax = Number(e.target.value) || 0; paintSoon(); });
    // Vérification en cours : la liste se complète (toutes les 15 s, filtres gardés)
    const refresh = async () => {
      if (seq !== renderSeq || !d.scanning) return;
      await new Promise((res) => setTimeout(res, 15000));
      if (seq !== renderSeq) return;
      try { d = await api('/api/player/home/new-releases?full=1'); } catch (e) { return; }
      if (seq !== renderSeq) return;
      const scrolled = shown;
      albums = d.albums || []; genres = d.genres || {};
      paintGenreChips();
      const ar = $('#news-artist'); ar.innerHTML = artistOptions(); ar.value = f.artist; artistCombo.refresh();
      note(); paint(); while (shown < scrolled && shown < list.length) more(); // garder les cartes déjà chargées
      refresh();
    };
    note(); refresh();
    $('#news-missing').addEventListener('change', (e) => { f.missing = e.target.checked; paint(); });
    // Retour arrière (après avoir ouvert une sortie) : mêmes filtres, même recherche, mêmes cartes chargées.
    // Gardés dans l'entrée d'historique de la page : une nouvelle visite (lien, menu) repart des filtres par défaut.
    const saved = history.state && history.state.news;
    if (saved && saved.f) { Object.assign(f, DEFAULTS(), saved.f); syncInputs(); $('#news-panel').open = Boolean(saved.open); }
    paint();
    if (saved && saved.shown) while (shown < saved.shown && shown < list.length) more();
    const keep = () => { if (seq === renderSeq) history.replaceState({ ...(history.state || {}), news: { f: { ...f, genres: [...f.genres], sources: [...f.sources] }, shown, open: $('#news-panel').open } }, '', location.href); };
    // Enregistré au clic, AVANT la navigation (après, l'historique pointe déjà sur la page suivante)
    document.addEventListener('click', keep, { capture: true });
    window.addEventListener('pagehide', keep);
    cleanup = () => { document.removeEventListener('click', keep, { capture: true }); window.removeEventListener('pagehide', keep); };
  }

  // --- Rechercher ---
  let searchTimer = null; let lastQuery = '';
  let searchCall = null; const searched = new Map(); // recherche en cours (annulée par la suivante) ; dernières réponses, 2 min
  /**
   * « Trouver en ligne » : chercher un titre absent de la bibliothèque dans les catalogues (Deezer, MusicBrainz, Beatport…)
   * et le faire télécharger. Mêmes routes que l'API externe (src/extApi.js), avec la session : /api/player/online.
   * La recherche en ligne ne part que sur demande (bouton), jamais à chaque frappe.
   */
  const Online = (() => {
    // Mêmes trois qualités que la page de recherche du site (Lossless, 320k, < 320k), à droite de chaque ligne
    const QUALITIES = [['flac', 'fa-gem', I18N.t('common.lossless'), I18N.t('common.lossless_2')], ['320', 'fa-download', '320k', I18N.t('common.mp3_320_kbps')], ['mp3', 'fa-bolt', '< 320k', I18N.t('player.mp3_under_320_kbps')]];
    const STATUS = {
      queued: [I18N.t('common.queued'), 'fa-hourglass-half', ''], searching: [I18N.t('common.searching'), 'fa-magnifying-glass', ''], downloading: [I18N.t('player.downloading_2'), 'fa-arrow-down', ''],
      done: [I18N.t('common.added'), 'fa-check', 'is-ok'], waiting: [I18N.t('player.no_source_will_try_again_later'), 'fa-clock', 'is-warn'],
      failed: [I18N.t('common.failed'), 'fa-triangle-exclamation', 'is-err'], cancelled: [I18N.t('common.cancelled'), 'fa-ban', 'is-err']
    };
    const FILTERS = [['all', I18N.t('common.all')], ['album', I18N.t('common.albums')], ['track', I18N.t('common.tracks_2')]];
    const norm = (x) => String(x || '').toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '').replace(/\(.*?\)|\[.*?\]/g, '').replace(/[^a-z0-9]+/g, ' ').trim();
    const reqs = store.get('online-requests', {}); // résultat → id de la demande (suivi après rechargement)
    let poll = null; let filter = 'all';
    const lastStatus = {}; // id de la demande -> dernier état vu (pour repérer celles qui viennent de finir)
    const sectionHtml = (q) => `<section class="section online" id="online"><div class="section-head"><h2>${I18N.t('player.find_online')}</h2>
        <a href="/?q=${enc(q)}" class="muted on-more" title="${I18N.ta('player.open_musicamp_s_full_search_sources')}">${I18N.t('common.advanced_search')} <i class="fa-solid fa-arrow-up-right-from-square"></i></a></div>
      <p class="muted online-hint">${I18N.t('player.not_in_your_library_search_for', esc(q))}</p>
      <button type="button" class="chip" id="online-go"><i class="fa-solid fa-globe"></i> ${I18N.t('player.search_online')}</button><div id="online-results" data-on-list></div></section>`;
    function statusHtml(r) {
      const [label, icon, cls] = STATUS[r.status] || [r.status, 'fa-circle-info', ''];
      const got = r.status === 'done' && r.obtainedQuality ? ` · ${esc(r.obtainedQuality)}` : '';
      // Terminé mais pas encore vu dans la bibliothèque (le serveur multimédia l'indexe) : la page se met à jour seule
      const wait = r.status === 'done' && Arrivals.active() ? `<small class="on-wait">${I18N.t('player.arriving_in_your_library')}</small>` : '';
      return `<span class="on-status ${cls}" title="${esc(r.message || '')}"><i class="fa-solid ${icon}"></i> ${esc(label)}${got}${wait}</span>`;
    }
    const buttonsHtml = () => QUALITIES.map(([id, icon, label, title]) => `<button type="button" class="on-q on-q-${id}" data-on-add="${id}" title="${title}" aria-label="${title}"><i class="fa-solid ${icon}"></i><span>${esc(label)}</span></button>`).join('');
    function rowHtml(x, inLib) {
      const rid = reqs[x.key];
      const isAlbum = x.type === 'album';
      const pv = !isAlbum && !inLib && Boolean(Preview.pick(x));
      return `<div class="on-row${pv ? ' has-pv' : ''}" data-on="${esc(x.key)}" data-type="${isAlbum ? 'album' : 'track'}"${pv ? ` title="${I18N.ta('common.play_a_preview')}"` : ''}>
        <div class="on-art">${x.coverLocal ? `<img src="${esc(x.coverLocal)}" alt="" loading="lazy">` : x.cover ? `<img src="/api/cover?url=${enc(x.cover)}" alt="" loading="lazy">` : `<i class="fa-solid ${isAlbum ? 'fa-compact-disc' : 'fa-music'}"></i>`}${!isAlbum && !inLib && Preview.pick(x) ? `<button type="button" class="pv" data-on-pv title="${I18N.ta('common.play_a_preview')}" aria-label="${I18N.ta('common.play_a_preview_of_x', esc(x.title))}"><i class="fa-solid fa-play"></i></button>` : ''}</div>
        <div class="on-meta"><div class="on-line">${x.plain ? '' /* « Titres à découvrir » : que des titres */ : `<span class="on-badge${isAlbum ? ' is-album' : ''}">${isAlbum ? esc(x.release || I18N.t('common.album')) : I18N.t('common.track_kind')}</span>`}<span class="on-title">${esc(x.title)}</span>${discoStyle(x)}</div>
          <div class="on-sub">${[x.artistHref && x.artist ? `<a class="artist-link" data-go href="${esc(x.artistHref)}" title="${I18N.ta('player.view_the_artist')}">${esc(x.artist)}</a>` : esc(x.artist), isAlbum ? '' : esc(x.album), esc(x.year)].filter(Boolean).join(' • ')}</div>${x.note ? `<div class="on-sub disco-why">${x.released ? `<span class="disco-date${x.isNew ? ' is-new' : ''}">${esc(x.released)}</span> · ` : ''}${esc(x.note)}</div>` : ''}
          ${inLib ? `<span class="on-lib"><i class="fa-solid fa-circle-check"></i> ${I18N.t('player.already_in_your_library')}</span>` : ''}</div>
        <div class="on-act" data-on-act>${rid ? '<span class="on-status"><i class="fa-solid fa-spinner fa-spin"></i></span>' : buttonsHtml()}</div>${x.plain ? `<button type="button" class="btn-icon on-more" data-disco-more="track" data-id="${esc(x.artistId)}" data-name="${esc(x.artist)}" aria-label="${I18N.ta('player.more_options_for_x', esc(x.title))}" title="${I18N.ta('player.more_options')}" aria-haspopup="menu"><i class="fa-solid fa-ellipsis"></i></button>` : ''}</div>`;
    }
    let slowTick = 0; // seulement des demandes « nouvel essai prévu » : interrogées toutes les 20 s au lieu de 4
    async function refresh() {
      const ids = [...new Set(Object.values(reqs))];
      const boxes = $$('[data-on-list]');
      if (!boxes.length || !ids.length) { clearInterval(poll); poll = null; return; }
      if (refresh.slow && (slowTick++ % 5) !== 0) return;
      let list = [];
      try { list = (await api(`/api/player/online/requests?ids=${enc(ids.join(','))}`)).requests || []; } catch (e) { return; }
      const byId = new Map(list.map((r) => [r.id, r]));
      let active = false; let waiting = false;
      for (const row of boxes.flatMap((bx) => [...bx.querySelectorAll('[data-on]')])) {
        const r = byId.get(reqs[row.dataset.on]);
        if (!r || row.dataset.arrived) continue; // déjà dans la bibliothèque : la rangée est devenue jouable (watchArrivals)
        // Terminé pendant qu'on regardait : la page guette son arrivée dans la bibliothèque (Arrivals)
        if (['queued', 'searching', 'downloading'].includes(lastStatus[r.id]) && r.status === 'done') Arrivals.note();
        lastStatus[r.id] = r.status;
        // Échouée ou annulée (par exemple interrompue par un redémarrage du serveur) : l'état, et de nouveau les qualités
        // pour relancer le téléchargement
        // « Nouvel essai prévu » : les qualités aussi, un clic relance tout de suite l'entrée « Échecs » (voir extApi)
        const again = ['failed', 'cancelled', 'waiting'].includes(r.status);
        row.querySelector('[data-on-act]').innerHTML = statusHtml(r) + (again ? `<span class="on-retry">${buttonsHtml()}</span>` : '');
        if (['queued', 'searching', 'downloading'].includes(r.status)) { active = true; Arrivals.note(); }
        if (r.status === 'waiting') waiting = true;
      }
      // En attente d'une relance (automatique, ou lancée depuis la page Échecs) : on continue de suivre, plus lentement,
      // pour voir la carte repasser en recherche puis en téléchargement sans recharger la page
      refresh.slow = !active && waiting;
      if (!active && !waiting) { clearInterval(poll); poll = null; }
    }
    /**
     * Rangées et cartes sans demande du lecteur, mais dans « Échecs » (demandées ailleurs, ou suivi perdu) : leur état
     * (« Dans les échecs · nouvel essai à 14:05 », recherche…) au-dessus des qualités ; un clic relance l'entrée.
     */
    async function markFailures(box, items) {
      const todo = items.filter((x) => !reqs[x.key]);
      const matches = await FailMatch.lookup(todo.map((x) => ({ ref: x.key, kind: x.type === 'album' ? 'album' : 'track', artist: x.artist, title: x.title, album: x.type === 'album' ? '' : x.album, source: x.source, id: x.id })));
      for (const [k, found] of Object.entries(matches)) {
        if (reqs[k]) continue;
        const row = box.querySelector(`[data-on="${CSS.escape(k)}"]`); const act = row && row.querySelector('[data-on-act]');
        if (!act) continue;
        const f = found.find((x) => x.status !== 'waiting') || found[0];
        const busy = f.status !== 'waiting';
        const tip = [f.message, found.length > 1 ? I18N.t('player.in_failures_count_x', found.length) : ''].filter(Boolean).join(' — ');
        act.innerHTML = `<span class="on-status ${busy ? '' : 'is-warn'}" title="${esc(tip)}"><i class="fa-solid ${busy ? 'fa-magnifying-glass' : 'fa-clock-rotate-left'}"></i> ${esc(busy ? FailMatch.stateText(f) : I18N.t('player.in_failures'))}${busy ? '' : `<small class="on-wait">${esc(FailMatch.stateText(f))}</small>`}</span><span class="on-retry">${buttonsHtml()}</span>`;
      }
    }
    /**
     * Résultats « en ligne » téléchargés d'ici : dès que le morceau est vraiment dans la bibliothèque (pas seulement
     * téléchargé), sa rangée devient jouable (▶, un clic le lit) ; un album mène à sa page. Guetté toutes les 20 s, pendant
     * la période d'arrivées (Arrivals : 30 min après un téléchargement terminé), sans recharger la page.
     */
    const titleKey = (x) => String(x || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '')
      .replace(/\s*[([](?:feat|ft|featuring)\b[^)\]]*[)\]]/g, '').replace(/[^\p{L}\p{N}]+/gu, '');
    /** Une rangée dont le morceau est maintenant dans la bibliothèque : un clic le lit, ▶ / ⏸ sur sa pochette (à la place de l'extrait). */
    function arrive(row, t) {
      row.dataset.arrived = '1'; row._track = { ...t, art: t.art || t.albumId };
      row.classList.remove('has-pv'); row.classList.add('is-arrived'); row.removeAttribute('title');
      const art = row.querySelector('.on-art'); art.querySelector('.pv')?.remove();
      art.insertAdjacentHTML('beforeend', `<button type="button" class="pv" data-on-play aria-label="${I18N.ta('player.play_x', esc(t.title))}"><i class="fa-solid fa-play"></i></button>`);
      row.querySelector('[data-on-act]').innerHTML = `<span class="on-status is-ok" title="${I18N.ta('player.now_in_your_library')}"><i class="fa-solid fa-circle-check"></i> <span>${I18N.t('player.now_in_your_library')}</span></span>`;
    }
    function watchArrivals(box, seq) {
      Arrivals.watch(seq, async () => {
        const rows = [...box.querySelectorAll('[data-on]:not([data-arrived])')].filter((row) => !row.matches(Got.SEL) && lastStatus[reqs[row.dataset.on]] === 'done').slice(0, 6); // recommandations : voir Got
        for (const row of rows) {
          const x = (box._onItems || []).find((i) => i.key === row.dataset.on);
          if (!x || seq !== renderSeq) continue;
          const act = row.querySelector('[data-on-act]');
          if (x.type === 'album') {
            const r = await api(`/api/player/albums?sort=name&start=0&size=50&q=${enc(x.title)}&fresh=1`);
            const own = (r.items || []).find((a) => Match.album(a.title, x.title) && Match.artist(a.artist, x.artist));
            if (!own || seq !== renderSeq) continue;
            row.dataset.arrived = '1';
            act.innerHTML = `<a class="chip on-open" data-go href="/player/album/${enc(own.id)}"><i class="fa-solid fa-circle-check"></i> ${I18N.t('player.now_in_your_library_open')}</a>`;
          } else {
            const r = await api(`/api/playlists/search?q=${enc(x.title)}`);
            const t = (r.tracks || []).find((m) => titleKey(m.title) === titleKey(x.title) && Match.artist(m.artist, x.artist));
            if (!t || seq !== renderSeq) continue;
            arrive(row, t); renderPlayState();
          }
        }
      });
    }
    /** Rangées « à télécharger » dans `box` : rendu, clics sur les qualités, suivi des demandes. Partagé (recherche, artiste). */
    function mountRows(box, items, inLibOf = () => false) {
      box.insertAdjacentHTML('beforeend', items.map((x) => rowHtml(x, inLibOf(x))).join(''));
      attach(box, items);
    }
    /** Clics sur les qualités et suivi, pour tout élément [data-on] (rangée ou carte) contenant un [data-on-act]. */
    function attach(box, items) {
      box._onItems = items;
      markFailures(box, items);
      if (box.dataset.onBound) return;
      box.dataset.onBound = '1';
      box.addEventListener('click', async (e) => {
        // Arrivé dans la bibliothèque : un clic sur la rangée (ou sur ▶) lit le morceau
        const arrived = !e.target.closest('a') && e.target.closest('[data-arrived]');
        if (arrived && arrived._track && current() && String(current().id) === String(arrived._track.id)) { toggle('page_button'); return; } // déjà en cours : pause / reprise
        if (arrived && arrived._track) { playList([arrived._track], 0, { source: pageSource }); return; }
        const pv = e.target.closest('[data-on-pv]');
        // Extrait : bouton sur la pochette, ou un clic n'importe où sur la ligne d'un morceau (comme les titres grisés
        // d'un album), sauf sur les boutons de qualité ; barre de progression sous la ligne
        const pvRow = pv ? pv.closest('[data-on]') : (!e.target.closest('[data-on-act], a, button') && e.target.closest('.on-row.has-pv, .card.is-disco:not([data-catalog])'));
        if (pvRow) { const x = (box._onItems || []).find((i) => i.key === pvRow.dataset.on); if (x) Preview.toggle(pvRow, Preview.pick(x)); return; }
        const add = e.target.closest('[data-on-add]');
        if (!add) return;
        const row = add.closest('[data-on]'); const x = (box._onItems || []).find((i) => i.key === row.dataset.on);
        if (!x) return;
        row.querySelectorAll('[data-on-add]').forEach((b) => { b.disabled = true; });
        try {
          // Déjà dans « Échecs » (demandé ici ou ailleurs) : on relance cette entrée plutôt qu'une nouvelle demande
          const kind = x.type === 'album' ? 'album' : 'track';
          const fr = await FailMatch.decide({ kind, artist: x.artist, title: x.title, album: kind === 'album' ? '' : x.album, source: x.source, id: x.id }, add.dataset.onAdd);
          if (fr === 'cancel') { row.querySelectorAll('[data-on-add]').forEach((b) => { b.disabled = false; }); return; }
          const d = fr ? { request: fr } : await api('/api/player/online/requests', { method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ kind, id: x.id, source: x.source, artist: x.artist, title: x.title, album: x.album, year: Number.isInteger(x.year) ? x.year : undefined, cover: x.cover, quality: add.dataset.onAdd }) });
          reqs[x.key] = d.request.id; store.set('online-requests', reqs);
          Arrivals.note(); Got.soon();
          row.querySelector('[data-on-act]').innerHTML = statusHtml(d.request);
          refresh.slow = false;
          if (!poll) poll = setInterval(refresh, 4000);
        } catch (err) { row.querySelectorAll('[data-on-add]').forEach((b) => { b.disabled = false; }); toast(err.message); }
      });
    }
    function applyFilter(box) {
      box.querySelectorAll('[data-on-f]').forEach((b) => b.classList.toggle('is-on', b.dataset.onF === filter));
      let shown = 0;
      box.querySelectorAll('[data-on]').forEach((row) => { const ok = filter === 'all' || row.dataset.type === filter; row.hidden = !ok; if (ok) shown++; });
      const empty = box.querySelector('.on-empty'); if (empty) empty.hidden = shown > 0;
    }
    function bind(q, libTracks) {
      const go = $('#online-go');
      if (!go) return;
      const inLib = new Set(libTracks.map((t) => `${norm(t.artist)}|${norm(t.title)}`));
      go.addEventListener('click', async () => {
        const box = $('#online-results');
        go.disabled = true; box.innerHTML = loading();
        try {
          const res = (await api(`/api/player/online/search?q=${enc(q)}&type=all&limit=40`)).results || [];
          if (lastQuery !== q) return;
          go.remove();
          if (!res.length) { box.innerHTML = `<p class="empty">${I18N.t('player.nothing_found_online_either')}</p>`; return; }
          const items = res.map((x) => ({ ...x, key: `${x.type}:${x.source}:${x.id || norm(x.artist + ' ' + x.title)}` }));
          box.innerHTML = `<div class="on-filters" role="tablist">${FILTERS.map(([id, l]) => `<button type="button" class="chip" role="tab" data-on-f="${id}">${l}</button>`).join('')}</div>`;
          box._onItems = items;
          mountRows(box, items, (x) => x.type !== 'album' && inLib.has(`${norm(x.artist)}|${norm(x.title)}`));
          box.insertAdjacentHTML('beforeend', `<p class="empty on-empty" hidden>${I18N.t('player.no_results_of_this_type')}</p>`);
          applyFilter(box);
          // Colonne de droite qui défile (ordinateur) : on amène les résultats en vue, sans bouger le reste de la page
          const side = box.closest('.top-side');
          if (side && side.scrollHeight > side.clientHeight) side.scrollTo({ top: $('#online').offsetTop - side.offsetTop - 8, behavior: 'smooth' });
          box.addEventListener('click', (e) => { const fb = e.target.closest('[data-on-f]'); if (fb) { filter = fb.dataset.onF; applyFilter(box); } });
          refresh(); if (!poll) poll = setInterval(refresh, 4000);
          watchArrivals(box, renderSeq);
        } catch (err) { go.disabled = false; box.innerHTML = errorHtml(err); }
      });
    }
    /**
     * Page artiste : la discographie du catalogue (Deezer, comme la page Artiste du site) est fondue dans la grille, à sa
     * place chronologique. Les sorties qu'on n'a pas sont grisées, avec les trois qualités pour les télécharger — comme les
     * morceaux manquants d'une page album. Chargée après la page, sans la retarder ; sans catalogue, la grille reste telle quelle.
     */
    const RELEASE = { album: I18N.t('common.album'), ep: I18N.t('common.ep'), single: I18N.t('common.single'), compile: I18N.t('common.compilation') };
    function missingCardHtml(x) {
      const rid = reqs[x.key];
      return `<div class="card is-missing is-soft" data-on="${esc(x.key)}" data-type="album" data-rtype="${esc(x.rtype || 'album')}" data-catalog="/player/catalog/${enc(x.id)}?type=${enc(x.release || I18N.t('common.album'))}" role="link" tabindex="0" title="${I18N.ta('player.view_the_album_and_its_tracks')}">
        <div class="card-cover">${x.coverLocal ? `<img src="${esc(x.coverLocal)}" alt="" loading="lazy">` : phHtml(x.title, 'fa-compact-disc')}</div>
        <div class="card-title" translate="no" title="${esc(x.title)}">${esc(x.title)}</div><div class="card-sub">${esc([x.release, x.year].filter(Boolean).join(' · '))}</div>
        <div class="card-dl" data-on-act>${rid ? '<span class="on-status"><i class="fa-solid fa-spinner fa-spin"></i></span>' : buttonsHtml()}</div></div>`;
    }
    async function artistDiscography(seq, artist, libAlbums, fresh = false) {
      const grid = $('#artist-disco'); if (!grid) return;
      let prof;
      try { prof = await api(`/api/artist/search?q=${enc(artist.name)}`); } catch (e) { return; } // introuvable ou hors ligne : la grille reste telle quelle
      if (seq !== renderSeq || !grid.isConnected) return;
      const shown = libAlbums.length;
      // Ses albums peuvent être rangés sous une autre fiche artiste du serveur (même nom en double, artiste crédité
      // autrement…) : on cherche aussi par son nom dans toute la bibliothèque, pour ne pas griser un album qu'on a
      try {
        const r = await api(`/api/player/albums?sort=name&start=0&size=200&q=${enc(artist.name)}${fresh ? '&fresh=1' : ''}`);
        const ids = new Set(libAlbums.map((x) => String(x.id)));
        libAlbums = [...libAlbums, ...(r.items || []).filter((x) => !ids.has(String(x.id)) && Match.artist(x.artist, artist.name))];
      } catch (e) { /* seulement la fiche de l'artiste */ }
      if (seq !== renderSeq || !grid.isConnected) return;
      const name = prof.artist && prof.artist.name ? prof.artist.name : artist.name;
      const missing = (prof.albums || []).filter((a) => a.title && !libAlbums.some((own) => Match.album(own.title, a.title))).map((a) => ({
        key: `album:deezer:${a.id}`, id: String(a.id), type: 'album', rtype: RELEASE[a.type] ? a.type : 'album', release: RELEASE[a.type] || I18N.t('common.album'), source: 'deezer', artist: name, title: a.title,
        year: a.release_date ? Number(String(a.release_date).slice(0, 4)) || null : null, coverLocal: a.cover || '' }));
      if (!missing.length && libAlbums.length === shown && !fresh) return; // rien de plus que la fiche de l'artiste
      // D'abord ce qu'on a (en entier ou en partie), puis ce qui manque, grisé ; chaque groupe du plus récent au plus ancien
      const byYear = (x, y) => (y.year || -1) - (x.year || -1) || x.title.localeCompare(y.title, 'fr', { sensitivity: 'base' });
      const all = [...libAlbums.map((a) => ({ own: a, year: a.year || 0, title: a.title })).sort(byYear), ...missing.map((m) => ({ miss: m, year: m.year || 0, title: m.title })).sort(byYear)];
      // Type de chaque sortie (album, EP, single, compilation) : celui du catalogue ; un album qu'on a prend le type de la
      // sortie du catalogue au même titre (sinon « album »)
      const typeOfOwn = (own) => { const c = (prof.albums || []).find((x) => x.title && Match.album(own.title, x.title)); return c && RELEASE[c.type] ? c.type : 'album'; };
      grid.innerHTML = all.map((x) => (x.own ? cardHtml.album(x.own).replace('<div class="card"', `<div class="card" data-rtype="${typeOfOwn(x.own)}"`) : missingCardHtml(x.miss))).join('');
      grid.setAttribute('data-on-list', '');
      attach(grid, missing);
      typeFilter(grid);
      const meta = $('#artist-disco-meta');
      if (meta) meta.textContent = `${I18N.t('player.x_in_your_library_x_to', libAlbums.length, missing.length)}`;
      refresh(); if (!poll) poll = setInterval(refresh, 4000);
    }
    /**
     * Filtre de la discographie par type (Tout, Albums, EP, Singles, Compilations), à côté du titre « Discographie ».
     * Seulement les types présents, avec leur nombre. Chaque page d'artiste repart de « Tout » ; le choix tient tant qu'on y reste.
     */
    const TYPES = [['album', I18N.t('common.albums')], ['ep', I18N.t('player.eps')], ['single', I18N.t('player.singles')], ['compile', I18N.t('player.compilations')]];
    function typeFilter(grid) {
      const head = grid.closest('section')?.querySelector('.section-head'); if (!head) return;
      head.querySelector('.disco-types')?.remove();
      const counts = {}; grid.querySelectorAll('.card[data-rtype]').forEach((c) => { counts[c.dataset.rtype] = (counts[c.dataset.rtype] || 0) + 1; });
      const present = TYPES.filter(([id]) => counts[id]);
      if (present.length < 2) { grid.removeAttribute('data-rfilter'); return; }
      let cur = grid.dataset.rchoice || 'all'; // gardé quand la page se met à jour (arrivée d'un téléchargement)
      if (cur !== 'all' && !counts[cur]) cur = 'all';
      const chips = [['all', I18N.t('common.all'), grid.querySelectorAll('.card[data-rtype]').length], ...present.map(([id, l]) => [id, l, counts[id]])];
      head.querySelector('h2').insertAdjacentHTML('afterend', `<div class="disco-types" role="tablist" aria-label="${I18N.ta('player.release_type')}">${chips.map(([id, l, n]) => `<button type="button" class="chip${id === cur ? ' is-on' : ''}" role="tab" aria-selected="${id === cur}" data-rtype-f="${id}">${esc(l)} <span class="muted">${n}</span></button>`).join('')}</div>`);
      const apply = (v) => { if (v === 'all') grid.removeAttribute('data-rfilter'); else grid.setAttribute('data-rfilter', v); head.querySelectorAll('[data-rtype-f]').forEach((b) => { const on = b.dataset.rtypeF === v; b.classList.toggle('is-on', on); b.setAttribute('aria-selected', String(on)); }); };
      apply(cur);
      head.querySelector('.disco-types').addEventListener('click', (e) => { const b = e.target.closest('[data-rtype-f]'); if (!b) return; grid.dataset.rchoice = b.dataset.rtypeF; apply(b.dataset.rtypeF); });
    }
    // --- « Recommandés pour toi » (accueil et page) : mêmes rangées, mêmes demandes et même suivi que la recherche en ligne
    const fromDiscovery = (t) => ({ key: `track:deezer:${t.id}`, type: 'track', source: 'deezer', id: t.id, title: t.title, artist: t.artist, artistId: t.artistId, artistHref: `/player/catalog/artist?${t.artistId ? `id=${enc(t.artistId)}` : `q=${enc(t.artist)}`}`, album: t.album, albumId: t.albumId, release: I18N.t({ ep: 'common.ep', single: 'common.single', compile: 'common.compilation' }[t.albumType] || 'common.album'), coverLocal: t.cover,
      cover: /^\/api\/cover\?url=/.test(t.cover || '') ? decodeURIComponent(t.cover.slice(15)) : '', preview: t.preview ? `/api/player/discovery/preview?id=${enc(t.id)}` : '',
      day: fmtReleased(t.date), released: t.date ? I18N.t(t.isNew ? 'player.disco_new_x' : 'player.disco_released_x', fmtReleased(t.date)) : '', isNew: Boolean(t.isNew),
      note: discoWhy(t), discoStyle: t.style || '', got: t.got || null, plain: true });
    const fromAlbum = (a) => ({ key: `album:deezer:${a.id}`, type: 'album', source: 'deezer', id: a.id, title: a.title, artist: a.artist, artistId: a.artistId, rtype: a.type, release: I18N.t(a.type === 'ep' ? 'common.ep' : a.type === 'single' ? 'common.single' : 'common.album'), year: Number(String(a.date || '').slice(0, 4)) || null,
      coverLocal: a.cover, cover: /^\/api\/cover\?url=/.test(a.cover || '') ? decodeURIComponent(a.cover.slice(15)) : '', day: fmtReleased(a.date), released: a.date ? I18N.t(a.isNew ? 'player.disco_new_x' : 'player.disco_released_x', fmtReleased(a.date)) : '', isNew: Boolean(a.isNew), note: discoWhy(a), discoStyle: a.style || '', got: a.got || null });
    /** Sortie récente d'un de ses propres artistes, qu'on n'a pas : la même carte que les autres propositions. */
    const fromRelease = (a) => fromAlbum({ id: String(a.catalogId), title: a.title, type: a.type, artist: a.artist, artistId: '', cover: a.cover, date: a.date, style: a.style, got: a.got, isNew: a.isNew !== false, kind: 'own', because: a.artist });
    /** Une sortie de « Dernières sorties » : rien à voir avec les recommandations (plain : pas de « ne plus proposer »). */
    const fromLatest = (a) => ({ ...fromAlbum({ ...a, isNew: Date.now() - Date.parse(a.date || '') < 8 * 864e5, kind: 'own' }), note: '', noReco: true });
    function follow(box, items, seq) { attach(box, items); refresh(); if (!poll) poll = setInterval(refresh, 4000); watchArrivals(box, seq); }
    const itemOf = (card) => { const box = card.closest('[data-on-list]'); return box && (box._onItems || []).find((i) => i.key === card.dataset.on); };
    /** Télécharger depuis le menu d'une carte : le même chemin que les boutons de qualité, affichés sous elle le temps du clic. */
    function ask(card, quality) {
      const act = card.querySelector('[data-on-act]'); if (!act) return;
      act.innerHTML = buttonsHtml(); act.querySelector(`[data-on-add="${quality}"]`)?.click();
    }
    /**
     * « Recommandés pour toi » : où en est chaque proposition, qu'elle ait été téléchargée depuis sa carte, sa page, la recherche ou le
     * site (playerDownloads.states). Demandée : étiquette « Recherche… », « Téléchargement 40 % » ; téléchargée : elle reprend ses
     * couleurs ; dans la bibliothèque : « Ajouté », et la carte ouvre l'album (une ligne lit le titre). Relu toutes les 5 s tant que
     * quelque chose avance, sinon toutes les 30 s.
     */
    const Got = (() => {
      const SEL = '.is-disco, .is-disco-album, #disco-tracks .on-row';
      const LOOK = { queued: ['common.queued', 'fa-hourglass-half'], searching: ['common.searching', 'fa-magnifying-glass'], done: ['player.got_downloaded', 'fa-check'], lib: ['common.added', 'fa-check'], failed: ['player.in_failures', 'fa-clock-rotate-left'] };
      let boxes = []; let seqOf = 0; let timer = null;
      function paint(el, g) {
        const sig = g ? [g.state, g.step, g.progress, (g.track || g.album || {}).id].join('|') : ''; if ((el.dataset.got || '') === sig) return;
        const before = el.dataset.got || ''; el.dataset.got = sig;
        const state = g ? g.state : ''; const have = state === 'lib' || state === 'done';
        el.classList.toggle('has-got', Boolean(g)); el.classList.toggle('is-got', have); el.classList.toggle('is-getting', state === 'active');
        const [key, icon] = LOOK[state === 'active' ? g.step : state] || ['player.downloading_2', 'fa-arrow-down'];
        const text = `${I18N.t(key)}${state === 'active' && g.progress ? ` ${g.progress} %` : ''}`; const tip = state === 'lib' ? I18N.t('player.now_in_your_library') : state === 'done' ? I18N.t('player.arriving_in_your_library') : text;
        if (el.classList.contains('card')) {
          el.querySelector('.disco-got')?.remove();
          if (g) el.querySelector('.card-cover').insertAdjacentHTML('beforeend', `<span class="disco-got is-${state}" title="${esc(tip)}"><i class="fa-solid ${icon}" aria-hidden="true"></i> ${esc(state === 'active' && g.progress ? `${g.progress} %` : text)}</span>`);
          const albumId = g && state === 'lib' && (g.album ? g.album.id : g.track.albumId);
          if (albumId) { // comme une carte de la bibliothèque : ▶ / ⏸ au survol (un titre : son album, à partir de lui), le reste ouvre l'album
            const cover = el.querySelector('.card-cover'); cover.querySelector('.card-play')?.remove(); el.classList.remove('is-previewing');
            cover.insertAdjacentHTML('beforeend', `<button type="button" class="card-play" aria-label="${I18N.ta('player.play_x_3', esc((g.track || g.album).title || ''))}"><i class="fa-solid fa-play"></i></button>`);
            el.dataset.playAlbum = albumId; el.dataset.playHref = `/player/album/${enc(albumId)}`; if (g.track) el.dataset.playFrom = g.track.id;
            el.dataset.arrived = '1'; el.dataset.catalog = `/player/album/${enc(albumId)}`; el.setAttribute('role', 'link'); el.title = I18N.t('player.now_in_your_library_open');
          }
          return;
        }
        const act = el.querySelector('[data-on-act]'); if (!act) return;
        if (state === 'lib' && g.track) {
          arrive(el, g.track);
        } else if (state === 'active' || state === 'done') act.innerHTML = `<span class="on-status${have ? ' is-ok' : ''}"><i class="fa-solid ${icon}"></i> ${esc(text)}${have ? `<small class="on-wait">${esc(tip)}</small>` : ''}</span>`;
        else if (before && !before.startsWith('failed')) act.innerHTML = `${g ? `<span class="on-status is-warn"><i class="fa-solid ${icon}"></i> ${esc(text)}</span>` : ''}<span class="on-retry">${buttonsHtml()}</span>`; // annulé, ou pas trouvé : de nouveau les qualités
      }
      const html = (x, row) => (row ? rowHtml(x) : x.type === 'album' ? cardHtml.discoAlbum(x) : cardHtml.disco(x));
      function apply() {
        for (const { box, items } of boxes) for (const x of items) {
          let el = box.querySelector(`[data-on="${CSS.escape(x.key)}"]`); if (!el) continue;
          if (el.dataset.arrived && (!x.got || x.got.state !== 'lib')) { // retiré de la bibliothèque : de nouveau une proposition
            const over = el.classList.contains('is-over'); el.insertAdjacentHTML('afterend', html(x, el.classList.contains('on-row'))); const old = el; el = el.nextElementSibling; old.remove(); el.classList.toggle('is-over', over);
          }
          paint(el, x.got);
        }
        renderPlayState();
      }
      /** D'autres propositions à la suite (« Voir plus »). */
      function append(box, list) {
        const items = box._onItems; items.push(...list); box.insertAdjacentHTML('beforeend', list.map((x) => html(x, box.id === 'disco-tracks')).join(''));
        markFailures(box, list); apply(); FitRows.apply();
      }
      function plan(ms) {
        clearTimeout(timer);
        timer = setTimeout(async () => {
          if (seqOf !== renderSeq) return;
          // Seulement ce qui est affiché : après beaucoup de « Voir plus », la liste est longue
          const items = boxes.flatMap(({ box, items: l }) => { const off = new Set([...box.querySelectorAll('.is-over[data-on]')].map((el) => el.dataset.on)); return l.filter((x) => !off.has(x.key)); });
          if (!document.hidden && items.length) {
            try {
              const { states } = await post('/api/player/discovery/states', { profile: Lib.effective() || undefined, items: items.map((x) => ({ kind: x.type === 'album' ? 'album' : 'track', type: x.rtype, artist: x.artist, title: x.title, album: x.type === 'album' ? '' : x.album })) });
              if (seqOf !== renderSeq) return;
              if ((states || []).length === items.length) { items.forEach((x, i) => { x.got = states[i]; }); apply(); }
            } catch (e) { /* hors ligne : au prochain tour */ }
          }
          next();
        }, ms);
      }
      const next = () => { const l = boxes.flatMap((b) => b.items).map((x) => (x.got || {}).state); plan(l.includes('active') ? 5000 : l.includes('done') ? 15000 : 30000); };
      function watch(box, items, seq) {
        if (seq !== seqOf) { boxes = []; seqOf = seq; }
        boxes = [...boxes.filter((b) => b.box.isConnected && b.box !== box), { box, items }];
        apply(); next();
      }
      return { SEL, watch, append, soon: () => { if (boxes.length && seqOf === renderSeq) plan(1500); } };
    })();
    /** Rangées et grilles de recommandations : suivi des demandes faites ici (follow) et de l'état de chacune (Got). */
    const followReco = (box, items, seq) => { follow(box, items, seq); Got.watch(box, items, seq); };
    /**
     * Enlève une carte ou une ligne. Accueil : la suivante de la liste (box._pool, posée par discoveryRow) prend sa place, du même genre si
     * possible, jamais un artiste déjà dans la rangée. Page : les suivantes remontent (grilles : la prochaine carte masquée apparaît).
     */
    function drop(el, skip = '') {
      if (el.classList.contains('is-previewing')) Preview.stop(); // son extrait jouait
      const box = el.closest('[data-on-list]'); const items = (box && box._onItems) || []; const i = items.findIndex((x) => x.key === el.dataset.on);
      const pool = (box && box._pool) || []; const x = items[i] || {}; const shown = new Set(items.map((y) => y.artist)); shown.add(skip);
      const free = (y) => !shown.has(y.artist) && !y.got; let k = pool.findIndex((y) => y.type === x.type && free(y)); if (k < 0) k = pool.findIndex(free);
      const next = k < 0 ? null : pool.splice(k, 1)[0];
      if (i >= 0) items.splice(i, 1, ...(next ? [next] : []));
      if (next) el.insertAdjacentHTML('afterend', next.type === 'album' ? cardHtml.discoAlbum(next) : cardHtml.disco(next));
      el.remove(); FitRows.apply();
    }
    return { sectionHtml, bind, drop, append: Got.append, artistDiscography, fromDiscovery, fromAlbum, fromRelease, fromLatest, follow, followReco, itemOf, ask, QUALITIES, mountRows: (box, items, seq) => { mountRows(box, items); follow(box, items, seq); } };
  })();

  function viewSearch(seq) {
    view.classList.add('no-hero'); setTitle(I18N.t('player.search'));
    const q = new URLSearchParams(location.search).get('q') || '';
    view.innerHTML = `<div class="searchbox"><i class="fa-solid fa-magnifying-glass"></i>
      <input type="search" id="q" placeholder="${I18N.ta('player.artists_albums_or_tracks')}" value="${esc(q)}" autocomplete="off" enterkeyhint="search" aria-label="${I18N.ta('player.search_your_library')}">
      <button type="button" class="clear" id="q-clear" aria-label="${I18N.ta('common.clear')}"${q ? '' : ' hidden'}><i class="fa-solid fa-xmark"></i></button></div>
      ${Offline.supported() ? `<div class="search-filters">${offlineToggleHtml()}</div>` : ''}
      <div id="results"></div>`;
    const input = $('#q');
    bindOfflineToggle(() => { lastQuery = null; runSearch(input.value.trim(), seq); });
    input.addEventListener('input', () => {
      $('#q-clear').hidden = !input.value;
      clearTimeout(searchTimer);
      searchTimer = setTimeout(() => {
        const url = input.value.trim() ? `/player/search?q=${enc(input.value.trim())}` : '/player/search';
        history.replaceState(history.state, '', url);
        runSearch(input.value.trim(), seq);
      }, 160);
    });
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter') { input.blur(); saveRecent(input.value.trim()); } });
    $('#q-clear').addEventListener('click', () => { input.value = ''; input.dispatchEvent(new Event('input')); input.focus(); });
    if (!q && window.matchMedia('(min-width: 900px)').matches) input.focus();
    lastQuery = null;
    runSearch(q, seq);
  }
  function saveRecent(q) {
    if (q.length < 2) return;
    store.set('recent-searches', [q, ...store.get('recent-searches', []).filter((x) => x.toLowerCase() !== q.toLowerCase())].slice(0, 8));
  }
  /** Colonnes de la recherche (ordinateur) : elles descendent jusqu'en bas du contenu, sous la barre de recherche. */
  function fitSearchCols() {
    const cols = $('.search-cols'); if (!cols) return;
    const bottom = $('#main').getBoundingClientRect().bottom;
    cols.style.height = `${Math.max(320, Math.floor(bottom - cols.getBoundingClientRect().top - 8))}px`;
  }
  window.addEventListener('resize', () => fitSearchCols());
  /** Recherche parmi les morceaux présents sur l'appareil (filtre coché, ou pas de réseau). */
  async function searchDevice(box, q, seq, noNetwork) {
    const found = matchDevice(await Offline.tracksOnDevice().catch(() => []), q);
    if (seq !== renderSeq || lastQuery !== q) return;
    const note = noNetwork ? `<p class="muted off-note"><i class="fa-solid fa-plane"></i> ${I18N.t('player.no_connection_results_from_the_tracks')}</p>`
      : `<p class="muted off-note"><i class="fa-solid fa-circle-down"></i> ${I18N.t('player.only_tracks_available_offline')}</p>`;
    if (!found.length) { box.innerHTML = `${note}<p class="empty">${I18N.t('player.no_track_kept_on_this_device', esc(q))}</p>`; return; }
    saveRecent(q);
    pageTracks = found; pageSource = { label: `${I18N.t('player.search_x', q)}`, href: `/player/search?q=${enc(q)}` };
    box.innerHTML = `${note}<section class="section"><div class="section-head"><h2>${I18N.t('common.tracks_2')}</h2><span class="muted">${found.length}</span></div>${trackRowsHtml(found)}</section>`;
    markCurrent(); renderPlayState();
  }
  async function runSearch(q, seq) {
    const box = $('#results');
    if (!box || q === lastQuery) return;
    lastQuery = q;
    if (searchCall) { searchCall.abort(); searchCall = null; }
    if (q.length < 2) {
      const recent = store.get('recent-searches', []);
      box.innerHTML = recent.length ? `<section class="section recent-searches"><div class="section-head"><h2>${I18N.t('player.recent_searches')}</h2><a href="#" data-rs-clear>${I18N.t('common.clear')}</a></div>
        ${recent.map((r) => `<div class="rs" data-rs="${esc(r)}"><i class="fa-solid fa-clock-rotate-left"></i><span>${esc(r)}</span></div>`).join('')}</section>`
        : `<p class="empty">${I18N.t('player.search_for_an_artist_an_album')}</p>`;
      return;
    }
    // Filtre « Morceaux disponibles hors ligne », ou serveur injoignable : recherche parmi les morceaux de l'appareil
    if (deviceOnly()) return searchDevice(box, q, seq, false);
    if (!Net.reachable()) return searchDevice(box, q, seq, true);
    const skey = `${withProfile(`/s?q=${enc(q)}`)}|${Swr.gen()}`; const kept = searched.get(skey);
    let r = kept && Date.now() - kept.at < 120000 ? JSON.parse(kept.text) : null;
    // Résultats précédents laissés à l'écran pendant la frappe : la roue seulement si la réponse tarde
    const wait = r ? 0 : setTimeout(() => { if (lastQuery === q && seq === renderSeq) box.innerHTML = loading('small'); }, box.firstElementChild ? 250 : 0);
    try {
      if (!r) {
        const ctl = searchCall = new AbortController(); const limit = setTimeout(() => ctl.abort(new Error('timeout')), 45000);
        try { r = await api(`/api/playlists/search?q=${enc(q)}`, { signal: ctl.signal }); } finally { clearTimeout(limit); if (searchCall === ctl) searchCall = null; }
        searched.set(skey, { text: JSON.stringify(r), at: Date.now() }); if (searched.size > 20) searched.delete(searched.keys().next().value);
      }
      clearTimeout(wait);
    } catch (err) {
      clearTimeout(wait);
      if (seq !== renderSeq || lastQuery !== q) return;
      if (err.offline) return searchDevice(box, q, seq, true); // pas de réseau : on cherche parmi les morceaux de l'appareil
      box.innerHTML = errorHtml(err); return;
    }
    if (seq !== renderSeq || lastQuery !== q) return;
    saveRecent(q);
    const tracks = (r.tracks || []).map((t) => ({ ...t, art: t.art || t.albumId }));
    const albums = r.albums || []; const artists = r.artists || [];
    if (!tracks.length && !albums.length && !artists.length) { box.innerHTML = `<p class="empty">${I18N.t('player.nothing_found_for_x_in_your', esc(q))}</p>${Online.sectionHtml(q)}`; Online.bind(q, []); return; }
    pageTracks = tracks; pageSource = { label: `${I18N.t('player.search_x', q)}`, href: `/player/search?q=${enc(q)}` };
    // Artiste en tête seulement s'il ressemble à la saisie (relevance, calculée par le serveur) : sinon l'album trouvé passe devant
    const artistFirst = artists[0] && (artists[0].relevance === undefined || artists[0].relevance > 0 || !albums.length);
    const best = artistFirst ? { kind: I18N.t('common.artist'), round: true, title: artists[0].name, art: artists[0].art, href: `/player/artist/${enc(artists[0].id)}`, play: `data-play-artist="${esc(artists[0].id)}"` }
      : albums[0] ? { kind: I18N.t('common.album'), title: albums[0].title, art: albums[0].art, href: `/player/album/${enc(albums[0].id)}`, play: `data-play-album="${esc(albums[0].id)}"` }
        : { kind: I18N.t('common.track_kind'), title: tracks[0].title, art: tracks[0].art, href: tracks[0].albumId ? `/player/album/${enc(tracks[0].albumId)}` : '', play: 'data-play-track="0"' };
    const shown = Math.min(tracks.length, 50);
    const bestHtml = `<section class="section"><div class="section-head"><h2>${I18N.t('player.top_result')}</h2></div>
          <div class="best card${best.round ? ' is-round' : ''}" data-href="${esc(best.href)}" data-play-href="${esc(best.href)}" ${best.play}>
            <div class="best-art">${imgHtml(best.art, best.title, best.round ? null : 'fa-compact-disc')}</div>
            <div class="best-title">${esc(best.title)}</div><span class="best-kind">${best.kind}</span>
            <button type="button" class="card-play" aria-label="${I18N.ta('player.play_3')}"><i class="fa-solid fa-play"></i></button></div></section>`;
    const titlesHtml = tracks.length ? `<section class="section"><div class="section-head"><h2>${I18N.t('common.tracks_2')}</h2></div>${trackRowsHtml(tracks.slice(0, 4), { showAlbum: false })}</section>` : '';
    const restHtml = `${shelfHtml(I18N.t('player.artists'), artists.map(cardHtml.artist).join(''))}
      ${shelfHtml(I18N.t('common.albums'), albums.map(cardHtml.album).join(''))}
      ${tracks.length > 4 ? `<section class="section"><div class="section-head"><h2>${I18N.t('player.all_tracks')}</h2><span class="muted">${tracks.length}${r.more ? '+' : ''}</span></div><div id="all-tracks">${trackRowsHtml(tracks.slice(0, shown))}</div>
        ${tracks.length > shown ? `<button type="button" class="chip" id="more-tracks">${I18N.t('player.show_more')}</button>` : ''}</section>` : ''}`;
    // Ordinateur : deux colonnes sur toute la hauteur, chacune défile seule (à gauche : meilleur résultat, artistes, albums,
    // tous les titres ; à droite : titres et « Trouver en ligne »). Téléphone : une colonne, « Trouver en ligne » en bas.
    box.innerHTML = isPhone()
      ? `<div class="top-grid">${bestHtml}${titlesHtml}</div>${restHtml}${Online.sectionHtml(q)}`
      : `<div class="search-cols"><div class="search-main">${bestHtml}${restHtml}</div><aside class="top-side">${titlesHtml}${Online.sectionHtml(q)}</aside></div>`;
    fitSearchCols();
    Online.bind(q, tracks); // « Trouver en ligne » : à droite sous les titres (ordinateur) ; tout en bas (téléphone)
    const moreBtn = $('#more-tracks');
    if (moreBtn) moreBtn.addEventListener('click', () => { $('#all-tracks').innerHTML = trackRowsHtml(tracks); moreBtn.remove(); markCurrent(); });
    markCurrent(); renderPlayState();
  }

  // --- Bibliothèque ---
  // Tris de la bibliothèque, par onglet. Navidrome (API Subsonic) ne sait pas trier les albums de Z à A, ni les titres.
  const LIB_SORTS = {
    albums: [['recent', I18N.t('player.recently_added')], ['played', I18N.t('player.recently_played')], ['name', I18N.t('player.name_a_z')], ['name-desc', I18N.t('player.name_z_a')], ['year', I18N.t('player.release_year')], ['random', I18N.t('player.random')]],
    artists: [['name', I18N.t('player.name_a_z')], ['name-desc', I18N.t('player.name_z_a')]],
    tracks: [['title', I18N.t('common.title_a_z')], ['title-desc', I18N.t('player.title_z_a')], ['artist', I18N.t('common.artist_a_z')], ['album', I18N.t('player.album_a_z')], ['recent', I18N.t('player.recently_added')]],
    playlists: [['updated', I18N.t('common.last_update')], ['name', I18N.t('player.name_a_z')], ['name-desc', I18N.t('player.name_z_a')]]
  };
  const LIB_DEFAULT = { albums: 'recent', artists: 'name', tracks: 'title', playlists: 'updated' };
  const sortsFor = (tab) => LIB_SORTS[tab].filter(([k]) => SERVER !== 'navidrome' || !((tab === 'albums' && k === 'name-desc') || tab === 'tracks'));

  async function viewLibrary(seq) {
    view.classList.add('no-hero'); setTitle(I18N.t('common.library'));
    const params = new URLSearchParams(location.search);
    // Onglet et tri retenus : noms anglais depuis la 2.1 (« titres », « artistes » relus sous leur nouveau nom)
    const OLD_TAB = { titres: 'tracks', artistes: 'artists' };
    const kept = store.get('lib-tab', 'albums');
    const tab = LIB_SORTS[params.get('tab')] ? params.get('tab') : (LIB_SORTS[OLD_TAB[kept] || kept] ? (OLD_TAB[kept] || kept) : 'albums');
    const sorts = sortsFor(tab);
    const oldName = Object.keys(OLD_TAB).find((k) => OLD_TAB[k] === tab);
    const saved = store.get(`lib-sort-${tab}`, oldName ? store.get(`lib-sort-${oldName}`, LIB_DEFAULT[tab]) : LIB_DEFAULT[tab]);
    const sort = sorts.some(([k]) => k === params.get('sort')) ? params.get('sort') : (sorts.some(([k]) => k === saved) ? saved : (sorts[0] || [''])[0]);
    const q = (params.get('q') || '').slice(0, 100);
    store.set('lib-tab', tab); if (sort) store.set(`lib-sort-${tab}`, sort);
    const urlOf = (o) => { const u = new URLSearchParams({ tab, ...(sort ? { sort } : {}), ...(q ? { q } : {}), ...o }); [...u.keys()].forEach((k) => { if (!u.get(k)) u.delete(k); }); return `/player/library?${u}`; };
    const chip = (k, label) => `<a class="chip${tab === k ? ' is-on' : ''}" data-go data-replace href="/player/library?tab=${k}">${label}</a>`;
    const what = { albums: 'albums', artists: 'artists', tracks: 'tracks', playlists: 'playlists' }[tab]; // clés player.filter_* / player.sort_*
    const byName = (tab === 'albums' || tab === 'artists') && (sort === 'name' || sort === 'name-desc') && !q;
    const skKind = { albums: 'cards', playlists: 'cards', artists: 'artists' }[tab]; // squelette de la forme de la liste
    view.innerHTML = `<h1 class="page">${I18N.t('common.library')}</h1>
      <div class="chips">${chip('albums', I18N.t('common.albums'))}${chip('artists', I18N.t('player.artists'))}${chip('tracks', I18N.t('common.tracks_2'))}${chip('playlists', I18N.t('common.playlists'))}<a class="chip lib-pod-chip" data-go href="/player/podcasts"><i class="fa-solid fa-podcast"></i> ${I18N.t('player.podcasts')}</a>
        <span class="lib-actions">${tab === 'playlists' ? `<button type="button" class="chip" data-new-playlist><i class="fa-solid fa-plus"></i> ${I18N.t('common.new_playlist')}</button>` : ''}<a class="chip" data-go href="/player/custom"><i class="fa-solid fa-wand-magic-sparkles"></i> ${I18N.t('player.custom_playlist')}</a><a class="chip" data-go href="/player/offline"><i class="fa-solid fa-circle-down"></i> ${I18N.t('player.on_this_device_2')}</a><a class="chip lib-dl-chip" data-go href="/player/downloads"><i class="fa-solid fa-cloud-arrow-down"></i> ${I18N.t('common.downloads')} <b class="dl-count" data-dl-count hidden></b></a></span></div>
      <div class="lib-tools">
        <div class="lib-filter"><i class="fa-solid fa-filter"></i>
          <input type="search" id="lib-q" value="${esc(q)}" placeholder="${I18N.ta(`player.filter_${what}`)}" autocomplete="off" enterkeyhint="search" aria-label="${I18N.ta(`player.filter_${what}`)}">
          <button type="button" class="clear" id="lib-q-clear" aria-label="${I18N.ta('common.clear_the_filter')}"${q ? '' : ' hidden'}><i class="fa-solid fa-xmark"></i></button></div>
        ${sorts.length > 1 ? `<select class="select" id="lib-sort" aria-label="${I18N.ta(`player.sort_${what}`)}">${sorts.map(([k, l]) => `<option value="${k}"${k === sort ? ' selected' : ''}>${l}</option>`).join('')}</select>` : ''}
        ${tab === 'tracks' ? offlineToggleHtml() : CardSize.html('library')}
      </div>
      ${tab === 'tracks' ? '' : '<div id="lib-prev"></div>'}<div class="grid" id="lib-grid"></div><div class="sentinel" id="lib-more"></div><div id="lib-status">${loading(skKind)}</div>${tab === 'tracks' ? '' : `<nav class="az" id="lib-az" hidden aria-label="${I18N.ta('player.go_to_letter')}"></nav>`}`;
    view.classList.toggle('has-az', byName); // place de la barre # A … Z, à droite
    const sel = $('#lib-sort');
    if (sel) sel.addEventListener('change', () => go(urlOf({ sort: sel.value }), { replace: true }));
    CardSize.bind();
    // Filtre : la liste est relue au serveur (elle n'est chargée qu'en partie), sauf pour les playlists
    const input = $('#lib-q'); let timer = null;
    const apply = () => { const v = input.value.trim(); if (v === q) return; go(urlOf({ q: v }), { replace: true, keepFocus: true }); };
    input.addEventListener('input', () => { $('#lib-q-clear').hidden = !input.value; if (tab === 'playlists') return filterPlaylists(); clearTimeout(timer); timer = setTimeout(apply, 400); });
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter') { clearTimeout(timer); apply(); } if (e.key === 'Escape' && input.value) { e.stopPropagation(); input.value = ''; input.dispatchEvent(new Event('input')); } });
    $('#lib-q-clear').addEventListener('click', () => { input.value = ''; input.dispatchEvent(new Event('input')); if (tab !== 'playlists') { clearTimeout(timer); apply(); } input.focus(); });
    const grid = $('#lib-grid'); const status = $('#lib-status');

    if (tab === 'playlists') {
      try {
        let lists = homeData ? homeData.playlists : (await apiSwr('/api/player/home', seq)).playlists;
        if (seq !== renderSeq) return;
        lists = lists.slice();
        if (sort === 'name' || sort === 'name-desc') lists.sort((a, b) => a.title.localeCompare(b.title, 'fr', { sensitivity: 'base' }) * (sort === 'name-desc' ? -1 : 1));
        grid.innerHTML = DRAFTS.map((d) => `<div class="card is-draft" data-name="${esc(fold(d))}" title="${I18N.ta('player.empty_add_a_track_to_it')}">
            <div class="card-cover">${phHtml(d, 'fa-list')}<button type="button" class="card-more" data-draft-rm="${esc(d)}" aria-label="${I18N.ta('common.give_up_x', esc(d))}" title="${I18N.ta('common.give_up')}"><i class="fa-solid fa-xmark"></i></button></div>
            <div class="card-title" translate="no">${esc(d)}</div><div class="card-sub">${I18N.t('player.empty_created_when_the_first_track')}</div></div>`).join('')
          + lists.map((p) => cardHtml.playlist(p).replace('<div class="card"', `<div class="card" data-name="${esc(fold(p.title))}"`)).join('');
        status.innerHTML = lists.length || DRAFTS.length ? '' : `<p class="empty">${I18N.t('player.no_playlists_create_one_with_new')}</p>`;
        // Beaucoup de playlists, triées par nom : la même barre # A … Z (toute la liste est déjà là, on y défile)
        if (lists.length >= AZ_PLAYLISTS && (sort === 'name' || sort === 'name-desc')) {
          view.classList.add('has-az');
          const first = {}; const n = {}; lists.forEach((p, i) => { const c = fold(p.title)[0] || ''; const l = /[a-z]/.test(c) ? c.toUpperCase() : '#'; if (!n[l]) { n[l] = 0; first[l] = i; } n[l]++; });
          const order = '#ABCDEFGHIJKLMNOPQRSTUVWXYZ'.split(''); if (sort === 'name-desc') order.reverse();
          const off = letterBar(order.map((l) => ({ letter: l, offset: first[l] || 0, count: n[l] || 0 })), (i) => { const c = grid.children[DRAFTS.length + i]; const m = $('#main'); if (c) m.scrollTop += c.getBoundingClientRect().top - m.getBoundingClientRect().top - 76; }, 'common.count_playlists');
          cleanup = off;
        }
        filterPlaylists();
      } catch (err) { status.innerHTML = errorHtml(err); }
      renderPlayState(); return;
    }
    if (tab === 'tracks') {
      bindOfflineToggle(() => go(urlOf({}), { replace: true }));
      if (deviceOnly() || !Net.reachable() || navigator.onLine === false) return libraryTracksDevice(seq, sort, q, urlOf({}), !deviceOnly());
      return libraryTracks(seq, sort, q, urlOf({}));
    }

    return libraryGrid(seq, { tab, sort, q, skKind, byName });
  }

  /** Où on en était dans une grille de la Bibliothèque : position du premier élément visible, retrouvée au retour sur la page. */
  const gridSpots = new Map();
  /**
   * Bibliothèque › Albums et Artistes : par paquets de 60. Triés par nom, la barre # A … Z saute à une lettre : la liste repart de là, et ce qui
   * précède se charge en remontant, comme pour les titres. La liste commence toujours au début d'une ligne (multiple du nombre de colonnes) :
   * ajouter des lignes au-dessus ne déplace pas les cartes d'une colonne à l'autre.
   */
  async function libraryGrid(seq, { tab, sort, q, skKind, byName }) {
    const PAGE = 60; const grid = $('#lib-grid'); const status = $('#lib-status'); const prev = $('#lib-prev'); const main = $('#main');
    const isAlbums = tab === 'albums'; const countKey = isAlbums ? 'common.count_albums' : 'player.count_artists';
    const win = { start: 0, count: 0, busy: false, done: false, gen: 0 }; // gen : change à chaque saut (réponses d'avant ignorées)
    const url = (from, size) => `/api/player/${tab}?sort=${sort}&start=${from}&size=${size}${q ? `&q=${enc(q)}` : ''}`;
    const html = (items) => items.map(isAlbums ? cardHtml.album : cardHtml.artist).join('');
    const cols = () => Math.max(1, getComputedStyle(grid).gridTemplateColumns.split(' ').filter((x) => x !== 'none').length);
    const paintPrev = () => { prev.innerHTML = win.start > 0 ? `<div class="lib-prev"><span class="spinner"></span> ${I18N.t('player.x_before', I18N.n(countKey, win.start))}</div>` : ''; };
    const empty = () => `<p class="empty">${q ? `${I18N.t('player.nothing_matches_x', esc(q))}` : isAlbums ? (sort === 'played' ? I18N.t('player.no_album_played_yet') : I18N.t('player.no_albums')) : I18N.t('player.no_artists')}</p>`;

    const more = async () => {
      if (win.busy || win.done || seq !== renderSeq) return;
      win.busy = true; const { gen } = win; const at = win.start + win.count;
      try {
        // Début de liste : copie de l'appareil tout de suite (sauf « Au hasard ») ; redessiné si le serveur dit autre chose
        const r = at || sort === 'random' ? await api(url(at, PAGE)) : await apiSwr(url(0, PAGE), seq, { keep: () => win.start > 0 || win.count > PAGE });
        if (seq !== renderSeq || gen !== win.gen) return;
        if (serverChanged(r)) return;
        grid.insertAdjacentHTML('beforeend', html(r.items));
        win.count += r.items.length; win.done = !r.more || !r.items.length;
        status.innerHTML = win.done && !win.count && !win.start ? empty()
          : win.done ? (q && r.sorted === false ? `<p class="muted lib-note">${I18N.t('player.filtered_by_the_server_in_its')}</p>` : '') : loading(skKind);
        renderPlayState();
      } catch (err) { if (gen !== win.gen || seq !== renderSeq) return; win.busy = false; return loadFailed(status, err, more, skKind); }
      win.busy = false;
      if (!win.done) again();
    };

    /** Les lignes d'avant, ajoutées en haut sans faire sauter la liste. */
    async function previous() {
      if (win.busy || !win.start || seq !== renderSeq) return;
      win.busy = true; const { gen } = win; const n = cols();
      const from = Math.max(0, win.start - Math.max(n, Math.floor(PAGE / n) * n));
      try {
        const r = await api(url(from, win.start - from));
        if (seq !== renderSeq || gen !== win.gen) return; // réponse d'avant un saut : ignorée
        const first = grid.firstElementChild; const before = first ? first.getBoundingClientRect().top : 0;
        grid.insertAdjacentHTML('afterbegin', html(r.items));
        win.start = from; win.count += r.items.length; paintPrev();
        if (first) main.scrollTop += first.getBoundingClientRect().top - before;
        renderPlayState();
      } catch (err) { if (gen === win.gen) win.busy = false; toast(err.message); return; }
      win.busy = false;
      if (win.start) lookAgain(topIO, prev);
      if (!win.done) again();
    }

    const scrollToCard = (i, gap) => { const c = grid.children[i]; if (c) main.scrollTop += c.getBoundingClientRect().top - main.getBoundingClientRect().top - gap; };
    /** Position de la liste : déjà chargée → on y défile ; sinon la liste repart de la ligne qui la contient. `gap` : place laissée au-dessus. */
    let jumpedAt = 0;
    async function jump(offset, gap = 76) {
      if (offset >= win.start && offset < win.start + win.count) { scrollToCard(offset - win.start, gap); return; }
      const gen = ++win.gen; win.start = offset - (offset % cols()); win.count = 0; win.done = false; win.busy = false;
      grid.textContent = ''; paintPrev(); status.innerHTML = loading(skKind);
      const sliding = Date.now() - jumpedAt < 400; jumpedAt = Date.now(); // doigt qui glisse sur les lettres : on attend qu'il se pose pour charger
      if (sliding) { win.busy = true; await new Promise((ok) => setTimeout(ok, 200)); if (gen !== win.gen || seq !== renderSeq) return; win.busy = false; }
      await more();
      if (gen !== win.gen || seq !== renderSeq) return; // autre lettre touchée entre-temps
      scrollToCard(offset - win.start, gap); // la lettre en haut de l'écran ; ce qui précède se charge au-dessus
      previous();
    }

    const again = watchSentinel(more);
    const topIO = new IntersectionObserver((entries) => { if (entries.some((e) => e.isIntersecting)) previous(); }, { root: main, rootMargin: '800px 0px 0px 0px' });
    topIO.observe(prev);
    const here = location.pathname + location.search; const bottomCleanup = cleanup; let cleanupAz = null;
    cleanup = () => {
      const top = main.getBoundingClientRect().top; const i = [...grid.children].findIndex((c) => c.getBoundingClientRect().bottom > top + 76);
      if (i > 0 && main.scrollTop > 0) gridSpots.set(here, { at: win.start + i, gap: grid.children[i].getBoundingClientRect().top - top }); else gridSpots.delete(here);
      if (bottomCleanup) bottomCleanup(); topIO.disconnect(); if (cleanupAz) cleanupAz();
    };
    if (byName) api(`/api/player/${tab}/index?sort=${sort}`).then((r) => {
      if (seq !== renderSeq) return;
      if (r.letters) cleanupAz = letterBar(r.letters, (o) => jump(o), countKey); else view.classList.remove('has-az');
    }).catch(() => { if (seq === renderSeq) view.classList.remove('has-az'); });
    // Retour sur la page (depuis un album, un artiste) : là où on en était, même loin dans la liste
    const spot = restoring && sort !== 'random' ? gridSpots.get(here) : null;
    if (!spot) { more(); return; }
    scrolls.delete(here); // la position en pixels ne veut plus rien dire : la liste ne repart pas du même endroit
    if (spot.at < PAGE) { await more(); scrollToCard(spot.at, spot.gap); } else await jump(spot.at, spot.gap);
  }

  /** Premier passage (serveur pas encore connu, ou changé) : les tris proposés en dépendent, on réaffiche l'onglet. */
  function serverChanged(r) {
    if (!r.server || r.server === SERVER) return false;
    SERVER = r.server; store.set('server', SERVER);
    render(false);
    return true;
  }

  /** Barre # A … Z : le long du bord droit du contenu (la file d'attente peut être ouverte à côté). */
  function placeAz() {
    const az = $('#lib-az'); if (!az || az.hidden) return;
    const r = $('#main').getBoundingClientRect();
    if (isPhone()) {
      // Téléphone : toute la hauteur libre, de la barre du haut au mini-lecteur (ou aux onglets)
      const top = $('#topbar').getBoundingClientRect().bottom + 4;
      const bar = $('#bar'); const below = bar && !bar.classList.contains('is-empty') ? bar : $('#tabs') || bar;
      const bottom = (below ? below.getBoundingClientRect().top : window.innerHeight) - 6;
      az.classList.add('is-tall');
      az.style.right = '0px'; az.style.top = `${top}px`; az.style.height = `${Math.max(160, bottom - top)}px`;
      return;
    }
    az.classList.remove('is-tall'); az.style.height = '';
    az.style.right = `${Math.max(2, window.innerWidth - r.right + 10)}px`;
    az.style.top = `${r.top + r.height / 2}px`;
  }
  window.addEventListener('resize', placeAz);

  /** Playlists : filtre sur place (la liste est déjà toute chargée). */
  const AZ_PLAYLISTS = 30; // en dessous, la barre des lettres ne sert à rien
  function filterPlaylists() {
    const f = fold($('#lib-q') ? $('#lib-q').value : ''); let any = false;
    const az = $('#lib-az'); if (az && az.firstChild) { az.hidden = Boolean(f); placeAz(); }
    $$('#lib-grid .card').forEach((c) => { const ok = !f || (c.dataset.name || '').includes(f); c.style.display = ok ? '' : 'none'; any = any || ok; });
    const st = $('#lib-status');
    if (st && f && !any) st.innerHTML = `<p class="empty">${I18N.t('common.no_playlist_matches')}</p>`;
    else if (st && st.querySelector('.empty') && f) st.innerHTML = '';
  }

  /** Une page n'a pas pu être chargée (serveur occupé, trop de requêtes…) : on s'arrête et on propose de réessayer. */
  function loadFailed(status, err, retry, kind) {
    status.innerHTML = `${errorHtml(err)}<button type="button" class="chip" data-retry>${I18N.t('common.try_again')}</button>`;
    $('[data-retry]', status).addEventListener('click', () => { status.innerHTML = loading(kind); retry(); });
  }
  /** Chargement au fil du défilement : la suite quand on approche du bas. Rend `again`, à appeler après chaque page chargée. */
  function watchSentinel(more) {
    const mark = $('#lib-more');
    const io = new IntersectionObserver((entries) => { if (entries.some((e) => e.isIntersecting)) more(); }, { root: $('#main'), rootMargin: '1000000px 0px 800px 0px' }); // vers le haut : sans limite, un saut tout en bas peut dépasser le repère
    io.observe(mark);
    cleanup = () => io.disconnect();
    return () => lookAgain(io, mark);
  }

  /** Bibliothèque › Titres : tous les morceaux, chargés au fil du défilement ; ▶ et aléatoire sur ceux déjà chargés. */
  /**
   * Bibliothèque › Titres : tous les morceaux, par paquets de 500. Triés par titre, une barre # A … Z à droite saute à
   * une lettre : la liste repart de là (bouton « Titres précédents » en haut pour remonter). ▶ et aléatoire jouent les
   * titres chargés.
   */
  /** Bibliothèque › Titres, morceaux de l'appareil seulement (filtre coché, ou pas de réseau) : liste complète, sans serveur. */
  async function libraryTracksDevice(seq, sort, q, href, noNetwork) {
    const list = sortDevice(matchDevice(await Offline.tracksOnDevice().catch(() => []), q), sort);
    if (seq !== renderSeq) return;
    pageTracks = list; pageSource = { label: q ? `${I18N.t('player.x_tracks_on_this_device', q)}` : I18N.t('player.tracks_on_this_device'), href };
    $('#lib-grid').outerHTML = `${noNetwork ? `<p class="muted off-note"><i class="fa-solid fa-plane"></i> ${I18N.t('player.no_connection_only_the_tracks_kept')}</p>` : ''}
      <div class="actions" style="padding-top:0">
        <button type="button" class="btn-play" data-play-page="${esc(href)}" aria-label="${I18N.ta('player.play_the_tracks')}"${list.length ? '' : ' disabled'}><i class="fa-solid fa-play"></i></button>
        <button type="button" class="btn-icon" data-page-shuffle aria-label="${I18N.ta('player.shuffle')}" title="${I18N.ta('player.shuffle')}"${list.length ? '' : ' disabled'}><i class="fa-solid fa-shuffle"></i></button>
        <span class="muted" id="lib-count">${I18N.t('player.x_on_this_device', I18N.n('common.count_titles', list.length))}</span></div>
      <div class="tracks" id="lib-tracks">${list.length ? trackRowsHtml(list) : ''}</div>`;
    $('#lib-status').innerHTML = list.length ? '' : `<p class="empty">${q ? `${I18N.t('player.no_track_kept_on_this_device', esc(q))}` : I18N.t('player.no_tracks_on_this_device_turn')}</p>`;
    markCurrent(); renderPlayState();
  }
  function libraryTracks(seq, sort, q, href) {
    const PAGE = 500;
    pageTracks = []; pageSource = { label: q ? `${I18N.t('player.x_tracks', q)}` : I18N.t('player.all_tracks'), href };
    $('#lib-grid').outerHTML = `<div class="actions" style="padding-top:0">
        <button type="button" class="btn-play" data-play-page="${esc(href)}" aria-label="${I18N.ta('player.play_the_tracks')}"><i class="fa-solid fa-play"></i></button>
        <button type="button" class="btn-icon" data-page-shuffle aria-label="${I18N.ta('player.shuffle')}" title="${I18N.ta('player.shuffle')}"><i class="fa-solid fa-shuffle"></i></button>
        <span class="muted" id="lib-count"></span></div>
      <div id="lib-prev"></div>
      <div class="tracks" id="lib-tracks"><div class="tracks-head"><span style="text-align:right">#</span><span>${I18N.t('common.title')}</span><span>${I18N.t('common.album')}</span><span style="text-align:right"><i class="fa-regular fa-clock"></i></span><span></span></div></div>
      <nav class="az" id="lib-az" hidden aria-label="${I18N.ta('player.go_to_letter')}"></nav>`;
    const list = $('#lib-tracks'); const status = $('#lib-status');
    const win = { start: 0, busy: false, done: false, total: null, gen: 0 }; // gen : change à chaque saut (réponses d'avant ignorées)
    const rowsHtml = (items, from) => items.map((t, k) => trackRowHtml(t, from + k, { pos: win.start + from + k + 1 })).join('');
    const renumber = () => { $$('.trow', list).forEach((r, k) => { r.dataset.i = k; const m = r.querySelector('[data-more]'); if (m) m.dataset.more = k; }); };
    const url = (start, size) => `/api/player/tracks?sort=${sort}&start=${start}&size=${size}${q ? `&q=${enc(q)}` : ''}`;
    // Après un saut à une lettre : en remontant, les titres d'avant se chargent tout seuls (zone en haut de la liste)
    const prevBtn = () => {
      $('#lib-prev').innerHTML = win.start > 0 ? `<div class="lib-prev"><span class="spinner"></span> ${I18N.t('player.x_before', I18N.n('common.count_titles', win.start))}</div>` : '';
    };

    const more = async () => {
      if (win.busy || win.done || seq !== renderSeq) return;
      win.busy = true;
      try {
        const gen = win.gen;
        const at = win.start + pageTracks.length;
        const r = at ? await api(url(at, PAGE)) : await apiSwr(url(0, PAGE), seq, { keep: () => win.start > 0 || pageTracks.length > PAGE });
        if (seq !== renderSeq || gen !== win.gen) return;
        if (serverChanged(r)) return;
        const from = pageTracks.length;
        pageTracks.push(...r.items);
        // Premier paquet : 100 lignes affichées tout de suite, les autres juste après (sauf retour à une position plus basse)
        if (!from && !win.start && r.items.length > 150 && !scrolls.get(location.pathname + location.search)) {
          list.insertAdjacentHTML('beforeend', rowsHtml(r.items.slice(0, 100), 0)); status.innerHTML = loading();
          await new Promise((ok) => { const h = setTimeout(ok, 60); requestAnimationFrame(() => setTimeout(() => { clearTimeout(h); ok(); }, 0)); });
          if (seq !== renderSeq || gen !== win.gen) return;
          list.insertAdjacentHTML('beforeend', r.items.slice(100).map((t, k) => trackRowHtml(t, 100 + k, { pos: 101 + k })).join(''));
        } else list.insertAdjacentHTML('beforeend', rowsHtml(r.items, from));
        primeHearts();
        win.done = !r.more || !r.items.length;
        if (r.total) win.total = r.total;
        $('#lib-count').textContent = win.total ? I18N.n('common.count_titles', win.total) : (win.done ? I18N.n('common.count_titles', win.start + pageTracks.length) : '');
        status.innerHTML = win.done && !pageTracks.length && !win.start ? `<p class="empty">${q ? `${I18N.t('player.no_track_matches_x', esc(q))}` : I18N.t('common.no_tracks')}</p>` : win.done ? '' : loading();
        markCurrent(); renderPlayState();
      } catch (err) { win.busy = false; return loadFailed(status, err, more); }
      win.busy = false;
      if (!win.done) again();
    };

    /** « Titres précédents » : le paquet d'avant, ajouté en haut sans faire sauter la liste. */
    async function previous() {
      if (win.busy || !win.start) return;
      win.busy = true;
      const from = Math.max(0, win.start - PAGE); const gen = win.gen;
      try {
        const r = await api(url(from, win.start - from));
        if (seq !== renderSeq || gen !== win.gen) return; // réponse d'avant un saut : ignorée
        const main = $('#main'); const before = list.offsetHeight;
        win.start = from;
        pageTracks.unshift(...r.items);
        list.querySelector('.tracks-head').insertAdjacentHTML('afterend', rowsHtml(r.items, 0));
        renumber(); prevBtn(); primeHearts();
        main.scrollTop += list.offsetHeight - before;
        markCurrent(); renderPlayState();
      } catch (err) { toast(err.message); win.busy = false; return; }
      win.busy = false;
      // Toujours en haut (défilement rapide vers le haut) : le paquet d'avant
      const z = $('#lib-prev'); const m = $('#main').getBoundingClientRect();
      if (win.start && z && z.getBoundingClientRect().bottom > m.top - 800) previous(); else if (!win.done) again(); // bas de liste atteint pendant ce temps : la suite
    }

    /** Lettre : déjà chargée → on y défile ; sinon la liste repart de sa position. */
    async function jump(offset) {
      const main = $('#main');
      const k = offset - win.start;
      const scrollToRow = (i) => {
        const row = list.querySelector(`.trow[data-i="${i}"]`);
        if (row) main.scrollTop += row.getBoundingClientRect().top - main.getBoundingClientRect().top - 70;
      };
      if (k >= 0 && k < pageTracks.length) { scrollToRow(k); return; }
      win.gen++; win.start = offset; win.done = false; pageTracks.length = 0;
      $$('.trow', list).forEach((r) => r.remove());
      prevBtn();
      status.innerHTML = loading();
      win.busy = false;
      await more();
      scrollToRow(0); // la lettre en haut de l'écran ; les titres d'avant se chargent au-dessus
      previous();
    }

    const again = watchSentinel(more);
    const topIO = new IntersectionObserver((entries) => { if (entries.some((e) => e.isIntersecting) && win.start) previous(); }, { root: $('#main'), rootMargin: '800px 0px 0px 0px' });
    topIO.observe($('#lib-prev'));
    const bottomCleanup = cleanup;
    let cleanupAz = null; // bulle de la lettre (barre # A … Z), posée sur la page
    cleanup = () => { if (bottomCleanup) bottomCleanup(); topIO.disconnect(); if (cleanupAz) cleanupAz(); };
    more();

    // Index alphabétique (titre A → Z ou Z → A, sans filtre)
    api(`/api/player/tracks/index?sort=${sort}${q ? `&q=${enc(q)}` : ''}`).then((r) => {
      if (seq === renderSeq && r.letters) cleanupAz = letterBar(r.letters, jump, 'common.count_titles');
    }).catch(() => {});
  }

  /** Barre # A … Z (Bibliothèque) : `letters` [{ letter, offset, count }], `jump(position)`. Rend de quoi retirer la bulle. */
  function letterBar(letters, jump, countKey) {
    const az = $('#lib-az');
    az.innerHTML = letters.map((l) => `<button type="button" data-az="${l.offset}"${l.count ? '' : ' disabled'} title="${l.count ? `${l.letter} : ${I18N.n(countKey, l.count)}` : I18N.ta('player.nothing_in_x', l.letter)}">${l.letter}</button>`).join('');
    az.hidden = false; placeAz();
    // Toucher et glisser le long de la barre (téléphone) : la liste suit le doigt, lettre par lettre (comme les
    // contacts de l'iPhone), avec la lettre en grand à côté. Seule la hauteur compte : le doigt peut déborder de la barre.
    let target = null; let lastJump = 0; let jumpTimer = null;
    const bubble = document.createElement('div'); bubble.className = 'az-bubble'; bubble.hidden = true; document.body.appendChild(bubble);
    const go = () => { if (target) { lastJump = Date.now(); jump(Number(target.dataset.az)); } };
    const pick = (y) => {
      const btns = $$('[data-az]', az); const box = az.getBoundingClientRect();
      const i = Math.max(0, Math.min(btns.length - 1, Math.floor(((y - box.top) / box.height) * btns.length)));
      let btn = btns[i];
      for (let d = 1; btn && btn.disabled && d < btns.length; d++) btn = btns[i + d] && !btns[i + d].disabled ? btns[i + d] : btns[i - d] && !btns[i - d].disabled ? btns[i - d] : btn; // lettre vide : la plus proche
      if (!btn || btn.disabled || btn === target) return;
      $$('[data-az].is-on', az).forEach((o) => o.classList.remove('is-on')); btn.classList.add('is-on'); target = btn;
      bubble.textContent = btn.textContent; bubble.hidden = false;
      bubble.style.top = `${Math.min(Math.max(y, box.top + 30), box.bottom - 30)}px`;
      if (navigator.vibrate) try { navigator.vibrate(4); } catch (err) { /* rien */ }
      clearTimeout(jumpTimer); // au plus un saut toutes les 150 ms ; le dernier est toujours fait
      const wait = 150 - (Date.now() - lastJump);
      if (wait <= 0) go(); else jumpTimer = setTimeout(go, wait);
    };
    az.addEventListener('pointerdown', (e) => { if (e.pointerType === 'mouse') return; e.preventDefault(); az.setPointerCapture(e.pointerId); target = null; pick(e.clientY); });
    az.addEventListener('pointermove', (e) => { if (e.pointerType !== 'mouse' && az.hasPointerCapture(e.pointerId)) pick(e.clientY); });
    const end = (e) => {
      if (e.pointerType === 'mouse') return;
      bubble.hidden = true;
      const t = target; setTimeout(() => t && t.classList.remove('is-on'), 400);
    };
    az.addEventListener('pointerup', end); az.addEventListener('pointercancel', end);
    az.addEventListener('click', (e) => { const b = e.target.closest('[data-az]'); if (b && !b.disabled && e.pointerType !== 'touch') jump(Number(b.dataset.az)); });
    return () => bubble.remove();
  }

  // --- Album ---
  async function viewAlbum(seq, id) {
    view.classList.remove('no-hero'); view.innerHTML = loading('hero');
    const d = await apiSwr(`/api/player/album?id=${enc(id)}`, seq);
    if (seq !== renderSeq) return;
    const a = d.album; const tracks = d.tracks.map((t) => ({ ...t, album: t.album || a.title, albumId: t.albumId || a.id, art: t.art || a.art }));
    const href = `/player/album/${enc(a.id)}`;
    pageTracks = tracks; pageSource = { label: albumName(a), href };
    setTitle(albumName(a));
    const total = tracks.reduce((s, t) => s + (t.duration || 0), 0);
    view.innerHTML = `<div class="hero" style="--hero:hsl(${hue(albumName(a))} 45% 35%)">
        <div class="hero-art">${imgHtml(a.art, albumName(a), 'fa-compact-disc', 'big')}</div>
        <div class="hero-text"><div class="hero-kind">${I18N.t('common.album')}</div><h1 class="hero-title" translate="no">${esc(albumName(a))}</h1>
          <div class="hero-meta">${a.artistId ? `<a data-go href="/player/artist/${enc(a.artistId)}">${esc(a.artist)}</a>` : `<b>${esc(a.artist)}</b>`}${a.year ? ` · ${a.year}` : ''} · ${I18N.n('common.count_titles', tracks.length)}${total ? `, ${fmtLong(total)}` : ''}</div></div></div>
      <div class="actions">
        <button type="button" class="btn-play" data-play-page="${esc(href)}" aria-label="${I18N.ta('player.play_the_album')}"><i class="fa-solid fa-play"></i></button>
        <button type="button" class="btn-icon" data-page-shuffle aria-label="${I18N.ta('player.shuffle')}" title="${I18N.ta('player.shuffle')}"><i class="fa-solid fa-shuffle"></i></button>
        <button type="button" class="btn-icon" data-page-more aria-label="${I18N.ta('player.more_options')}" title="${I18N.ta('player.more_options')}"><i class="fa-solid fa-ellipsis"></i></button>
      </div>
      <div id="album-dl"></div>
      <div id="album-tracks">${tracks.length ? trackRowsHtml(tracks, { numbered: true, showArt: false, showAlbum: false, discs: true }) : `<p class="empty">${I18N.t('player.no_tracks_in_this_album')}</p>`}</div>
      <div id="more-albums"></div>`;
    markCurrent(); renderPlayState();
    if (showMissing()) albumMissing(seq, a); // morceaux manquants (liste officielle), en arrière-plan
    // « Plus de <artiste> » : ses autres albums
    if (a.artistId) {
      api(`/api/player/artist?id=${enc(a.artistId)}`).then((r) => {
        if (seq !== renderSeq) return;
        const others = r.albums.filter((x) => x.id !== a.id);
        if (others.length) { $('#more-albums').innerHTML = shelfHtml(`${I18N.t('player.more_from_x', r.artist.name)}`, others.map(cardHtml.album).join(''), `/player/artist/${enc(a.artistId)}`); renderPlayState(); }
      }).catch(() => {});
    }
  }

  // --- Album : morceaux manquants, à télécharger ----------------------------------------------------------------
  // Les morceaux de la liste officielle (Deezer) qu'on n'a pas sont ajoutés à leur place, grisés, avec les 3 boutons de
  // téléchargement ; « Compléter l'album » les demande tous. Ils passent par l'Import par lot (recherche Soulseek puis
  // téléchargement) ; l'état de chacun est relu toutes les 3 s, et l'album l'est aussi quand un morceau vient d'arriver.
  const QUALITIES = [['greater', I18N.t('common.lossless'), 'fa-gem', I18N.t('player.lossless_flac_alac')], ['exact', '320k', 'fa-download', I18N.t('common.mp3_320_kbps')], ['lower', '< 320k', 'fa-bolt', I18N.t('player.mp3_under_320_kbps')]];
  const ACTIVE = ['pending', 'working', 'started'];
  /**
   * Extraits (30 s) des morceaux qu'on n'a pas : mêmes sources que le site (extrait Deezer, Beatport ou SoundCloud
   * fourni par le catalogue, servi par /api/proxy/preview). Lus à côté de la file d'attente, sans y entrer : la lecture
   * en cours se met en pause pendant l'extrait et reprend à la fin. Rien n'est téléchargé.
   * Volume : l'extrait part à celui de la musique ; tant qu'il joue, le curseur ne règle que lui (gardé d'un extrait au suivant), puis
   * revient de lui-même à celui de la musique.
   */
  const Preview = (() => {
    const pa = new Audio(); pa.preload = 'none';
    let row = null; let resume = false; let live = false; // live : c'est l'extrait qu'on entend, plus la musique
    const isHls = (u) => /\.m3u8|hls/.test(u || '');
    /** Même choix que le site (preview-player.js) ; sans hls.js ici, un flux HLS n'est gardé que si le navigateur le lit seul. */
    const pick = (x) => {
      const c = [x.soundcloud_preview, x.preview_soundcloud, x.deezer_preview, x.preview_deezer, x.preview, x.preview_url, x.previewFallback].filter((u) => typeof u === 'string' && u.trim());
      const u = c.find((v) => !isHls(v)) || (pa.canPlayType('application/vnd.apple.mpegurl') ? c[0] : '');
      return u && !u.startsWith('/api/') ? `/api/proxy/preview?url=${enc(u)}` : (u || '');
    };
    const paint = () => {
      if (!row) return;
      row.classList.toggle('is-previewing', true);
      row.style.setProperty('--pv', `${pa.duration ? Math.min(100, (pa.currentTime / pa.duration) * 100) : 0}%`);
      const i = row.querySelector('.pv i'); if (i) i.className = `fa-solid ${pa.paused ? 'fa-play' : 'fa-pause'}`;
    };
    function stop(back = true) {
      pa.pause(); pa.removeAttribute('src');
      if (row) { row.classList.remove('is-previewing'); row.style.removeProperty('--pv'); const i = row.querySelector('.pv i'); if (i) i.className = 'fa-solid fa-play'; }
      row = null; live = false; renderVolume();
      if (back && resume) play('preview_end'); // la lecture en cours reprend
      resume = false;
    }
    /** el : la ligne ; get : l'adresse de l'extrait, ou une fonction (async) qui la donne. */
    async function toggle(el, get) {
      if (row === el) { if (pa.paused) pa.play().catch(() => {}); else stop(); return; }
      const wasResume = resume || (!audio.paused && Boolean(current()));
      const chained = live;
      stop(false); resume = wasResume;
      if (chained) { live = true; renderVolume(); } // d'un extrait à l'autre : le volume choisi reste
      row = el; el.classList.add('is-previewing', 'is-pv-wait');
      let url = '';
      try { url = typeof get === 'function' ? await get() : get; } catch (e) { url = ''; }
      if (row !== el) return; // autre clic entre-temps
      el.classList.remove('is-pv-wait');
      if (!url) { stop(); toast(I18N.t('player.no_preview_available_for_this_track')); return; }
      quietPause(); // la lecture en cours reprendra à la fin de l'extrait
      if (!live) { pa.volume = musicVolume(); pa.muted = audio.muted; live = true; }
      renderVolume();
      pa.src = url;
      pa.play().catch(() => { if (row === el) { stop(); toast(I18N.t('player.preview_can_t_be_played')); } });
    }
    pa.addEventListener('timeupdate', paint); pa.addEventListener('play', paint); pa.addEventListener('pause', paint);
    pa.addEventListener('ended', () => stop());
    pa.addEventListener('error', () => { if (row && pa.getAttribute('src')) { stop(); toast(I18N.t('player.preview_can_t_be_played')); } });
    audio.addEventListener('play', () => { if (row) { resume = false; stop(false); } }); // la lecture normale reprend la main
    return { toggle, stop, pick, active: () => Boolean(row), sound: () => (live ? pa : null) };
  })();
  let missingPreview = null; // (n° de ligne manquante) => adresse de l'extrait, pour la page affichée

  function missingRowHtml(t, k, st) {
    const state = st ? st.status : '';
    let right;
    if (state === 'pending') right = `<span class="dl-state is-wait"><i class="fa-regular fa-clock"></i><span>${I18N.t('player.queued_2')}</span></span>`;
    else if (state === 'working') right = `<span class="dl-state is-search"><i class="fa-solid fa-circle-notch fa-spin"></i><span>${I18N.t('common.searching')}</span></span>`;
    else if (state === 'started') right = `<span class="dl-state is-dl"><span class="dl-bar"><b></b></span><span>${I18N.t('player.downloading_2')}</span></span>`;
    else if (state === 'done') right = `<span class="dl-state is-done"><i class="fa-solid fa-check"></i><span>${I18N.t('player.downloaded_arriving_in_the_library')}</span></span>`;
    else {
      const failed = state === 'failed' || state === 'error';
      const why = (st && st.message) || I18N.t('player.the_download_didn_t_succeed');
      // Dans « Échecs » (demandé ici ou ailleurs) : état et prochain essai ; un clic sur une qualité relance l'entrée
      const infail = state === 'infail';
      const when = infail ? FailMatch.stateText({ status: 'waiting', nextAttemptAt: st.nextAttemptAt }) : '';
      const tip = infail ? [when, st.message].filter(Boolean).join(' — ') : why;
      right = `${failed ? `<button type="button" class="dl-state is-fail" data-fail="${k}" data-tip="${esc(why)}" aria-label="${I18N.ta('player.failed_x', esc(why))}"><i class="fa-solid fa-triangle-exclamation"></i><span>${I18N.t('common.failed')}</span></button>` : ''}
        ${infail ? `<button type="button" class="dl-state is-infail" data-fail="${k}" data-tip="${esc(tip)}" aria-label="${esc(`${I18N.t('player.in_failures')} — ${tip}`)}"><i class="fa-solid fa-clock-rotate-left"></i><span>${I18N.t('player.in_failures')}</span></button>` : ''}
        <span class="dl-btns">${QUALITIES.map(([q, label, icon, title]) => `<button type="button" class="dl-btn is-${q}" data-dl="${k}" data-q="${q}" title="${I18N.ta('player.download_x', esc(title))}" aria-label="${I18N.ta('player.download_x_in_x', esc(t.title), esc(title))}"><i class="fa-solid ${icon}"></i><span>${esc(label)}</span></button>`).join('')}</span>`;
    }
    return `<div class="trow is-missing${state ? ` is-${state}` : ''}${t.picked ? ' is-picked' : ''}" data-miss="${k}">
      <div class="trow-no"><span class="n">${t.pos}</span><button type="button" class="pv" data-pv="${k}" title="${I18N.ta('common.play_a_preview')}" aria-label="${I18N.ta('common.play_a_preview_of_x', esc(t.title))}"><i class="fa-solid fa-play"></i></button></div>
      <div class="trow-main"><div class="trow-text"><div class="trow-title" translate="no">${esc(t.title)}</div><div class="trow-artist" translate="no">${I18N.t('player.x_not_in_your_library_2', t.featuring ? `${/^feat/i.test(t.featuring) ? '' : `${I18N.t('player.feat')} `}${esc(t.featuring)} · ` : '')}</div></div></div>
      <div class="trow-dur">${t.duration ? fmt(t.duration) : ''}</div>
      <div class="dl-cell">${right}</div></div>`;
  }

  /**
   * Titres populaires de la page artiste (comme la page artiste du site : top 10 Deezer). Ceux qu'on a se lisent
   * normalement ; les autres sont grisés, avec leur extrait et les mêmes boutons de téléchargement que les albums.
   */
  async function artistTop(seq, a, fresh) {
    let d;
    try { d = await api(`/api/player/artist/top?id=${enc(a.id)}${fresh ? '&fresh=1' : ''}`); } catch (e) { return; }
    topSection(seq, d.artist || a.name, d.tracks || [], () => artistTop(seq, a, true));
  }
  /** Rendu des titres populaires (page artiste de la bibliothèque ou du catalogue) ; again : relire après un téléchargement. */
  function topSection(seq, name, list, again) {
    const box = $('#artist-top');
    if (seq !== renderSeq || !box || !list.length) return;
    const tracks = list.map((t, n) => ({ ...t, pos: n + 1, missing: !t.lib }));
    const missing = tracks.filter((t) => t.missing);
    const owned = tracks.filter((t) => !t.missing).map((t) => t.lib);
    if (!showMissing() && !owned.length) return;
    if (box.hasAttribute('data-own-tracks')) ownTracks.set(box, owned); else pageTracks = owned; // un clic sur un titre qu'on a : lecture des titres populaires qu'on a, à partir de lui
    let statuses = {};
    const keyOf = (t) => `${name} – ${t.title}`;
    missingPreview = async (k) => (missing[k] ? Preview.pick(missing[k]) : '');
    const paint = () => {
      let i = 0;
      // « numbered » : la colonne du n° reste sur téléphone (sinon le titre tombe dans cette colonne étroite)
      box.innerHTML = `<div class="tracks no-album numbered has-missing">${tracks.map((t) => (t.missing
        ? (showMissing() ? missingRowHtml(t, missing.indexOf(t), statuses[keyOf(t)]) : '')
        : trackRowHtml({ ...owned[i], no: t.pos }, i++, { numbered: true, showArt: false, showAlbum: false }))).join('')}</div>`;
      $('#artist-top-sec').hidden = false;
      markCurrent(); renderPlayState();
    };
    paint();
    let timer = null;
    const poll = async () => {
      if (seq !== renderSeq || !missing.length) return;
      if (document.hidden) { timer = setTimeout(poll, 30000); return; } // onglet caché : pas de requête
      try { statuses = (await post('/api/player/downloads/status', { tracks: missing.map((t) => ({ artist: name, title: t.title })) })).statuses || {}; } catch (e) { /* plus tard */ }
      if (seq !== renderSeq) return;
      if (!Preview.active()) paint();
      const busy = Object.values(statuses).some((x) => ACTIVE.includes(x.status));
      const arrived = Object.values(statuses).some((x) => x.status === 'done');
      if (busy || arrived) Arrivals.note(); // la page de l'artiste guette aussi l'arrivée (discographie, voir viewArtist)
      if (arrived && !busy && again) { timer = setTimeout(() => { if (seq === renderSeq) again(); }, 30000); return; } // arrivé : on relit la liste après le scan
      // Rien en cours : toutes les 30 s quand même (relance depuis « Échecs » : voir albumMissing.statuses)
      timer = setTimeout(poll, busy ? 3000 : 30000);
    };
    box.onclick = async (e) => {
      const f = e.target.closest('[data-fail]');
      if (f) { toast(f.dataset.tip); return; }
      const b = e.target.closest('[data-dl]'); if (!b) return;
      const t = missing[Number(b.dataset.dl)]; if (!t) return;
      try {
        const fr = await FailMatch.decide({ kind: 'track', artist: name, title: t.title, album: t.album || '', source: t.source, id: t.id }, QID[b.dataset.q]);
        if (fr === 'cancel') return;
        if (fr) { statuses[keyOf(t)] = { status: 'working', message: '' }; paint(); clearTimeout(timer); poll(); return; }
        const r = await post('/api/batch/import', { from: 'player', mode: 'track', qualityMode: b.dataset.q, items: [{ artist: name, title: t.title, album: t.album || '', mode: 'track', qualityMode: b.dataset.q }] });
        toast(r.added ? I18N.t('player.track_sent_to_download') : I18N.t('player.already_in_the_queue'));
        Arrivals.note();
        statuses[keyOf(t)] = { status: 'pending', message: '' }; paint(); clearTimeout(timer); poll();
      } catch (err) { toast(err.message); }
    };
    poll();
  }

  async function albumMissing(seq, a, given) {
    let m = given; // page du catalogue : la liste est fournie, rien n'est dans la bibliothèque
    if (!m) { try { m = await api(`/api/player/album/missing?id=${enc(a.id)}`); } catch (e) { return; } }
    const catalog = Boolean(given);
    if (seq !== renderSeq || !m.missing) return;
    const box = $('#album-tracks'); if (!box) return;
    const missing = m.tracks.filter((t) => t.missing);
    const owned = m.tracks.filter((t) => !t.missing).map((t) => ({ ...t, album: t.album || a.title, albumId: t.albumId || a.id, art: t.art || a.art }));
    pageTracks = owned; // lecture : seulement les morceaux qu'on a
    let statuses = {};
    const keyOf = (t) => `${a.artist} – ${t.title}`;
    // Extraits : fournis avec la liste (page du catalogue), sinon demandés à l'album Deezer d'où vient la liste,
    // au premier clic (les adresses d'extrait expirent : on ne les garde pas d'une visite à l'autre)
    let ref = null;
    Preview.stop(false);
    missingPreview = async (k) => {
      const t = missing[k]; if (!t) return '';
      if (t.preview) return Preview.pick(t);
      if (!m.source || !m.source.id || catalog) return '';
      ref = ref || api(`/api/album/${enc(m.source.id)}`).catch(() => null);
      const d = await ref; const list = (d && d.tracks) || [];
      const x = list[t.pos - 1] && String(list[t.pos - 1].title).toLowerCase() === String(t.title).toLowerCase() ? list[t.pos - 1] : list.find((y) => String(y.title).toLowerCase() === String(t.title).toLowerCase()) || list[t.pos - 1];
      return x ? Preview.pick(x) : '';
    };
    // Page du catalogue : demande « Télécharger l'album » (l'album entier, une seule recherche). Son état s'affiche sur
    // chaque ligne : la recherche porte sur l'album, pas morceau par morceau.
    let albumReq = null;
    const ALBUM_ROW = { queued: 'pending', waiting: 'pending', searching: 'working', downloading: 'started', done: 'done', failed: 'failed', cancelled: 'cancelled' };
    const albumActive = () => Boolean(albumReq && ['queued', 'searching', 'downloading', 'waiting'].includes(albumReq.status));
    const rowState = (t) => statuses[keyOf(t)] || (albumReq && ALBUM_ROW[albumReq.status] ? { status: ALBUM_ROW[albumReq.status], message: albumReq.message || '' } : undefined);
    const paint = () => {
      let i = 0;
      const rows = m.tracks.map((t) => (t.missing ? missingRowHtml(t, missing.indexOf(t), rowState(t)) : trackRowHtml({ ...owned[i], no: owned[i].pos || owned[i].no }, i++, { numbered: true, showArt: false, showAlbum: false }) /* numéro de la liste officielle */)).join('');
      box.innerHTML = `<div class="tracks no-album numbered has-missing">${rows}</div>`;
      const active = albumActive() ? 0 : missing.filter((t) => statuses[keyOf(t)] && ACTIVE.includes(statuses[keyOf(t)].status)).length;
      const left = missing.filter((t) => !rowState(t) || ['failed', 'error', 'cancelled'].includes(rowState(t).status)).length;
      $('#album-dl').innerHTML = `<div class="album-dl">
          <div class="album-dl-text"><i class="fa-solid fa-circle-half-stroke"></i> ${catalog ? `<b>${I18N.t('player.not_in_your_library')}</b> · ${I18N.t('player.x_to_download', I18N.n('common.count_titles', m.missing))}` : `<b>${I18N.n('player.count_missing', m.missing)}</b> ${I18N.t('player.to_this_album')}`}${active ? ` · ${I18N.n('common.count_in_progress', active)}` : ''}
            <button type="button" class="src-info" data-src-info="${esc(m.source.name || I18N.t('common.deezer'))}" aria-label="${I18N.ta('player.where_does_the_track_list_come')}" title="${I18N.ta('player.where_does_the_track_list_come')}"><i class="fa-solid fa-info"></i></button></div>
          ${albumReq && albumReq.status !== 'cancelled' && albumReq.status !== 'failed' ? `<span class="album-req">${I18N.t('player.whole_album_x', esc({ queued: I18N.t('player.queued'), waiting: I18N.t('player.no_source_for_now_will_try'), searching: I18N.t('player.searching'), downloading: I18N.t('player.downloading'), done: I18N.t('player.downloaded_arriving_in_the_library_2') }[albumReq.status] || albumReq.status))}</span>`
    : catalog && m.tracks.length > 1 ? `<button type="button" class="btn-accent" data-whole><i class="fa-solid fa-compact-disc"></i> ${I18N.t('player.download_the_album')}</button>` : ''}
          ${left ? `<button type="button" class="${catalog && m.tracks.length > 1 ? 'chip' : 'btn-accent'}" data-complete><i class="fa-solid fa-download"></i> ${catalog && m.tracks.length === 1 ? I18N.t('player.download_the_track') : catalog ? I18N.t('player.track_by_track') : I18N.t('player.complete_the_album')}</button>` : ''}
          <div id="album-dl-note"></div></div>`;
      markCurrent(); renderPlayState();
    };
    paint();

    // État des téléchargements (Import par lot) ; quand un morceau est arrivé, on relit l'album
    let timer = null; let lastAlbumCheck = 0;
    // Pistes demandées depuis cette page pendant cette visite : on guette leur arrivée même si l'état « téléchargé » de la
    // file d'import a déjà disparu (ou n'a jamais été vu : relance depuis Échecs, téléchargement déjà fini)
    const asked = new Set(); let askedAt = 0;
    const songKeyOf = (x) => String(x || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^\p{L}\p{N}]+/gu, '');
    const poll = async () => {
      if (seq !== renderSeq) return;
      if (document.hidden) { timer = setTimeout(poll, 30000); return; } // onglet caché : pas de requête
      try {
        const r = await post('/api/player/downloads/status', { tracks: missing.map((t) => ({ artist: a.artist, title: t.title })) });
        statuses = r.statuses || {};
        const note = $('#album-dl-note');
        const waiting = Object.values(statuses).some((x) => x.status === 'pending');
        if (seq !== renderSeq) return;
        paint();
        if (note && r.paused && waiting) {
          $('#album-dl-note').innerHTML = `<span class="paused"><i class="fa-solid fa-pause"></i> ${I18N.t('common.the_batch_import_queue_is_paused')} <button type="button" class="chip" data-batch-resume>${I18N.t('common.resume_the_queue')}</button></span>`;
        }
      } catch (e) { /* on réessaie au prochain tour */ }
      if (albumReq && catalog) {
        try { const r = await api(`/api/player/online/requests?ids=${enc(albumReq.id)}`); if (r.requests && r.requests[0]) albumReq = r.requests[0]; } catch (e) { /* plus tard */ }
        if (seq !== renderSeq) return;
        paint();
      }
      const busy = Object.values(statuses).some((x) => ACTIVE.includes(x.status)) || albumActive();
      const arrived = Object.values(statuses).some((x) => x.status === 'done') || Boolean(albumReq && albumReq.status === 'done');
      if (arrived && catalog && Date.now() - lastAlbumCheck > 15000) {
        lastAlbumCheck = Date.now();
        if (await inLibrary()) return;
      }
      if ((arrived || asked.size) && !catalog && Date.now() - lastAlbumCheck > 15000) {
        lastAlbumCheck = Date.now();
        try {
          const again = await api(`/api/player/album/missing?id=${enc(a.id)}&fresh=1`);
          // Comparaison piste par piste (avant : le NOMBRE de manquants, qui peut ne pas bouger) : une piste devenue présente,
          // dans cet album ou rangée ailleurs par Beets, rend la page à jour sans la quitter (position de défilement gardée)
          const gone = (list) => new Set((list || []).filter((t) => t.missing).map((t) => songKeyOf(t.title)));
          const before = gone(m.tracks); const after = gone(again.tracks);
          if (seq === renderSeq && (again.missing !== m.missing || [...before].some((k) => !after.has(k)))) { scrolls.set(location.pathname + location.search, $('#main').scrollTop); return render(true); }
        } catch (e) { /* plus tard */ }
      }
      if (asked.size && Date.now() - askedAt > 30 * 60 * 1000) asked.clear(); // 30 min sans arrivée : on arrête de guetter
      // Un échec disparaît 5 minutes après (les boutons reviennent) : on repasse à ce moment-là
      const ends = Object.values(statuses).filter((x) => ['failed', 'error', 'cancelled'].includes(x.status) && x.endedAt).map((x) => x.endedAt + 5 * 60 * 1000 - Date.now());
      const failWait = ends.length ? Math.max(5000, Math.min(...ends) + 1000) : null;
      // Sinon toutes les 30 s : un titre manquant passé dans « Échecs » peut être relancé ailleurs (relance automatique,
      // page Échecs) ; sa ligne repasse alors en recherche puis en téléchargement (voir albumMissing.statuses)
      if (seq === renderSeq) timer = setTimeout(poll, busy ? 3000 : (arrived || asked.size) ? 15000 : Math.min(failWait || 30000, 30000));
    };
    const start = () => { clearTimeout(timer); poll(); };
    const noteAsked = (list) => { list.forEach((t) => asked.add(songKeyOf(t.title))); askedAt = Date.now(); };
    /** Album du catalogue déjà dans la bibliothèque (téléchargé entre-temps) : on passe sur sa vraie page. */
    async function inLibrary() {
      // La recherche de la bibliothèque compare le texte tel quel : « ' » droit (catalogue) ≠ « ’ » courbe (tags), « - » ≠ « – »…
      // On cherche donc avec un morceau du titre principal sans ponctuation (le plus long), puis avec son mot le plus long ;
      // le bon album est ensuite choisi par Match (règles générales, voir plus haut).
      const base = a.title.split(/\s*(?:[([:]|\s[-–—]\s)/)[0] || a.title;
      const longest = (list) => list.map((x) => x.trim()).sort((x, y) => y.length - x.length)[0] || base;
      const tries = [...new Set([longest(base.split(/[^\p{L}\p{N} ]+/u)), longest(base.split(/[^\p{L}\p{N}]+/u))])].filter((q) => q.length >= 2);
      for (const q of tries) {
        try {
          const r = await api(`/api/player/albums?sort=name&start=0&size=50&q=${enc(q)}&fresh=1`); // fresh : pas la liste gardée par le serveur
          const hit = (r.items || []).find((x) => Match.album(x.title, a.title) && Match.artist(x.artist, a.artist));
          if (hit && seq === renderSeq) { go(`/player/album/${enc(hit.id)}`, { replace: true }); return true; }
        } catch (e) { /* plus tard */ }
      }
      return false;
    }
    if (catalog) {
      if (await inLibrary()) return; // rechargement de la page après le téléchargement
      // Demande d'album entier déjà faite (avant un rechargement) : on la reprend pour afficher son état
      try {
        const r = await api('/api/player/online/requests');
        const k = (x) => String(x || '').toLowerCase();
        albumReq = (r.requests || []).find((x) => x.kind === 'album' && k(x.title) === k(a.title) && k(x.artist) === k(a.artist) && x.status !== 'cancelled'
          && !(x.status === 'done' && Date.now() - (x.updatedAt || 0) > 30 * 60 * 1000)) || null; // téléchargé il y a longtemps (puis supprimé ?) : boutons
      } catch (e) { /* sans suivi */ }
      if (seq !== renderSeq) return;
      paint();
    }

    /** Une piste : d'abord ses entrées « Échecs » éventuelles (voir FailMatch), sinon l'import par lot. */
    async function one(t, quality) {
      if (!t) return;
      try {
        const fr = await FailMatch.decide({ kind: 'track', artist: a.artist, title: t.title, album: a.title, source: t.source, id: t.id }, QID[quality]);
        if (fr === 'cancel') return;
        if (fr) { noteAsked([t]); statuses[keyOf(t)] = { status: 'working', message: '' }; paint(); start(); return; }
      } catch (err) { toast(err.message); return; }
      enqueue([t], quality);
    }
    async function enqueue(list, quality) {
      noteAsked(list);
      try {
        const r = await post('/api/batch/import', { from: 'player', mode: 'track', qualityMode: quality, items: list.map((t) => ({ artist: a.artist, title: t.title, album: a.title, mode: 'track', qualityMode: quality,
          // Tags de CET album imposés au fichier trouvé (sinon il garde ceux de sa compilation et se range ailleurs)
          albumSlot: { album: a.title, albumArtist: a.artist, year: Number(a.year) || null, track: Number(t.pos) || null, trackCount: (m.tracks || []).length || null } })) });
        toast(r.added > 1 ? `${I18N.t('player.x_tracks_sent_to_download', r.added)}` : r.added ? I18N.t('player.track_sent_to_download') : I18N.t('player.already_in_the_queue'));
        list.forEach((t) => { statuses[keyOf(t)] = { status: 'pending', message: '' }; });
        paint(); start();
      } catch (err) { toast(err.message); }
    }
    box.addEventListener('click', (e) => {
      const f = e.target.closest('[data-fail]');
      if (f) { toast(f.dataset.tip); return; } // téléphone : pas de survol, le message s'affiche en bas
      const b = e.target.closest('[data-dl]');
      if (b) one(missing[Number(b.dataset.dl)], b.dataset.q);
    });
    $('#album-dl').addEventListener('click', async (e) => {
      if (e.target.closest('[data-batch-resume]')) { try { await post('/api/batch/resume', {}); toast(I18N.t('player.queue_resumed')); } catch (err) { toast(err.message); } start(); return; }
      const w = e.target.closest('[data-whole]');
      if (w) { // l'album entier, comme sur la page Album du site (un dossier Soulseek complet)
        openMenu(w, QUALITIES.map(([q, , icon, title]) => ({ icon, label: `${I18N.t('player.the_album_in_x', title)}`, run: async () => {
          try {
            const qual = QID[q];
            const fr = await FailMatch.decide({ kind: 'album', artist: a.artist, title: a.title, source: m.source.name || m.source.source, id: m.source.id }, qual);
            if (fr === 'cancel') return;
            if (fr) { albumReq = fr; paint(); start(); return; }
            const r = await api('/api/player/online/requests', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ kind: 'album', id: m.source.id, artist: a.artist, title: a.title, year: Number(a.year) || undefined, quality: qual }) });
            albumReq = r.request || null;
            toast(I18N.t('player.album_sent_to_download'));
            paint(); start();
          } catch (err) { toast(err.message); }
        } })));
        return;
      }
      const c = e.target.closest('[data-complete]');
      if (!c) return;
      const todo = missing.filter((t) => !statuses[keyOf(t)] || ['failed', 'error', 'cancelled', 'infail'].includes(statuses[keyOf(t)].status));
      openMenu(c, QUALITIES.map(([q, , icon, title]) => ({ icon, label: I18N.t('player.x_in_x', I18N.n('common.count_titles', todo.length), title), run: () => enqueue(todo, q) })));
    });
    start();
  }

  /**
   * Album du catalogue (Deezer) qu'on n'a pas : ouvert depuis la discographie grisée d'un artiste. Même présentation qu'une
   * page album, tous les morceaux « manquants » : trois qualités par morceau, « Télécharger l'album »
   * (l'album entier, comme sur le site) ou « Titre par titre ». Quand il arrive dans la bibliothèque, il a sa vraie page.
   */
  /**
   * Page d'un artiste qui n'est pas dans la bibliothèque (/player/catalog/artist?id=<Deezer> ou ?q=<nom>), comme la
   * page artiste du site : photo, titres populaires (extraits, téléchargement) et discographie grisée. S'il est en fait
   * dans la bibliothèque, on passe sur sa vraie page.
   */
  async function viewCatalogArtist(seq) {
    view.classList.remove('no-hero'); view.innerHTML = loading('hero');
    const qs = new URLSearchParams(location.search);
    const id = qs.get('id'); const q = qs.get('q') || '';
    // Dans la bibliothèque d'abord : sa fiche s'il en a une, sinon ses titres (il n'est que sur des compilations)
    const named = async (n) => {
      try { for (let i = 0; n && i < 10 && seq === renderSeq; i++) { const r = await api(`/api/player/artist/named?name=${enc(n)}`); if (!r.pending) return r; } } catch (e) { /* bibliothèque injoignable */ } // pending : le serveur finit de lire la bibliothèque
      return null;
    };
    const toOwn = (r) => { if (!r || !r.artist.id || seq !== renderSeq) return false; go(`/player/artist/${enc(r.artist.id)}`, { replace: true }); return true; };
    let own = id ? null : await named(q); if (seq !== renderSeq || toOwn(own)) return;
    let prof = null;
    try { prof = await api(id ? `/api/artist/${enc(id)}` : `/api/artist/search?q=${enc(own && own.tracks.length ? own.artist.name : q)}`); } catch (e) { /* inconnu du catalogue */ }
    if (seq !== renderSeq) return;
    const has = () => Boolean(own && own.tracks.length);
    if (has() && prof && !Match.artist((prof.artist || {}).name || '', own.artist.name)) prof = null; // un autre artiste au nom proche : ni sa photo, ni ses albums
    if (!prof && !has()) { view.innerHTML = `<p class="empty">${I18N.t('player.artist_not_found_in_the_catalog', q ? ` : « ${esc(q)} »` : '')}</p>`; return; }
    const ar = (prof && prof.artist) || {};
    if (id) { own = await named(ar.name); if (seq !== renderSeq || toOwn(own)) return; }
    const name = has() ? own.artist.name : ar.name || q;
    if (!has()) {
      try {
        const r = await api(`/api/player/artists?sort=name&start=0&size=50&q=${enc(name)}`);
        const hit = (r.items || []).find((x) => Match.artist(x.name, name));
        if (hit && seq === renderSeq) { go(`/player/artist/${enc(hit.id)}`, { replace: true }); return; }
      } catch (e) { /* bibliothèque injoignable : page du catalogue */ }
      if (seq !== renderSeq) return;
    }
    const href = `/player/catalog/artist?q=${enc(name)}`;
    pageTracks = has() ? own.tracks : []; pageSource = has() ? { label: name, href } : null; setTitle(name);
    const pic = ar.picture && !/placeholder/.test(ar.picture) ? ar.picture : '';
    const meta = [has() ? I18N.t('player.x_in_your_library', I18N.n('common.count_titles', own.tracks.length)) : '', ar.nb_album ? I18N.n('common.count_albums', ar.nb_album) : '', ar.nb_fan ? `${I18N.t('player.x_fans_on_deezer', Number(ar.nb_fan).toLocaleString(LOCALE))}` : ''];
    view.innerHTML = `<div class="hero is-artist is-catalog" style="--hero:hsl(${hue(name)} 25% 35%)">
        <div class="hero-art">${pic ? `<img src="${esc(pic)}" alt="">` : phHtml(name, 'fa-user')}</div>
        <div class="hero-text"><div class="hero-kind">${has() ? I18N.t('common.artist') : I18N.t('player.artist_not_in_your_library')}</div><h1 class="hero-title" translate="no">${esc(name)}</h1>
          <div class="hero-meta">${meta.slice(0, has() ? 1 : 3).concat(has() ? meta.slice(2) : []).filter(Boolean).join(' · ')}</div></div></div>
      ${has() ? `<div class="actions">
        <button type="button" class="btn-play" data-play-page="${esc(href)}" aria-label="${I18N.ta('player.play_3')}"><i class="fa-solid fa-play"></i></button>
        <button type="button" class="btn-icon" data-page-shuffle aria-label="${I18N.ta('player.shuffle')}" title="${I18N.ta('player.shuffle')}"><i class="fa-solid fa-shuffle"></i></button></div>
      <section class="section"><div class="section-head"><h2>${I18N.t('player.in_your_library_2')}</h2></div><p class="muted">${I18N.t('player.only_on_compilations')}</p><div class="tracks" id="artist-own"></div></section>` : ''}
      <section class="section" id="artist-top-sec" hidden><div class="section-head"><h2>${I18N.t('common.popular_tracks')}</h2></div><div id="artist-top" data-own-tracks></div></section>
      <section class="section" id="artist-disco-sec"><div class="section-head"><h2>${I18N.t('common.discography')}</h2><span class="muted disco-meta" id="artist-disco-meta"></span></div>
        <div class="grid" id="artist-disco"></div></section>`;
    if (has()) { fillRows($('#artist-own'), own.tracks); primeHearts(); markCurrent(); renderPlayState(); }
    if (!prof) { $('#artist-disco-sec').hidden = true; return; }
    if (has()) { const top = (fresh) => api(`/api/player/artist/top?name=${enc(name)}${fresh ? '&fresh=1' : ''}`).then((d) => topSection(seq, d.artist || name, d.tracks || [], () => top(true))).catch(() => {}); top(false); } else topSection(seq, name, (prof.topTracks || []).slice(0, 10).map((t) => ({ title: t.title, featuring: t.featuring || '', duration: t.duration || 0, preview: t.preview || '', album: t.albumTitle || '', lib: null })), null);
    if (!has() || showMissing()) Online.artistDiscography(seq, { name }, []); else $('#artist-disco-sec').hidden = true;
  }

  async function viewCatalogAlbum(seq, id) {
    view.classList.remove('no-hero'); view.innerHTML = loading('hero');
    const fromBeatport = /^bp-\d+$/.test(id); // sortie trouvée sur Beatport (Nouveautés de tes artistes)
    const d = await api(fromBeatport ? `/api/player/beatport-release/${enc(id)}` : `/api/album/${enc(id)}`);
    if (seq !== renderSeq) return;
    // Single d'un seul morceau : c'est un titre, comme dans les recommandations
    const type = new URLSearchParams(location.search).get('type') || I18N.t({ ep: 'common.ep', single: 'common.single' }[d.recordType] || 'common.album'); const alone = type === I18N.t('common.single') && (d.tracks || []).length === 1;
    const kind = [alone ? I18N.t('common.track_kind') : type, d.label].filter(Boolean).join(' · ');
    const a = { id: `catalogue-${d.id}`, title: d.title, artist: d.artist, year: d.year && d.year !== 'N/A' ? d.year : '' };
    pageTracks = []; pageSource = null;
    setTitle(d.title);
    const total = (d.tracks || []).reduce((n, t) => n + (t.duration || 0), 0);
    view.innerHTML = `<div class="hero is-catalog" style="--hero:hsl(${hue(d.title)} 25% 35%)">
        <div class="hero-art">${d.cover ? `<img src="${esc(d.cover)}" alt="">` : phHtml(d.title, 'fa-compact-disc')}</div>
        <div class="hero-text"><div class="hero-kind">${I18N.t('player.x_not_in_your_library', esc(kind))}</div><h1 class="hero-title" translate="no">${esc(d.title)}</h1>
          <div class="hero-meta"><b><a id="cat-artist" class="hero-artist-link" data-go href="/player/catalog/artist?${d.artistId ? `id=${enc(d.artistId)}` : `q=${enc(d.artist || '')}`}" title="${I18N.ta('player.view_the_artist')}">${esc(d.artist)}</a></b>${a.year ? ` · ${a.year}` : ''} · ${plural((d.tracks || []).length, 'titre', 'titres')}${total ? `, ${fmtLong(total)}` : ''}</div></div></div>
      <div id="album-dl"></div>
      <div id="album-tracks"></div>`;
    const wanted = new URLSearchParams(location.search).get('track'); // ouvert depuis un titre recommandé : sa ligne est mise en évidence
    const tracks = (d.tracks || []).map((t, i) => ({ picked: Boolean(wanted) && t.dzId === wanted && d.tracks.length > 1, title: t.title, featuring: t.featuring || '', duration: t.duration || 0, pos: t.index || i + 1, missing: true, preview: t.preview || '', previewFallback: t.previewFallback || '' }));
    if (!tracks.length) { $('#album-tracks').innerHTML = `<p class="empty">${I18N.t('player.the_catalog_doesn_t_provide_this')}</p>`; return; }
    albumMissing(seq, a, { missing: tracks.length, tracks, source: { id: fromBeatport ? undefined : d.id, name: fromBeatport ? I18N.t('common.beatport') : I18N.t('common.deezer') } });
    const picked = $('#album-tracks .is-picked'); if (picked && picked.getBoundingClientRect().bottom > innerHeight - 120) picked.scrollIntoView({ block: 'center' });
    // Téléchargé depuis cette page : dès que l'album est dans la bibliothèque, un lien y mène (avec lecture, infos…)
    Arrivals.watch(seq, async () => {
      if ($('#cat-arrived')) return;
      const r = await api(`/api/player/albums?sort=name&start=0&size=50&q=${enc(d.title)}&fresh=1`);
      const own = (r.items || []).find((x) => Match.album(x.title, d.title) && Match.artist(x.artist, d.artist || ''));
      if (!own || seq !== renderSeq) return;
      view.querySelector('.hero-text').insertAdjacentHTML('beforeend', `<a id="cat-arrived" class="btn-accent cat-arrived" data-go href="/player/album/${enc(own.id)}"><i class="fa-solid fa-circle-check"></i> ${I18N.t('player.now_in_your_library_open')}</a>`);
    });
  }

  /**
   * « Tes statistiques » : écoutes faites dans ce lecteur (journal de MusicAmp, src/listens.js) sur une période :
   * nombre d'écoutes, temps d'écoute, écoutes par jour, titres, artistes et albums les plus écoutés.
   */
  const STATS_PERIODS = [['week', I18N.t('player.this_week')], ['month', I18N.t('player.this_month')], ['year', I18N.t('player.this_year')], ['all', I18N.t('player.since_the_beginning')]];
  /**
   * Graphique des écoutes : une barre par jour (par semaine au-delà de 2 mois), jours sans écoute compris, avec un
   * titre, la valeur la plus haute et les dates de début et de fin, pour qu'on comprenne ce que montrent les barres.
   */
  function statsChart(days) {
    if (!days || !days.length) return '';
    const DAY = 24 * 3600 * 1000;
    const dayOf = (x) => { const t = new Date(x); t.setHours(0, 0, 0, 0); return t.getTime(); };
    const counts = new Map(days.map((x) => [dayOf(x.date), x.count]));
    const start = Math.min(...counts.keys()); const end = dayOf(Date.now());
    const total = Math.round((end - start) / DAY) + 1;
    const step = total > 62 ? 7 : 1; // au-delà de 2 mois : par semaine
    const bars = [];
    for (let t = start; t <= end; t += step * DAY) {
      let n = 0; for (let k = 0; k < step; k++) n += counts.get(t + k * DAY) || 0;
      bars.push({ t, n });
    }
    if (bars.length < 2) return '';
    const max = Math.max(1, ...bars.map((b) => b.n));
    const fmt = (t) => I18N.date(t, { day: 'numeric', month: 'short' });
    const unit = step === 1 ? 'jour' : 'semaine';
    return `<section class="stats-chart"><div class="stats-chart-head"><h2>${I18N.t('player.plays_by_x', unit)}</h2><span class="muted">${I18N.t('player.maximum_x_x', max, max > 1 ? I18N.t('player.plays') : I18N.t('player.play'))}</span></div>
      <div class="stats-days" role="img" aria-label="${I18N.ta('player.number_of_plays_by_x', unit)}">${bars.map((b) => `<span class="${b.n ? '' : 'is-zero'}" style="height:${b.n ? Math.max(4, Math.round(b.n / max * 100)) : 2}%" data-tip-n="${b.n ? `${b.n} ${b.n > 1 ? I18N.t('player.plays') : I18N.t('player.play')}` : I18N.t('player.no_plays')}" data-tip-d="${step === 1 ? fmt(b.t) : `${I18N.t('player.week_of_x', fmt(b.t))}`}"></span>`).join('')}</div>
      <div class="stats-axis muted"><span>${fmt(start)}</span><span>${I18N.t('common.today')}</span></div><div class="stats-tip" hidden></div></section>`;
  }

  // Bulle des barres du graphique : au survol, ou à l'appui sur téléphone
  const statsTip = (bar) => {
    const box = bar && bar.closest('.stats-chart'); if (!box) return;
    const tip = box.querySelector('.stats-tip');
    box.querySelectorAll('.stats-days span.is-tip').forEach((x) => x.classList.remove('is-tip'));
    bar.classList.add('is-tip');
    tip.innerHTML = `<b>${esc(bar.dataset.tipN)}</b><span>${esc(bar.dataset.tipD)}</span>`; tip.hidden = false;
    const r = bar.getBoundingClientRect(); const br = box.getBoundingClientRect();
    const x = Math.min(Math.max(r.left + r.width / 2 - br.left, tip.offsetWidth / 2), br.width - tip.offsetWidth / 2);
    tip.style.left = `${x}px`; tip.style.top = `${r.top - br.top - tip.offsetHeight - 8}px`;
  };
  const statsTipHide = (box) => { if (!box) return; const tip = box.querySelector('.stats-tip'); if (tip) tip.hidden = true; box.querySelectorAll('.is-tip').forEach((x) => x.classList.remove('is-tip')); };
  document.addEventListener('pointerover', (e) => { const b = e.target.closest && e.target.closest('.stats-days span'); if (b) statsTip(b); });
  document.addEventListener('pointerout', (e) => { const d = e.target.closest && e.target.closest('.stats-days'); if (d && !d.contains(e.relatedTarget)) statsTipHide(d.closest('.stats-chart')); });
  document.addEventListener('click', (e) => { const b = e.target.closest('.stats-days span'); if (b) statsTip(b); else statsTipHide(document.querySelector('.stats-chart')); });

  /** Saison du récap : en décembre, celui de l'année ; en janvier, celui de l'année qui vient de finir ; sinon null. */
  function recapSeason(now = new Date()) { return now.getMonth() === 11 ? now.getFullYear() : now.getMonth() === 0 ? now.getFullYear() - 1 : null; }

  /** « Tes habitudes » (statistiques, période choisie) : styles, tempo, série de jours, moment de la journée, découvertes. */
  function statsHabits(d) {
    const items = [
      (d.styles || []).length && `<div class="habit habit-wide"><span class="habit-k">${I18N.t('player.your_styles')}</span><div class="habit-chips">${d.styles.map((x, i) => `<span class="${i ? '' : 'is-first'}">${esc(x.name)}</span>`).join('')}</div></div>`,
      d.bpm && `<div class="habit"><span class="habit-k">${I18N.t('player.average_tempo')}</span><b>${I18N.t('common.x_bpm', d.bpm)}</b></div>`,
      d.streak > 1 && `<div class="habit"><span class="habit-k">${I18N.t('player.longest_streak')}</span><b>${I18N.t('stored.x_days', d.streak)}</b></div>`,
      d.moment && `<div class="habit"><span class="habit-k">${I18N.t('player.you_mostly_listen_to')}</span><b>${esc(slotText(d.moment))}</b></div>`,
      d.discovered && `<div class="habit"><span class="habit-k">${I18N.t('player.artists_discovered')}</span><b>${d.discovered}</b></div>`
    ].filter(Boolean);
    return items.length ? `<section class="section"><div class="section-head"><h2>${I18N.t('player.your_habits')}</h2></div><div class="habits">${items.join('')}</div></section>` : '';
  }

  // --- Téléchargements : ce qui a été demandé dans MusicAmp, et où ça en est (serveur : src/playerDownloads.js) ---
  /** Nombre de téléchargements en cours, dans le menu et sur la page Bibliothèque : suivi tant qu'il en reste. */
  const DlCount = (() => {
    let n = 0; let timer = null; let busy = false; let fast = 0;
    const paint = () => $$('[data-dl-count]').forEach((b) => { b.hidden = !n; b.textContent = n > 99 ? '99+' : n; });
    const plan = () => { clearTimeout(timer); timer = setTimeout(tick, n || Date.now() < fast ? 10000 : 60000); };
    async function tick() {
      if (busy) return;
      if (!document.hidden && Net.reachable()) {
        busy = true;
        try { n = (await api('/api/player/downloads/summary')).active || 0; paint(); } catch (e) { /* au prochain tour */ } finally { busy = false; }
      }
      plan();
    }
    document.addEventListener('visibilitychange', () => { if (!document.hidden) { clearTimeout(timer); timer = setTimeout(tick, 500); } });
    setTimeout(tick, 2500); // après l'ouverture de la page
    return {
      paint,
      set(x) { n = x; paint(); plan(); },
      /** Un téléchargement vient d'être demandé : compté tout de suite, puis suivi de près. */
      soon() { fast = Date.now() + 60000; clearTimeout(timer); timer = setTimeout(tick, 1200); }
    };
  })();

  async function viewDownloads(seq) {
    view.classList.add('no-hero'); setTitle(I18N.t('common.downloads'));
    let mine = store.get('dl-mine', false) === true; let days = 7; let last = null; let asking = 0;
    view.innerHTML = `<h1 class="page">${I18N.t('common.downloads')}</h1>
      <div class="chips"><button type="button" class="chip" data-dl-from="">${I18N.t('common.all')}</button><button type="button" class="chip" data-dl-from="player">${I18N.t('player.downloads_from_player')}</button></div>
      <div id="dlp" class="dlp">${loading()}</div>`;
    const box = $('#dlp'); const url = () => `/api/player/downloads?days=${days}${mine ? '&mine=1' : ''}`;
    const paintChips = () => $$('[data-dl-from]', view).forEach((b) => { const on = (b.dataset.dlFrom === 'player') === mine; b.classList.toggle('is-on', on); b.setAttribute('aria-pressed', on); });
    const hm = (ts) => new Date(ts).toLocaleTimeString(LOCALE, { hour: '2-digit', minute: '2-digit' });
    const QNAME = { flac: I18N.t('common.lossless'), 320: '320k', mp3: '< 320k' };
    const join = (...x) => x.filter(Boolean).join(' · ');
    const line = (icon, text, cls = '') => `<div class="dlp-st ${cls}"><i class="fa-solid ${icon}"></i><span>${esc(text)}</span></div>`;
    /** Date et heure, toujours écrites en entier (« 21 déc. à 14:32 », avec l'année si ce n'est pas celle-ci). */
    const when = (ts) => { const d = new Date(ts); return I18N.t('player.downloads_date_x_x', I18N.date(d, { day: 'numeric', month: 'short', ...(d.getFullYear() !== new Date().getFullYear() ? { year: 'numeric' } : {}) }), hm(ts)); };
    function stateHtml(r) {
      const q = QNAME[r.quality];
      if (r.state === 'downloading') {
        const got = r.totalBytes ? `${Math.floor(r.progress)} %` : '';
        return `<div class="dlp-bar" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${Math.floor(r.progress)}"><b style="width:${r.progress.toFixed(1)}%"></b></div>${line('fa-arrow-down', join(got || I18N.t('player.downloads_connecting'), r.tracks > 1 ? I18N.t('player.downloads_x_of_x_tracks', r.tracksDone, r.tracks) : '', r.speed > 0 ? I18N.t('player.downloads_x_per_second', fmtBytes(r.speed)) : ''))}`;
      }
      if (r.state === 'source') return line('fa-hourglass-half', join(r.place ? I18N.t('player.downloads_place_x', r.place) : I18N.t('player.downloads_source_busy'), r.waitForever ? I18N.t('player.downloads_no_time_limit') : r.giveUpAt ? I18N.t('player.downloads_other_source_at_x', hm(r.giveUpAt)) : ''));
      if (r.state === 'filing') return line('fa-folder-open', I18N.t('player.downloads_filing'));
      if (r.state === 'searching') return line('fa-magnifying-glass', join(I18N.t('player.downloads_searching'), q));
      if (r.state === 'starting') return line('fa-arrow-down', I18N.t('player.downloads_starting'));
      if (r.state === 'queued') return line('fa-hourglass-half', join(I18N.t(last && last.paused && r.id.startsWith('b:') ? 'player.downloads_import_paused' : 'player.downloads_queued'), q));
      if (r.state === 'waiting') return line('fa-clock-rotate-left', join(I18N.t('player.downloads_no_source'), FailMatch.stateText({ status: 'waiting', nextAttemptAt: r.nextAttemptAt }), q), 'is-warn');
      if (r.state === 'gaveup') return line('fa-circle-xmark', join(I18N.n('player.downloads_gave_up', r.attempts || 1), q), 'is-err');
      if (r.state === 'error') return line('fa-triangle-exclamation', join(r.message || I18N.t('common.failed'), q), 'is-err');
      return '';
    }
    const btn = (act, icon, key, r) => `<button type="button" class="round" data-dl-act="${act}" title="${I18N.ta(key)}" aria-label="${esc(`${I18N.t(key)} : ${r.title}`)}"><i class="fa-solid ${icon}"></i></button>`;
    const actHtml = (r) => (`${r.canWait ? btn('wait', 'fa-infinity', 'player.downloads_wait_no_limit', r) : ''}${r.canRetry ? btn('retry', 'fa-rotate-right', 'batch.retry', r) : ''}${r.canCancel ? btn('cancel', 'fa-xmark', 'common.cancel', r) : r.canRemove ? btn('remove', 'fa-xmark', 'common.remove', r) : ''}`);
    const headHtml = (r) => `<div class="on-line"><span class="on-badge${r.kind === 'album' ? ' is-album' : ''}">${r.kind === 'album' ? I18N.t('common.album') : I18N.t('common.track_kind')}</span><span class="on-title">${esc(r.title)}</span></div><div class="on-sub">${[artistLink(r.artist, r.artistId), esc(r.album || '')].filter(Boolean).join(' • ')}</div>`;
    const artHtml = (r) => { const icon = r.kind === 'album' ? 'fa-compact-disc' : 'fa-music'; return r.cover ? `<img src="${esc(r.cover)}" alt="" loading="lazy" data-ph="${esc(r.title)}" data-icon="${icon}">` : `<i class="fa-solid ${icon}"></i>`; };
    /** Seules les parties changées d'une ligne sont refaites : ni pochette qui clignote, ni bouton remplacé sous le doigt. */
    const setPart = (el, html) => { if (el._html !== html) { el._html = html; el.innerHTML = html; } };
    function rowEl(r, old) {
      let el = old;
      if (!el) { el = document.createElement('div'); el.dataset.dl = r.id; el.innerHTML = '<div class="on-art"></div><div class="on-meta"><div data-p="head"></div><div data-p="state"></div></div><div class="on-act"></div>'; }
      el.className = `on-row dlp-row is-${r.state}`; el._row = r;
      setPart($('.on-art', el), artHtml(r)); setPart($('[data-p="head"]', el), headHtml(r)); setPart($('[data-p="state"]', el), stateHtml(r)); setPart($('.on-act', el), actHtml(r));
      return el;
    }
    /**
     * Terminés : la même ligne que dans la bibliothèque (pochette, artiste, album, cœur, menu « … », lecture), avec la date en
     * plus. Les morceaux retrouvés forment la liste de la page (pageTracks) : clic, menu et cœurs marchent comme partout.
     * Pas encore dans la bibliothèque : même ligne, sans cœur ni menu. Album : sa ligne ouvre l'album, son menu est celui des cartes.
     */
    function doneEl(r, old, n, i) {
      const lib = r.track || r.libAlbum; const sig = JSON.stringify([r, lib ? Gone.has(lib.id) : 0, r.track ? Offline.keptNow(r.track.id) : 0]);
      let el = old;
      if (!el || el._sig !== sig) {
        const date = `<div class="dlp-when">${esc(when(r.at))}</div>`; const tpl = document.createElement('div');
        if (r.track) tpl.innerHTML = trackRowHtml(r.track, 0);
        else {
          const a = r.libAlbum || {}; const isAlbum = r.kind === 'album'; const icon = isAlbum ? 'fa-compact-disc' : 'fa-music';
          const art = a.art ? imgHtml(a.art, r.title, icon, false, a.profile) : r.cover ? `<img data-art="${esc(r.cover)}" alt="" data-ph="${esc(r.title)}" data-icon="${icon}">` : phHtml(r.title, icon);
          tpl.innerHTML = `<div class="trow${isAlbum ? ' card-row' : ''}"${a.id && Gone.has(a.id) ? ' hidden' : ''}><div class="trow-no"><span class="n"></span><span class="p"><i class="fa-solid ${isAlbum ? 'fa-chevron-right' : 'fa-play'}"></i></span></div>
            <div class="trow-main">${art}<div class="trow-text"><div class="trow-title" translate="no">${isAlbum ? `<span class="on-badge is-album">${I18N.t('common.album')}</span> ` : ''}<span class="card-title">${esc(a.title || r.title)}</span></div><div class="trow-artist" translate="no">${a.id ? artistLink(a.artist, a.artistId) : artistLink(r.artist, r.artistId)}</div></div></div>
            <div class="trow-album">${isAlbum ? esc(r.tracks > 1 ? I18N.n('player.downloads_n_tracks', r.tracks) : '') : esc(r.album || '')}</div><div class="trow-dur"></div>
            ${a.id ? `<button type="button" class="trow-more" data-dl-album aria-label="${I18N.ta('player.more_options')}" title="${I18N.ta('player.more_options')}"><i class="fa-solid fa-ellipsis"></i></button>` : '<span></span>'}</div>`;
          if (a.id) tpl.firstElementChild.dataset.playAlbum = a.id;
        }
        el = tpl.firstElementChild; el.querySelector('.trow-dur').insertAdjacentHTML('beforebegin', date);
        el.querySelector('.trow-artist').insertAdjacentHTML('beforeend', `<span class="dlp-when-m">${esc(when(r.at))}</span>`);
        el._sig = sig; el.dataset.dl = r.id;
        if (old) old.replaceWith(el);
      }
      el._row = r; el.querySelector('.trow-no .n').textContent = n;
      if (r.track) { el.dataset.i = i; el.querySelector('[data-more]').dataset.more = i; }
      return el;
    }
    const SECTIONS = [['active', 'common.in_progress'], ['failed', 'player.downloads_without_source'], ['done', 'player.downloads_finished']];
    function paint(d) {
      last = d;
      if (!$('[data-dl-sec]', box)) box.innerHTML = `${SECTIONS.map(([k, t]) => `<section class="section" data-dl-sec="${k}" hidden><div class="section-head"><h2>${I18N.t(t)} <span class="dlp-n"></span></h2></div>${k === 'done' ? `<div class="tracks dlp-done"><div class="tracks-head"><span style="text-align:right">#</span><span>${I18N.t('common.title')}</span><span>${I18N.t('common.album')}</span><span>${I18N.t('player.downloads_date')}</span><span style="text-align:right"><i class="fa-regular fa-clock"></i></span><span></span></div><div class="dlp-list"></div></div>` : '<div class="dlp-list"></div>'}</section>`).join('')}<p class="empty" id="dlp-empty" hidden></p><p class="dlp-foot" id="dlp-foot"></p>`;
      const olds = new Map($$('[data-dl]', box).map((el) => [el.dataset.dl, el]));
      const tracks = []; let fresh = false; // titres terminés de la page, dans l'ordre affiché
      for (const [k] of SECTIONS) {
        const sec = $(`[data-dl-sec="${k}"]`, box); const list = $('.dlp-list', sec);
        sec.hidden = !d[k].length; $('.dlp-n', sec).textContent = d.counts[k];
        d[k].forEach((r, i) => { const was = olds.get(r.id); const el = k === 'done' ? doneEl(r, was, i + 1, tracks.length) : rowEl(r, was); if (r.track) tracks.push(r.track); if (el !== was) fresh = true; olds.delete(r.id); if (list.children[i] !== el) list.insertBefore(el, list.children[i] || null); });
      }
      olds.forEach((el) => el.remove());
      pageTracks = tracks; pageSource = { label: I18N.t('common.downloads'), href: '/player/downloads' };
      if (fresh) { primeHearts(); markCurrent(); renderPlayState(); }
      const none = !d.active.length && !d.failed.length && !d.done.length; const e = $('#dlp-empty', box);
      e.hidden = !none; e.textContent = none ? I18N.t(mine ? 'player.downloads_none_from_player' : 'player.downloads_none', d.days) : '';
      const foot = d.days < 30 ? `<span>${I18N.t('player.downloads_last_x_days', d.days)}</span> <button type="button" class="chip" data-dl-more>${I18N.t('player.downloads_show_30_days')}</button>` : `<span>${I18N.t('player.downloads_last_x_days', d.days)}</span>`;
      setPart($('#dlp-foot', box), foot);
      if (!mine) DlCount.set(d.counts.active);
    }
    async function refresh() {
      const n = ++asking; const d = await api(url());
      if (seq !== renderSeq || n !== asking) return; // page quittée, ou réponse dépassée par une autre
      if (last && last.active.some((r) => !d.active.some((x) => x.id === r.id))) Arrivals.note(); // un téléchargement vient de finir
      paint(d);
    }
    paintChips(); await refresh();
    if (seq !== renderSeq) return;
    let busy = false; let at = Date.now();
    const timer = setInterval(async () => {
      if (seq !== renderSeq) { clearInterval(timer); return; }
      if (busy || document.hidden || Date.now() - at < (last && last.active.length ? 2500 : 15000)) return;
      busy = true;
      try { await refresh(); } catch (e) { /* hors ligne : au prochain tour */ } finally { busy = false; at = Date.now(); }
    }, 1000);
    /** L'arrêt attend la réponse de slskd (1 à 2 s) : la ligne est grisée tout de suite. */
    const act = async (path, body, done) => { const el = $$('[data-dl]', box).find((x) => x.dataset.dl === body.id); if (el) el.inert = true; try { await post(`/api/player/downloads/${path}`, body); if (done) toast(I18N.t(done)); } catch (err) { toast(err.message); } if (el) el.inert = false; await refresh().catch(() => {}); };
    async function openDone(r) {
      try {
        const x = await api(`/api/player/downloads/open?id=${enc(r.id)}`);
        if (x.notice) toast(esc(x.notice), { sticky: true, html: true });
        if (x.track) playList([x.track], 0, { source: { label: I18N.t('common.downloads'), href: '/player/downloads' }, shuffle: false });
        else if (seq === renderSeq) go(`/player/album/${enc(x.albumId)}`);
      } catch (err) { toast(esc(err.message), { sticky: true, html: true }); }
    }
    view.querySelector('.chips').addEventListener('click', (e) => {
      const b = e.target.closest('[data-dl-from]'); if (!b) return;
      mine = b.dataset.dlFrom === 'player'; store.set('dl-mine', mine); paintChips(); refresh().catch((err) => toast(err.message));
    });
    box.addEventListener('click', async (e) => {
      const more = e.target.closest('[data-dl-more]');
      if (more) { days = 30; more.disabled = true; refresh().catch((err) => { more.disabled = false; toast(err.message); }); return; }
      const el = e.target.closest('[data-dl]'); if (!el || e.target.closest('a')) return; // un lien (artiste, album) reste un lien
      const r = el._row;
      if (r.track) return; // ligne de la bibliothèque : clic, cœur et menu habituels
      if (r.state === 'done') {
        e.stopPropagation(); // pas un titre de la page : ne lance pas la liste
        const m = e.target.closest('[data-dl-album]');
        if (m) collectionMenu(m, el); else if (r.libAlbum) go(`/player/album/${enc(r.libAlbum.id)}`); else openDone(r);
        return;
      }
      const b = e.target.closest('[data-dl-act]'); const what = b ? b.dataset.dlAct : '';
      const name = esc([r.artist, r.title].filter(Boolean).join(' – '));
      if (what === 'wait') act('wait', { id: r.id }, 'player.downloads_will_wait');
      else if (what === 'cancel') { if (await askConfirm(I18N.t('player.downloads_cancel_x', name), I18N.t('player.downloads_stop'))) act('cancel', { id: r.id }); }
      else if (what === 'remove') { if (r.state !== 'waiting' || await askConfirm(I18N.t('player.downloads_remove_x', name), I18N.t('common.remove'))) act('remove', { id: r.id }); }
      else if (what === 'retry') {
        const q = await askChoice(I18N.t('player.downloads_retry_x', name), '', [['flac', I18N.t('common.lossless_2')], ['320', I18N.t('common.mp3_320_kbps')], ['mp3', I18N.t('player.mp3_under_320_kbps')]].map(([value, label]) => ({ value, label, primary: value === String(r.quality), sub: value === String(r.quality) ? I18N.t('player.downloads_same_quality') : '' })));
        if (q) { act('retry', { id: r.id, quality: q }, 'player.downloads_retrying'); DlCount.soon(); }
      }
    });
  }

  async function viewStats(seq) {
    view.classList.add('no-hero'); setTitle(I18N.t('player.your_stats'));
    const period = STATS_PERIODS.some(([k]) => k === new URLSearchParams(location.search).get('periode')) ? new URLSearchParams(location.search).get('periode') : 'month';
    view.innerHTML = loading();
    const d = await apiSwr(`/api/player/stats?period=${period}`, seq);
    if (seq !== renderSeq) return;
    const hours = Math.floor(d.seconds / 3600); const mins = Math.round((d.seconds % 3600) / 60);
    const time = hours ? `${hours} h ${String(mins).padStart(2, '0')}` : `${mins} min`;
    pageTracks = d.tracks; pageSource = { label: I18N.t('player.your_stats'), href: '/player/stats' };
    const max = Math.max(1, ...d.days.map((x) => x.count));
    const chips = STATS_PERIODS.map(([k, l]) => `<a class="chip${k === period ? ' is-active' : ''}" data-go href="/player/stats${k === 'month' ? '' : `?periode=${k}`}">${l}</a>`).join('');
    const since = d.first ? I18N.date(d.first, { day: 'numeric', month: 'long', year: 'numeric' }) : '';
    // Récap : en saison (décembre, janvier), la bannière ; le reste de l'année, un lien vers celui de l'an passé s'il existe
    const season = recapSeason(); const lastYear = new Date().getFullYear() - 1;
    const recapHtml = season
      ? `<a class="recap-link" data-go href="/player/recap/${season}"><i class="fa-solid fa-gift"></i><span><b>${I18N.t('player.your_x_recap', season)}</b><small>${I18N.t('player.your_year_in_music_in_a')}</small></span><i class="fa-solid fa-chevron-right"></i></a>`
      : d.first && new Date(d.first).getFullYear() <= lastYear ? `<a class="recap-small" data-go href="/player/recap/${lastYear}"><i class="fa-solid fa-gift"></i> ${I18N.t('player.see_your_x_recap_again', lastYear)}</a>` : '';
    view.innerHTML = `<h1 class="greeting">${I18N.t('player.your_stats')}</h1><div class="chips stats-periods">${chips}</div>
      ${recapHtml}
      ${!d.count ? `<p class="empty">${d.first ? I18N.t('player.no_plays_in_this_period') : I18N.t('player.no_plays_yet_a_play_is')}</p>` : `
      <div class="stats-big">
        <div class="stat"><b>${d.count.toLocaleString(LOCALE)}</b><span>${d.count > 1 ? I18N.t('player.plays') : I18N.t('player.play')}</span></div>
        <div class="stat"><b>${time}</b><span>${I18N.t('player.of_listening')}</span></div>
        <div class="stat"><b>${d.artistCount}</b><span>${d.artistCount > 1 ? 'artistes' : 'artiste'}</span></div>
      </div>
      ${statsChart(d.days)}
      ${statsHabits(d)}
      <section class="section"><div class="section-head"><h2>${I18N.t('player.most_played_tracks')}</h2></div>
        <div class="tracks">${d.tracks.map((t, i) => trackRowHtml(t, i, { pos: i + 1 }).replace('<div class="trow-artist" translate="no">', `<div class="trow-artist" translate="no">${t.count} × · `)).join('')}</div></section>
      ${shelfHtml(I18N.t('player.most_played_albums'), d.albums.filter((a) => a.id).map((a) => cardHtml.album({ ...a, year: `${a.count} ×` })).join(''), '')}
      <section class="section"><div class="section-head"><h2>${I18N.t('player.most_played_artists')}</h2></div>
        <ol class="stats-artists">${d.artists.map((a) => `<li><a data-go href="${a.artistId ? `/player/artist/${enc(a.artistId)}` : `/player/catalog/artist?q=${enc(a.name)}`}">${esc(a.name)}</a><span>${a.count} ×</span></li>`).join('')}</ol></section>`}
      <section class="section" id="stats-plex" hidden></section>
      <section class="section stats-shuffle" id="stats-shuffle" hidden></section>
      <p class="muted stats-note">${I18N.t('player.plays_made_in_this_player_x_2', since ? I18N.t('player.since_date', since) : '')}</p>`;
    renderPlayState();
    plexHistoryCard(seq);
    // Analyse pour le mélange : ce qu'elle a lu de la bibliothèque, et à quoi elle sert
    api(withProfile('/api/player/features-status')).then((f) => {
      const el = $('#stats-shuffle'); if (seq !== renderSeq || !el || !f || !f.tracks) return;
      const when = f.last ? I18N.dateTime(f.last.at, { day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit' }) : '';
      el.innerHTML = `<div class="section-head"><h2>${I18N.t('player.similarity_shuffle')}</h2></div>
        <div class="stats-big"><div class="stat"><b>${f.tracks.toLocaleString(LOCALE)}</b><span>${I18N.t('player.tracks_analyzed')}</span></div>
          <div class="stat"><b>${Math.round(f.withInfo / f.tracks * 100)} %</b><span>${I18N.t('player.with_genre_bpm_or_year')}</span></div>
          <div class="stat"><b>${f.albums.toLocaleString(LOCALE)}</b><span>albums parcourus</span></div></div>
        <p class="muted stats-note">${I18N.t('player.in_shuffle_the_player_arranges_tracks', f.running ? ` <b>${I18N.t('player.analysis_in_progress')}</b>` : when ? ` ${I18N.t('player.last_full_pass_x', esc(when))}` : '')}</p>`;
      el.hidden = false;
    }).catch(() => {});
  }

  /** Statistiques : écoutes faites dans Plex et Plexamp (src/plexHistory.js). Rien n'est importé sans l'avoir demandé ici. */
  async function plexHistoryCard(seq, state) {
    const el = $('#stats-plex'); if (!el) return;
    let h = state; if (!h) { try { h = await api(withProfile('/api/player/plex-history')); } catch (e) { return; } }
    if (seq !== renderSeq || !el.isConnected || !h.available) return;
    const last = h.at ? I18N.dateTime(h.at, { day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit' }) : '';
    el.innerHTML = `<div class="section-head"><h2>${I18N.t('player.plexh_title')}</h2></div>
      <p class="muted stats-plex-note">${I18N.t('player.plexh_note')}</p>
      ${h.count ? `<p class="stats-plex-count"><b>${esc(I18N.n('player.plexh_count', h.count))}</b>${last ? ` <span class="muted">${esc(I18N.t('player.plexh_last_x_x', last, h.added))}</span>` : ''}</p>` : last && !h.error && !h.running ? `<p class="muted">${esc(I18N.t('player.plexh_last_x_x', last, h.added))}</p>` : ''}
      ${h.error && !h.running ? `<p class="disco-error"><i class="fa-solid fa-triangle-exclamation"></i> ${esc(h.error)}</p>` : ''}
      <div class="stats-plex-actions"><button type="button" class="chip" data-plexh="import"${h.running ? ' disabled' : ''}><i class="fa-solid ${h.running ? 'fa-circle-notch fa-spin' : 'fa-cloud-arrow-down'}"></i> ${h.running ? I18N.t('player.plexh_running') : h.at ? I18N.t('player.plexh_now') : I18N.t('player.plexh_first')}</button>
        ${h.at || h.on ? `<label class="switch-line"><span>${I18N.t('player.plexh_nightly')}</span><span class="switch"><input type="checkbox" role="switch" data-plexh-on ${h.on ? 'checked' : ''}><span class="switch-track"><span class="switch-knob"></span></span></span></label>` : ''}
        ${h.count ? `<button type="button" class="chip" data-plexh="forget"><i class="fa-solid fa-trash-can"></i> ${I18N.t('player.plexh_forget')}</button>` : ''}</div>`;
    el.hidden = false;
    const act = async (action) => { try { plexHistoryCard(seq, await post('/api/player/plex-history', { profile: Lib.effective() || undefined, action })); } catch (err) { toast(err.message); } };
    el.onclick = async (e) => {
      const b = e.target.closest('[data-plexh]'); if (!b) return;
      if (b.dataset.plexh === 'forget') { if (await askConfirm(I18N.t('player.plexh_forget_ask'), I18N.t('player.plexh_forget'))) { await act('forget'); render(false, true); } return; }
      act('import');
    };
    el.onchange = (e) => { if (e.target.closest('[data-plexh-on]')) act(e.target.checked ? 'on' : 'off'); };
    if (h.running) setTimeout(async () => { // fini : la page est redessinée avec les nouvelles écoutes
      if (seq !== renderSeq) return; let n; try { n = await api(withProfile('/api/player/plex-history')); } catch (e) { return; }
      if (seq !== renderSeq) return;
      if (n.running) plexHistoryCard(seq, n); else { toast(n.error || I18N.n('player.plexh_done', n.added)); render(false, true); }
    }, 2500);
  }

  /**
   * Récap de l'année (/player/recap/<année>) : ton année en musique en quelques écrans, à faire défiler (flèches,
   * glisser, points) : temps d'écoute, artistes, titres, styles, moments. Écoutes faites dans ce lecteur.
   */
  async function viewRecap(seq, yearIn) {
    view.classList.add('no-hero');
    const year = Number(yearIn) || new Date().getFullYear();
    setTitle(`${I18N.t('player.your_x_recap', year)}`);
    view.innerHTML = loading();
    const d = await api(withProfile(`/api/player/recap?year=${year}`));
    if (seq !== renderSeq) return;
    const hours = Math.floor(d.seconds / 3600); const mins = Math.round((d.seconds % 3600) / 60);
    const time = hours ? `${hours} h ${String(mins).padStart(2, '0')}` : `${mins} min`;
    const MONTHS = Array.from({ length: 12 }, (_, i) => new Date(2000, i, 1).toLocaleDateString(LOCALE, { month: 'long' })); // dans la langue de l'interface
    const since = d.first && new Date(d.first).getFullYear() === year && new Date(d.first).getMonth() > 0 ? I18N.date(d.first, { day: 'numeric', month: 'long' }) : '';
    if (!d.count) {
      view.innerHTML = `<h1 class="greeting">${I18N.t('player.your_x_recap', year)}</h1><p class="empty">${I18N.t('player.no_plays_in_x_in_this', year)}</p>`;
      return;
    }
    pageTracks = d.tracks; pageSource = { label: `${I18N.t('player.your_x_recap', year)}`, href: `/player/recap/${year}` };
    const artistLink = (a) => (a.artistId ? `/player/artist/${enc(a.artistId)}` : `/player/catalog/artist?q=${enc(a.name)}`);
    const top1 = d.artists[0];
    const slides = [
      { hue: 265, html: `<p class="rc-kicker">${since ? `${I18N.t('player.since_x', esc(since))}` : `${I18N.t('player.in_x', year)}`}</p><h2 class="rc-huge">${I18N.t('player.your_x_in_music', year)}</h2><p class="rc-sub">${I18N.t(matchMedia('(pointer: coarse)').matches ? 'player.swipe_to_discover_it' : 'player.scroll_to_discover_it')}</p>` },
      { hue: 200, html: `<p class="rc-kicker">${I18N.t('player.you_listened_to')}</p><h2 class="rc-huge">${esc(time)}</h2><p class="rc-sub">${I18N.t('player.of_music_x_plays_out_of', d.count.toLocaleString(LOCALE), I18N.n('common.count_days', d.days), d.streak > 1 ? ` ${I18N.t('player.your_longest_streak_x_days_in', d.streak)}` : '')}</p>` },
      top1 && { hue: 330, html: `<p class="rc-kicker">${I18N.t('player.your_artist_of_the_year')}</p>
        <a class="rc-artist" data-go href="${artistLink(top1)}">${top1.art ? `<span class="rc-art">${imgHtml(top1.art, top1.name, 'fa-user', 'big')}</span>` : ''}<span class="rc-big">${esc(top1.name)}</span></a>
        <p class="rc-sub">${plural(top1.count, I18N.t('player.play'), I18N.t('player.plays'))}</p>
        ${d.artists.length > 1 ? `<ol class="rc-list" start="2">${d.artists.slice(1).map((a) => `<li><a data-go href="${artistLink(a)}">${esc(a.name)}</a><span>${a.count}</span></li>`).join('')}</ol>` : ''}` },
      d.tracks.length && { hue: 25, html: `<p class="rc-kicker">${I18N.t('player.your_tracks_of_the_year')}</p>
        <ol class="rc-list rc-tracks">${d.tracks.map((t, i) => `<li><button type="button" class="rc-play" data-recap-play="${i}" aria-label="${I18N.ta('player.play_x_3', esc(t.title))}"><i class="fa-solid fa-play"></i></button><span><b>${esc(t.title)}</b><small>${esc(t.artist)}</small></span><span>${t.count}</span></li>`).join('')}</ol>
        <button type="button" class="rc-cta" data-recap-play="0"><i class="fa-solid fa-play"></i> ${I18N.t('player.listen_to_them')}</button>` },
      (d.styles || []).length && { hue: 150, html: `<p class="rc-kicker">${I18N.t('player.your_styles')}</p><h2 class="rc-big">${esc(d.styles[0].name)}</h2>
        <div class="rc-chips">${d.styles.slice(1).map((x) => `<span>${esc(x.name)}</span>`).join('')}</div>
        ${d.bpm ? `<p class="rc-sub">${I18N.t('player.your_average_tempo')} <b>${I18N.t('common.x_bpm', d.bpm)}</b>${d.bpm >= 120 ? `, ${I18N.t('player.lively')}` : d.bpm < 100 ? `, ${I18N.t('player.rather_mellow')}` : '.'}</p>` : ''}` },
      { hue: 45, html: `<p class="rc-kicker">${I18N.t('player.your_habits')}</p>
        ${d.month ? `<p class="rc-line">${I18N.t('player.your_most_musical_month')} <b>${MONTHS[d.month.index]}</b></p>` : ''}
        ${d.moment ? `<p class="rc-line">${I18N.t('player.you_mostly_listen_to')} <b>${esc(slotText(d.moment))}</b></p>` : ''}
        <p class="rc-line">${d.discovered ? I18N.t('player.x_artists_played_y_discovered', `<b>${d.artistCount}</b>`, `<b>${d.discovered}</b>`) : I18N.t('player.x_artists_played', `<b>${d.artistCount}</b>`)}</p>` },
      { hue: 290, html: `<p class="rc-kicker">${I18N.t('player.it_was_x', year)}</p><h2 class="rc-huge">${I18N.t('player.thanks_for_listening')}</h2><p class="rc-sub">${I18N.t('player.your_recap_fills_in_throughout_the')}</p>
        <a class="rc-cta" data-go href="/player/stats"><i class="fa-solid fa-chart-simple"></i> ${I18N.t('player.your_stats')}</a>` }
    ].filter(Boolean);
    view.innerHTML = `<h1 class="greeting">${I18N.t('player.your_x_recap', year)}</h1>
      <div class="recap" id="recap"><div class="rc-track" id="rc-track">${slides.map((x, i) => `<section class="rc-slide" style="--h:${x.hue}" aria-label="${I18N.ta('player.screen_x_of_x', i + 1, slides.length)}">${x.html}</section>`).join('')}</div>
        <button type="button" class="rc-nav rc-prev" data-rc="-1" aria-label="${I18N.ta('player.previous_screen')}"><i class="fa-solid fa-chevron-left"></i></button>
        <button type="button" class="rc-nav rc-next" data-rc="1" aria-label="${I18N.ta('player.next_screen')}"><i class="fa-solid fa-chevron-right"></i></button>
        <div class="rc-dots">${slides.map((_, i) => `<button type="button" data-rc-go="${i}" aria-label="${I18N.ta('player.screen_x', i + 1)}"></button>`).join('')}</div></div>
      <p class="muted stats-note">${I18N.t('player.plays_made_in_this_player_x', since ? I18N.t('player.since_date', esc(since)) : '')}</p>`;
    const track = $('#rc-track');
    const at = () => Math.round(track.scrollLeft / track.clientWidth);
    const goTo = (i) => track.scrollTo({ left: Math.max(0, Math.min(slides.length - 1, i)) * track.clientWidth, behavior: 'smooth' });
    const paint = () => { const i = at(); $$('.rc-dots button').forEach((b, k) => b.classList.toggle('is-on', k === i)); $('.rc-prev').disabled = i === 0; $('.rc-next').disabled = i === slides.length - 1; };
    track.addEventListener('scroll', () => requestAnimationFrame(paint), { passive: true });
    // Molette : un cran vers le bas passe à l'écran suivant. Au premier et au dernier écran, la page défile normalement.
    let wheelLock = 0;
    track.addEventListener('wheel', (e) => {
      if (Math.abs(e.deltaX) > Math.abs(e.deltaY) || e.ctrlKey) return;
      const i = at(), dir = e.deltaY > 0 ? 1 : -1;
      if ((dir > 0 && i >= slides.length - 1) || (dir < 0 && i <= 0)) return;
      e.preventDefault();
      if (Date.now() < wheelLock || Math.abs(e.deltaY) < 4) return;
      wheelLock = Date.now() + 650; goTo(i + dir);
    }, { passive: false });
    $('#recap').addEventListener('click', (e) => {
      const n = e.target.closest('[data-rc]'); if (n) { goTo(at() + Number(n.dataset.rc)); return; }
      const g = e.target.closest('[data-rc-go]'); if (g) { goTo(Number(g.dataset.rcGo)); return; }
      const p = e.target.closest('[data-recap-play]'); if (p) playList(d.tracks, Number(p.dataset.recapPlay), { source: pageSource });
    });
    paint(); renderPlayState();
  }

  /**
   * Dictée sans service en ligne : reconnaissance vocale Vosk (open source) dans le navigateur, en WebAssembly. Le
   * serveur fournit la bibliothèque et le modèle de la langue (~40 Mo, préparé une fois sur le serveur, puis gardé par
   * le navigateur). Langue : celle du site (changer de langue recharge la page : le modèle de la nouvelle langue est
   * préparé à la dictée suivante, Whisper et l'analyse de la phrase suivent aussi).
   */
  /** Moment de la journée (night, morning, afternoon, evening) → texte ; un ancien texte déjà rédigé passe tel quel. */
  const slotText = (m) => { const k = `player.slot_${m}`; const v = I18N.t(k); return v === k ? String(m || '') : v; };

  const Voice = (() => {
    const lang = () => String(I18N.lang || 'en').slice(0, 2);
    let model = null; let ctx = null; let stream = null; let node = null; let rec = null; let on = false; let ends = null; let quiet = null; let maxT = null;
    let chunks = []; let rate = 48000; let textBase = ''; // enregistrement de la dictée (repassé par Whisper si l'assistant local est installé)
    const supported = () => Boolean(window.isSecureContext && navigator.mediaDevices && navigator.mediaDevices.getUserMedia && (window.AudioContext || window.webkitAudioContext) && window.WebAssembly);
    const loadLib = () => new Promise((res, rej) => {
      if (window.Vosk) { res(); return; }
      const sc = document.createElement('script'); sc.src = '/api/voice/vosk.js';
      sc.onload = () => res(); sc.onerror = () => rej(new Error(I18N.t('player.dictation_library_not_found_on_the')));
      document.head.appendChild(sc);
    });
    async function ensureModel(status) {
      if (model) return model;
      let st = await api(`/api/voice/status?lang=${lang()}`);
      if (st.supported === false) throw new Error(I18N.t('player.dictation_not_available_in_this_language'));
      if (!st.ready) {
        st = await post('/api/voice/prepare', { lang: lang() });
        while (!st.ready) {
          if (st.error) throw new Error(`${I18N.t('player.the_server_couldn_t_fetch_the', st.error)}`);
          status(`${I18N.t('player.first_use_the_server_is_fetching', Math.round((st.progress || 0) * 100))}`);
          await new Promise((r) => setTimeout(r, 1500));
          st = await api(`/api/voice/status?lang=${lang()}`);
        }
      }
      status(I18N.t('player.loading_the_dictation_model_on_this'));
      await loadLib();
      model = await new Promise((resolve, reject) => {
        const mdl = new window.Vosk.Model(`${location.origin}/api/voice/model/${lang()}.tar.gz`);
        const fail = (why, stopIt) => { clearTimeout(t); if (stopIt) { try { mdl.terminate(); } catch (e) { /* rien */ } } reject(new Error(why)); };
        const t = setTimeout(() => fail(I18N.t('player.the_dictation_model_is_taking_too'), true), 120000);
        mdl.on('load', (msg) => { clearTimeout(t); if (msg && msg.result === false) fail(I18N.t('player.the_dictation_model_can_t_be')); else resolve(mdl); });
        mdl.on('error', (msg) => fail(`${I18N.t('player.dictation_model_can_t_be_read', (msg && msg.error) || I18N.t('player.unknown_error_lower'))}`));
      });
      return model;
    }
    async function start(textarea, cb) {
      if (on) return;
      const m = await ensureModel(cb.status);
      stream = await navigator.mediaDevices.getUserMedia({ video: false, audio: { echoCancellation: true, noiseSuppression: true, channelCount: 1 } }).catch(() => { throw new Error(I18N.t('player.microphone_denied_or_not_found_allow')); });
      const AC = window.AudioContext || window.webkitAudioContext;
      ctx = new AC();
      rec = new m.KaldiRecognizer(ctx.sampleRate);
      const base = textarea.value.trim() ? `${textarea.value.trim()}, ` : '';
      let said = '';
      const show = (partial) => { textarea.value = `${base}${said}${partial ? `${said ? ' ' : ''}${partial}` : ''}`; };
      const idle = () => { clearTimeout(quiet); quiet = setTimeout(() => stop(), 2500); }; // 2,5 s de silence après une phrase : fin
      rec.on('partialresult', (msg) => { const p = msg.result && msg.result.partial; if (p) { clearTimeout(quiet); show(p); } });
      rec.on('result', (msg) => { const t = msg.result && msg.result.text; if (t) { said = `${said}${said ? ' ' : ''}${t}`; show(''); idle(); } });
      node = ctx.createScriptProcessor(4096, 1, 1);
      chunks = []; let kept = 0; const maxKeep = ctx.sampleRate * 31;
      node.onaudioprocess = (ev) => {
        if (kept < maxKeep) { const d = ev.inputBuffer.getChannelData(0); chunks.push(new Float32Array(d)); kept += d.length; } // copie pour Whisper
        try { rec.acceptWaveform(ev.inputBuffer); } catch (e) { /* tampon ignoré */ }
      };
      rate = ctx.sampleRate; textBase = base;
      ctx.createMediaStreamSource(stream).connect(node); node.connect(ctx.destination);
      on = true; ends = cb.ended; cb.started();
      maxT = setTimeout(() => stop(), 30000); // 30 s au plus
    }
    // Enregistrement → PCM 16 bits mono 16 kHz (ce qu'attend Whisper)
    function pcm16k() {
      const n = chunks.reduce((a, c) => a + c.length, 0); if (!n) return null;
      const all = new Float32Array(n); let o = 0; for (const c of chunks) { all.set(c, o); o += c.length; }
      const ratio = rate / 16000; const out = new Int16Array(Math.floor(n / ratio));
      for (let i = 0; i < out.length; i++) { // moyenne des échantillons couverts : évite le repliement
        const a = Math.floor(i * ratio); const b = Math.min(n, Math.floor((i + 1) * ratio)); let sum = 0; for (let j = a; j < b; j++) sum += all[j];
        const v = sum / Math.max(1, b - a); out[i] = Math.max(-32768, Math.min(32767, Math.round(v * 32767)));
      }
      return out;
    }
    function stop(silent) {
      if (!on) return;
      on = false; clearTimeout(quiet); clearTimeout(maxT);
      try { node.disconnect(); } catch (e) { /* rien */ }
      try { stream.getTracks().forEach((t) => t.stop()); } catch (e) { /* rien */ }
      try { ctx.close(); } catch (e) { /* rien */ }
      try { rec.remove(); } catch (e) { /* rien */ }
      const audio = silent ? null : pcm16k(); chunks = [];
      const cb = ends; ends = null; if (cb) cb(silent ? null : { audio, base: textBase });
    }
    return { supported, start, stop, listening: () => on, lang };
  })();

  // ===========================================================================
  // DIAGNOSTIC (/player/diagnostics) : vérification des morceaux gardés hors ligne, journal de lecture
  // ===========================================================================
  // Rien ici ne modifie la lecture ni le stockage : on mesure et on affiche, avec un rapport à copier.
  const JR_ORIGIN = {
    list: () => I18N.t('player.jo_list'), button: () => I18N.t('player.jo_button'), key_space: () => I18N.t('player.jo_key_space'),
    page_button: () => I18N.t('player.jo_page_button'), next: () => I18N.t('player.jo_next'), next_auto: () => I18N.t('player.jo_next_auto'),
    prev: () => I18N.t('player.jo_prev'), queue_pick: () => I18N.t('player.jo_queue_pick'), autoplay_more: () => I18N.t('player.jo_autoplay_more'),
    repeat_one: () => I18N.t('player.jo_repeat_one'), converted: () => I18N.t('player.jo_converted'), retry_429: () => I18N.t('player.jo_retry_429'),
    system: () => I18N.t('player.jo_system'), preview_end: () => I18N.t('player.jo_preview_end'),
    skip_offline: () => I18N.t('player.jo_skip_offline'), recover: () => I18N.t('player.jo_recover'), offline_bad: () => I18N.t('player.jo_offline_bad'),
    pause: () => I18N.t('player.jo_pause'), queue_end: () => I18N.t('player.jo_queue_end')
  };
  // Ce qui a fait changer l'état de la connexion
  const JR_WHY = { api: () => I18N.t('player.jw_api'), ping: () => I18N.t('player.jw_ping'), offline: () => I18N.t('player.jw_offline'), playback: () => I18N.t('player.jw_playback') };
  const JR_SRC = { original: () => I18N.t('player.js_original'), offline: () => I18N.t('player.js_offline'), hls: () => I18N.t('player.js_hls'), mp3: () => I18N.t('player.js_mp3'), direct: () => I18N.t('player.js_direct') };
  const JR_STATE = {
    online: () => I18N.t('player.jn_online'), offline: () => I18N.t('player.jn_offline'), hidden: () => I18N.t('player.jv_hidden'), visible: () => I18N.t('player.jv_visible'),
    pageshow: () => I18N.t('player.jv_pageshow'), freeze: () => I18N.t('player.jv_freeze'), resume: () => I18N.t('player.jv_resume'),
    paused: () => I18N.t('player.je_paused'), playing: () => I18N.t('player.je_playing'), track: () => I18N.t('player.jt_track'), pause: () => I18N.t('player.jt_pause'),
    reachable: () => I18N.t('player.jn_reachable'), unreachable: () => I18N.t('player.jn_unreachable'),
    short: () => I18N.t('player.jb_short'), early_end: () => I18N.t('player.jb_early_end'), error: () => I18N.t('player.jb_error')
  };
  const jl = (map, v) => (map[v] ? map[v]() : v);
  const JR_TEXT = {
    ask: (a) => I18N.t('player.jr_ask', jl(JR_ORIGIN, a[0])),
    refused: (a) => I18N.t('player.jr_refused', a[0], jl(JR_ORIGIN, a[1])),
    pause_by: (a) => I18N.t('player.jr_pause_by', jl(JR_ORIGIN, a[0])),
    src: (a) => I18N.t('player.jr_src', jl(JR_SRC, a[0]), a[1]),
    ev: (a) => I18N.t('player.jr_ev', a[0], a[1]),
    err: (a) => I18N.t('player.jr_err', a[0], jl(JR_STATE, a[1]), a[2]),
    probe: (a) => I18N.t('player.jr_probe', a[0] === '0' ? '—' : a[0]),
    retry: (a) => I18N.t('player.jr_retry', a[0]),
    dur: (a) => I18N.t('player.jr_dur', a[0], a[1], a[2]),
    net: (a) => I18N.t('player.jr_net', `${jl(JR_STATE, a[0])}${a[1] ? ` (${jl(JR_WHY, a[1])})` : ''}`),
    off_reject: (a) => I18N.t('player.jr_off_reject', a[0], a[1]),
    off_repaired: (a) => I18N.t('player.jr_off_repaired', a[0]),
    off_bad: (a) => I18N.t('player.jr_off_bad', jl(JR_STATE, a[0]), a[1]),
    want_off: (a) => I18N.t('player.jr_want_off', jl(JR_ORIGIN, a[0])),
    skip_auto: (a) => I18N.t('player.jr_skip_auto', jl(JR_ORIGIN, a[0])),
    reload: (a) => I18N.t('player.jr_reload', a[0]),
    skip_offline: (a) => I18N.t('player.jr_skip_offline', a[0]),
    recover_net: (a) => I18N.t('player.jr_recover_net', a[0]),
    stall: (a) => I18N.t('player.jr_stall', a[0]),
    ep_tidy: (a) => I18N.t('player.jr_ep_tidy', a[0]),
    vis: (a) => I18N.t('player.jr_vis', jl(JR_STATE, a[0])),
    sys: (a) => I18N.t('player.jr_sys', a[0]),
    tab: (a) => I18N.t('player.jr_tab', jl(JR_STATE, a[0]), a[1] || ''),
    sw: () => I18N.t('player.jr_sw'),
    fade: () => I18N.t('player.jr_fade'),
    restore: (a) => I18N.t('player.jr_restore', a[0]),
    open: (a) => I18N.t('player.jr_open', a[0], jl(JR_STATE, a[1]))
  };
  const jrStamp = (t) => I18N.dateTime(t, { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' });
  const jrLine = (e) => `${jrStamp(e.t)} · ${(JR_TEXT[e.k] ? JR_TEXT[e.k](e.a || []) : `${e.k} ${(e.a || []).join(' ')}`).trim()}`;

  /** Copie un texte ; sinon le montre sélectionné dans `box` pour une copie à la main. */
  async function copyText(text, box) {
    try { await navigator.clipboard.writeText(text); toast(I18N.t('player.diag_copied')); return; } catch (e) { /* refusé : copie à la main */ }
    box.innerHTML = `<p class="set-note">${I18N.t('player.diag_copy_failed')}</p><textarea class="diag-text" readonly></textarea>`;
    const ta = box.querySelector('textarea'); ta.value = text; ta.focus(); ta.select();
  }

  const Diag = (() => {
    const FMT = { 'audio/flac': 'FLAC', 'audio/mpeg': 'MP3', 'audio/mp4': 'M4A', 'audio/ogg': 'OGG', 'audio/wav': 'WAV', 'audio/aac': 'AAC' };
    const fmtName = (m) => FMT[m] || m || '?';
    const size = (n) => (n ? fmtBytes(n) : '?');
    const dur = (s) => (Number.isFinite(s) && s > 0 ? fmt(s) : s === Infinity ? '∞' : '?');
    let run = null; // vérification en cours : { stop }
    let last = null; // dernier résultat : { rows, total, server, sw, q }

    /** Durée que le navigateur lit dans un fichier (métadonnées seulement) : nombre, NaN (illisible) ou null (délai). */
    function measure(src) {
      return new Promise((resolve) => {
        const a = new Audio(); let done = false;
        const end = (v) => { if (done) return; done = true; clearTimeout(timer); a.removeAttribute('src'); try { a.load(); } catch (e) { /* rien */ } resolve(v); };
        const timer = setTimeout(() => end(null), 10000);
        a.preload = 'metadata'; a.muted = true;
        a.addEventListener('loadedmetadata', () => end(a.duration), { once: true });
        a.addEventListener('error', () => end(NaN), { once: true });
        a.src = src;
      });
    }
    /**
     * Le fichier tel que le serveur l'envoie : taille complète et vrai format (16 premiers octets seulement).
     * Adresse avec « / » final : le service worker ne l'intercepte pas (il ne sert que /api/playlists/stream exact),
     * la réponse vient donc bien du serveur et pas de l'appareil. Express accepte les deux formes.
     */
    async function server(id, profile) {
      const url = withProfile(`/api/playlists/stream/?id=${enc(id)}`, profile || Lib.effective());
      const ctrl = new AbortController(); const timer = setTimeout(() => ctrl.abort(), 15000);
      try {
        const r = await fetch(url, { headers: { Range: 'bytes=0-15' }, cache: 'no-store', signal: ctrl.signal });
        if (r.status === 429) return { status: 429, retry: Number(r.headers.get('Retry-After')) || 10 };
        if (!r.ok || !r.body) return { status: r.status };
        const total = Number((/\/(\d+)\s*$/.exec(r.headers.get('content-range') || '') || [])[1]) || (r.status === 200 ? Number(r.headers.get('content-length')) || 0 : 0);
        const { value } = await r.body.getReader().read();
        return { status: r.status, size: total, fmt: value ? await Offline.sniff(new Blob([value])) : '', url };
      } catch (e) { return { status: 0 }; } finally { clearTimeout(timer); ctrl.abort(); }
    }
    /** Infos des morceaux (titre, artiste, durée de la bibliothèque), tirées des playlists gardées. */
    async function infos() {
      const m = new Map(); const recs = Offline.all();
      for (const pid of Object.keys(recs)) {
        const d = await Offline.saved(pid).catch(() => null);
        for (const t of (d && d.tracks) || []) if (!m.has(String(t.id))) m.set(String(t.id), { ...t, profile: t.profile || recs[pid].profile || '' });
      }
      return m;
    }
    /** Vérifie un morceau gardé : ce qu'il y a sur l'appareil, ce que lit le navigateur, ce qu'a le serveur. */
    async function checkOne(c, req, id, info, withServer, sw) {
      const r = { id, title: info ? info.title : '', artist: info ? info.artist : '', lib: info ? Number(info.duration) || 0 : 0, flags: [] };
      const hit = await c.match(req).catch(() => null);
      if (!hit) { r.flags.push('gone'); return r; }
      const blob = await hit.blob();
      r.size = blob.size; r.header = Number(hit.headers.get('content-length')) || 0; r.type = hit.headers.get('content-type') || '';
      r.fmt = await Offline.sniff(blob);
      // Durée lue comme pendant l'écoute : par le service worker (même chemin), sinon directement dans le stockage
      if (sw) r.read = await measure(withProfile(`/api/playlists/stream?id=${enc(id)}`, (info && info.profile) || Lib.effective()));
      else { const u = URL.createObjectURL(blob); r.read = await measure(u); URL.revokeObjectURL(u); }
      if (withServer) {
        let s = await server(id, info && info.profile);
        if (s.status === 429) { await new Promise((res) => setTimeout(res, s.retry * 1000 + 300)); s = await server(id, info && info.profile); }
        r.srv = s;
      }
      if (Number.isNaN(r.read)) r.flags.push('unreadable');
      if (r.lib > 30 && Number.isFinite(r.read) && r.read > 0 && r.read < r.lib * 0.9 && r.lib - r.read > 5) r.flags.push('short');
      if (r.header && r.header > r.size) r.flags.push('cut_stream');
      const s = r.srv;
      if (s && s.size && s.fmt && r.fmt) {
        if (s.fmt !== r.fmt) r.flags.push('converted');
        else if (r.size < s.size) r.flags.push('smaller');
        else if (r.size > s.size) r.flags.push('differs');
      }
      return r;
    }
    const SUSPECT = ['unreadable', 'short', 'cut_stream', 'smaller', 'differs'];
    const isSuspect = (r) => r.flags.some((f) => SUSPECT.includes(f));
    const flagText = (r, f) => ({
      short: () => I18N.t('player.diag_v_short'), cut_stream: () => I18N.t('player.diag_v_cut_stream'), smaller: () => I18N.t('player.diag_v_smaller'),
      differs: () => I18N.t('player.diag_v_differs'), unreadable: () => I18N.t('player.diag_v_unreadable'), gone: () => I18N.t('player.diag_v_gone'),
      converted: () => I18N.t('player.diag_v_converted', fmtName(r.srv && r.srv.fmt))
    }[f] || (() => f))();
    const lineOf = (r) => {
      const parts = [I18N.t('player.diag_line', dur(r.lib), dur(r.read), fmtName(r.fmt), size(r.size))];
      if (r.header && r.header !== r.size) parts.push(I18N.t('player.diag_line_header', size(r.header)));
      if (r.srv && r.srv.size) parts.push(I18N.t('player.diag_line_server', fmtName(r.srv.fmt), size(r.srv.size)));
      else if (r.srv) parts.push(I18N.t('player.diag_line_server_status', r.srv.status || '—'));
      if (r.srvRead !== undefined) parts.push(I18N.t('player.diag_line_server_play', dur(r.srvRead)));
      return parts.join(' · ');
    };
    function report() {
      if (!last) return '';
      const L = last; const sus = L.rows.filter(isSuspect);
      const fm = {}; L.rows.forEach((r) => { const k = fmtName(r.fmt); fm[k] = (fm[k] || 0) + 1; });
      const out = [`${I18N.t('player.diag_title')} — ${I18N.dateTime(new Date())}`,
        `${I18N.t('player.player_version_x_x', PLAYER_VERSION, IOS ? ` · ${I18N.t('player.iphone_ipad')}` : '')} · ${navigator.userAgent}`,
        `${I18N.t('player.diag_done', L.rows.length, sus.length)}${L.q ? ` (« ${L.q} »)` : ''}`,
        I18N.t('player.diag_formats', Object.entries(fm).map(([k, n]) => `${k} ${n}`).join(', ')),
        I18N.t('player.diag_converted_count', L.rows.filter((r) => r.flags.includes('converted')).length)];
      if (!L.sw) out.push(I18N.t('player.diag_no_sw'));
      if (!L.server) out.push(I18N.t('player.diag_server_unreachable'));
      out.push('');
      for (const r of sus) {
        out.push(`${r.title || I18N.t('player.diag_unknown_track')} — ${r.artist} (${r.id})`);
        out.push(`  ${lineOf(r)}`);
        out.push(`  → ${r.flags.map((f) => flagText(r, f)).join(' ; ')}`);
      }
      // Quelques morceaux sains, pour comparer
      const ok = L.rows.filter((r) => !isSuspect(r)).slice(0, 3);
      if (ok.length) { out.push('', I18N.t('player.diag_ok_samples')); for (const r of ok) out.push(`${r.title} — ${r.artist} (${r.id}) : ${lineOf(r)}${r.flags.length ? ` → ${r.flags.map((f) => flagText(r, f)).join(' ; ')}` : ''}`); }
      return out.join('\n');
    }
    function paint(box) {
      if (!last || !last.rows.length) { box.innerHTML = ''; return; }
      const sus = last.rows.filter(isSuspect);
      const conv = last.rows.filter((r) => r.flags.includes('converted')).length;
      box.innerHTML = `${last.server ? '' : `<p class="set-note"><i class="fa-solid fa-plane"></i> ${I18N.t('player.diag_server_unreachable')}</p>`}
        ${last.sw ? '' : `<p class="set-note">${I18N.t('player.diag_no_sw')}</p>`}
        <p class="diag-sum"><b>${run ? '' : I18N.t('player.diag_done', last.rows.length, sus.length)}</b>${conv ? ` ${I18N.t('player.diag_converted_count', conv)}` : ''}</p>
        ${sus.length ? `<ul class="diag-list">${sus.map((r) => `<li><b>${esc(r.title || I18N.t('player.diag_unknown_track'))}</b> <span class="muted">${esc(r.artist)}</span>
          <div class="set-note">${esc(lineOf(r))}</div><div class="diag-flags">${r.flags.map((f) => esc(flagText(r, f))).join(' · ')}</div></li>`).join('')}</ul>`
          : run ? '' : `<p class="empty">${I18N.t('player.diag_all_ok')}</p>`}
        ${run || !last.rows.length ? '' : `<div class="diag-actions"><button type="button" class="chip" id="diag-copy"><i class="fa-regular fa-copy"></i> ${I18N.t('player.diag_copy')}</button>
          ${sus.length ? `<button type="button" class="chip" id="diag-repair"><i class="fa-solid fa-rotate"></i> ${I18N.t('player.diag_repair_x', sus.length)}</button>` : ''}</div>
          <p class="set-note" id="diag-repair-msg" aria-live="polite">${sus.length ? I18N.t('player.diag_repair_note') : ''}</p><div id="diag-copy-box"></div>`}`;
      const cp = $('#diag-copy', box);
      if (cp) cp.addEventListener('click', () => copyText(report(), $('#diag-copy-box', box)));
      const rp = $('#diag-repair', box);
      if (rp) {
        rp.addEventListener('click', async () => {
          rp.disabled = true; const msg = $('#diag-repair-msg', box);
          const onStep = (e) => { msg.textContent = I18N.t('player.diag_repair_progress', e.detail.done, e.detail.failed, e.detail.left); };
          document.addEventListener('offline-repair', onStep);
          msg.textContent = '…';
          const r = await Offline.repair(sus.map((x) => x.id)).catch(() => null);
          document.removeEventListener('offline-repair', onStep);
          msg.textContent = r ? I18N.t('player.diag_repair_done', r.done, r.failed, r.left) : I18N.t('player.server_unreachable_try_again_in_a');
          rp.disabled = false;
        });
      }
    }
    async function start({ q, withServer }, ui) {
      if (run) return;
      const me = { stop: false }; run = me;
      try {
        const c = await caches.open(Offline.CACHE);
        const reqs = (await c.keys()).map((req) => { const m = /\/player\/hors-ligne\/([^/]+)$/.exec(new URL(req.url).pathname); return m ? [decodeURIComponent(m[1]), req] : null; }).filter(Boolean);
        const info = await infos();
        const words = foldTxt(q).split(/\s+/).filter(Boolean);
        const todo = reqs.filter(([id]) => { if (!words.length) return true; const t = info.get(id); const hay = foldTxt(t ? `${t.title} ${t.artist} ${t.album}` : id); return words.every((w) => hay.includes(w)); });
        const sw = Boolean(navigator.serviceWorker && navigator.serviceWorker.controller);
        // Serveur joignable ? (un morceau, sinon la comparaison est sautée)
        let srvOk = false;
        if (withServer && todo.length) { const s = await server(todo[0][0], (info.get(todo[0][0]) || {}).profile); srvOk = s.status === 206 || s.status === 200 || s.status === 429; }
        last = { rows: [], total: todo.length, server: !withServer || srvOk, sw, q };
        if (!reqs.length) { ui.status(I18N.t('player.diag_none_kept')); return; }
        if (!todo.length) { ui.status(I18N.t('player.diag_no_match', esc(q))); return; }
        let next = 0;
        const worker = async () => {
          while (next < todo.length && !me.stop) {
            const [id, req] = todo[next++];
            const r = await checkOne(c, req, id, info.get(id), withServer && srvOk, sw).catch(() => ({ id, flags: ['unreadable'], title: (info.get(id) || {}).title || '', artist: (info.get(id) || {}).artist || '' }));
            last.rows.push(r);
            ui.progress(last.rows.length, todo.length, last.rows.filter(isSuspect).length);
          }
        };
        await Promise.all([worker(), worker()]);
        // Suspects : durée lue en passant par le serveur (« source habituelle »), pour comparer (30 au plus)
        if (withServer && srvOk && !me.stop) {
          for (const r of last.rows.filter(isSuspect).slice(0, 30)) { if (me.stop) break; if (r.srv && r.srv.url) r.srvRead = await measure(r.srv.url); }
        }
      } finally { run = null; ui.done(); }
    }
    return { start, stop: () => { if (run) run.stop = true; }, running: () => Boolean(run), paint, report, get last() { return last; } };
  })();

  function viewDiagnostic(seq) {
    view.classList.add('no-hero'); setTitle(I18N.t('player.diag_title'));
    const list = Journal.all().reverse();
    view.innerHTML = `<div class="diag">
      <h1 class="page">${I18N.t('player.diag_title')}</h1>
      <p class="muted">${I18N.t('player.diag_intro')}</p>
      <section class="section" id="diag-check"><div class="section-head"><h2><i class="fa-solid fa-stethoscope"></i> ${I18N.t('player.diag_check_title')}</h2></div>
        <p class="set-note">${I18N.t('player.diag_check_note')}</p>
        <div class="lib-filter diag-filter"><i class="fa-solid fa-magnifying-glass"></i><input type="search" id="diag-q" placeholder="${I18N.ta('player.diag_filter')}" aria-label="${I18N.ta('player.diag_filter')}" autocomplete="off"></div>
        <label class="off-only"><input type="checkbox" id="diag-srv"${navigator.onLine ? ' checked' : ''}> ${I18N.t('player.diag_compare_server')}</label>
        <div class="diag-actions"><button type="button" class="chip" id="diag-go"><i class="fa-solid fa-play"></i> ${I18N.t('player.diag_start')}</button>
          <span class="muted" id="diag-progress" aria-live="polite"></span></div>
        ${Offline.toRepair() ? `<p class="set-note"><i class="fa-solid fa-rotate"></i> ${I18N.t('player.diag_repair_pending', Offline.toRepair())}</p>` : ''}
        <div id="diag-out"></div>
      </section>
      <section class="section" id="diag-server"><div class="section-head"><h2><i class="fa-solid fa-server"></i> ${I18N.t('player.diag_server_title')}</h2></div>
        <p class="set-note">${I18N.t('player.diag_server_note')}</p>
        <div class="diag-actions"><button type="button" class="chip" id="srv-go"><i class="fa-solid fa-gauge-high"></i> ${I18N.t('player.diag_server_go')}</button></div>
        <div id="srv-out"></div>
      </section>
      <section class="section" id="diag-reco"><div class="section-head"><h2><i class="fa-solid fa-wand-magic-sparkles"></i> ${I18N.t('player.reco_measure_title')}</h2></div>
        <p class="set-note">${I18N.t('player.reco_measure_note')}</p>
        <div class="diag-actions"><button type="button" class="chip" id="reco-go"><i class="fa-solid fa-scale-balanced"></i> ${I18N.t('player.reco_measure_go')}</button></div>
        <div id="reco-out"></div>
      </section>
      <section class="section" id="journal"><div class="section-head"><h2><i class="fa-solid fa-list"></i> ${I18N.t('player.diag_journal_title')}</h2></div>
        <p class="set-note">${I18N.t('player.diag_journal_note')}</p>
        <div class="diag-actions"><button type="button" class="chip" id="jr-copy"${list.length ? '' : ' disabled'}><i class="fa-regular fa-copy"></i> ${I18N.t('player.diag_journal_copy')}</button>
          <button type="button" class="chip" id="jr-clear"${list.length ? '' : ' disabled'}><i class="fa-solid fa-trash-can"></i> ${I18N.t('player.diag_journal_clear')}</button></div>
        <div id="jr-copy-box"></div>
        ${list.length ? `<ol class="diag-journal">${list.slice(0, 300).map((e) => `<li>${esc(jrLine(e))}</li>`).join('')}</ol>` : `<p class="empty">${I18N.t('player.diag_journal_empty')}</p>`}
      </section></div>`;
    const go = $('#diag-go'); const prog = $('#diag-progress'); const out = $('#diag-out');
    const ui = {
      status: (html) => { if (seq === renderSeq) prog.innerHTML = html; },
      progress: (n, total, sus) => { if (seq === renderSeq) prog.textContent = I18N.t('player.diag_progress', n, total, sus); },
      done: () => { if (seq !== renderSeq) return; go.innerHTML = `<i class="fa-solid fa-play"></i> ${I18N.t('player.diag_start')}`; if (Diag.last && Diag.last.rows.length) prog.textContent = ''; Diag.paint(out); }
    };
    if (Diag.last && !Diag.running()) Diag.paint(out); // résultat précédent gardé le temps de la visite
    go.addEventListener('click', () => {
      if (Diag.running()) { Diag.stop(); return; }
      if (!Offline.supported()) { prog.textContent = I18N.t('player.this_device_can_t_keep_music'); return; }
      go.innerHTML = `<i class="fa-solid fa-stop"></i> ${I18N.t('player.diag_stop')}`; out.innerHTML = ''; prog.textContent = '…';
      Diag.start({ q: $('#diag-q').value.trim(), withServer: $('#diag-srv').checked }, ui);
    });
    $('#jr-copy').addEventListener('click', () => copyText(Journal.all().map(jrLine).join('\n'), $('#jr-copy-box')));
    // Recommandations : deux tirages de chaque calcul, comparés
    $('#reco-go').addEventListener('click', async () => {
      const box = $('#reco-out'); const btn = $('#reco-go'); btn.disabled = true; box.innerHTML = loading('small');
      let d;
      try { d = await api(withProfile('/api/player/home/recommended/measure')); } catch (err) { box.innerHTML = errorHtml(err); btn.disabled = false; return; }
      btn.disabled = false;
      if (seq !== renderSeq) return;
      const avg = (rows, k) => (rows.length ? (rows.reduce((a, r) => a + r[k], 0) / rows.length).toLocaleString(LOCALE, { maximumFractionDigits: 1 }) : '—');
      const line = (mode, label) => `<tr><th scope="row">${label}</th><td>${avg(d[mode], 'count')}</td><td>${avg(d[mode], 'albums')}</td><td>${avg(d[mode], 'artists')}</td><td>${avg(d[mode], 'topAlbum')}</td><td>${avg(d[mode], 'heard')}</td></tr>`;
      const text = [I18N.t('player.reco_measure_title'), ...['classic', 'varied'].map((m) => `${m === 'classic' ? I18N.t('player.reco_classic') : I18N.t('player.reco_varied')} : ${['count', 'albums', 'artists', 'topAlbum', 'heard'].map((k) => `${k} ${avg(d[m], k)}`).join(' · ')}`)].join('\n');
      box.innerHTML = `<div class="diag-table-wrap"><table class="diag-table"><thead><tr><th></th><th>${I18N.t('player.reco_m_tracks')}</th><th>${I18N.t('player.reco_m_albums')}</th><th>${I18N.t('player.reco_m_artists')}</th><th>${I18N.t('player.reco_m_top')}</th><th>${I18N.t('player.reco_m_heard')}</th></tr></thead>
        <tbody>${line('classic', I18N.t('player.reco_classic'))}${line('varied', I18N.t('player.reco_varied'))}</tbody></table></div>
        <p class="set-note">${I18N.t('player.reco_measure_avg')}</p>
        <div class="diag-actions"><button type="button" class="chip" id="reco-copy"><i class="fa-regular fa-copy"></i> ${I18N.t('player.diag_copy')}</button></div><div id="reco-copy-box"></div>`;
      $('#reco-copy').addEventListener('click', () => copyText(text, $('#reco-copy-box')));
    });
    // Serveur : blocages (le relais de la musique s'arrête aussi pendant ce temps) et routes les plus lentes
    $('#srv-go').addEventListener('click', async () => {
      const box = $('#srv-out'); box.innerHTML = loading('small');
      let d;
      try { d = await api('/api/diagnostics/perf'); } catch (err) { box.innerHTML = errorHtml(err); return; }
      if (seq !== renderSeq) return;
      const hm = (iso) => new Date(iso).toLocaleTimeString(LOCALE, { hour: '2-digit', minute: '2-digit', second: '2-digit' });
      const blocks = (d.blocks || []).slice().reverse();
      const slow = (d.routes || []).filter((r) => r.maxMs >= 1500).sort((a, b) => b.maxMs - a.maxMs).slice(0, 8);
      const lines = [I18N.t('player.diag_server_since', d.uptimeMinutes, d.memoryMB),
        I18N.t('player.diag_server_blocks', blocks.length), ...blocks.slice(0, 20).map((b) => `  ${hm(b.at)} · ${b.ms} ms · ${(b.routes || []).join(', ') || '—'}`),
        I18N.t('player.diag_server_slow'), ...slow.map((r) => `  ${r.route} · max ${r.maxMs} ms · ${I18N.t('player.diag_server_avg', r.averageMs, r.requests, r.slow)}`)];
      box.innerHTML = `<pre class="diag-pre">${esc(lines.join('\n'))}</pre>
        <div class="diag-actions"><button type="button" class="chip" id="srv-copy"><i class="fa-regular fa-copy"></i> ${I18N.t('player.diag_copy')}</button></div><div id="srv-copy-box"></div>`;
      $('#srv-copy').addEventListener('click', () => copyText(lines.join('\n'), $('#srv-copy-box')));
    });
    $('#jr-clear').addEventListener('click', async () => { if (await askConfirm(I18N.t('player.diag_journal_clear_confirm'), I18N.t('player.diag_journal_clear'))) { Journal.clear(); render(false); } });
    if (location.hash === '#journal') setTimeout(() => { const j = $('#journal'); if (j) j.scrollIntoView(); }, 0);
  }

  // ===========================================================================
  // PODCASTS (/player/podcasts) : abonnements par flux RSS, épisodes, reprise, hors ligne
  // ===========================================================================
  // À part de la musique : un épisode n'entre ni dans Titres, ni dans les playlists, les statistiques ou les
  // recommandations. Les pages marchent aussi sans serveur multimédia. Serveur : src/podcasts.js.
  const POD_PID = 'podcasts'; // « playlist » des épisodes gardés sur cet appareil (page « Sur l'appareil »)
  const Episodes = (() => {
    const SPEEDS = [0.8, 1, 1.25, 1.5, 1.75, 2];
    const speed = () => { const v = Number(store.get('ep-speed', 1)); return SPEEDS.includes(v) ? v : 1; };
    // Position gardée aussi sur l'appareil : la reprise marche sans réseau, le serveur la reçoit quand il répond
    const local = () => store.get('ep-progress', {});
    /** Où reprendre un épisode : position la plus récente (appareil ou serveur), 0 s'il est fini. */
    function resumeAt(t) {
      const l = local()[t.epId];
      const p = l && l.at >= (t.posAt || 0) ? l : { pos: t.pos, done: t.done };
      return p && !p.done && p.pos > 5 ? p.pos : 0;
    }
    let last = 0;
    function save(ended) {
      const t = current(); if (!t || t.kind !== 'episode') return;
      const d = audio.duration; const pos = audio.currentTime || 0;
      const done = ended || (Number.isFinite(d) && d > 60 && d - pos < 30); // les 30 dernières secondes : écouté
      if (!done && pos < 5) return;
      const v = local(); v[t.epId] = { pos: Math.round(pos), done, at: Date.now() };
      const keys = Object.keys(v); if (keys.length > 500) keys.sort((a, b) => v[a].at - v[b].at).slice(0, keys.length - 500).forEach((k) => delete v[k]);
      store.set('ep-progress', v); last = Date.now();
      fetch('/api/podcasts/progress', { method: 'POST', keepalive: true, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: t.epId, pos: Math.round(pos), done }) }).catch(() => { /* hors connexion : gardée ici */ });
    }
    const tick = () => { if (!audio.paused && Date.now() - last > 15000) save(false); };
    function skip(sec) { if (!canSeek()) return; audio.currentTime = Math.max(0, Math.min(audio.duration - 1, audio.currentTime + sec)); }
    function paintSpeed() { const v = speed(); $$('[data-act="speed"]').forEach((b) => { b.textContent = `${v.toLocaleString(LOCALE)}×`; }); }
    function cycleSpeed() {
      const v = SPEEDS[(SPEEDS.indexOf(speed()) + 1) % SPEEDS.length];
      store.set('ep-speed', v);
      if (current() && current().kind === 'episode') { audio.defaultPlaybackRate = v; audio.playbackRate = v; }
      paintSpeed(); toast(I18N.t('player.ep_speed_x', v.toLocaleString(LOCALE)));
    }
    /** Épisode → élément de la file d'attente (identifiant « ep:… », lu par /api/playlists/stream comme la musique). */
    const toTrack = (pod, e) => ({ id: `ep:${e.id}`, kind: 'episode', epId: e.id, podcastId: pod.id, title: e.title, artist: pod.title, album: pod.title, art: pod.hasImage ? `pod:${pod.id}` : '', duration: e.duration || 0, pos: e.pos || 0, done: !!e.done, posAt: Date.now() - 1 });
    /** Garder (ou retirer) un épisode sur cet appareil : la playlist « Épisodes de podcasts » de la page « Sur l'appareil ». */
    async function keep(track, on) {
      const cur = (await Offline.saved(POD_PID).catch(() => null)) || { tracks: [] };
      const tracks = (cur.tracks || []).filter((x) => x.id !== track.id);
      if (on) tracks.unshift(track);
      const data = { playlist: { title: I18N.t('player.podcast_offline_title') }, tracks };
      if (!Offline.all()[POD_PID]) { if (on) await Offline.enable(POD_PID, data); return; }
      if (!tracks.length) { await Offline.disable(POD_PID); return; }
      await Offline.refresh(POD_PID, data);
    }
    const keptIds = () => new Set(((Offline.all()[POD_PID] || {}).ids) || []);
    /** Ménage : épisodes écoutés, gardés depuis plus de 7 jours, retirés de l'appareil. */
    async function tidy() {
      const rec = Offline.all()[POD_PID]; if (!rec) return 0;
      const data = await Offline.saved(POD_PID).catch(() => null); if (!data) return 0;
      const prog = local(); const old = Date.now() - 7 * 864e5;
      const keepList = (data.tracks || []).filter((t) => { const p = prog[t.epId]; const m = Offline.meta(t.id); return !(p && p.done && (m ? m.at : rec.at) < old); });
      const n = (data.tracks || []).length - keepList.length;
      if (!n) return 0;
      if (!keepList.length) await Offline.disable(POD_PID); else await Offline.refresh(POD_PID, { ...data, tracks: keepList });
      Journal.add('ep_tidy', n);
      return n;
    }
    setTimeout(() => { tidy().catch(() => {}); }, 30000);
    /** Épisodes dont le fichier est vraiment sur l'appareil (lecture directe du stockage : juste dès l'ouverture de la page). */
    async function onDevice(ids) {
      const out = new Set(); if (!ids.length || !Offline.supported()) return out;
      try { const c = await caches.open(Offline.CACHE); await Promise.all(ids.map(async (id) => { if (Offline.keptNow(id) || await c.match(Offline.trackKey(id))) out.add(id); })); } catch (e) { /* stockage indisponible */ }
      return out;
    }
    return { speed, resumeAt, save, tick, skip, cycleSpeed, paintSpeed, toTrack, keep, keptIds, tidy, local, onDevice };
  })();

  // Catégories d'Apple Podcasts (identifiant de genre → icône, couleur) ; noms dans lang/ (player.pg_<id>)
  const POD_GENRE_ORDER = [1324, 1489, 1487, 1488, 1303, 1533, 1301, 1310, 1321, 1304, 1545, 1309, 1318, 1512, 1502, 1305, 1483, 1314, 1511]; // ordre d'affichage
  const POD_GENRES = { 1324: ['fa-people-group', '#b4572e'], 1489: ['fa-newspaper', '#1f5fa8'], 1487: ['fa-landmark', '#7a5a2f'], 1488: ['fa-user-secret', '#3b3b4f'],
    1303: ['fa-face-laugh-beam', '#d08b16'], 1533: ['fa-flask', '#2f7d6b'], 1301: ['fa-palette', '#a33b6e'], 1310: ['fa-music', '#c2410c'], 1321: ['fa-briefcase', '#3f5f7a'],
    1304: ['fa-graduation-cap', '#4f46a5'], 1545: ['fa-futbol', '#2f7d32'], 1309: ['fa-film', '#7c2d92'], 1318: ['fa-microchip', '#0f6f8f'], 1512: ['fa-heart-pulse', '#b91c4b'],
    1502: ['fa-person-hiking', '#5c7f1f'], 1305: ['fa-children', '#d9631e'], 1483: ['fa-book-open', '#6b4f9b'], 1314: ['fa-hands-praying', '#8a6d1d'], 1511: ['fa-building-columns', '#44546a'] };
  const podCountry = () => (String(navigator.language || '').split('-')[1] || (LOCALE.startsWith('fr') ? 'fr' : 'us')).toLowerCase();
  const POD_TABS = ['mine', 'discover', 'downloads'];
  /** Pourquoi le téléchargement d'épisodes n'est pas possible ici (vide s'il l'est). */
  const podNoDownloadText = () => (window.isSecureContext ? I18N.t('player.podcast_no_download_private') : I18N.t('player.podcast_no_download_http_x', location.host));
  const podNoDownload = () => (Offline.supported() ? '' : `<p class="pod-nodl"><i class="fa-solid fa-circle-info"></i> ${esc(podNoDownloadText())}</p>`);

  async function viewPodcasts(seq) {
    view.classList.add('no-hero'); setTitle(I18N.t('player.podcasts'));
    const params = new URLSearchParams(location.search);
    const tab = POD_TABS.includes(params.get('tab')) ? params.get('tab') : 'mine';
    const genre = tab === 'discover' && POD_GENRES[params.get('genre')] ? params.get('genre') : '';
    const chip = (k, icon, label) => `<a class="chip${tab === k ? ' is-on' : ''}" data-go data-replace href="/player/podcasts${k === 'mine' ? '' : `?tab=${k}`}"><i class="fa-solid ${icon}"></i> ${label}</a>`;
    const q0 = sessionStorage.getItem('player-pod-q') || '';
    view.innerHTML = `<h1 class="page">${I18N.t('player.podcasts')}</h1>
      <form class="pod-add" id="pod-add" autocomplete="off">
        <div class="lib-filter"><i class="fa-solid fa-magnifying-glass"></i><input type="search" id="pod-url" enterkeyhint="search" value="${esc(q0)}" placeholder="${I18N.ta('player.podcast_search_placeholder')}" aria-label="${I18N.ta('player.podcast_search_placeholder')}">
          <button type="button" class="lib-clear" id="pod-clear" aria-label="${I18N.ta('common.clear_the_search')}" title="${I18N.ta('common.clear_the_search')}"${q0 ? '' : ' hidden'}><i class="fa-solid fa-xmark"></i></button></div>
      </form>
      <div id="pod-found" hidden></div>
      <div id="pod-tabs"><div class="chips pod-tabs">${chip('mine', 'fa-podcast', I18N.t('player.podcast_tab_mine'))}${chip('discover', 'fa-compass', I18N.t('player.podcast_tab_discover'))}${chip('downloads', 'fa-circle-down', I18N.t('player.podcast_tab_downloads'))}</div>
      <div id="pod-body">${loading('small')}</div></div>`;
    const found = $('#pod-found'); const tabs = $('#pod-tabs'); const input = $('#pod-url');
    const subscribe = async (url, site) => {
      const p = await api('/api/podcasts', { method: 'POST', body: JSON.stringify({ url, ...(site ? { site } : {}) }), headers: { 'Content-Type': 'application/json' } });
      toast(I18N.t('player.podcast_added_x', p.title));
      return p;
    };
    // Liste de podcasts à suivre (résultats de recherche, classement d'une catégorie) : bouton « S'abonner » sur place
    const resultsHtml = (list) => `<ul class="pod-results">${list.map((r, i) => `<li class="pod-result" data-i="${i}">
        <div class="pod-result-art">${r.art ? `<img src="${esc(r.art)}" alt="" loading="lazy">` : phHtml(r.title, 'fa-podcast')}</div>
        <div class="pod-result-main"><div class="pod-ep-title">${esc(r.title)}</div><div class="pod-ep-meta">${esc([r.author, r.genre, r.count ? I18N.t('player.podcast_episodes_x', r.count) : ''].filter(Boolean).join(' · '))}${r.via === 'episode' ? ` <span class="pod-via">${I18N.t('player.podcast_found_via_episode')}</span>` : ''}</div></div>
        ${r.subscribed ? `<span class="pod-done"><i class="fa-solid fa-check"></i> ${I18N.t('player.podcast_subscribed')}</span>`
          : r.noFeed ? `<span class="pod-nofeed" title="${I18N.ta('player.podcast_no_public_feed_hint')}"><i class="fa-solid fa-lock"></i> ${I18N.t('player.podcast_no_public_feed')}</span>`
            : `<button type="button" class="chip" data-sub><i class="fa-solid fa-plus"></i> ${I18N.t('player.podcast_add')}</button>`}
      </li>`).join('')}</ul>`;
    const wireResults = (root, list, after) => {
      // Image introuvable : la vignette par défaut à la place de l'icône d'image cassée
      root.querySelectorAll('.pod-result-art img').forEach((img) => img.addEventListener('error', () => {
        const r = list[Number(img.closest('.pod-result').dataset.i)];
        img.outerHTML = phHtml(r ? r.title : '', 'fa-podcast');
      }, { once: true }));
      root.onclick = async (ev) => {
        const b = ev.target.closest('[data-sub]'); if (!b) return;
        const r = list[Number(b.closest('.pod-result').dataset.i)];
        b.disabled = true; b.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i>';
        try { await subscribe(r.feedUrl, r.site); r.subscribed = true; b.outerHTML = `<span class="pod-done"><i class="fa-solid fa-check"></i> ${I18N.t('player.podcast_subscribed')}</span>`; if (after) after(); } catch (err) { toast(err.message); b.disabled = false; b.innerHTML = `<i class="fa-solid fa-plus"></i> ${I18N.t('player.podcast_add')}`; }
      };
    };

    // --- Onglets ---
    const body = $('#pod-body');
    async function paintMine() {
      let d;
      try { d = await api('/api/podcasts'); } catch (err) {
        if (seq !== renderSeq) return;
        const kept = await Offline.saved(POD_PID).catch(() => null);
        body.innerHTML = `${errorHtml(err)}${kept && kept.tracks.length ? `<p><a class="chip" data-go href="/player/podcasts?tab=downloads"><i class="fa-solid fa-circle-down"></i> ${I18N.t('player.podcast_kept_x', kept.tracks.length)}</a></p>` : ''}`;
        return;
      }
      if (seq !== renderSeq || tab !== 'mine') return;
      body.innerHTML = `${d.podcasts.length ? `<div class="grid">${d.podcasts.map((p) => `<div class="card" data-href="/player/podcasts/${enc(p.id)}">
          <div class="card-cover">${p.hasImage ? imgHtml(`pod:${p.id}`, p.title, 'fa-podcast') : phHtml(p.title, 'fa-podcast')}${p.newCount ? `<span class="pod-badge">${p.newCount}</span>` : ''}</div>
          <div class="card-title">${esc(p.title)}</div><div class="card-sub">${esc(p.author || '')}${p.error ? ` · <i class="fa-solid fa-triangle-exclamation" title="${esc(p.error)}"></i>` : ''}</div></div>`).join('')}</div>`
        : `<p class="empty">${I18N.t('player.podcast_none')}</p>`}
        <div class="pod-mine-tools"><label class="chip pod-opml"><i class="fa-solid fa-file-import"></i> ${I18N.t('player.podcast_import_opml')}<input type="file" accept=".opml,.xml,text/xml,application/xml" hidden></label></div>
        <p class="set-note">${I18N.t('player.podcast_add_note')}</p>`;
      $('.pod-opml input', body).addEventListener('change', async (e) => {
        const f = e.target.files && e.target.files[0]; if (!f) return;
        toast(I18N.t('player.podcast_importing'));
        try { const r = await api('/api/podcasts/opml', { method: 'POST', body: JSON.stringify({ opml: await f.text() }), headers: { 'Content-Type': 'application/json' } }); toast(I18N.t('player.podcast_imported_x', r.added, r.failed.length)); paintMine(); } catch (err) { toast(err.message); }
      });
    }
    async function paintDiscover() {
      if (!genre) {
        body.innerHTML = `<div class="pod-genres">${POD_GENRE_ORDER.map((id) => [id, ...POD_GENRES[id]]).map(([id, icon, color]) => `<a class="pod-genre" data-go href="/player/podcasts?tab=discover&genre=${id}" style="--g:${color}"><span>${I18N.t(`player.pg_${id}`)}</span><i class="fa-solid ${icon}"></i></a>`).join('')}</div>`;
        return;
      }
      let d;
      try { d = await api(`/api/podcasts/top?genre=${enc(genre)}&country=${enc(podCountry())}`); } catch (err) { if (seq === renderSeq) body.innerHTML = errorHtml(err); return; }
      if (seq !== renderSeq) return;
      const [icon, color] = POD_GENRES[genre];
      body.innerHTML = `<div class="pod-genre-head" style="--g:${color}"><a class="btn-icon" data-go data-replace href="/player/podcasts?tab=discover" aria-label="${I18N.ta('player.podcast_all_categories')}" title="${I18N.ta('player.podcast_all_categories')}"><i class="fa-solid fa-chevron-left"></i></a>
          <i class="fa-solid ${icon}"></i><h2>${I18N.t(`player.pg_${genre}`)}</h2></div>
        <p class="set-note">${I18N.t('player.podcast_top_note')}</p>
        ${d.results.length ? resultsHtml(d.results) : `<p class="empty">${I18N.t('player.podcast_no_results')}</p>`}`;
      wireResults(body, d.results);
    }
    async function paintDownloads() {
      const data = await Offline.saved(POD_PID).catch(() => null);
      if (seq !== renderSeq || tab !== 'downloads') return;
      const tracks = (data && data.tracks) || [];
      const prog = Episodes.local();
      if (!tracks.length) { body.innerHTML = `${podNoDownload()}<p class="empty">${I18N.t('player.podcast_no_downloads')}</p>${Offline.supported() ? `<p class="set-note">${I18N.t('player.podcast_downloads_note')}</p>` : ''}`; return; }
      const sizes = Offline.sizesNow();
      const onDev = await Episodes.onDevice(tracks.map((t) => t.id));
      if (seq !== renderSeq || tab !== 'downloads') return;
      pageTracks = tracks; pageSource = { label: I18N.t('player.podcast_tab_downloads'), href: '/player/podcasts?tab=downloads' };
      // Regroupés par podcast (podcasts dans l'ordre de leur dernier épisode téléchargé ; épisodes du plus récent au plus ancien)
      const groups = new Map();
      tracks.forEach((t, i) => { const k = t.podcastId || t.album || ''; if (!groups.has(k)) groups.set(k, []); groups.get(k).push(i); });
      const epHtml = (t, i) => { const p = prog[t.epId] || {}; const ok = onDev.has(t.id); return `<li class="pod-ep${p.done ? ' is-done' : ''}" data-i="${i}">
          <button type="button" class="btn-icon" data-ep-play aria-label="${I18N.ta('player.play_x_2', esc(t.title))}"><i class="fa-solid fa-play"></i></button>
          <div class="pod-ep-main"><div class="pod-ep-title">${esc(t.title)}</div>
            <div class="pod-ep-meta">${esc([t.duration ? fmtLong(t.duration) : '', ok && sizes.get(String(t.id)) ? fmtBytes(sizes.get(String(t.id))) : ''].filter(Boolean).join(' · '))}
              ${ok ? `<span class="pod-dl is-ok"><i class="fa-solid fa-circle-down"></i> ${I18N.t('player.podcast_downloaded')}</span>` : `<span class="pod-dl"><i class="fa-solid fa-spinner fa-spin"></i> ${I18N.t('player.podcast_downloading')}</span>`}
              ${p.done ? `<span class="pod-done"><i class="fa-solid fa-check"></i> ${I18N.t('player.podcast_listened')}</span>` : ''}</div></div>
          <button type="button" class="btn-icon" data-ep-unkeep aria-label="${I18N.ta('player.podcast_remove_from_device')}" title="${I18N.ta('player.podcast_remove_from_device')}"><i class="fa-solid fa-trash-can"></i></button>
        </li>`; };
      body.innerHTML = `${[...groups.values()].map((idx) => { const t0 = tracks[idx[0]];
          return `<section class="pod-dl-group"><a class="pod-dl-head" data-go href="/player/podcasts/${enc(t0.podcastId)}">${t0.art ? imgHtml(t0.art, t0.album, 'fa-podcast') : phHtml(t0.album || '', 'fa-podcast')}<span>${esc(t0.album || '')}</span><em>${I18N.n('player.podcast_x_episodes', idx.length)}</em></a>
            <ol class="pod-eps">${idx.map((i) => epHtml(tracks[i], i)).join('')}</ol></section>`; }).join('')}
        <p class="set-note">${I18N.t('player.podcast_downloads_note')}</p>`;
      body.onclick = async (ev) => {
        const li = ev.target.closest('.pod-ep'); if (!li) return;
        const t = tracks[Number(li.dataset.i)];
        if (ev.target.closest('[data-ep-play]')) { playList(pageTracks, Number(li.dataset.i), { source: pageSource }); return; }
        if (ev.target.closest('[data-ep-unkeep]')) { try { await Episodes.keep(t, false); toast(I18N.t('player.podcast_removed_from_device')); paintDownloads(); } catch (err) { toast(err.message); } }
      };
    }
    const paintTab = () => (tab === 'discover' ? paintDiscover() : tab === 'downloads' ? paintDownloads() : paintMine());
    // Avancement des téléchargements : l'onglet « Téléchargés » se met à jour sur place
    const onProg = (e) => { if (seq !== renderSeq) { document.removeEventListener('offline-progress', onProg); return; } if (e.detail.pid === POD_PID && tab === 'downloads') paintDownloads(); };
    document.addEventListener('offline-progress', onProg);

    // --- Recherche pendant la frappe (comme la recherche de l'accueil) ; une adresse s'abonne avec Entrée ---
    const isUrl = (v) => /^(https?:\/\/|www\.)\S+$/i.test(v);
    let timer = 0; let asked = 0;
    async function runSearch(v) {
      const n = ++asked;
      found.hidden = false; tabs.hidden = true;
      if (!found.querySelector('.pod-results')) found.innerHTML = loading('small');
      found.classList.add('is-busy');
      let d;
      try { d = await api(`/api/podcasts/search?q=${enc(v)}&country=${enc(podCountry())}`); } catch (err) {
        if (n === asked && seq === renderSeq) { found.classList.remove('is-busy'); found.innerHTML = errorHtml(err); }
        return;
      }
      if (n !== asked || seq !== renderSeq) return; // une frappe plus récente a pris le relais
      found.classList.remove('is-busy');
      found.innerHTML = `<h2 class="pod-found-title">${I18N.t('player.podcast_results_x', esc(v))}</h2>
        ${d.results.length ? resultsHtml(d.results) : `<p class="empty">${I18N.t('player.podcast_no_results')}</p>`}
        ${d.failed && d.failed.length ? `<p class="set-note"><i class="fa-solid fa-triangle-exclamation"></i> ${I18N.t('player.podcast_source_failed_x', esc(d.failed.map((f) => `${f.source} (${f.error})`).join(', ')))}</p>` : ''}
        <p class="set-note">${I18N.t('player.podcast_search_note')}</p>`;
      wireResults(found, d.results, () => { if (tab === 'mine') paintMine(); });
    }
    function onType() {
      const v = input.value.trim();
      $('#pod-clear').hidden = !input.value;
      try { sessionStorage.setItem('player-pod-q', v); } catch (e) { /* rien */ }
      clearTimeout(timer);
      if (v.length < 2 || isUrl(v)) { asked++; found.hidden = true; found.innerHTML = ''; tabs.hidden = false; return; }
      timer = setTimeout(() => runSearch(v), 400);
    }
    input.addEventListener('input', onType);
    $('#pod-clear').addEventListener('click', () => { input.value = ''; onType(); input.focus(); });
    $('#pod-add').addEventListener('submit', async (e) => {
      e.preventDefault();
      const v = input.value.trim(); if (!v) return;
      if (!isUrl(v)) { clearTimeout(timer); runSearch(v); input.blur(); return; }
      input.disabled = true;
      try { await subscribe(/^www\./i.test(v) ? `https://${v}` : v); input.value = ''; onType(); paintMine(); } catch (err) { toast(err.message); } finally { input.disabled = false; }
    });
    if (q0.length >= 2 && !isUrl(q0)) runSearch(q0);
    await paintTab();
  }

  async function viewPodcast(seq, id) {
    view.classList.add('no-hero');
    // Épisodes par pages de 50, chargées en faisant défiler (un podcast peut en avoir des milliers)
    const PAGE = 50;
    const d = await api(`/api/podcasts/${enc(id)}?limit=${PAGE}`);
    if (seq !== renderSeq) return;
    setTitle(d.title);
    const withLocal = (list) => { const prog = Episodes.local(); return list.map((e) => { const l = prog[e.id]; return l && l.at > 0 ? { ...e, pos: l.pos, done: l.done || e.done } : e; }); };
    const eps = withLocal(d.episodes);
    // Téléchargement sur l'appareil : rien / en cours / téléchargé (texte dans la ligne, bouton coloré)
    let onDev = await Episodes.onDevice(d.episodes.map((e) => `ep:${e.id}`).filter((x) => Episodes.keptIds().has(x)));
    if (seq !== renderSeq) return;
    const dlState = (tid) => (!Episodes.keptIds().has(tid) ? ''
      : onDev.has(tid) || Offline.keptNow(tid) ? `<span class="pod-dl is-ok"><i class="fa-solid fa-circle-down"></i> ${I18N.t('player.podcast_downloaded')}</span>`
        : `<span class="pod-dl"><i class="fa-solid fa-spinner fa-spin"></i> ${I18N.t('player.podcast_downloading')}</span>`);
    const keepBtn = (tid) => { const on = Episodes.keptIds().has(tid); const label = on ? I18N.ta('player.podcast_remove_from_device') : I18N.ta('player.podcast_keep');
      // Pas gardé : ⬇ (télécharger) ; en cours : roue ; téléchargé : corbeille (le toucher le retire de l'appareil)
      const icon = !on ? 'fa-circle-down' : (onDev.has(tid) || Offline.keptNow(tid)) ? 'fa-trash-can' : 'fa-spinner fa-spin';
      return `<button type="button" class="btn-icon${on ? ' is-on' : ''}" data-ep-keep aria-pressed="${on}" aria-label="${label}" title="${label}"><i class="fa-solid ${icon}"></i></button>`; };
    const paintDl = async () => { onDev = await Episodes.onDevice(pageTracks.map((t) => t.id).filter((x) => Episodes.keptIds().has(x))); paintDlNow(); };
    const paintDlNow = () => $$('.pod-ep', view).forEach((li) => { const tid = pageTracks[Number(li.dataset.i)].id; const slot = $('.pod-dl-slot', li); if (slot) slot.innerHTML = dlState(tid); const b = $('[data-ep-keep]', li); if (b) b.outerHTML = keepBtn(tid); });
    const onProg = (ev) => { if (seq !== renderSeq) { document.removeEventListener('offline-progress', onProg); return; } if (ev.detail.pid === POD_PID) paintDl(); };
    document.addEventListener('offline-progress', onProg);
    const date = (x) => (x ? I18N.date(x, { day: 'numeric', month: 'short', year: 'numeric' }) : '');
    const state = (e) => (e.done ? `<span class="pod-done"><i class="fa-solid fa-check"></i> ${I18N.t('player.podcast_listened')}</span>`
      : e.pos > 5 && e.duration ? `<span class="pod-left">${I18N.t('player.podcast_left_x', fmtLong(Math.max(0, e.duration - e.pos)))}</span>`
        : e.isNew ? `<span class="pod-new">${I18N.t('player.podcast_new')}</span>` : '');
    pageTracks = eps.map((e) => Episodes.toTrack(d, e)); pageSource = { label: d.title, href: `/player/podcasts/${enc(d.id)}` };
    const rowHtml = (e, i) => `<li class="pod-ep${e.done ? ' is-done' : ''}" data-i="${i}">
          <button type="button" class="btn-icon" data-ep-play aria-label="${I18N.ta('player.play_x_2', esc(e.title))}"><i class="fa-solid fa-play"></i></button>
          <div class="pod-ep-main"><div class="pod-ep-title">${esc(e.title)}</div>
            <div class="pod-ep-meta">${date(e.date)}${e.duration ? ` · ${fmtLong(e.duration)}` : ''} ${state(e)}<span class="pod-dl-slot">${dlState(`ep:${e.id}`)}</span></div>
            ${e.description ? `<details class="pod-ep-desc"><summary>${I18N.t('player.podcast_details')}</summary><p>${esc(e.description)}</p></details>` : ''}</div>
          ${Offline.supported() ? keepBtn(`ep:${e.id}`) : `<button type="button" class="btn-icon is-unavailable" data-ep-nodl aria-disabled="true" aria-label="${esc(podNoDownloadText())}" title="${esc(podNoDownloadText())}"><i class="fa-solid fa-circle-down"></i></button>`}
          <button type="button" class="btn-icon" data-ep-done aria-label="${e.done ? I18N.ta('player.podcast_mark_unlistened') : I18N.ta('player.podcast_mark_listened')}" title="${e.done ? I18N.ta('player.podcast_mark_unlistened') : I18N.ta('player.podcast_mark_listened')}"><i class="fa-solid ${e.done ? 'fa-rotate-left' : 'fa-check'}"></i></button>
        </li>`;
    view.innerHTML = `<div class="pod-head">
        <div class="pod-cover">${d.hasImage ? `<img src="${artUrl(`pod:${d.id}`)}" alt="">` : phHtml(d.title, 'fa-podcast')}</div>
        <div><h1 class="page">${esc(d.title)}</h1><div class="muted">${esc(d.author || '')}</div>
          ${d.description ? `<p class="pod-desc">${esc(d.description)}</p>` : ''}
          <div class="diag-actions"><button type="button" class="chip" id="pod-refresh"><i class="fa-solid fa-rotate"></i> ${I18N.t('player.podcast_refresh')}</button>
            <button type="button" class="chip" id="pod-remove"><i class="fa-solid fa-trash-can"></i> ${I18N.t('player.podcast_unsubscribe')}</button></div></div>
      </div>
      ${eps.length ? `<ol class="pod-eps">${eps.map((e, i) => rowHtml(e, i)).join('')}</ol>
        <div class="pod-more"${eps.length >= d.total ? ' hidden' : ''}>${loading('small')}</div>
        <p class="pod-count muted">${I18N.n('player.podcast_x_episodes', d.total)}</p>` : `<p class="empty">${I18N.t('player.podcast_no_episodes')}</p>`}`;
    // Page suivante quand le bas de la liste approche
    const more = $('.pod-more', view);
    let loadingMore = false;
    const loadMore = async () => {
      if (loadingMore || eps.length >= d.total || seq !== renderSeq) return;
      loadingMore = true;
      try {
        const next = await api(`/api/podcasts/${enc(d.id)}?offset=${eps.length}&limit=${PAGE}`);
        if (seq !== renderSeq) return;
        const add = withLocal(next.episodes); const start = eps.length;
        eps.push(...add); pageTracks.push(...add.map((e) => Episodes.toTrack(d, e)));
        onDev = await Episodes.onDevice(pageTracks.map((t) => t.id).filter((x) => Episodes.keptIds().has(x)));
        $('.pod-eps', view).insertAdjacentHTML('beforeend', add.map((e, k) => rowHtml(e, start + k)).join(''));
        d.total = next.total;
        if (eps.length >= d.total || !add.length) { more.hidden = true; io.disconnect(); }
      } catch (err) { toast(err.message); } finally { loadingMore = false; }
      if (!more.hidden && more.getBoundingClientRect().top < innerHeight + 600) loadMore(); else if (!more.hidden) lookAgain(io, more); // écran encore pas rempli
    };
    const io = new IntersectionObserver((en) => { if (en.some((x) => x.isIntersecting)) loadMore(); }, { rootMargin: '600px 0px' });
    if (more && !more.hidden) io.observe(more);
    $('#pod-refresh').addEventListener('click', async () => {
      try { const r = await api(`/api/podcasts/${enc(d.id)}/refresh`, { method: 'POST' }); toast(I18N.t('player.podcast_refreshed_x', r.fresh)); if (r.fresh) render(false); } catch (err) { toast(err.message); }
    });
    $('#pod-remove').addEventListener('click', async () => {
      if (!(await askConfirm(I18N.t('player.podcast_unsubscribe_confirm', d.title), I18N.t('player.podcast_unsubscribe')))) return;
      try { await api(`/api/podcasts/${enc(d.id)}`, { method: 'DELETE' }); go('/player/podcasts', { replace: true }); } catch (err) { toast(err.message); }
    });
    view.querySelector('.pod-eps') && view.querySelector('.pod-eps').addEventListener('click', async (ev) => {
      const li = ev.target.closest('.pod-ep'); if (!li) return;
      const i = Number(li.dataset.i); const e = eps[i]; const t = pageTracks[i];
      if (ev.target.closest('[data-ep-play]')) { playList(pageTracks, i, { source: pageSource }); return; }
      if (ev.target.closest('[data-ep-nodl]')) { toast(podNoDownloadText()); return; } // téléphone : pas de survol, l'explication au toucher
      if (ev.target.closest('[data-ep-keep]')) {
        const on = !Episodes.keptIds().has(t.id);
        try { await Episodes.keep(t, on); toast(on ? I18N.t('player.podcast_keeping') : I18N.t('player.podcast_removed_from_device')); paintDl(); } catch (err) { toast(err.message); }
        return;
      }
      if (ev.target.closest('[data-ep-done]')) {
        const done = !e.done;
        const v = Episodes.local(); v[e.id] = { pos: done ? (e.duration || 0) : 0, done, at: Date.now() }; store.set('ep-progress', v);
        fetch('/api/podcasts/progress', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: e.id, pos: v[e.id].pos, done }) }).catch(() => {});
        eps[i] = { ...e, done, pos: v[e.id].pos, isNew: false };
        li.outerHTML = rowHtml(eps[i], i);
      }
    });
  }

  /**
   * MusicAmp sans serveur multimédia (Plex, Jellyfin, Navidrome) : le lecteur, ses pages et ses playlists en ont besoin.
   * L'état est redemandé à chaque ouverture du lecteur : brancher un serveur dans les Réglages suffit (sans réinstaller).
   * Serveur de MusicAmp injoignable : on ne bloque rien (les pages gèrent elles-mêmes l'absence de réseau).
   */
  const LibStatus = (() => {
    let p = null;
    const ready = () => {
      if (!p) {
        const net = fetch('/api/library-status', { cache: 'no-store', headers: { Accept: 'application/json' } }).then((r) => (r.ok ? r.json() : { hasServer: true }));
        // Réponse de la dernière visite : pas d'attente du serveur pour ouvrir le lecteur ; si elle a changé, page redessinée
        const saved = store.get('lib-status', null);
        p = saved ? Promise.resolve(saved) : Promise.race([net, new Promise((resolve) => setTimeout(() => resolve({ hasServer: true }), 4000))]).catch(() => ({ hasServer: true }));
        net.then((st) => {
          const now = { hasServer: Boolean(st.hasServer) };
          store.set('lib-status', now);
          if (saved && saved.hasServer !== now.hasServer) { p = Promise.resolve(now); document.body.classList.toggle('no-library', !now.hasServer); if (renderSeq > 0) render(true, true).catch(() => {}); }
        }).catch(() => {});
        p.then((st) => document.body.classList.toggle('no-library', !st.hasServer));
      }
      return p;
    };
    return { ready };
  })();
  function viewNoLibrary() {
    view.classList.add('no-hero'); setTitle(I18N.t('player.nolib_title'));
    view.innerHTML = `<div class="nolib">
      <i class="fa-solid fa-server nolib-icon" aria-hidden="true"></i>
      <h1 class="page">${I18N.t('player.nolib_title')}</h1>
      <p>${I18N.t('player.nolib_intro')}</p>
      <ul class="nolib-list">
        <li><i class="fa-solid fa-check"></i> ${I18N.t('player.nolib_works')}</li>
        <li><i class="fa-solid fa-xmark"></i> ${I18N.t('player.nolib_needs')}</li>
      </ul>
      <p class="set-note">${I18N.t('player.nolib_later')}</p>
      <div class="diag-actions"><a class="chip" href="/settings?tab=library"><i class="fa-solid fa-gear"></i> ${I18N.t('player.nolib_settings')}</a>
        <a class="chip" href="/"><i class="fa-solid fa-magnifying-glass"></i> ${I18N.t('player.nolib_search')}</a>
        ${Object.keys(Offline.all()).length ? `<a class="chip" data-go href="/player/offline"><i class="fa-solid fa-circle-down"></i> ${I18N.t('player.on_this_device_2')}</a>` : ''}</div>
    </div>`;
  }

  /**
   * Playlist sur mesure (/player/custom) : une phrase, comprise par mots-clés (sans IA) en critères que l'on voit et
   * corrige (× sur une pastille), puis une playlist tirée de la bibliothèque, à lire ou à enregistrer.
   */
  /** « Tes mixes », tout afficher : les tiens, tous les styles (jusqu'à 40), par énergie, et les mix masqués. */
  async function viewMixes(seq) {
    view.classList.add('no-hero'); setTitle(I18N.t('player.your_mixes'));
    view.innerHTML = loading('grid');
    let d; try { d = await apiSwr('/api/player/home/mixes?all=1', seq); } catch (e) { view.innerHTML = `<p class="empty">${esc(e.message)}</p>`; return; }
    if (seq !== renderSeq) return;
    const grid = (list, extra = '') => `<div class="grid">${list.map(cardHtml.mix).join('')}${extra}</div>`;
    view.innerHTML = `<h1 class="greeting">${I18N.t('player.your_mixes')}</h1>
      <p class="muted cm-intro">${I18N.t('player.tap_a_mix_to_start_it')}</p>
      <section class="section"><div class="section-head"><h2>${I18N.t('player.yours')}</h2></div>${grid(d.custom || [], cardHtml.newMix())}</section>
      ${(d.styles || []).length ? `<section class="section"><div class="section-head"><h2>${I18N.t('player.by_style')}</h2></div>${grid(d.styles)}</section>` : ''}
      ${(d.energies || []).length ? `<section class="section"><div class="section-head"><h2>${I18N.t('player.by_energy')}</h2></div>${grid(d.energies)}</section>` : ''}
      ${(d.hidden || []).length ? `<section class="section"><div class="section-head"><h2>${I18N.t('player.hidden')}</h2></div><div class="mix-hidden">${d.hidden.map((m) => `<span class="mix-hidden-item">${esc(m.title)} <small>${esc(m.sub || '')}</small><button type="button" class="${HOME_BTN.filterOff}" data-mix-unhide="${esc(m.id)}"><i class="fa-solid fa-eye"></i> ${I18N.t('player.show_again')}</button></span>`).join('')}</div></section>` : ''}`;
    view.addEventListener('click', async (e) => {
      const b = e.target.closest('[data-mix-unhide]'); if (!b || seq !== renderSeq) return;
      try { await post(withProfile('/api/player/mixes/hidden'), { id: b.dataset.mixUnhide, hidden: false }); render(false); } catch (err) { toast(err.message); }
    });
    renderPlayState();
  }

  /**
   * Grilles aux rangées toujours pleines ([data-fit]) : les cartes qui commenceraient une rangée incomplète sont masquées, selon la largeur de
   * la page. data-fit="12" : juste assez de rangées (deux au moins) pour 12 cartes, plus deux (8 cartes au moins) par « Voir plus » (data-fit-steps ; pas data-more, qui est le bouton « … » d'un titre) ; sans nombre :
   * toutes les rangées pleines ; data-fit-all : tout, même la dernière. Listes ([data-limit]) : les N premières lignes.
   */
  const FitRows = (() => {
    let ro = null;
    function fit(grid) {
      const cards = [...grid.children]; const tracks = getComputedStyle(grid).gridTemplateColumns.split(' ');
      if (!grid.clientWidth || !/px$/.test(tracks[0])) return;
      const cols = tracks.length; const want = Number(grid.dataset.fit) || 0; const full = Math.floor(cards.length / cols);
      const step = Math.max(2, Math.ceil(8 / cols)); const asked = Math.max(2, Math.ceil(want / cols)) + step * (Number(grid.dataset.fitSteps) || 0); const rows = want ? Math.min(full, asked) : full;
      grid._short = want ? full < asked : false; grid._shortNext = want ? full < asked + step : false; // « Voir plus » : pas assez de cartes pour les rangées demandées
      if (grid.dataset.fitAll && grid._short) { cards.forEach((c) => c.classList.remove('is-over')); return; }
      cards.forEach((c, i) => c.classList.toggle('is-over', rows > 0 && i >= rows * cols)); // moins d'une rangée en tout : tout reste
    }
    const apply = () => {
      $$('[data-fit]').forEach(fit);
      $$('[data-limit]').forEach((b) => [...b.children].forEach((c, i) => c.classList.toggle('is-over', i >= Number(b.dataset.limit))));
    };
    function watch() {
      apply();
      if (!window.ResizeObserver) return;
      if (ro) ro.disconnect();
      ro = new ResizeObserver((l) => l.forEach((e) => fit(e.target))); $$('[data-fit]').forEach((g) => ro.observe(g));
    }
    return { apply, watch };
  })();
  /**
   * « Recommandés pour toi » (/player/recommended) : ce que la bibliothèque n'a pas et qui ressemble à ce qu'on écoute (src/discovery.js) :
   * titres à découvrir (extrait, téléchargement), artistes, et sorties récentes de ses propres artistes. Refait une fois par jour.
   */
  async function viewReco(seq) {
    view.classList.add('no-hero'); setTitle(I18N.t('player.recommended_for_you'));
    view.innerHTML = loading();
    let d; try { d = await api(withProfile('/api/player/discovery')); } catch (e) { view.innerHTML = `<p class="empty">${esc(e.message)}</p>`; return; }
    if (seq !== renderSeq) return;
    /**
     * « Voir plus » sous les albums et sous les titres : d'abord ce qui est déjà dans la liste (deux rangées, 20 lignes), puis d'autres
     * propositions, cherchées par le serveur (quelques secondes) et ajoutées à la suite dans les deux listes. La suite est préparée d'avance :
     * le clic suivant est immédiat. On peut continuer tant qu'il reste des artistes proches à proposer.
     */
    let waitingFor = ''; let running = null; // section qui attend ; recherche en cours (une à la fois, partagée)
    const moreHtml = (kind) => `<div class="disco-more" data-disco-more-of="${kind}"></div>`;
    const boxOf = (kind) => $(kind === 'albums' ? '#disco-albums' : '#disco-tracks');
    /** Pas assez de cartes ou de lignes pour ce qui est demandé (ahead : pour le clic d'après). */
    const lacks = (kind, ahead = false) => { const b = boxOf(kind); return Boolean(b) && (kind === 'albums' ? (ahead ? b._shortNext : b._short) : b.children.length < Number(b.dataset.limit) + (ahead ? 20 : 0)); };
    const ended = () => Boolean(d.more && d.more.end);
    const paintMore = () => $$('[data-disco-more-of]').forEach((el) => {
      const kind = el.dataset.discoMoreOf; const b = boxOf(kind); if (!b) return; const end = d.more && d.more.end && !b.querySelector('.is-over');
      el.innerHTML = end ? `<span class="muted">${I18N.t('player.disco_more_end')}</span>` : `<button type="button" class="chip" data-disco-load="${kind}"${waitingFor === kind ? ' disabled' : ''}>${waitingFor === kind ? `<i class="fa-solid fa-circle-notch fa-spin"></i> ${I18N.t('player.disco_more_busy')}` : `<i class="fa-solid fa-chevron-down"></i> ${I18N.t(kind === 'albums' ? 'player.disco_more_albums' : 'player.disco_more_tracks')}`}</button>`;
    });
    async function searchMore() {
      try {
        await post('/api/player/discovery/more', { profile: Lib.effective() || undefined });
        for (let k = 0, lost = 0; k < 120 && seq === renderSeq; k++) {
          await new Promise((r) => setTimeout(r, 2000)); if (seq !== renderSeq) return;
          let n; try { n = await api(withProfile('/api/player/discovery')); } catch (e) { if (++lost > 5) throw e; continue; }
          if (n.more && n.more.busy) continue;
          if (seq !== renderSeq) return;
          d.more = n.more; let added = 0;
          for (const [of, list] of [['albums', (n.albums || []).map(Online.fromAlbum)], ['tracks', n.tracks.map(Online.fromDiscovery)]]) { const b = boxOf(of); if (b) { const had = new Set(b._onItems.map((x) => x.key)); const fresh = list.filter((x) => !had.has(x.key)); added += fresh.length; Online.append(b, fresh); } }
          paintMore();
          return { added, error: (n.more && n.more.error) || '' };
        }
      } catch (err) { return { added: 0, error: err.message }; }
      return { added: 0, error: '' };
    }
    const search = () => running || (running = searchMore().finally(() => { running = null; }));
    async function loadMore(kind) {
      const b = boxOf(kind); if (kind === 'albums') b.dataset.fitSteps = (Number(b.dataset.fitSteps) || 0) + 1; else b.dataset.limit = Number(b.dataset.limit) + 20;
      FitRows.apply();
      if (lacks(kind) && !ended()) {
        waitingFor = kind; paintMore();
        let got = 0; const need = () => lacks(kind) && !ended() && seq === renderSeq;
        for (let k = 0; k < 4 && need(); k++) { const r = await search(); got += (r && r.added) || 0; if (r && r.error) { toast(I18N.t('player.disco_error_x', r.error)); break; } }
        waitingFor = '';
        if (!got && need()) toast(I18N.t('player.disco_more_none'));
      }
      if (seq !== renderSeq) return;
      if (ended()) $$('#disco-albums').forEach((g) => { g.dataset.fitAll = '1'; }); // plus rien à venir : la dernière rangée, même incomplète
      FitRows.apply(); paintMore();
      if (!ended() && !running && lacks(kind, true)) search(); // pour le clic suivant
    }
    const paint = () => {
      const items = d.tracks.map(Online.fromDiscovery); const albumsD = (d.albums || []).map(Online.fromAlbum); const any = items.length || albumsD.length || d.artists.length || (d.releases || []).length;
      const both = [...d.tracks, ...(d.albums || [])]; const found = Math.round((100 * both.filter((x) => x.isNew).length) / (both.length || 1)); // part de nouveautés réellement trouvée
      const from = [d.sources.lastfm ? 'Last.fm' : '', d.sources.deezer ? 'Deezer' : ''].filter(Boolean).join(' + ');
      view.innerHTML = `<h1 class="greeting">${I18N.t('player.recommended_for_you')}</h1>
        <p class="muted cm-intro">${I18N.t('player.disco_intro')}</p>
        <div class="actions disco-actions"><button type="button" class="${HOME_BTN.filterOff}" data-disco-refresh${d.building ? ' disabled' : ''}><i class="fa-solid ${d.building ? 'fa-circle-notch fa-spin' : 'fa-rotate'}"></i> ${d.building ? I18N.t('player.disco_building') : I18N.t('player.disco_refresh')}</button>
          <button type="button" class="${HOME_BTN.filterOff}" data-disco-set aria-haspopup="dialog"><i class="fa-solid fa-sliders"></i> ${I18N.t('common.settings')}</button>
          <a class="${HOME_BTN.filterOff}" data-go href="/player/releases"><i class="fa-solid fa-compact-disc"></i> ${I18N.t('player.latest_releases')}</a>
          <span class="muted disco-from">${any && d.at ? I18N.t('player.disco_from_x_x', esc(from), esc(I18N.dateTime(d.at, { day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit' }))) : ''} ${any && d.days && d.recentShare ? `${esc(I18N.t('player.disco_share_x_x', d.recentShare, d.days))} ` : ''}${any && d.prefs && d.prefs.fresh !== 'auto' && !d.building ? esc(found < d.prefs.fresh - 10 ? I18N.t('player.disco_fresh_found_x_x', d.prefs.fresh, found) : I18N.t('player.disco_fresh_now_x', d.prefs.fresh)) : ''}</span></div>
        ${d.error && !d.building ? `<p class="disco-error"><i class="fa-solid fa-triangle-exclamation"></i> ${I18N.t('player.disco_error_x', esc(d.error))}</p>` : ''}
        ${!any ? `<p class="empty">${d.building ? I18N.t('player.disco_first_time') : d.empty ? I18N.t('player.not_enough_plays_yet_to_recommend') : I18N.t('player.disco_nothing')}</p>` : ''}
        ${albumsD.length ? `<section class="section"><div class="section-head"><h2>${I18N.t('player.disco_albums')}</h2></div><div class="grid" id="disco-albums" data-on-list data-fit="12">${albumsD.map(cardHtml.discoAlbum).join('')}</div>${moreHtml('albums')}</section>` : ''}
        ${items.length ? `<section class="section"><div class="section-head"><h2>${I18N.t('player.disco_tracks')}</h2></div><div id="disco-tracks" data-on-list data-limit="20"></div>${moreHtml('tracks')}</section>` : ''}
        ${d.artists.length ? `<section class="section"><div class="section-head"><h2>${I18N.t('player.disco_artists')}</h2></div><div class="grid" id="disco-artists" data-fit>${d.artists.slice(0, 26).map(cardHtml.discoArtist).join('')}</div></section>` : ''}
        ${(d.releases || []).length ? `<section class="section"><div class="section-head"><h2>${I18N.t('player.new_from_your_artists')}</h2><span class="section-tools"><a data-go href="/player/new-releases">${I18N.t('player.show_all')}</a></span></div><div class="grid" id="disco-news" data-on-list data-fit>${d.releases.map((a) => cardHtml.discoAlbum(Online.fromRelease(a))).join('')}</div></section>` : ''}
        ${(d.hidden || []).length ? `<details class="cm-learned"><summary>${I18N.t('player.disco_hidden_x', d.hidden.length)}</summary><div class="disco-hidden">${d.hidden.map((n) => `<button type="button" class="chip" data-disco-unhide="${esc(n)}" title="${I18N.ta('player.disco_unhide')}">${esc(n)} <i class="fa-solid fa-xmark"></i></button>`).join('')}</div></details>` : ''}`;
      FitRows.watch();
      const box = $('#disco-tracks'); if (box) { Online.mountRows(box, items, seq); Online.followReco(box, items, seq); }
      const abox = $('#disco-albums'); if (abox) Online.followReco(abox, albumsD, seq);
      const nbox = $('#disco-news'); if (nbox) Online.followReco(nbox, d.releases.map(Online.fromRelease), seq);
      FitRows.apply(); paintMore();
    };
    paint();
    const wait = async () => { // la liste se fait : relue toutes les 5 s, et affichée d'un coup quand elle est prête
      while (seq === renderSeq) {
        await new Promise((r) => setTimeout(r, 5000)); if (seq !== renderSeq) return;
        try { const n = await api(withProfile('/api/player/discovery')); if (!n.building) { d = n; if (seq === renderSeq) paint(); return; } } catch (e) { /* réessayé */ }
      }
    };
    if (d.building) wait();
    const onClick = async (e) => {
      if (seq !== renderSeq) { view.removeEventListener('click', onClick); return; }
      const back = e.target.closest('[data-disco-unhide]');
      if (back) { try { await post('/api/player/discovery/hide', { profile: Lib.effective() || undefined, artist: back.dataset.discoUnhide, on: false }); d = await api(withProfile('/api/player/discovery')); if (seq === renderSeq) paint(); } catch (err) { toast(err.message); } return; }
      const load = e.target.closest('[data-disco-load]'); if (load) { loadMore(load.dataset.discoLoad); return; }
      if (e.target.closest('[data-disco-set]')) { if (!await discoSettings(d.prefs) || seq !== renderSeq) return; } else if (!e.target.closest('[data-disco-refresh]')) return;
      try { d = await post('/api/player/discovery/refresh', { profile: Lib.effective() || undefined }); if (seq === renderSeq) { paint(); if (d.building) wait(); } } catch (err) { toast(err.message); }
    };
    view.addEventListener('click', onClick);
    renderPlayState();
  }
  /**
   * Réglages des recommandations, dans une fenêtre du lecteur : part de nouveautés, âge d'une nouveauté, source. Les mêmes que Réglages ›
   * Recommandations du lecteur (une seule valeur enregistrée). → true si quelque chose a changé : la liste est à refaire.
   */
  function discoSettings(prefs) {
    const v = { fresh: 'auto', months: 12, source: 'both', key: false, ...prefs }; const was = JSON.stringify([v.fresh, v.months, v.source]);
    const seg = (name, list) => `<div class="disco-seg" role="radiogroup" aria-labelledby="ds-${name}">${list.map(([id, label]) => `<button type="button" class="chip${String(v[name]) === String(id) ? ' is-on' : ''}" role="radio" aria-checked="${String(v[name]) === String(id)}" data-ds="${name}" data-v="${id}">${esc(label)}</button>`).join('')}</div>`;
    const hint = () => (v.fresh === 'auto' ? I18N.t('player.disco_hint_auto') : v.fresh === 0 ? I18N.t('player.disco_hint_none') : v.fresh === 100 ? I18N.t(v.months < 3 ? 'player.disco_hint_all_short' : 'player.disco_hint_all') : I18N.t(v.months < 3 ? 'player.disco_hint_x_short' : 'player.disco_hint_x', v.fresh));
    const el = $('#confirm'); el.classList.add('is-disco-set');
    const paint = () => {
      const typed = $('#ds-key', el) ? $('#ds-key', el).value : '';
      el.innerHTML = `<h3 id="confirm-text">${I18N.t('player.disco_set_title')}</h3>
        <p class="ds-label" id="ds-fresh">${I18N.t('settings.disco_fresh')}</p>${seg('fresh', [['auto', I18N.t('common.auto')], [0, '0 %'], [25, '25 %'], [50, '50 %'], [75, '75 %'], [100, '100 %']])}<p class="muted ds-hint" aria-live="polite">${esc(hint())}</p>
        ${v.fresh === 0 ? '' : `<p class="ds-label" id="ds-months">${I18N.t('settings.disco_months')}</p>${seg('months', [[0.25, I18N.t('settings.disco_week_1')], [1, I18N.t('settings.disco_months_1')], [3, I18N.t('settings.disco_months_3')], [6, I18N.t('settings.disco_months_6')], [12, I18N.t('settings.disco_months_12')]])}`}
        <p class="ds-label" id="ds-source">${I18N.t('settings.disco_source')}</p>${seg('source', [['both', I18N.t('settings.disco_both')], ['deezer', 'Deezer'], ['lastfm', 'Last.fm']])}
        ${v.source === 'deezer' ? '' : v.key ? `<p class="muted ds-hint"><i class="fa-solid fa-circle-check"></i> ${I18N.t('settings.lastfm_key')} : ${I18N.t('settings.saved_2')}</p>`
    : `<p class="muted ds-hint">${I18N.t('player.disco_set_key')}</p><input type="password" id="ds-key" autocomplete="off" placeholder="${I18N.ta('settings.paste_your_key_here')}" aria-label="${I18N.ta('settings.lastfm_key')}">`}
        <p class="ds-error" role="alert" hidden></p>
        <div class="confirm-actions"><button type="button" class="chip" data-confirm="0">${I18N.t('common.cancel')}</button><button type="button" class="btn-accent" data-ds-save>${I18N.t('player.disco_set_save')}</button></div>`;
      if ($('#ds-key', el)) $('#ds-key', el).value = typed;
    };
    paint(); el.hidden = false; $('#sheet-bg').hidden = false; ($('.disco-seg .is-on', el) || $('button', el)).focus();
    const onClick = async (e) => {
      const b = e.target.closest('[data-ds]');
      if (b) { const { ds, v: x } = b.dataset; v[ds] = ds === 'source' || x === 'auto' ? x : Number(x); paint(); const f = $(`[data-ds="${ds}"][data-v="${x}"]`, el); if (f) f.focus(); return; }
      const save = e.target.closest('[data-ds-save]'); if (!save) return;
      const key = $('#ds-key', el) ? $('#ds-key', el).value.trim() : ''; if (!key && JSON.stringify([v.fresh, v.months, v.source]) === was) { closeConfirm(false); return; }
      save.disabled = true;
      try { await post('/api/settings/discovery', { fresh: v.fresh, months: v.months, source: v.source, ...(key ? { key } : {}) }); closeConfirm(true); } catch (err) { save.disabled = false; const m = $('.ds-error', el); m.textContent = err.message; m.hidden = false; }
    };
    el.addEventListener('click', onClick);
    return new Promise((resolve) => { confirmResolve = resolve; }).then((ok) => { el.classList.remove('is-disco-set'); el.removeEventListener('click', onClick); return ok === true; });
  }
  /**
   * « … » d'une proposition : la télécharger, la voir, l'enlever, ou ne plus proposer cet artiste. Dans la bibliothèque : le menu habituel
   * d'un titre ou d'un album, et « Enlever des recommandations ».
   */
  function discoMenu(btn) {
    const { discoMore: kind, id, name } = btn.dataset; const card = btn.closest('[data-on]');
    const x = card && Online.itemOf(card); const lib = x && card.dataset.arrived && x.got;
    const drop = x && !x.noReco ? [{ icon: 'fa-xmark', label: I18N.t('player.disco_drop'), run: async () => {
      try { await post('/api/player/discovery/drop', { profile: Lib.effective() || undefined, kind: x.type, id: x.id }); } catch (err) { toast(err.message); return; }
      Online.drop(card);
    } }] : [];
    if (lib) { setTimeout(() => (lib.track ? trackMenu(btn, { ...lib.track, art: lib.track.art || lib.track.albumId }, drop) : collectionMenu(btn, card, drop)), 0); return; }
    setTimeout(() => openMenu(btn, [
      ...(x ? [...(card.matches('.is-getting, .is-got') ? [] : Online.QUALITIES).map(([q, icon, , title]) => ({ icon, label: I18N.t('player.download_x', title), run: () => Online.ask(card, q) })),
        ...((x.type === 'album' ? x.id : x.albumId) ? [{ icon: 'fa-compact-disc', label: I18N.t('player.view_the_album'), href: x.type === 'album' ? `/player/catalog/${enc(x.id)}${x.release ? `?type=${enc(x.release)}` : ''}` : `/player/catalog/${enc(x.albumId)}?type=${enc(x.release)}&track=${enc(x.id)}` }] : [])] : []),
      { icon: 'fa-user', label: I18N.t('player.view_the_artist'), href: `/player/catalog/artist?${id ? `id=${enc(id)}` : `q=${enc(name)}`}` },
      ...drop,
      ...(x && x.noReco ? [] : [{ icon: 'fa-ban', label: I18N.t('player.disco_hide'), run: async () => {
        try { await post('/api/player/discovery/hide', { profile: Lib.effective() || undefined, artist: name }); } catch (err) { toast(err.message); return; }
        $$('[data-disco-more]').filter((b) => b.dataset.name === name).forEach((b) => { const c = b.closest('.card, .on-row'); if (c && c.dataset.on) Online.drop(c, name); else if (c) c.remove(); }); FitRows.apply();
        toast(I18N.t('player.disco_hidden_done_x', name));
        if (kind === 'artist' && location.pathname === '/player/recommended') render(false, true);
      } }])
    ]), 0);
  }
  document.addEventListener('click', (e) => { const b = e.target.closest('[data-disco-more]'); if (b) { e.preventDefault(); e.stopPropagation(); discoMenu(b); } }, true);

  /**
   * « À redécouvrir » (/player/rediscover) : ce qu'on a déjà et qu'on n'écoute plus. Des titres proches des préférés, jamais ceux des deux
   * dernières semaines (jusqu'à 60, renouvelés toutes les 30 min), et des albums au hasard.
   */
  async function viewRediscover(seq) {
    view.classList.add('no-hero'); setTitle(I18N.t('player.rediscover'));
    view.innerHTML = loading();
    const [d, al] = await Promise.all([api(withProfile(`/api/player/home/recommended?all=1&mode=${recoMode()}`)).catch(() => ({ tracks: [] })), api('/api/player/albums?sort=random&start=0&size=24&q=').catch(() => ({ items: [] }))]);
    if (seq !== renderSeq) return;
    const list = d.tracks || []; const albumsRnd = al.items || [];
    pageTracks = list; pageSource = { label: I18N.t('player.rediscover'), href: '/player/rediscover' };
    view.innerHTML = `<h1 class="greeting">${I18N.t('player.rediscover')}</h1>
      <p class="muted cm-intro">${I18N.t('player.tracks_from_your_library_close_to')}</p>
      ${list.length ? `<div class="actions"><button type="button" class="btn-play" data-reco-play aria-label="${I18N.ta('player.play_3')}"><i class="fa-solid fa-play"></i></button><button type="button" class="${HOME_BTN.filterOff}" data-reco-shuffle><i class="fa-solid fa-shuffle"></i> ${I18N.t('player.shuffle')}</button></div>
      <div class="tracks">${list.map((t, i) => trackRowHtml(t, i, { pos: i + 1 })).join('')}</div>` : `<p class="empty">${I18N.t('player.not_enough_plays_yet_to_recommend')}</p>`}
      ${albumsRnd.length ? `<section class="section"><div class="section-head"><h2>${I18N.t('player.rediscover_albums')}</h2><span class="section-tools"><a data-go href="/player/library?tab=albums&sort=random">${I18N.t('player.show_all')}</a></span></div><div class="grid">${albumsRnd.map(cardHtml.album).join('')}</div></section>` : ''}`;
    const onClick = (e) => {
      if (seq !== renderSeq) { view.removeEventListener('click', onClick); return; }
      if (e.target.closest('[data-reco-play]')) playList(list, 0, { source: pageSource });
      else if (e.target.closest('[data-reco-shuffle]')) playList(trackFeaturesShuffle(list), 0, { source: pageSource });
    };
    view.addEventListener('click', onClick);
    renderPlayState(); markCurrent();
  }
  const trackFeaturesShuffle = (a) => { const x = a.slice(); for (let i = x.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [x[i], x[j]] = [x[j], x[i]]; } return x; };

  async function viewCustom(seq) {
    // Mode « mix » (?mix=new, ?mix=custom:…, ?mix=style:house) : les mêmes critères, enregistrés comme un mix de l'accueil,
    // recalculé à chaque lecture
    const qs = new URLSearchParams(location.search); const mixParam = qs.get('mix');
    const mixMode = mixParam !== null; let mixMeta = { id: null, replaces: null, name: '' };
    view.classList.add('no-hero'); setTitle(mixMode ? (mixParam === 'new' ? I18N.t('player.new_mix') : I18N.t('player.edit_the_mix')) : I18N.t('player.custom_playlist'));
    const EXAMPLES = [I18N.t('player.90s_french_rap_2000s_american_rap'), I18N.t('player.70s_soul_and_funk'), I18N.t('player.calm_jazz_for_working_30_tracks'), I18N.t('player.energetic_house_and_techno_2_hours'), I18N.t('stored.english_rock_between_1965_and_1975')];
    const saved = (history.state && history.state.custom) || {};
    let ai = null; let aiTimer = null; // assistant local (Whisper + sens des mots), optionnel
    let parsed = null; let result = null; let edited = false; // edited : critères modifiés à la main (ne viennent plus de la phrase)
    view.innerHTML = `<h1 class="greeting">${mixMode ? (mixParam === 'new' ? I18N.t('player.new_mix') : I18N.t('player.edit_the_mix')) : I18N.t('player.custom_playlist')}</h1>
      <p class="muted cm-intro">${mixMode ? I18N.t('player.choose_the_mix_criteria_a_sentence') : I18N.t('player.describe_your_playlist_in_one_sentence')}</p>
      <div class="cm-box"><textarea id="cm-text" rows="2" placeholder="${I18N.ta('player.for_example_x', esc(EXAMPLES[0]))}" aria-label="${I18N.ta('player.describe_your_playlist')}">${esc(saved.text || '')}</textarea>
        <div class="cm-tools"><button type="button" class="cm-clear" id="cm-clear" aria-label="${I18N.ta('player.clear_all')}" title="${I18N.ta('player.clear_everything_and_start_from_a')}"${saved.text ? '' : ' hidden'}><i class="fa-solid fa-xmark"></i></button>
        ${Voice.supported() || !window.isSecureContext ? `<button type="button" class="cm-mic${Voice.supported() ? '' : ' is-off'}" id="cm-mic" aria-label="${I18N.ta('player.dictate')}" title="${I18N.ta('player.dictate_speech_recognition_on_your_device')}"><i class="fa-solid fa-microphone"></i></button>` : ''}</div></div>
      <p class="cm-voice muted" id="cm-voice" hidden></p>
      <p class="cm-note cm-alt" id="cm-alt" hidden></p>
      <div class="cm-examples"${mixMode ? ' hidden' : ''}>${EXAMPLES.map((x) => `<button type="button" class="${HOME_BTN.filterOff}" data-cm-ex="${esc(x)}">${esc(x)}</button>`).join('')}</div>
      <div id="cm-ai" class="cm-ai" hidden></div>
      <div id="cm-criteria"></div>
      ${mixMode ? `<div class="cm-mixbar"><label class="cm-mixname"><span>${I18N.t('player.mix_name')}</span><input type="text" id="cm-mix-name" maxlength="60" placeholder="${I18N.ta('player.my_mix')}"></label>
        <button type="button" class="${HOME_BTN.filterOn}" data-cm-savemix><i class="fa-solid fa-floppy-disk"></i> ${I18N.t('player.save_the_mix')}</button>
        <button type="button" class="${HOME_BTN.filterOff}" data-cm-delmix hidden><i class="fa-solid fa-trash-can"></i> ${I18N.t('common.delete')}</button></div>` : ''}
      <div id="cm-result"></div>
      <details class="cm-learned" id="cm-learned" hidden><summary>${I18N.t('player.saved_dictation_corrections')}</summary><ul id="cm-learned-list"></ul>
        <p class="muted">${I18N.t('player.these_corrections_are_applied_before_reading')}</p></details>`;
    const input = $('#cm-text');
    const keep = () => { if (seq === renderSeq) history.replaceState({ ...(history.state || {}), custom: { text: input.value, criteria: edited && parsed ? parsed.criteria : null } }, '', location.href); };
    const guessOf = (c) => parsed && (parsed.guesses || []).find((x) => x.k === c.k && JSON.stringify(x.v) === JSON.stringify(c.v));
    const chip = (c, where) => { const data = esc(JSON.stringify({ where, k: c.k, v: c.v })); const gs = where !== 'ex' && guessOf(c); return `<span class="cm-chip cm-${c.k}${gs ? ' is-guess' : ''}">${gs ? `<i class="fa-solid fa-wand-magic-sparkles cm-guess" title="${I18N.ta('player.guessed_by_the_local_assistant_from', esc(gs.from), gs.score)}" aria-label="${I18N.ta('player.guessed_from_x', esc(gs.from))}"></i>` : ''}<button type="button" class="cm-chip-t" data-cm-edit='${data}' title="${I18N.ta('common.edit')}">${esc(c.t)}</button><button type="button" data-cm-rm='${data}' aria-label="${I18N.ta('common.remove_x', esc(c.t))}"><i class="fa-solid fa-xmark"></i></button></span>`; };
    const addField = (where, value = '', replace = null) => `<span class="cm-addwrap${replace ? ' cm-editing' : ''}"><input type="text" class="cm-add" data-cm-add="${where}"${replace ? ` data-cm-replace='${esc(JSON.stringify(replace))}'` : ''} value="${esc(value)}" placeholder="${replace ? '' : where === 'ex' ? I18N.t('player.add_to_avoid') : I18N.t('player.add')}" autocomplete="off" spellcheck="false" aria-label="${replace ? I18N.t('player.edit_the_tag') : where === 'ex' ? I18N.t('player.add_an_artist_or_a_genre') : I18N.t('player.add_a_criterion')}" role="combobox" aria-autocomplete="list" aria-expanded="false"><span class="cm-sugg" role="listbox" hidden></span></span>`;
    // Longueur : en titres ou en durée ; la valeur demandée dans la phrase est ajoutée à la liste si besoin
    const hm = (m) => (m >= 60 ? `${Math.floor(m / 60)} h${m % 60 ? ` ${String(m % 60).padStart(2, '0')}` : ''}` : `${m} min`);
    const sizeOptions = (c) => {
      const counts = [20, 30, 50, 75, 100, 150, 200]; const mins = [30, 60, 90, 120, 180, 240];
      if (c.count && !counts.includes(c.count)) counts.push(c.count);
      if (c.minutes && !mins.includes(c.minutes)) mins.push(c.minutes);
      const cur = c.count ? `c:${c.count}` : c.minutes ? `m:${c.minutes}` : 'c:50';
      return `<optgroup label="${I18N.ta('player.by_number_of_tracks')}">${counts.sort((a, b) => a - b).map((n) => `<option value="c:${n}"${cur === `c:${n}` ? ' selected' : ''}>${I18N.t('stored.x_tracks', n)}</option>`).join('')}</optgroup>
        <optgroup label="${I18N.ta('player.by_duration')}">${mins.sort((a, b) => a - b).map((n) => `<option value="m:${n}"${cur === `m:${n}` ? ' selected' : ''}>${hm(n)}</option>`).join('')}</optgroup>`;
    };
    // Mots non compris qui se suivent dans la phrase : proposés ensemble à la correction (« dame tempo »)
    const unknownRuns = (unknown) => {
      const set = new Set(unknown); const fold = (x) => String(x || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
      const words = fold(input.value).split(/[^a-z0-9&']+/).filter(Boolean);
      const runs = []; let cur = [];
      for (const w of words) { if (set.has(w)) cur.push(w); else { if (cur.length) runs.push(cur.join(' ')); cur = []; } }
      if (cur.length) runs.push(cur.join(' '));
      return [...new Set(runs.length ? runs : unknown)];
    };
    const paintCriteria = () => {
      const box = $('#cm-criteria'); if (!box) return;
      const addGroupBtn = `<button type="button" class="cm-addgroup" data-cm-addgroup><i class="fa-solid fa-plus"></i> ${I18N.t('player.add_a_block')}</button>`;
      if (!parsed || (!input.value.trim() && !edited)) { box.innerHTML = `<div class="cm-groups">${addGroupBtn}</div>`; return; }
      const v = parsed.view; const c = parsed.criteria;
      const usesCountry = c.groups.some((g) => g.countries.length);
      box.innerHTML = `<div class="cm-groups">${v.groups.map((g, i) => `<div class="cm-group"><span class="cm-label">${v.groups.length > 1 ? `${I18N.t('player.block_x', i + 1)}` : I18N.t('player.criteria')}</span><div class="cm-chips">${g.map((x) => chip(x, i)).join('')}${addField(i)}</div></div>`).join('')}
          ${!v.groups.length ? `<p class="muted">${I18N.t('player.no_style_era_country_or_artist')}</p>` : ''}
          ${addGroupBtn}
          <div class="cm-group cm-ex"><span class="cm-label">${I18N.t('player.to_avoid')}</span><div class="cm-chips">${v.exclude.map((x) => chip(x, 'ex')).join('')}${addField('ex')}</div></div></div>
        ${parsed.changes && parsed.changes.length ? `<p class="cm-note"><i class="fa-solid fa-spell-check"></i> ${I18N.t('player.fixed_x', parsed.changes.map(([h, m]) => `« ${esc(h)} » → « ${esc(m)} »`).join(', '))}</p>` : ''}
        ${c.unknown && c.unknown.length ? `<div class="cm-note cm-unknown"><i class="fa-solid fa-circle-question"></i><span>${I18N.t('player.not_understood_ignored_x', unknownRuns(c.unknown).map((r) => `<b>${esc(r)}</b> <button type="button" class="cm-fix" data-cm-fix="${esc(r)}">${I18N.t('player.fix')}</button>`).join(' · '))}</span></div>
          <div class="cm-fixform" id="cm-fixform" hidden><span>${I18N.t('player.i_heard')}</span><input type="text" id="cm-heard" aria-label="${I18N.ta('player.what_was_heard')}"><span>${I18N.t('player.i_meant')}</span><input type="text" id="cm-meant" placeholder="${I18N.ta('player.for_example_downtempo')}" aria-label="${I18N.ta('player.what_you_meant')}"><button type="button" class="${HOME_BTN.filterOn}" data-cm-learn><i class="fa-solid fa-graduation-cap"></i> ${I18N.t('player.remember')}</button></div>` : ''}
        ${usesCountry ? `<p class="cm-note"><i class="fa-solid fa-earth-europe"></i> ${I18N.t('player.country_known_for_x_of_the', parsed.countryCoverage, parsed.countryArtists || '', parsed.countryPending ? ` ${I18N.t('player.searching_for_the_other_x_about', parsed.countryPending, parsed.countryEtaMin)}` : parsed.countryCoverage < 100 ? ` ${I18N.t('player.the_others_are_left_out_country')}` : '')}</p>` : ''}
        <div class="cm-actions"><label class="cm-size"><span>${I18N.t('player.length')}</span><select id="cm-size" aria-label="${I18N.ta('player.playlist_length')}">${sizeOptions(c)}</select>${v.groups.length > 1 ? `<span class="muted">${I18N.t('player.spread_across_the_x_blocks', v.groups.length)}</span>` : ''}</label><button type="button" class="${mixMode ? HOME_BTN.filterOff : HOME_BTN.filterOn} cm-go" data-cm-go><i class="fa-solid fa-wand-magic-sparkles"></i> ${mixMode ? I18N.t('player.preview') : I18N.t('player.create_the_playlist')}</button></div>`;
    };
    let timer = null; let countryTimer = null;
    const analyse = async () => {
      const text = input.value.trim(); edited = false; keep();
      if (!text) { parsed = null; paintCriteria(); return; }
      try { parsed = await post(withProfile('/api/player/prompt/parse'), { text }); } catch (e) { toast(e.message); return; }
      if (seq !== renderSeq || input.value.trim() !== text) return;
      // Corrigé (« dame tempo » → « downtempo ») : remis dans le champ, sauf pendant la frappe (pour ne pas gêner)
      if (parsed.corrected && document.activeElement !== input) { input.value = parsed.corrected; keep(); }
      $('#cm-clear').hidden = !input.value.trim();
      paintCriteria();
      // Pays en cours de recherche : nouvelle lecture toutes les 20 s (le pourcentage monte), tant que la page est ouverte
      clearTimeout(countryTimer);
      if (parsed.countryPending) countryTimer = setTimeout(() => { if (seq === renderSeq && document.activeElement !== input) (edited ? refresh() : analyse()); }, 20000);
    };
    // Assistant local : proposé une fois installé nulle part, avancement pendant l'installation, puis une simple ligne
    const aiProg = (a) => (a.step === 'moteur' ? '' : a.progress >= 100 ? ` ${I18N.t('player.loading_into_memory_the_server_may')}` : a.totalMb ? ` ${I18N.t('player.x_x_x_mb_2', a.progress, a.loadedMb, a.totalMb)}` : a.progress ? ` (${a.progress} %)` : '');
    const AI_STEP = { moteur: I18N.t('player.installing_the_engine_a_few_minutes'), sens: I18N.t('player.downloading_the_word_meaning_model'), whisper: I18N.t('player.downloading_whisper') };
    const setLink = `<button type="button" class="cm-ai-link" data-ai-settings>${I18N.t('player.player_settings')}</button>`;
    const paintAi = () => {
      const box = $('#cm-ai'); if (!box || !ai) return;
      let later = false; try { later = localStorage.getItem('cm-ai-later') === '1'; } catch (e) { /* rien */ }
      const w = ai.whisper || {}; const em = ai.embed || {};
      let html = '';
      if (ai.installing) html = `<i class="fa-solid fa-spinner fa-spin"></i><span>${I18N.t('player.local_assistant_x_x_also_shown', esc(AI_STEP[ai.step] || I18N.t('player.preparing')), esc(aiProg(ai)), setLink)}</span>`;
      else if (w.broken || em.broken) html = `<i class="fa-solid fa-triangle-exclamation"></i><span>${I18N.t('player.local_assistant_installed_but_x_x', w.broken && em.broken ? I18N.t('player.its_models_aren_t_ready') : w.broken ? I18N.t('player.whisper_isn_t_ready') : I18N.t('player.the_meaning_model_isn_t_ready'), ai.error ? ` : ${esc(ai.error)}` : '', setLink)}</span><button type="button" class="${HOME_BTN.filterOn} cm-ai-btn" data-ai-install="${w.broken && em.broken ? '' : w.broken ? 'whisper' : 'embed'}">${I18N.t('common.try_again')}</button>`;
      else if (w.enabled || em.enabled) html = `<i class="fa-solid fa-wand-magic-sparkles"></i><span>${I18N.t('player.local_assistant_active_x_each_part', [w.enabled && I18N.t('player.dictation_checked_by_whisper'), em.enabled && I18N.t('player.moods_included_a_dinner_with_friends')].filter(Boolean).join(', '), setLink)}</span>`;
      else if (ai.installed) html = `<i class="fa-solid fa-wand-magic-sparkles"></i><span>${I18N.t('player.local_assistant_turned_off_files_kept', setLink)}</span>`;
      else if (!later) html = `<i class="fa-solid fa-wand-magic-sparkles"></i><span><b>${I18N.t('player.local_assistant')}</b>, ${I18N.t('player.in_two_parts_that_each_install', setLink)}</span><span class="cm-ai-acts"><button type="button" class="${HOME_BTN.filterOn} cm-ai-btn" data-ai-install="">${I18N.t('player.install_both')}</button><button type="button" class="cm-ai-link" data-ai-later>${I18N.t('player.later')}</button></span>`;
      box.hidden = !html; box.innerHTML = html;
    };
    const loadAi = async () => {
      clearTimeout(aiTimer);
      try { ai = await api('/api/ai/status'); } catch (e) { return; }
      if (seq !== renderSeq) return;
      paintAi();
      if (ai.installing) aiTimer = setTimeout(loadAi, 3000);
    };
    // Critères modifiés à la main : relus par le serveur (affichage, pays connus), sans repasser par la phrase
    const refresh = async (focusWhere) => {
      if (!parsed) return;
      edited = true; keep();
      const sent = parsed.criteria;
      let r; try { r = await post(withProfile('/api/player/prompt/parse'), { criteria: sent }); } catch (e) { toast(e.message); return; }
      if (seq !== renderSeq || parsed.criteria !== sent) return;
      parsed = { ...r, changes: [] }; keep();
      paintCriteria();
      if (focusWhere !== undefined) { const f = view.querySelector(`.cm-add[data-cm-add="${focusWhere}"]:not([data-cm-replace])`); if (f) f.focus(); }
      clearTimeout(countryTimer);
      if (parsed.countryPending) countryTimer = setTimeout(() => { if (seq === renderSeq && !(document.activeElement && document.activeElement.classList.contains('cm-add'))) refresh(); }, 20000);
    };
    const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
    const emptyGroup = () => ({ genres: [], years: [], countries: [], energy: null, artists: [], moods: [] });
    // Retire une étiquette des critères (keepEmpty : bloc gardé même vide, pour une modification)
    const removeCrit = (where, k, v, keepEmpty = false) => {
      const c = parsed.criteria; const vw = parsed.view; const isIt = (x) => x.k === k && same(x.v, v);
      if (where === 'ex') { c.exclude[k] = c.exclude[k].filter((x) => !same(x, v)); vw.exclude = vw.exclude.filter((x) => !isIt(x)); return; }
      const g = c.groups[where]; if (!g) return;
      if (k === 'energy') g.energy = null;
      else if (k === 'countries') g.countries = g.countries.filter((x) => !v.includes(x));
      else g[k] = (g[k] || []).filter((x) => !same(x, v));
      vw.groups[where] = vw.groups[where].filter((x) => !isIt(x));
      if (!keepEmpty && !vw.groups[where].length) { c.groups.splice(where, 1); vw.groups.splice(where, 1); } // bloc vide : retiré
    };
    // Ajoute une suggestion choisie ({ k, v }) à un bloc ou aux exclusions
    const addCrit = (where, it) => {
      const c = parsed.criteria;
      if (where === 'ex') { if (!['artists', 'genres'].includes(it.k)) return false; if (!c.exclude[it.k].some((x) => same(x, it.v))) c.exclude[it.k].push(it.v); return true; }
      const g = c.groups[where] || (c.groups[where] = emptyGroup());
      if (it.k === 'energy') g.energy = it.v;
      else if (it.k === 'countries') { for (const x of it.v) if (!g.countries.includes(x)) g.countries.push(x); }
      else { g[it.k] = g[it.k] || []; if (!g[it.k].some((x) => same(x, it.v))) g[it.k].push(it.v); }
      return true;
    };
    // Autocomplétion des champs « Ajouter » / modification d'une étiquette
    let sugg = { input: null, items: [], sel: 0, pending: null }; let suggTimer = null;
    const whereOf = (inp) => (inp.dataset.cmAdd === 'ex' ? 'ex' : Number(inp.dataset.cmAdd));
    const paintSugg = () => {
      const inp = sugg.input; if (!inp || !inp.isConnected) return;
      const list = inp.parentElement.querySelector('.cm-sugg');
      const show = sugg.items.length > 0 && inp.value.trim() !== '';
      list.hidden = !show; inp.setAttribute('aria-expanded', show ? 'true' : 'false');
      list.innerHTML = sugg.items.map((x, i) => `<button type="button" role="option" class="cm-sugg-item${i === sugg.sel ? ' is-sel' : ''}" data-cm-pick="${i}" aria-selected="${i === sugg.sel}"><span>${esc(x.t)}</span><small>${esc(x.sub || '')}</small></button>`).join('');
    };
    const fetchSugg = (inp) => {
      const text = inp.value.trim(); sugg.input = inp;
      if (!text) { sugg.items = []; sugg.pending = null; paintSugg(); return Promise.resolve(); }
      const p = post(withProfile('/api/player/prompt/suggest'), { text, exclude: inp.dataset.cmAdd === 'ex' }).then((r) => {
        if (sugg.pending !== p || seq !== renderSeq) return;
        sugg.items = r.items || []; sugg.sel = 0; sugg.pending = null; paintSugg();
      }).catch(() => { if (sugg.pending === p) sugg.pending = null; });
      sugg.pending = p; return p;
    };
    const pick = (inp, it) => {
      if (!parsed || !it) return;
      const where = whereOf(inp); const rep0 = inp.dataset.cmReplace ? JSON.parse(inp.dataset.cmReplace) : null;
      if (rep0) removeCrit(rep0.where, rep0.k, rep0.v, true);
      if (!addCrit(where, it)) { toast(I18N.t('player.only_an_artist_or_a_genre')); return; }
      sugg = { input: null, items: [], sel: 0, pending: null };
      refresh(where);
    };
    view.addEventListener('input', (e) => {
      const inp = e.target.closest && e.target.closest('.cm-add'); if (!inp || seq !== renderSeq) return;
      clearTimeout(suggTimer); sugg.input = inp; suggTimer = setTimeout(() => fetchSugg(inp), 120);
    });
    view.addEventListener('keydown', async (e) => {
      const inp = e.target.closest && e.target.closest('.cm-add'); if (!inp || seq !== renderSeq) return;
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        if (!sugg.items.length) return; e.preventDefault();
        sugg.sel = (sugg.sel + (e.key === 'ArrowDown' ? 1 : -1) + sugg.items.length) % sugg.items.length; paintSugg(); return;
      }
      if (e.key === 'Escape') { e.preventDefault(); if (inp.dataset.cmReplace) paintCriteria(); else { inp.value = ''; sugg.items = []; paintSugg(); } return; }
      if (e.key === 'Enter') {
        e.preventDefault();
        if (!inp.value.trim()) { if (inp.dataset.cmReplace) paintCriteria(); return; }
        clearTimeout(suggTimer);
        if (sugg.input !== inp || sugg.pending || !sugg.items.length) await fetchSugg(inp); // Entrée avant la fin de la recherche
        if (seq !== renderSeq) return;
        const it = sugg.items[sugg.sel] || sugg.items[0];
        if (!it) { toast(`${I18N.t('player.not_recognized_x', inp.value.trim())}`); return; }
        pick(inp, it);
      }
    });
    view.addEventListener('mousedown', (e) => { const b = e.target.closest('[data-cm-pick]'); if (b) e.preventDefault(); }); // garder le focus dans le champ
    view.addEventListener('focusout', (e) => {
      const inp = e.target.closest && e.target.closest('.cm-add'); if (!inp) return;
      setTimeout(() => {
        if (seq !== renderSeq || !inp.isConnected || document.activeElement === inp) return;
        if (inp.dataset.cmReplace) paintCriteria(); // modification abandonnée : étiquette d'origine
        else { const l = inp.parentElement.querySelector('.cm-sugg'); if (l) l.hidden = true; inp.setAttribute('aria-expanded', 'false'); }
      }, 150);
    });
    input.addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(analyse, 350); $('#cm-clear').hidden = !input.value.trim(); });
    input.addEventListener('blur', () => { if (parsed && parsed.corrected && input.value.trim() !== parsed.corrected) analyse(); }); // fin de frappe : correction affichée
    // Corrections retenues : liste, suppression
    const loadLearned = async () => {
      let d; try { d = await api('/api/voice/corrections'); } catch (e) { return; }
      const box = $('#cm-learned'); if (!box || seq !== renderSeq) return;
      box.hidden = !d.items.length;
      $('#cm-learned-list').innerHTML = d.items.map((x) => `<li><span>« ${esc(x.heard)} » → <b>${esc(x.meant)}</b></span><button type="button" data-cm-unlearn="${esc(x.heard)}" aria-label="${I18N.ta('player.forget_this_correction')}"><i class="fa-solid fa-xmark"></i></button></li>`).join('');
      box.querySelector('summary').textContent = `${I18N.t('player.saved_dictation_corrections_x', d.items.length)}`;
    };
    loadLearned();
    view.addEventListener('change', (e) => {
      if (seq !== renderSeq || e.target.id !== 'cm-size' || !parsed) return;
      const [k, n] = e.target.value.split(':'); parsed.criteria.count = k === 'c' ? Number(n) : null; parsed.criteria.minutes = k === 'm' ? Number(n) : null;
    });
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); clearTimeout(timer); analyse().then(() => { if (parsed) generate(); }); } });
    const generate = async () => {
      if (!parsed) return;
      const box = $('#cm-result'); box.innerHTML = loading('small');
      try { result = await post(withProfile('/api/player/prompt/generate'), { criteria: parsed.criteria }); } catch (e) { box.innerHTML = ''; toast(e.message); return; }
      if (seq !== renderSeq) return;
      if (!result.tracks.length) {
        box.innerHTML = `<p class="empty">${I18N.t('player.no_track_in_your_library_matches', result.noCountry ? ` ${I18N.t('player.some_tracks_were_left_out_because')}` : '')}</p>`;
        return;
      }
      pageTracks = result.tracks; pageSource = { label: I18N.t('player.custom_playlist'), href: '/player/custom' };
      const short = result.perGroup.filter((g) => g.found < Math.ceil(result.want / result.perGroup.length));
      const name = (edited || !input.value.trim() ? parsed.view.groups.map((g) => g.map((x) => x.t).join(' ')).filter(Boolean).join(', ') || input.value.trim() || I18N.t('player.custom_playlist') : input.value.trim()).replace(/\s+/g, ' ').slice(0, 60);
      const total = Math.round(result.tracks.reduce((n, t) => n + (Number(t.duration) || 0), 0) / 60);
      box.innerHTML = `<section class="section"><div class="section-head"><h2>${I18N.n('common.count_titles', result.tracks.length)} · ${hm(total)}</h2></div>
        ${result.perGroup.length === 1 && result.tracks.length < result.want ? `<p class="cm-note"><i class="fa-solid fa-circle-info"></i> ${esc(I18N.t('player.only_x_of_x_match', result.tracks.length, result.want, result.analysed || 0))}</p>` : ''}
        ${short.length && result.perGroup.length > 1 ? `<p class="cm-note"><i class="fa-solid fa-circle-info"></i> ${I18N.t('player.x_the_other_blocks_fill_in', short.map((g) => `${I18N.t('player.block_x_only_x', g.index + 1, plural(g.found, I18N.t('player.track_found'), I18N.t('player.tracks_found')))}`).join(' · '))}</p>` : ''}
        <div class="actions cm-res-actions"><button type="button" class="btn-play" data-cm-play aria-label="${I18N.ta('player.play_3')}"><i class="fa-solid fa-play"></i></button>
          <button type="button" class="${HOME_BTN.filterOff}" data-cm-again><i class="fa-solid fa-rotate"></i> ${I18N.t('player.another_selection')}</button>
          <span class="cm-save"><input type="text" id="cm-name" value="${esc(name)}" aria-label="${I18N.ta('player.playlist_name')}" maxlength="100"><button type="button" class="${HOME_BTN.filterOn}" data-cm-save><i class="fa-solid fa-floppy-disk"></i> ${I18N.t('common.save')}</button></span></div>
        <div class="tracks">${result.tracks.map((t, i) => trackRowHtml(t, i, { pos: i + 1 })).join('')}</div></section>`;
      renderPlayState(); markCurrent();
    };
    // Dictée : le texte s'écrit au fur et à mesure ; à la fin, les critères sont recalculés
    const mic = $('#cm-mic'); const vmsg = $('#cm-voice');
    const say = (m) => { if (!vmsg) return; vmsg.textContent = m || ''; vmsg.hidden = !m; };
    if (mic) mic.addEventListener('click', async () => {
      // Page en http:// : le navigateur refuse le micro. Le bouton reste visible pour expliquer pourquoi
      if (!window.isSecureContext) { say(I18N.t('player.dictation_needs_https')); return; }
      if (Voice.listening()) { Voice.stop(); return; }
      mic.classList.add('is-busy');
      try {
        await Voice.start(input, {
          status: say,
          started: () => { mic.classList.remove('is-busy'); mic.classList.add('is-on'); mic.querySelector('i').className = 'fa-solid fa-stop'; say(I18N.t('player.listening_tap_to_stop')); },
          ended: async (rec) => {
            mic.classList.remove('is-on'); say(''); clearTimeout(timer); const alt0 = $('#cm-alt'); if (alt0) alt0.hidden = true;
            if (rec && rec.audio && rec.audio.length > 16000 * 0.4 && ai && ai.whisper && ai.whisper.enabled) { // assistant local : Whisper repasse sur l'enregistrement
              mic.classList.add('is-busy'); mic.querySelector('i').className = 'fa-solid fa-spinner fa-spin'; say(I18N.t('player.whisper_is_checking_what_you_said'));
              try {
                const vosk = input.value.slice(rec.base.length).trim();
                const r = await api(withProfile(`/api/voice/whisper?lang=${Voice.lang()}&vosk=${enc(vosk)}`), { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: rec.audio.buffer });
                if (seq === renderSeq && r && r.text) {
                  input.value = `${rec.base}${r.text}`;
                  // L'autre transcription, à reprendre d'un clic
                  const alt = $('#cm-alt');
                  if (alt && r.other && r.other.trim().toLowerCase() !== r.text.trim().toLowerCase()) {
                    alt.innerHTML = `<i class="fa-solid fa-right-left"></i><span>${I18N.t('player.x_heard_x', r.pick === 'vosk' ? I18N.t('player.whisper') : I18N.t('player.live_recognition'), esc(r.other))}</span><button type="button" class="cm-fix" data-cm-alt>${I18N.t('player.use')}</button>`;
                    alt.dataset.base = rec.base; alt.dataset.text = r.other; alt.dataset.mine = r.text; alt.hidden = false;
                  }
                }
                say('');
              } catch (err) { say(`${I18N.t('player.whisper_couldn_t_reread_the_dictation', err.message)}`); }
            }
            mic.classList.remove('is-busy'); mic.querySelector('i').className = 'fa-solid fa-microphone';
            if (seq === renderSeq) analyse();
          }
        });
      } catch (err) { mic.classList.remove('is-on', 'is-busy'); mic.querySelector('i').className = 'fa-solid fa-microphone'; say(err.message); }
    });
    const onAiChanged = () => { if (seq === renderSeq) loadAi(); };
    window.addEventListener('ai-changed', onAiChanged);
    cleanup = () => { if (Voice.listening()) Voice.stop(true); clearTimeout(aiTimer); window.removeEventListener('ai-changed', onAiChanged); };
    view.addEventListener('click', async (e) => {
      if (seq !== renderSeq) return;
      const ex = e.target.closest('[data-cm-ex]'); if (ex) { input.value = ex.dataset.cmEx; analyse(); return; }
      if (e.target.closest('#cm-clear')) { // tout effacer : page vide pour une nouvelle demande
        if (Voice.listening()) Voice.stop(true);
        input.value = ''; parsed = null; result = null; edited = false; clearTimeout(timer);
        paintCriteria(); $('#cm-result').innerHTML = ''; say(''); $('#cm-clear').hidden = true;
        keep(); pageTracks = []; input.focus(); return;
      }
      const fix = e.target.closest('[data-cm-fix]');
      if (fix) { const f = $('#cm-fixform'); f.hidden = false; $('#cm-heard').value = fix.dataset.cmFix; $('#cm-meant').value = ''; $('#cm-meant').focus(); return; }
      if (e.target.closest('[data-cm-learn]')) {
        const heard = $('#cm-heard').value.trim(); const meant = $('#cm-meant').value.trim();
        if (!heard || !meant) { toast(I18N.t('player.say_what_was_heard_and_what')); return; }
        try { await post('/api/voice/corrections', { heard, meant }); } catch (err) { toast(err.message); return; }
        toast(`${I18N.t('player.remembered_x_x', heard, meant)}`);
        input.blur(); await analyse(); loadLearned(); // phrase corrigée et relue : les blocs se mettent à jour
        return;
      }
      const un = e.target.closest('[data-cm-unlearn]');
      if (un) { try { await api(`/api/voice/corrections?heard=${enc(un.dataset.cmUnlearn)}`, { method: 'DELETE' }); } catch (err) { toast(err.message); return; } loadLearned(); analyse(); return; }
      const inst = e.target.closest('[data-ai-install]');
      if (inst) { try { ai = await post('/api/ai/install', inst.dataset.aiInstall ? { feature: inst.dataset.aiInstall } : {}); } catch (err) { toast(err.message); } paintAi(); aiTimer = setTimeout(loadAi, 1500); return; }
      const tg = e.target.closest('[data-ai-toggle]');
      if (tg) { try { ai = await post('/api/ai/enabled', { enabled: tg.dataset.aiToggle === '1' }); } catch (err) { toast(err.message); } paintAi(); if (input.value.trim()) analyse(); return; }
      if (e.target.closest('[data-ai-settings]')) { openSettings('ai'); return; }
      const sw = e.target.closest('[data-cm-alt]');
      if (sw) { // échange avec l'autre transcription (et inversement)
        const alt = $('#cm-alt'); const { base = '', text = '', mine = '' } = alt.dataset;
        input.value = `${base}${text}`; alt.dataset.text = mine; alt.dataset.mine = text;
        alt.querySelector('span').textContent = `${I18N.t('player.other_version_x', mine)}`;
        analyse(); return;
      }
      if (e.target.closest('[data-ai-later]')) { try { localStorage.setItem('cm-ai-later', '1'); } catch (err) { /* rien */ } paintAi(); return; }
      const pk = e.target.closest('[data-cm-pick]');
      if (pk) { const inp = pk.closest('.cm-addwrap').querySelector('.cm-add'); pick(inp, sugg.items[Number(pk.dataset.cmPick)]); return; }
      const ed = e.target.closest('[data-cm-edit]');
      if (ed && parsed) { // étiquette → champ prérempli ; Entrée remplace, Échap ou clic ailleurs annule
        const d = JSON.parse(ed.dataset.cmEdit); const chipEl = ed.closest('.cm-chip');
        chipEl.outerHTML = addField(d.where, ed.textContent, d);
        const inp = view.querySelector('.cm-add[data-cm-replace]'); if (inp) { inp.focus(); inp.select(); fetchSugg(inp); }
        return;
      }
      if (e.target.closest('[data-cm-addgroup]')) {
        if (!parsed) parsed = { criteria: { groups: [], exclude: { artists: [], genres: [] }, count: null, minutes: null, unknown: [] }, view: { groups: [], exclude: [] }, changes: [] };
        parsed.criteria.groups.push(emptyGroup()); parsed.view.groups.push([]); edited = true; keep();
        paintCriteria();
        const f = view.querySelector(`.cm-add[data-cm-add="${parsed.view.groups.length - 1}"]`); if (f) f.focus();
        return;
      }
      const rm = e.target.closest('[data-cm-rm]');
      if (rm && parsed) {
        const { where, k, v } = JSON.parse(rm.dataset.cmRm);
        removeCrit(where, k, v); edited = true;
        paintCriteria(); refresh(); return;
      }
      if (e.target.closest('[data-cm-savemix]')) {
        const c = parsed && parsed.criteria;
        if (!c || !c.groups.some((g) => g.genres.length || g.years.length || g.countries.length || g.energy || g.artists.length || (g.moods || []).length)) { toast(I18N.t('player.add_at_least_one_criterion_style')); return; }
        const name = ($('#cm-mix-name').value || '').trim() || parsed.view.groups.map((g) => g.map((x) => x.t).join(' ')).filter(Boolean).join(', ').slice(0, 60) || I18N.t('player.my_mix');
        try { await post(withProfile('/api/player/mixes'), { id: mixMeta.id, name, criteria: c, replaces: mixMeta.replaces }); toast(`${I18N.t('player.mix_x_saved_it_s_on', name)}`); go('/player'); } catch (err) { toast(err.message); }
        return;
      }
      if (e.target.closest('[data-cm-delmix]') && mixMeta.id) {
        if (!await askConfirm(`${I18N.t('player.delete_the_mix_x', esc(mixMeta.name))}<br><span class="muted">${I18N.t('player.only_its_criteria_are_deleted_no')}</span>`, I18N.t('common.delete'))) return;
        try { await api(withProfile(`/api/player/mixes/${enc(mixMeta.id)}`), { method: 'DELETE' }); toast(I18N.t('player.mix_deleted')); go('/player'); } catch (err) { toast(err.message); }
        return;
      }
      if (e.target.closest('[data-cm-go]') || e.target.closest('[data-cm-again]')) { generate(); return; }
      if (e.target.closest('[data-cm-play]') && result) { playList(result.tracks, 0, { source: { label: $('#cm-name') ? $('#cm-name').value : I18N.t('player.custom_playlist'), href: null } }); return; }
      if (e.target.closest('[data-cm-save]') && result) {
        const title = ($('#cm-name').value || '').trim() || I18N.t('player.custom_playlist');
        try {
          const r = await post('/api/playlists/set', { title, tracks: result.tracks.map((t) => t.id), on: true });
          toast(`${I18N.t('player.playlist_x_saved_x', title, I18N.n('common.count_titles', r.added || result.tracks.length))}`);
          refreshPlaylists(); // colonne de gauche à jour tout de suite
        } catch (err) { toast(err.message); }
      }
    });
    loadAi();
    if (mixMode && mixParam !== 'new' && !saved.criteria) { // mix existant (ou automatique à personnaliser) : ses critères
      try {
        const d = await api(withProfile(`/api/player/mixes/edit?id=${enc(mixParam)}&title=${enc(qs.get('title') || '')}`));
        if (seq !== renderSeq) return;
        mixMeta = { id: d.id, replaces: d.replaces, name: d.name || '' };
        $('#cm-mix-name').value = d.name || ''; $('[data-cm-delmix]').hidden = !d.id;
        parsed = { criteria: d.criteria, view: { groups: [], exclude: [] }, changes: [] }; edited = true; refresh();
      } catch (err) { toast(err.message); }
    } else if (saved.criteria) { parsed = { criteria: saved.criteria, view: { groups: [], exclude: [] }, changes: [] }; refresh(); } // retour arrière : critères modifiés à la main
    else if (input.value.trim()) analyse();
    else paintCriteria();
    renderPlayState();
  }

  // --- Artiste ---
  async function viewArtist(seq, id) {
    view.classList.remove('no-hero'); view.innerHTML = loading('hero');
    const d = await apiSwr(`/api/player/artist?id=${enc(id)}`, seq);
    if (seq !== renderSeq) return;
    const a = d.artist; const href = `/player/artist/${enc(a.id)}`; const comp = IS_COMP.test(a.name.trim()); // « Various Artists » : pas un artiste, la liste des compilations
    pageTracks = []; pageSource = { label: a.name, href };
    setTitle(a.name);
    view.innerHTML = `<div class="hero is-artist" style="--hero:hsl(${hue(a.name)} 45% 35%)">
        <div class="hero-art">${imgHtml(a.art || (d.albums[0] && d.albums[0].art), a.name, null, 'big')}</div>
        <div class="hero-text"><div class="hero-kind">${I18N.t(comp ? 'player.compilations' : 'common.artist')}</div><h1 class="hero-title" translate="no">${esc(a.name)}</h1>
          <div class="hero-meta">${I18N.n('common.count_albums', d.albums.length)}</div></div></div>
      <div class="actions">
        <button type="button" class="btn-play" data-play-page="${esc(href)}" aria-label="${I18N.ta('player.play_3')}"><i class="fa-solid fa-play"></i></button>
        <button type="button" class="btn-icon" data-page-shuffle aria-label="${I18N.ta('player.shuffle')}" title="${I18N.ta('player.shuffle')}"><i class="fa-solid fa-shuffle"></i></button>
        ${comp ? '' : `<button type="button" class="btn-icon" data-artist-radio="${esc(a.id)}" data-artist-name="${esc(a.name)}" aria-label="${I18N.ta('player.start_a_radio')}" title="${I18N.ta('player.start_a_radio_the_artist_and')}"><i class="fa-solid fa-tower-broadcast"></i></button>
        <button type="button" class="btn-icon" id="artist-rename" aria-label="${I18N.ta('player.rename_artist')}" title="${I18N.ta('player.rename_artist')}"><i class="fa-solid fa-pen"></i></button>`}
      </div>
      <section class="section" id="artist-top-sec" hidden><div class="section-head"><h2>${I18N.t('common.popular_tracks')}</h2></div><div id="artist-top"></div></section>
      <section class="section"><div class="section-head"><h2>${I18N.t(comp ? 'common.albums' : 'common.discography')}</h2><span class="muted disco-meta" id="artist-disco-meta"></span></div>
        <div class="grid" id="artist-disco">${d.albums.map(cardHtml.album).join('')}</div></section>
      <section class="section" id="artist-else-sec" hidden><div class="section-head"><h2>${I18N.t('player.on_other_albums')}</h2></div><div class="tracks" id="artist-else" data-own-tracks></div></section>`;
    renderPlayState();
    if (comp) return; // ni titres populaires, ni discographie en ligne, ni radio : ils ne voudraient rien dire
    $('#artist-rename').addEventListener('click', () => TagEdit.renameArtist(a.id, a.name));
    artistTop(seq, a);
    // Ses titres rangés ailleurs (compilations, albums d'un autre) : invisibles dans sa discographie
    api(`/api/player/artist/elsewhere?id=${enc(a.id)}`).then((r) => {
      const box = $('#artist-else'); if (seq !== renderSeq || !box || !r.tracks.length) return;
      ownTracks.set(box, r.tracks); fillRows(box, r.tracks); $('#artist-else-sec').hidden = false; markCurrent(); renderPlayState();
      if (window.LikeHearts && LikeHearts.prime) LikeHearts.prime(r.tracks.filter(hasHeart).map((t) => ({ id: String(t.id), profile: t.profile || Lib.effective() || '' })));
    }).catch(() => {});
    if (showMissing()) Online.artistDiscography(seq, a, d.albums);
    // Un album ou un titre de l'artiste arrive dans la bibliothèque (téléchargé d'ici ou d'ailleurs) : discographie et
    // titres populaires se mettent à jour sans recharger la page
    // Albums de sa fiche + ceux rangés sous une autre fiche à son nom ; le premier tour sert de point de départ
    let known = null;
    Arrivals.watch(seq, async () => {
      const fresh = await api(`/api/player/artist?id=${enc(id)}`);
      if (seq !== renderSeq) return;
      let found = [];
      try { found = ((await api(`/api/player/albums?sort=name&start=0&size=200&q=${enc(a.name)}&fresh=1`)).items || []).filter((x) => Match.artist(x.artist, a.name)); } catch (e) { /* seulement sa fiche */ }
      const k = albumsKey([...fresh.albums, ...found]);
      if (seq !== renderSeq) return;
      if (known === null) { known = k; if (albumsKey(fresh.albums) === albumsKey(d.albums)) return; } // rien de neuf depuis l'affichage
      else if (k === known) return;
      if (Preview.active()) return; // un extrait est en cours : on attend le prochain tour pour ne pas le couper
      known = k;
      const grid = $('#artist-disco');
      if (grid) { grid.innerHTML = fresh.albums.map(cardHtml.album).join(''); grid.removeAttribute('data-on-list'); }
      const meta = view.querySelector('.hero-meta'); if (meta) meta.textContent = I18N.n('common.count_albums', fresh.albums.length);
      if (showMissing()) Online.artistDiscography(seq, a, fresh.albums, true);
      artistTop(seq, a, true);
    });
  }
  /** Signature d'une liste d'albums (pour voir si la bibliothèque a changé). */
  const albumsKey = (list) => list.map((x) => String(x.id)).sort().join(',');

  // --- Playlist ---
  /**
   * Tri d'une playlist, retenu sur l'appareil pour chacune. « Date d'ajout » = l'ordre de la playlist sur le serveur (un
   * ajout va toujours à la fin) : c'est le tri de départ, les serveurs ne donnent pas tous la date elle-même.
   */
  const PlSort = (() => {
    const KINDS = [['added-desc', 'player.date_added_newest_first'], ['added', 'player.date_added_oldest_first'], ['title', 'common.title_a_z'], ['title-desc', 'player.title_z_a']];
    const get = (id) => { const v = store.get('pl-sort', {})[id]; return KINDS.some(([k]) => k === v) ? v : 'added'; };
    const set = (id, kind) => { const all = store.get('pl-sort', {}); if (kind === 'added') delete all[id]; else all[id] = kind; store.set('pl-sort', all); };
    const abc = new Intl.Collator('fr', { sensitivity: 'base', numeric: true });
    /** `tracks` dans l'ordre du serveur -> dans l'ordre du tri (la liste reçue n'est pas modifiée). */
    function apply(tracks, kind) {
      if (kind === 'added-desc') return tracks.slice().reverse();
      if (kind !== 'title' && kind !== 'title-desc') return tracks;
      const way = kind === 'title' ? 1 : -1;
      return tracks.slice().sort((a, b) => way * abc.compare(a.title, b.title) || abc.compare(a.artist || '', b.artist || ''));
    }
    const html = (id, off) => `<select class="select" id="pl-sort" aria-label="${I18N.ta('player.sort_this_playlist')}" title="${I18N.ta('player.sort_this_playlist')}"${off ? ' disabled' : ''}>${KINDS.map(([k, l]) => `<option value="${k}"${k === get(id) ? ' selected' : ''}>${I18N.t(l)}</option>`).join('')}</select>`;
    return { get, set, apply, html };
  })();
  async function viewPlaylist(seq, id) {
    // Page relue pendant qu'on tape dans le filtre (données rafraîchies) : le champ garde le curseur
    const typing = document.activeElement && document.activeElement.id === 'pl-q' ? document.activeElement.selectionStart : null;
    view.classList.remove('no-hero'); view.innerHTML = loading('hero');
    let d; let fromDevice = false;
    // Triée autrement que dans l'ordre du serveur : ses premiers titres seuls ne suffisent pas (pas de quick)
    try { d = await apiSwr(`/api/player/playlist?id=${enc(id)}`, seq, { quick: PlSort.get(id) === 'added' }); } catch (err) {
      d = await Offline.saved(id).catch(() => null); // sans réseau : la playlist gardée sur l'appareil
      if (!d) throw err;
      fromDevice = true;
    }
    if (seq !== renderSeq) return;
    const partial = Boolean(d.partial); // premiers titres seulement : la suite arrive (quickFirst)
    if (!fromDevice && !partial && Offline.all()[id]) Offline.refresh(id, d).catch(() => {});
    if (partial) d.tracks.partial = true;
    const p = d.playlist; const tracks = d.tracks; const href = `/player/playlist/${enc(p.id)}`; // tracks : ordre du serveur (bindPlaylistTools trie)
    pageTracks = tracks; pageSource = { label: p.title, href };
    setTitle(p.title);
    const arts = [...new Set(tracks.map((t) => t.art).filter(Boolean))].slice(0, 4);
    // Image de la playlist sur le serveur ; sinon une mosaïque des pochettes de ses titres
    const cover = p.art ? imgHtml(p.art, p.title, 'fa-list', 'big') : arts.length >= 4 ? `<div class="mosaic">${arts.map((x) => `<img src="${esc(artUrl(x, false))}" alt="">`).join('')}</div>` : arts.length ? imgHtml(arts[0], p.title, 'fa-list', 'big') : phHtml(p.title, 'fa-list');
    const total = partial ? 0 : tracks.reduce((s, t) => s + (t.duration || 0), 0);
    view.innerHTML = `<div class="hero" style="--hero:hsl(${hue(p.title)} 45% 35%)">
        <div class="hero-art">${cover}</div>
        <div class="hero-text"><div class="hero-kind">${I18N.t('common.playlist')}</div><h1 class="hero-title" translate="no">${esc(p.title)}</h1>
          <div class="hero-meta">${I18N.n('common.count_titles', partial ? p.count : tracks.length)}${total ? `, ${fmtLong(total)}` : ''}</div></div></div>
      <div class="actions">
        <button type="button" class="btn-play" data-play-page="${esc(href)}" aria-label="${I18N.ta('player.play_the_playlist')}"${tracks.length ? '' : ' disabled'}><i class="fa-solid fa-play"></i></button>
        <button type="button" class="btn-icon" data-page-shuffle aria-label="${I18N.ta('player.shuffle')}" title="${I18N.ta('player.shuffle')}"><i class="fa-solid fa-shuffle"></i></button>
        <button type="button" class="btn-icon" data-page-more aria-label="${I18N.ta('player.more_options')}" title="${I18N.ta('player.more_options')}"><i class="fa-solid fa-ellipsis"></i></button>
        <label class="switch" title="${I18N.ta('player.keep_this_playlist_s_tracks_on')}">
          <input type="checkbox" role="switch" data-offline="${esc(p.id)}" ${Offline.all()[p.id] ? 'checked' : ''}${tracks.length ? '' : ' disabled'}><span class="switch-track"><span class="switch-knob"></span></span>
          <span class="switch-label">${I18N.t('player.offline_2')}</span></label>
        <button type="button" class="chip off-pause-chip" id="offline-pause" data-off-pause-pl="${esc(p.id)}" hidden></button>
        <span class="offline-status" id="offline-status" aria-live="polite">${fromDevice ? I18N.t('player.offline_playlist_kept_on_this_device') : ''}</span>
      </div>
      ${tracks.length ? `<div class="lib-tools pl-tools"><div class="lib-filter"><i class="fa-solid fa-filter"></i>
          <input type="search" id="pl-q" placeholder="${I18N.ta('player.filter_this_playlist')}" autocomplete="off" enterkeyhint="search" aria-label="${I18N.ta('player.filter_this_playlist')}">
          <button type="button" class="clear" id="pl-q-clear" aria-label="${I18N.ta('common.clear_the_filter')}" hidden><i class="fa-solid fa-xmark"></i></button></div>
          ${PlSort.html(p.id, partial)}
          <span class="muted" id="pl-count" aria-live="polite"></span></div><div id="pl-rows"></div>`
        : `<p class="empty">${I18N.t('player.this_playlist_is_empty_add_tracks')}</p>`}`;
    if (tracks.length) bindPlaylistTools(p, tracks, href, typing);
    // Actions sur la playlist entière (menu « … », hors ligne) : quand elle est complète, une seconde plus tard
    if (partial) $$('.actions [data-page-more], .actions [data-offline]', view).forEach((b) => { b.disabled = true; });
    markCurrent(); renderPlayState();
    if (Offline.all()[p.id]) paintOffline(p.id);
  }
  /**
   * Filtre d'une playlist (Titres aimés compris) : sur place, la liste est déjà toute chargée. Chaque mot est cherché dans le
   * titre, l'artiste et l'album, sans accents ni majuscules. Comme dans Bibliothèque › Titres, ▶, l'aléatoire et un clic sur
   * une ligne jouent les titres affichés. Le filtre est dans l'adresse (?q=) : gardé quand on revient sur la page.
   * Tri (PlSort) : l'ordre affiché est celui de la lecture ; si cette playlist est en cours, sa file suit (reorderQueue).
   */
  function bindPlaylistTools(p, all, href, typing) {
    const input = $('#pl-q'); const box = $('#pl-rows'); const playBtn = $('[data-play-page]', view);
    let tracks; let place; let hay; // titres dans l'ordre du tri, leur numéro, et textes comparés (préparés à la première lettre)
    const posOf = (t) => place.get(t);
    const order = () => { tracks = PlSort.apply(all, PlSort.get(p.id)); place = new Map(tracks.map((t, i) => [t, i + 1])); hay = null; };
    order();
    const show = () => {
      const q = input.value.trim(); const words = fold(q).split(/\s+/).filter(Boolean);
      if (words.length && !hay) hay = tracks.map((t) => fold(`${t.title} ${t.artist} ${t.album || ''}`));
      const list = words.length ? tracks.filter((t, i) => words.every((w) => hay[i].includes(w))) : tracks;
      const here = words.length ? `${href}?q=${enc(q)}` : href;
      pageTracks = list; pageSource = { label: p.title, href: here };
      playBtn.dataset.playPage = here; playBtn.disabled = !list.length;
      $('#pl-q-clear').hidden = !input.value;
      $('#pl-count').textContent = words.length ? I18N.n('common.count_titles', list.length) : '';
      if (cleanup) { cleanup(); cleanup = null; } // suite de la liste d'avant
      box.innerHTML = list.length ? trackRowsHtml(list, { limit: ROWS_FIRST, posOf }) : `<p class="empty">${I18N.t('player.no_track_matches_x', esc(q))}</p>`;
      progressiveRows($('.tracks', box), list, { posOf });
      return here;
    };
    let timer = null;
    const apply = () => { clearTimeout(timer); const here = show(); history.replaceState({}, '', here); markCurrent(); renderPlayState(); };
    input.addEventListener('input', () => { $('#pl-q-clear').hidden = !input.value; clearTimeout(timer); timer = setTimeout(() => { if (input.isConnected) apply(); }, 150); });
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { apply(); input.blur(); } // téléphone : le clavier se ferme
      if (e.key === 'Escape' && input.value) { e.stopPropagation(); input.value = ''; apply(); }
    });
    $('#pl-q-clear').addEventListener('click', () => { input.value = ''; apply(); input.focus(); });
    $('#pl-sort').addEventListener('change', (e) => { PlSort.set(p.id, e.target.value); order(); reorderQueue(href, tracks); apply(); });
    input.value = (new URLSearchParams(location.search).get('q') || '').slice(0, 100);
    show();
    if (typing !== null) { input.focus({ preventScroll: true }); input.setSelectionRange(typing, typing); }
  }
  /** État hors ligne de la playlist affichée : avancement du téléchargement, ou nombre de titres gardés. */
  async function paintOffline(pid) {
    const el = $('#offline-status'); const sw = $(`[data-offline="${CSS.escape(pid)}"]`); const pb = $('#offline-pause');
    if (!el || !sw) return;
    const setPause = (show, isPaused) => {
      if (!pb) return;
      pb.hidden = !show; if (!show) return;
      pb.dataset.paused = isPaused ? '1' : '';
      pb.innerHTML = `<i class="fa-solid ${isPaused ? 'fa-download' : 'fa-pause'}"></i> ${isPaused ? I18N.t('player.resume_short') : I18N.t('player.pause_short')}`;
      pb.title = isPaused ? I18N.t('player.resume_download') : I18N.t('player.pause_download');
    };
    if (!Offline.all()[pid]) { el.textContent = ''; setPause(false); return; }
    const pr = Offline.progress[pid]; const isPaused = Offline.paused(pid);
    if (pr && pr.running && !isPaused) { el.textContent = `${I18N.t('player.downloading_x_x', pr.done, pr.total)}${Offline.speedText(pid)}`; setPause(true, false); return; }
    const rec = Offline.all()[pid]; let n = 0;
    for (const id of rec.ids) if (await Offline.has(id)) n++;
    setPause(n < rec.ids.length && (isPaused || !!(pr && pr.running)), isPaused);
    el.textContent = n === rec.ids.length ? `${I18N.t('player.x_on_this_device', I18N.n('common.count_titles', n))}` : `${I18N.t('player.x_of_y_tracks_on_device', n, rec.ids.length)}${isPaused ? ` · ${I18N.t('player.paused_download')}` : ''}${pr && pr.failed ? ` · ${I18N.t('player.x_failed', pr.failed)}` : ''}`;
  }
  // Pause / reprise du téléchargement depuis la page de la playlist
  document.addEventListener('click', (e) => {
    const b = e.target.closest('[data-off-pause-pl]'); if (!b) return;
    const pid = b.dataset.offPausePl;
    if (Offline.paused(pid)) { Offline.resume(pid); toast(I18N.t('player.download_resumed')); } else { Offline.pause(pid); toast(I18N.t('player.download_paused')); }
    paintOffline(pid);
  });
  // Interrupteur « Hors ligne » d'une playlist
  document.addEventListener('change', async (e) => {
    const sw = e.target.closest('[data-offline]'); if (!sw) return;
    const pid = sw.dataset.offline;
    sw.disabled = true;
    try {
      if (sw.checked) {
        const d = await api(`/api/player/playlist?id=${enc(pid)}`);
        await Offline.enable(pid, d);
        toast(`${I18N.t('player.x_x_downloaded_to_this_device', d.playlist.title, I18N.n('common.count_titles', d.tracks.length))}`);
      } else {
        const rec = Offline.all()[pid];
        const ok = await askConfirm(`${I18N.t('common.remove')} <b>${esc(rec ? rec.title : 'cette playlist')}</b> ${I18N.t('player.from_this_device')}<br><span class="muted">${I18N.t('player.its_tracks_will_no_longer_be')}</span>`, I18N.t('common.remove'));
        if (!ok) { sw.checked = true; return; }
        await Offline.disable(pid);
        toast(I18N.t('player.playlist_removed_from_this_device'));
      }
    } catch (err) { sw.checked = !sw.checked; toast(err.message); } finally { sw.disabled = false; paintOffline(pid); }
  });
  // Au lancement : reprendre les téléchargements hors ligne interrompus
  if (navigator.onLine && Offline.supported()) setTimeout(() => Object.keys(Offline.all()).forEach((pid) => Offline.sync(pid)), 4000);
  document.addEventListener('offline-progress', (e) => { if ($(`[data-offline="${CSS.escape(e.detail.pid)}"]`)) paintOffline(e.detail.pid); });

  // --- Page « Sur l'appareil » : la musique gardée pour l'écoute hors ligne, playlist par playlist --------------
  const offOpen = new Set(); // playlists dépliées
  let offEst = { value: null, at: 0, busy: false }; const offTried = new Set(); // une seule lecture de chaque
  async function viewOffline(seq, quiet = false) {
    // quiet : mise à jour pendant un téléchargement, les chiffres changent sur place (sans squelette de chargement)
    view.classList.add('no-hero');
    if (!Offline.supported()) {
      view.innerHTML = `<h1 class="page">${I18N.t('player.on_this_device_2')}</h1>
        <div class="off-warn"><i class="fa-solid fa-lock-open"></i><div><b>${I18N.t('player.not_available_with_this_address')}</b>
        <p>${I18N.t('player.to_keep_music_the_browser_requires')} <code>https://</code>. ${I18N.t('player.here_the_player_is_open_at')} <code>${esc(location.origin)}</code>, ${I18N.t('player.without_encryption_the_browser_blocks_offline')}</p>
        <p>${I18N.t('player.with_an_https_address_for_example')}</p></div></div>`;
      return;
    }
    // Affichage immédiat avec ce que le lecteur sait déjà ; ce qui demande le stockage (occupé pendant un
    // téléchargement) est lu ensuite, et la page se complète sur place
    const lists = Object.entries(Offline.all());
    const sizes = Offline.sizesNow(); const est = offEst.value;
    const datas = lists.map(([pid]) => Offline.savedNow(pid) || null);
    if (seq !== renderSeq) return;
    let total = 0; for (const v of sizes.values()) total += v || 0;
    const free = est && est.quota ? Math.max(0, est.quota - (est.usage || 0)) : null;
    const rows = lists.sort((a, b) => a[1].title.localeCompare(b[1].title, 'fr', { sensitivity: 'base' })).map(([pid, rec]) => {
      const d = datas[lists.findIndex(([x]) => x === pid)];
      const byId = new Map(((d && d.tracks) || []).map((t) => [t.id, t]));
      const kept = rec.ids.filter((id) => sizes.has(id));
      const bytes = kept.reduce((n, id) => n + (sizes.get(id) || 0), 0);
      const pr = Offline.progress[pid];
      const arts = [...new Set(rec.ids.map((id) => (byId.get(id) || {}).art).filter(Boolean))].slice(0, 4);
      const cover = arts.length >= 4 ? `<div class="mosaic">${arts.map((x) => `<img src="${esc(artUrl(x, false))}" alt="">`).join('')}</div>` : arts.length ? imgHtml(arts[0], rec.title, 'fa-list', false) : phHtml(rec.title, 'fa-list');
      const isPaused = !!rec.paused && kept.length < rec.ids.length;
      const state = pr && pr.running && !isPaused ? `${I18N.t('player.downloading_x_x', pr.done, pr.total)}${Offline.speedText(pid)}` : kept.length === rec.ids.length ? I18N.t('player.everything_is_on_this_device') : `${isPaused ? `${I18N.t('player.paused_download')} · ` : ''}${I18N.t('player.x_waiting', rec.ids.length - kept.length)}${pr && pr.failed ? ` · ${I18N.t('player.x_failed', pr.failed)}` : ''}`;
      const pauseBtn = kept.length < rec.ids.length && (isPaused || (pr && pr.running))
        ? `<button type="button" class="btn-icon" data-off-pause aria-label="${I18N.ta(isPaused ? 'player.resume_download' : 'player.pause_download')}" title="${I18N.ta(isPaused ? 'player.resume_download' : 'player.pause_download')}"><i class="fa-solid ${isPaused ? 'fa-download' : 'fa-pause'}"></i></button>` : '';
      const pct = rec.ids.length ? Math.round((kept.length / rec.ids.length) * 100) : 100;
      const tracks = rec.ids.map((id) => {
        const t = byId.get(id) || { title: I18N.t('common.title'), artist: '' }; const sz = sizes.get(id); const here = sizes.has(id);
        return `<li class="off-track"><span class="off-t-main"><span class="off-t-title">${esc(t.title)}</span><span class="off-t-sub">${esc(t.artist || '')}</span></span>
          <span class="off-t-size">${sz != null ? fmtBytes(sz) : ''}</span>
          <i class="fa-solid ${here ? 'fa-circle-check is-ok' : 'fa-clock'}" title="${here ? I18N.t('player.on_this_device_2') : I18N.t('player.not_downloaded_yet')}"></i></li>`;
      }).join('');
      return `<section class="off-pl${offOpen.has(pid) ? ' is-open' : ''}" data-off-pl="${esc(pid)}">
        <div class="off-head">
          <a class="off-cover" data-go href="${pid === POD_PID ? '/player/podcasts' : `/player/playlist/${enc(pid)}`}">${cover}</a>
          <button type="button" class="off-info" data-off-toggle aria-expanded="${offOpen.has(pid)}">
            <span class="off-title">${esc(rec.title)}</span>
            <span class="off-sub">${I18N.n('common.count_titles', kept.length)}${kept.length !== rec.ids.length ? I18N.t('common.out_of_x', rec.ids.length) : ''} · ${sizes.partial ? "…" : fmtBytes(bytes)}${Lib.list.length > 1 && rec.profileName ? ` · ${esc(rec.profileName)}` : ''}</span>
            <span class="off-state">${esc(state)}</span>
            ${pct < 100 ? `<span class="off-bar"><span style="width:${pct}%"></span></span>` : ''}
          </button>
          ${pauseBtn}<button type="button" class="btn-icon" data-off-play aria-label="${I18N.ta('player.play_x_2', esc(rec.title))}" title="${I18N.ta('player.play_3')}"${kept.length ? '' : ' disabled'}><i class="fa-solid fa-play"></i></button>
          <button type="button" class="btn-icon" data-off-remove aria-label="${I18N.ta('player.remove_x_from_this_device', esc(rec.title))}" title="${I18N.ta('player.remove_from_this_device')}"><i class="fa-solid fa-trash-can"></i></button>
          <button type="button" class="btn-icon off-chev" data-off-toggle aria-label="${I18N.ta('player.view_the_tracks')}" title="${I18N.ta('player.view_the_tracks')}"><i class="fa-solid fa-chevron-down"></i></button>
        </div>
        <ol class="off-tracks">${tracks}</ol>
      </section>`;
    }).join('');
    view.innerHTML = `<h1 class="page">${I18N.t('player.on_this_device_2')}</h1>
      <div class="off-total">
        <div><b>${sizes.partial ? "…" : fmtBytes(total)}</b><span>${I18N.n('common.count_playlists', lists.length)} · ${I18N.n('common.count_titles', sizes.size)}</span></div>
        ${free != null ? `<div><b>${fmtBytes(free)}</b><span>${I18N.t('player.still_available_to_the_browser')}</span></div>` : ''}
        ${lists.length ? `<button type="button" class="chip" data-off-clear><i class="fa-solid fa-trash-can"></i> ${I18N.t('player.remove_all')}</button>` : ''}
      </div>
      ${lists.length ? `${rows}<p class="set-note off-note">${I18N.t('player.a_track_in_several_playlists_is')}</p>`
        : `<p class="empty">${I18N.t('player.no_music_on_this_device_on')}</p>`}`;
    if (!offEst.busy && Date.now() - offEst.at > 30000) { // place libre : relue au plus toutes les 30 s
      offEst.busy = true;
      Promise.resolve(navigator.storage && navigator.storage.estimate ? navigator.storage.estimate().catch(() => null) : null).then((e) => {
        const first = offEst.value == null; offEst = { value: e, at: Date.now(), busy: false };
        if (first && e && location.pathname === '/player/offline') offRefresh();
      });
    }
    const jobs = [];
    const once = (k, job) => { if (!offTried.has(k)) { offTried.add(k); jobs.push(job()); } };
    // Premier relevé sur cet appareil : la liste des morceaux d'abord (une seule lecture), puis leurs tailles
    if (sizes.partial) { once('quick', () => Offline.sizes({ quick: true }).then(() => { if (location.pathname === '/player/offline') offRefresh(); })); once('sizes', () => Offline.sizes()); }
    lists.forEach(([pid], k) => { if (!datas[k]) once(`pl:${pid}`, () => Offline.saved(pid)); });
    if (jobs.length) Promise.all(jobs.map((j) => j.catch(() => null))).then(() => { if (location.pathname === '/player/offline') offRefresh(); });
  }
  view.addEventListener('click', async (e) => {
    const sec = e.target.closest('[data-off-pl]');
    if (e.target.closest('[data-off-clear]')) {
      if (!await askConfirm(`${I18N.t('player.remove_all_offline_music_from_this')}<br><span class="muted">${I18N.t('player.the_playlists_stay_on_the_server')}</span>`, I18N.t('player.remove_all'))) return;
      await Offline.clear().catch(() => {}); toast(I18N.t('player.offline_music_removed_from_this_device')); render(false); return;
    }
    if (!sec) return;
    const pid = sec.dataset.offPl;
    if (e.target.closest('[data-off-pause]')) {
      if (Offline.paused(pid)) { Offline.resume(pid); toast(I18N.t('player.download_resumed')); } else { Offline.pause(pid); toast(I18N.t('player.download_paused')); }
      viewOffline(renderSeq, true).catch(() => {});
      return;
    }
    if (e.target.closest('[data-off-toggle]')) {
      const open = !sec.classList.contains('is-open');
      sec.classList.toggle('is-open', open); if (open) offOpen.add(pid); else offOpen.delete(pid);
      $$('[data-off-toggle]', sec).forEach((b) => b.setAttribute('aria-expanded', String(open)));
      return;
    }
    if (e.target.closest('[data-off-play]')) {
      const d = await Offline.saved(pid).catch(() => null); if (!d) return;
      const sizes = await Offline.sizes();
      const tracks = d.tracks.filter((t) => sizes.has(t.id));
      if (tracks.length) playList(tracks, 0, { source: { label: d.playlist.title, href: `/player/playlist/${enc(pid)}` } });
      return;
    }
    if (e.target.closest('[data-off-remove]')) {
      const rec = Offline.all()[pid];
      if (!await askConfirm(`${I18N.t('common.remove')} <b>${esc(rec ? rec.title : 'cette playlist')}</b> ${I18N.t('player.from_this_device')}<br><span class="muted">${I18N.t('player.its_tracks_will_no_longer_be')}</span>`, I18N.t('common.remove'))) return;
      await Offline.disable(pid); toast(I18N.t('player.playlist_removed_from_this_device')); render(false);
    }
  });
  // Avancement d'un téléchargement : les chiffres de la page se mettent à jour sur place, au plus une fois par seconde
  // et jamais deux mises à jour à la fois (une mise à jour qui en annulait une autre laissait la page bloquée sur le
  // squelette de chargement). La position dans la page et les playlists dépliées sont gardées.
  let offPaint = 0; let offBusy = false; let offAgain = false;
  const offRefresh = async () => {
    if (offBusy) { offAgain = true; return; }
    offBusy = true;
    try { if (location.pathname === '/player/offline' && view.querySelector('.off-total')) await viewOffline(renderSeq, true); } catch { /* la prochaine fois */ }
    offBusy = false;
    if (offAgain) { offAgain = false; schedOff(); }
  };
  const schedOff = () => { if (!offPaint) offPaint = setTimeout(() => { offPaint = 0; offRefresh(); }, 1000); };
  document.addEventListener('offline-progress', () => { if (location.pathname === '/player/offline') schedOff(); });

  // Colonne de gauche : « Playlists » réduit ou rouvre la liste
  function setSideOpen(open) {
    $('#side-pl-toggle').setAttribute('aria-expanded', String(open));
    $('#side-playlists').hidden = !open;
    store.set('side-playlists', open);
  }
  $('#side-pl-toggle').addEventListener('click', () => setSideOpen($('#side-playlists').hidden));
  setSideOpen(store.get('side-playlists', true));

  let lastSideLists = [];
  // Tri de la liste de gauche (gardé sur cet appareil) : modifiées récemment d'abord, ou de A à Z
  const sideSort = () => (store.get('side-sort', 'recent') === 'name' ? 'name' : 'recent');
  function paintSideSort() {
    const b = $('#side-pl-sort'); if (!b) return;
    const name = sideSort() === 'name';
    const label = name ? I18N.t('player.sort_a_to_z_click_for') : I18N.t('player.sort_recently_changed_click_for_a');
    b.innerHTML = `<i class="fa-solid ${name ? 'fa-arrow-down-a-z' : 'fa-clock-rotate-left'}"></i>`;
    b.title = label; b.setAttribute('aria-label', label);
  }
  $('#side-pl-sort').addEventListener('click', () => {
    store.set('side-sort', sideSort() === 'name' ? 'recent' : 'name');
    renderSidePlaylists();
    toast(sideSort() === 'name' ? I18N.t('player.playlists_sorted_a_to_z') : I18N.t('player.playlists_sorted_by_recent_changes'));
  });
  /** Vignette d'une playlist dans la colonne de gauche : sa pochette (mosaïque du serveur), un cœur pour les titres aimés. */
  // « Titres aimés » : son nom suit la langue (le serveur la renomme) ; reconnue sous son nom français ou traduit
  const LIKED_NAMES = new Set(['titres aimes', fold(tx('player.liked_tracks'))]);
  const isLikedList = (p) => LIKED_NAMES.has(fold(p.title));
  const sideThumb = (p) => (isLikedList(p) ? '<span class="side-thumb is-liked"><i class="fa-solid fa-heart"></i></span>'
    : `<span class="side-thumb">${p.art ? imgHtml(p.art, p.title, 'fa-list', false) : phHtml(p.title, 'fa-list')}</span>`);
  function renderSidePlaylists(lists) {
    if (lists) lastSideLists = lists;
    const drafts = DRAFTS.map((d) => `<div class="side-draft" title="${I18N.ta('player.empty_add_a_track_to_it')}"><i class="fa-solid fa-list"></i><span>${esc(d)}</span><em>vide</em>
      <button type="button" data-draft-rm="${esc(d)}" aria-label="${I18N.ta('common.give_up_x', esc(d))}" title="${I18N.ta('common.give_up')}"><i class="fa-solid fa-xmark"></i></button></div>`).join('');
    paintSideSort();
    const byName = (a, b) => String(a.title || '').localeCompare(String(b.title || ''), 'fr', { sensitivity: 'base', numeric: true });
    const order = sideSort() === 'name' ? byName : (a, b) => (b.touchedAt || 0) - (a.touchedAt || 0) || (b.updatedAt || 0) - (a.updatedAt || 0) || byName(a, b);
    const sorted = lastSideLists.slice().sort((a, b) => (isLikedList(b) - isLikedList(a)) || order(a, b)); // « Titres aimés » toujours en tête
    $('#side-playlists').innerHTML = drafts + sorted.map((p) => `<a data-go href="/player/playlist/${enc(p.id)}" title="${esc(p.title)}">${sideThumb(p)}<span>${esc(p.title)}</span></a>`).join('')
      || `<p class="muted" style="padding:0 12px;font-size:13px">${I18N.t('player.no_playlists')}</p>`;
    markCurrent();
  }

  // --- Nouvelle playlist (colonne de gauche, Bibliothèque › Playlists) ---
  // Le serveur n'accepte pas de playlist vide (Plex) : elle est préparée ici, puis créée sur le serveur
  // quand on y ajoute un premier titre (« … » › Ajouter à une playlist). Elle n'existe que dans cette page d'ici là.
  // Gardées pour l'onglet (sessionStorage) : elles survivent à un rechargement, pas à la fermeture de l'onglet
  const DRAFTS = (() => { try { const v = JSON.parse(sessionStorage.getItem('player-drafts') || '[]'); return Array.isArray(v) ? v.filter((x) => typeof x === 'string') : []; } catch (e) { return []; } })();
  const saveDrafts = () => { try { sessionStorage.setItem('player-drafts', JSON.stringify(DRAFTS)); } catch (e) { /* rien */ } };
  function askName() {
    const el = $('#confirm');
    el.innerHTML = `<form data-name-form><p id="confirm-text" style="margin-bottom:12px"><b>${I18N.t('common.new_playlist')}</b></p>
      <input type="text" class="name-input" maxlength="120" placeholder="${I18N.ta('player.playlist_name')}" autocomplete="off" aria-label="${I18N.ta('player.playlist_name')}" required>
      <p class="name-error" hidden></p>
      <div class="confirm-actions"><button type="button" class="chip" data-confirm="0">${I18N.t('common.cancel')}</button><button type="submit" class="btn-accent">${I18N.t('common.create')}</button></div></form>`;
    el.hidden = false; $('#sheet-bg').hidden = false;
    const input = $('.name-input', el); input.focus();
    return new Promise((resolve) => {
      confirmResolve = (ok) => resolve(ok ? input.value.trim().replace(/\s+/g, ' ') : null);
      $('[data-name-form]', el).addEventListener('submit', (e) => {
        e.preventDefault();
        const name = input.value.trim().replace(/\s+/g, ' ');
        if (!name) return;
        const names = [...(PL.list || (homeData ? homeData.playlists : [])).map((p) => p.title), ...DRAFTS];
        const taken = names.find((x) => x.toLocaleLowerCase('fr') === name.toLocaleLowerCase('fr'));
        if (taken) { const er = $('.name-error', el); er.textContent = `${I18N.t('common.a_playlist_x_already_exists', taken)}`; er.hidden = false; input.focus(); return; }
        closeConfirm(true);
      });
      input.addEventListener('input', () => { $('.name-error', el).hidden = true; });
    });
  }
  async function newPlaylist() {
    const name = await askName();
    if (!name) return;
    DRAFTS.unshift(name); saveDrafts();
    setSideOpen(true); renderSidePlaylists();
    if (location.pathname === '/player/library' && /tab=playlists/.test(location.search)) render(false);
    toast(`${I18N.t('player.x_is_ready_add_a_track', name)}`);
  }
  document.addEventListener('click', (e) => {
    const add = e.target.closest('.side-add[data-new-playlist]');
    if (add) { // « + » de la colonne de gauche : playlist vide, ou playlist sur mesure
      setTimeout(() => openMenu(add, [
        { icon: 'fa-plus', label: I18N.t('player.create_a_playlist'), run: newPlaylist },
        { icon: 'fa-wand-magic-sparkles', label: I18N.t('player.custom_playlist'), href: '/player/custom' }
      ]), 0);
      return;
    }
    if (e.target.closest('[data-new-playlist]')) { newPlaylist(); return; }
    const rm = e.target.closest('[data-draft-rm]');
    if (rm) { const k = DRAFTS.indexOf(rm.dataset.draftRm); if (k >= 0) DRAFTS.splice(k, 1); saveDrafts(); renderSidePlaylists(); if (/tab=playlists/.test(location.search)) render(false); }
  });

  // --- Lancer un album, un artiste ou une playlist depuis une carte ---
  async function tracksOf(kind, id) {
    if (kind === 'album') { const d = await api(`/api/player/album?id=${enc(id)}`); return { tracks: d.tracks.map((t) => ({ ...t, album: t.album || d.album.title, albumId: t.albumId || d.album.id, art: t.art || d.album.art })), source: { label: d.album.title, href: `/player/album/${enc(id)}` } }; }
    if (kind === 'playlist') { const d = await api(`/api/player/playlist?id=${enc(id)}`).catch(async (err) => { const k = await Offline.saved(id).catch(() => null); if (!k) throw err; return k; }); return { tracks: PlSort.apply(d.tracks, PlSort.get(id)), source: { label: d.playlist.title, href: `/player/playlist/${enc(id)}` } }; }
    // Artiste : tous ses albums, du plus récent au plus ancien (15 albums au plus)
    const d = await api(`/api/player/artist?id=${enc(id)}`);
    const lists = await Promise.all(d.albums.slice(0, 15).map((al) => api(`/api/player/album?id=${enc(al.id)}`).then((x) => x.tracks.map((t) => ({ ...t, album: t.album || x.album.title, albumId: t.albumId || x.album.id, art: t.art || x.album.art }))).catch(() => [])));
    return { tracks: lists.flat(), source: { label: d.artist.name, href: `/player/artist/${enc(id)}` } };
  }
  /** from : morceau par lequel commencer (carte d'un titre). */
  async function playCollection(kind, id, shuffle = null, from = '') {
    const href = `/player/${kind}/${enc(id)}`;
    if (shuffle === null && (from ? current() && String(current().id) === String(from) : playingFrom(href))) { toggle('page_button'); return; }
    try {
      const { tracks, source } = await tracksOf(kind, id);
      if (!tracks.length) { toast(I18N.t('player.nothing_to_play_here')); return; }
      playList(tracks, Math.max(0, from ? tracks.findIndex((t) => String(t.id) === String(from)) : 0), { source, shuffle });
    } catch (err) { toast(err.message); }
  }

  /** Menu « … » d'une carte : lire tout ensuite, ou l'ajouter à la fin de la file. */
  function collectionMenu(btn, card, extra = []) {
    const [kind, id] = card.dataset.playAlbum ? ['album', card.dataset.playAlbum] : card.dataset.playArtist ? ['artist', card.dataset.playArtist] : ['playlist', card.dataset.playPlaylist];
    const add = (fn) => async () => {
      try { const { tracks } = await tracksOf(kind, id); if (tracks.length) fn(tracks); else toast(I18N.t('player.nothing_to_play_here')); } catch (err) { toast(err.message); }
    };
    btn.setAttribute('aria-expanded', 'true');
    const name = card.querySelector('.card-title') ? card.querySelector('.card-title').textContent : '';
    openMenu(btn, withExtra([
      { icon: 'fa-forward', label: I18N.t('player.play_after_the_current_track'), run: add(playNext) },
      { icon: 'fa-list-ul', label: I18N.t('player.add_to_the_end_of_the'), run: add(addToQueue) },
      { icon: 'fa-shuffle', label: I18N.t('player.shuffle'), run: () => playCollection(kind, id, true) },
      ...(kind === 'artist' ? [{ icon: 'fa-tower-broadcast', label: I18N.t('player.start_a_radio'), run: () => artistRadio(id, name) }, { icon: 'fa-pen', label: I18N.t('player.rename_artist'), run: () => TagEdit.renameArtist(id, name) }] : []),
      { icon: 'fa-plus', label: I18N.t('player.add_to_a_playlist'), run: add((tracks) => openPlaylistPop(btn, tracks, name)) },
      ...(kind === 'playlist' ? [{ icon: 'fa-trash-can', label: I18N.t('player.delete_the_playlist'), danger: true, run: () => deletePlaylist(id, name) }] : []),
      ...(kind === 'album' ? [{ icon: 'fa-pen', label: I18N.t('player.tag_edit_album'), run: async () => {
        try {
          const d = await api(`/api/player/album?id=${enc(id)}`);
          TagEdit.open('album', id, null, { album: d.album.title || '', albumArtist: d.album.artist || '', year: d.album.year || '', genre: (d.album.genres || [])[0] || d.album.genre || '' });
        } catch (err) { toast(err.message); }
      } },
        { icon: 'fa-image', label: I18N.t('player.change_the_cover'), run: () => changeAlbumCover(id, name) },
        { icon: 'fa-trash-can', label: I18N.t('player.delete_the_album'), danger: true, run: () => deleteFromLibrary('album', id, name) }] : [])
    ], extra));
  }

  /**
   * « Changer la pochette » d'un album : image choisie (photo comprise), réduite à 1500 px en JPEG dans le navigateur,
   * montrée avant l'envoi. Le serveur retrouve le dossier de l'album et la met dans ses fichiers et en cover.jpg
   * (même action que l'outil « Pochettes » : journal et annulation dans les outils).
   */
  function changeAlbumCover(id, name, profile) {
    const input = document.createElement('input');
    input.type = 'file'; input.accept = 'image/*'; input.hidden = true;
    document.body.appendChild(input);
    input.addEventListener('change', async () => {
      const file = input.files && input.files[0]; input.remove();
      if (!file) return;
      let img;
      try { img = await shrinkCover(file); } catch (err) { toast(err.message); return; }
      const small = Math.min(img.w, img.h) < 300 ? `<br><span class="muted">${esc(I18N.t('tools.cover_small_x_x', img.w, img.h))}</span>` : '';
      const ok = await askConfirm(`${esc(I18N.t('tools.cover_set_confirm_x', name || ''))}${small}<br><img src="${img.preview}" alt="" class="cover-preview">`, I18N.t('player.change_the_cover'));
      if (!ok) return;
      try {
        const q = `id=${enc(id)}&profile=${enc(profile || Lib.effective() || '')}`;
        const res = await fetch(`/api/player/album-cover?${q}`, { method: 'POST', headers: { 'Content-Type': 'image/jpeg' }, body: img.blob, credentials: 'same-origin' });
        const json = await res.json().catch(() => ({}));
        if (!res.ok || json.success === false) throw new Error(json.error || json.message || I18N.t('common.error_x', res.status));
        // Tout de suite sur la page ; le serveur de musique la relit dans les minutes qui viennent
        $$('.hero-art img').forEach((el) => { el.src = img.preview; });
        toast(I18N.t('player.cover_sent_soon'));
      } catch (err) { toast(err.message); }
    });
    input.click();
  }
  async function shrinkCover(file) {
    const url = URL.createObjectURL(file);
    try {
      const im = await new Promise((ok, ko) => { const x = new Image(); x.onload = () => ok(x); x.onerror = () => ko(new Error(I18N.t('tools.cover_image_unreadable'))); x.src = url; });
      const k = Math.min(1, 1500 / Math.max(im.naturalWidth, im.naturalHeight));
      const c = document.createElement('canvas');
      c.width = Math.max(1, Math.round(im.naturalWidth * k)); c.height = Math.max(1, Math.round(im.naturalHeight * k));
      const g = c.getContext('2d'); g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height); g.drawImage(im, 0, 0, c.width, c.height);
      const blob = await new Promise((ok) => c.toBlob(ok, 'image/jpeg', 0.9));
      if (!blob) throw new Error(I18N.t('tools.cover_image_unreadable'));
      return { blob, w: c.width, h: c.height, preview: c.toDataURL('image/jpeg', 0.7) };
    } finally { URL.revokeObjectURL(url); }
  }

  // Clics dans les vues
  view.addEventListener('click', (e) => {
    // « … » d'une carte (album, artiste, playlist) : l'ajouter à la file d'attente
    const cardMore = e.target.closest('[data-card-more]');
    if (cardMore) { e.stopPropagation(); collectionMenu(cardMore, cardMore.closest('.card')); return; }
    const more = e.target.closest('[data-more]');
    if (more) { e.stopPropagation(); const t = pageTracksFor(more)[Number(more.dataset.more)]; if (t) trackMenu(more, t); return; }
    const playBtn = e.target.closest('.card-play');
    const card = e.target.closest('.card');
    const rc = e.target.closest('[data-recap-close]');
    if (rc) { store.set(`recap-closed-${rc.dataset.recapClose}`, true); rc.closest('.recap-banner').remove(); toast(I18N.t('player.your_recap_stays_available_in_your')); return; }
    const radioBtn = e.target.closest('[data-artist-radio]');
    if (radioBtn) { artistRadio(radioBtn.dataset.artistRadio, radioBtn.dataset.artistName); return; }
    const mixMore = e.target.closest('[data-mix-more]');
    if (mixMore && card) { e.stopPropagation(); mixMenu(mixMore, card.dataset.playMix, card.dataset.mixTitle, card.dataset.mixCustom === '1'); return; }
    if (card && card.dataset.playMix) { e.stopPropagation(); playMix(card.dataset.playMix, card.dataset.mixTitle); return; }
    if (playBtn && card) {
      e.stopPropagation();
      if (card.dataset.playAlbum) playCollection('album', card.dataset.playAlbum, null, card.dataset.playFrom);
      else if (card.dataset.playArtist) playCollection('artist', card.dataset.playArtist);
      else if (card.dataset.playPlaylist) playCollection('playlist', card.dataset.playPlaylist);
      else if (card.dataset.playTrack !== undefined) playList(pageTracks, Number(card.dataset.playTrack), { source: pageSource });
      return;
    }
    if (card && card.dataset.playTrack !== undefined && !e.target.closest('[data-more], a')) { playList(pageTracks, Number(card.dataset.playTrack), { source: pageSource }); return; }
    if (card && !e.target.closest('a') && card.dataset.href) { go(card.dataset.href); return; }
    const row = e.target.closest('.trow');
    if (row && row.classList.contains('is-missing')) { // morceau qu'on n'a pas : extrait (ses boutons gardent leur rôle)
      if (!e.target.closest('.dl-cell, a') && missingPreview) { const k = Number(row.dataset.miss); const get = missingPreview; Preview.toggle(row, () => get(k)); }
      return;
    }
    if (row && !e.target.closest('a')) {
      const list = pageTracksFor(row); const i = Number(row.dataset.i);
      const t = list[i];
      if (current() && t && current().id === t.id && P.source && pageSource && P.source.href === pageSource.href) { toggle('page_button'); return; }
      // Le titre cliqué d'abord (l'aléatoire, s'il est actif, mélange seulement la suite) : ne pas passer shuffle: true,
      // qui tire le premier titre au hasard quand on clique sur le n° 1 (réservé au bouton « Lecture aléatoire »)
      playList(list, i, { source: pageSource });
      return;
    }
    const pageBtn = e.target.closest('[data-play-page]');
    if (pageBtn) {
      if (playingFrom(pageBtn.dataset.playPage)) { toggle('page_button'); return; }
      const m = pageBtn.dataset.playPage.match(/^\/player\/(album|artist|playlist)\/(.+)$/);
      if (m && m[1] === 'artist') playCollection('artist', decodeURIComponent(m[2]));
      else playList(pageTracks, 0, { source: pageSource });
      return;
    }
    if (e.target.closest('[data-page-shuffle]')) {
      const m = (pageSource && pageSource.href.match(/^\/player\/artiste\/(.+)$/));
      if (m) playCollection('artist', decodeURIComponent(m[1]), true);
      else playList(pageTracks, 0, { source: pageSource, shuffle: true });
      return;
    }
    const pm = e.target.closest('[data-page-more]');
    if (pm) {
      const pid = location.pathname.startsWith('/player/playlist/') ? decodeURIComponent(location.pathname.split('/').pop()) : null;
      openMenu(pm, [
        ...(pageTracks.length ? [{ icon: 'fa-forward', label: I18N.t('player.play_after_the_current_track'), run: () => playNext(pageTracks) },
          { icon: 'fa-list-ul', label: I18N.t('player.add_to_the_end_of_the'), run: () => addToQueue(pageTracks) },
          { icon: 'fa-plus', label: I18N.t('player.add_to_a_playlist'), run: () => openPlaylistPop(pm, pageTracks, pageSource ? pageSource.label : '') }] : []),
        ...(pid ? [{ icon: 'fa-trash-can', label: I18N.t('player.delete_the_playlist'), danger: true, run: () => deletePlaylist(pid, pageSource ? pageSource.label : '') }] : []),
        ...(/^\/player\/album\/[^/]+$/.test(location.pathname) ? [{ icon: 'fa-image', label: I18N.t('player.change_the_cover'), run: () => changeAlbumCover(decodeURIComponent(location.pathname.split('/').pop()), pageSource ? pageSource.label : '') }] : []),
        ...(/^\/player\/album\/[^/]+$/.test(location.pathname) ? [{ icon: 'fa-trash-can', label: I18N.t('player.delete_the_album'), danger: true, run: () => deleteFromLibrary('album', decodeURIComponent(location.pathname.split('/').pop()), pageSource ? pageSource.label : '') }] : [])
      ]);
      return;
    }
    const rs = e.target.closest('[data-rs]');
    if (rs) { const input = $('#q'); input.value = rs.dataset.rs; input.dispatchEvent(new Event('input')); return; }
    if (e.target.closest('[data-rs-clear]')) { e.preventDefault(); store.set('recent-searches', []); lastQuery = null; runSearch('', renderSeq); }
  });
  /** Titres d'une ligne : ceux de la liste « Tous les titres » ou des 4 premiers (recherche), sinon ceux de la page. */
  /** Une section peut avoir sa propre liste (data-own-tracks) : ses lignes se lisent entre elles, à part des titres de la page. */
  const ownTracks = new WeakMap();
  function pageTracksFor(el) { const own = el && el.closest && el.closest('[data-own-tracks]'); return (own && ownTracks.get(own)) || pageTracks; }

  // ===========================================================================
  // NAVIGATION
  // ===========================================================================
  let cleanup = null;
  const scrolls = new Map();
  function go(url, { replace = false, keepFocus = false } = {}) {
    scrolls.set(location.pathname + location.search, $('#main').scrollTop);
    if (url === location.pathname + location.search && !replace) { $('#main').scrollTo({ top: 0, behavior: 'smooth' }); return; }
    if (replace) history.replaceState({}, '', url); else history.pushState({}, '', url);
    const scroll = keepFocus ? $('#main').scrollTop : 0;
    render(false).then(() => {
      if (!keepFocus) return;
      const el = $('#lib-q'); if (el) { el.focus(); el.setSelectionRange(el.value.length, el.value.length); }
      $('#main').scrollTop = Math.min(scroll, 120);
    });
  }
  document.addEventListener('click', (e) => {
    const a = e.target.closest('a[data-go]');
    if (!a || e.ctrlKey || e.metaKey || e.shiftKey || e.button !== 0) return;
    const href = a.getAttribute('href');
    if (!href || !href.startsWith('/player')) return;
    e.preventDefault();
    closeMenu(); openNowPlaying(false);
    if (window.matchMedia('(max-width: 1200px)').matches) openQueue(false);
    go(href, { replace: a.hasAttribute('data-replace') });
  });
  /**
   * Album ou artiste demandé un peu avant le clic : au survol (souris, 60 ms) ou dès que le doigt se pose. Sa page est alors
   * souvent prête quand elle s'ouvre. Pas les playlists (déjà leur propre départ rapide), ni avec l'économie de données.
   */
  const PREFETCH = { album: (id) => `/api/player/album?id=${enc(id)}`, artist: (id) => `/api/player/artist?id=${enc(id)}` };
  let hoverTimer = null; let hovered = null;
  function linkApi(target) {
    const el = target.closest && target.closest('a[data-go], [data-href]');
    const m = el && /^\/player\/(album|artist)\/([^/?]+)$/.exec(el.getAttribute('href') || el.dataset.href || '');
    return m && !el.closest('.is-missing') ? { el, kind: m[1], url: PREFETCH[m[1]](decodeURIComponent(m[2])) } : null;
  }
  const mayPrefetch = () => !(navigator.connection && navigator.connection.saveData);
  document.addEventListener('pointerover', (e) => {
    if (e.pointerType !== 'mouse') return;
    const l = linkApi(e.target); if ((l && l.el) === hovered) return;
    hovered = l && l.el; clearTimeout(hoverTimer);
    if (l && mayPrefetch()) hoverTimer = setTimeout(() => prefetch(l.url), 60);
  }, { passive: true });
  document.addEventListener('pointerdown', (e) => { const l = linkApi(e.target); if (l && !e.button && mayPrefetch()) prefetch(l.url); }, { passive: true, capture: true });
  window.addEventListener('popstate', () => render(true));
  $('#nav-back').addEventListener('click', () => { if (history.length > 1) history.back(); else go('/player'); });

  /** Source retenue avant la 2.1 (file d'attente gardée) : son adresse française devient l'adresse anglaise. */
  function upgradeSource(src) {
    if (src && src.href) { const [pth, qs] = String(src.href).split('?'); const nu = legacyPlayerUrl(pth, qs ? `?${qs}` : ''); if (nu) return { ...src, href: nu }; }
    return src;
  }
  /** « Recommandés pour toi » : calcul varié (depuis la 2.1) ou celui d'avant (réglage, pour comparer). */
  const recoMode = () => (store.get('reco-mode', 'varied') === 'classic' ? 'classic' : 'varied');
  /**
   * Adresses du lecteur en anglais, quelle que soit la langue (depuis la 2.1). Les anciennes adresses françaises
   * restent valables : le serveur les redirige, et le lecteur les remplace lui-même quand il s'ouvre sans réseau.
   * Renvoie la nouvelle adresse, ou null si `pathname` + `search` est déjà à jour.
   * Même table que src/legacyUrls.js (côté serveur).
   */
  const PLAYER_PATHS = { recherche: 'search', bibliotheque: 'library', 'hors-ligne': 'offline', artiste: 'artist', catalogue: 'catalog', statistiques: 'stats', nouveautes: 'new-releases', 'sur-mesure': 'custom', recommandes: 'recommended', diagnostic: 'diagnostics' };
  const LIB_TABS = { titres: 'tracks', artistes: 'artists' };
  function legacyPlayerUrl(pathname, search) {
    const m = /^\/player\/([^/]+)(?:\/([^/]+))?\/?$/.exec(pathname);
    let path = pathname;
    if (m && PLAYER_PATHS[m[1]] && !(m[1] === 'hors-ligne' && m[2])) path = `/player/${PLAYER_PATHS[m[1]]}${m[2] ? `/${m[1] === 'catalogue' && m[2] === 'artiste' ? 'artist' : m[2]}` : ''}`;
    const q = new URLSearchParams(search);
    let changed = path !== pathname;
    if (q.has('onglet')) { const v = q.get('onglet'); q.delete('onglet'); q.set('tab', LIB_TABS[v] || v); changed = true; }
    if (q.has('tri')) { const v = q.get('tri'); q.delete('tri'); q.set('sort', v); changed = true; }
    if (!changed) return null;
    const qs = q.toString();
    return `${path}${qs ? `?${qs}` : ''}`;
  }
  /** `quiet` : même page redessinée avec des données à jour (cache Swr, profil, état de la bibliothèque) : ni squelette,
   *  ni retour en haut. */
  /**
   * Rendu silencieux : une copie figée de la page (même images, déjà affichées) reste par-dessus pendant que la page est
   * refaite dessous ; elle n'est retirée qu'une fois les nouvelles pochettes prêtes (1,5 s au plus). Sans elle, les
   * pochettes recréées apparaissaient un instant vides : la page « clignotait ».
   */
  let ghost = null;
  const dropGhost = () => { if (ghost) { ghost.remove(); ghost = null; } };
  function freezeView() {
    dropGhost();
    if (!view.firstChild || view.offsetHeight < 20) return;
    ghost = view.cloneNode(true);
    ghost.removeAttribute('id'); ghost.querySelectorAll('[id]').forEach((e) => e.removeAttribute('id'));
    ghost.setAttribute('aria-hidden', 'true'); ghost.inert = true;
    Object.assign(ghost.style, { position: 'absolute', top: `${view.offsetTop}px`, left: `${view.offsetLeft}px`, width: `${view.offsetWidth}px`, zIndex: 3, pointerEvents: 'none', background: getComputedStyle($('#main')).backgroundColor || 'var(--bg)' });
    view.after(ghost);
  }
  async function thawView(seq) {
    if (!ghost) return;
    const imgs = [...view.querySelectorAll('img')].filter((i) => !i.complete).slice(0, 60);
    await Promise.race([Promise.all(imgs.map((i) => (i.decode ? i.decode() : Promise.resolve()).catch(() => {}))), new Promise((r) => setTimeout(r, 1500))]);
    if (seq === renderSeq) dropGhost();
  }

  let restoring = false; // ce rendu retrouve la position d'avant (retour, page redessinée)
  async function render(restoreScroll, quiet = false) {
    restoring = Boolean(restoreScroll);
    if (quiet) { scrolls.set(location.pathname + location.search, $('#main').scrollTop); freezeView(); } else dropGhost();
    if (cleanup) { cleanup(); cleanup = null; }
    if (Preview.active()) Preview.stop(); // extrait de la page quittée : arrêté (la lecture en cours reprend)
    missingPreview = null;
    const seq = ++renderSeq;
    quietSeq = quiet ? seq : 0;
    // Ancienne adresse française (favori, lien partagé, page ouverte sans réseau) : remplacée par l'adresse anglaise
    const legacy = legacyPlayerUrl(location.pathname, location.search);
    if (legacy) history.replaceState(history.state, '', legacy + location.hash);
    const path = location.pathname.replace(/\/+$/, '') || '/player';
    const m = path.match(/^\/player(?:\/(search|library|offline|album|artist|playlist|catalog|stats|new-releases|releases|recap|custom|recommended|rediscover|mixes|diagnostics|podcasts|downloads)(?:\/([^/]+))?)?$/);
    const page = m ? (m[1] || 'home') : 'home';
    const nav = { mixes: 'home', releases: 'home', recommended: 'home', rediscover: 'home', home: 'home', search: 'search', library: 'library', offline: 'offline', stats: 'stats', recap: 'stats', custom: 'library', podcasts: 'podcasts', downloads: 'downloads' }[page] || null;
    $$('[data-nav]').forEach((a) => a.classList.toggle('is-active', a.dataset.nav === nav));
    $('#nav-back').style.visibility = page === 'home' || page === 'search' || page === 'library' || page === 'offline' ? 'hidden' : 'visible';
    pageTracks = []; pageSource = null;
    if (!quiet) $('#main').scrollTop = 0;
    view.classList.remove('has-az');
    view.classList.toggle('is-home', page === 'home'); // l'accueil a sa propre taille de cartes (CardSize)
    try {
      const id = m && m[2] ? decodeURIComponent(m[2]) : '';
      // Sans serveur multimédia : explication à la place des pages de la bibliothèque (restent : musique gardée sur
      // l'appareil et Diagnostic)
      if (page !== 'offline' && page !== 'diagnostics' && page !== 'podcasts' && page !== 'downloads' && !(await LibStatus.ready()).hasServer) { viewNoLibrary(); return; }
      if (page === 'home') await viewHome(seq);
      else if (page === 'search') viewSearch(seq);
      else if (page === 'library') await viewLibrary(seq);
      else if (page === 'offline') await viewOffline(seq);
      else if (page === 'album') await viewAlbum(seq, id);
      else if (page === 'artist') await viewArtist(seq, id);
      else if (page === 'catalog' && id === 'artist') await viewCatalogArtist(seq);
      else if (page === 'catalog') await viewCatalogAlbum(seq, id);
      else if (page === 'stats') await viewStats(seq);
      else if (page === 'downloads') await viewDownloads(seq);
      else if (page === 'recap') await viewRecap(seq, id);
      else if (page === 'custom') await viewCustom(seq);
      else if (page === 'recommended') await viewReco(seq);
      else if (page === 'rediscover') await viewRediscover(seq);
      else if (page === 'mixes') await viewMixes(seq);
      else if (page === 'new-releases') await viewNews(seq);
      else if (page === 'releases') await viewReleases(seq);
      else if (page === 'playlist') await viewPlaylist(seq, id);
      else if (page === 'diagnostics') viewDiagnostic(seq);
      else if (page === 'podcasts') await (id ? viewPodcast(seq, id) : viewPodcasts(seq));
    } catch (err) {
      if (seq === renderSeq) { view.classList.add('no-hero'); view.innerHTML = errorHtml(err); }
    }
    if (seq !== renderSeq) return;
    primeHearts(); DlCount.paint();
    if (restoreScroll) { const y = scrolls.get(location.pathname + location.search); if (y) { if (fillTo) fillTo(y); $('#main').scrollTop = y; } }
    onScroll();
    if (quiet) thawView(seq);
  }

  // Barre du haut : opaque dès qu'on a fait défiler (le titre de la page y apparaît)
  function onScroll() { $('#topbar').classList.toggle('is-solid', $('#main').scrollTop > 140 || view.classList.contains('no-hero') && $('#main').scrollTop > 10); }
  $('#main').addEventListener('scroll', onScroll, { passive: true });

  // Thème clair / sombre : le même choix que le reste du site
  // Bouton du thème : Clair → Sombre → Auto → Clair ; le même réglage que ⚙ › Apparence (et que le site, cadenas fermé)
  const THEME_LABEL = { light: ['fa-sun', I18N.t('common.light')], dark: ['fa-moon', I18N.t('common.dark')], auto: ['fa-clock', I18N.t('common.auto_by_time_of_day')] };
  const THEME_NEXT = { light: 'dark', dark: 'auto', auto: 'light' };
  const AUTO_ICON = '<span class="ico-auto" aria-hidden="true"><i class="fa-solid fa-palette"></i><i class="fa-solid fa-clock"></i></span>'; // palette + horloge (css/theme.css)
  function paintThemeBtn() {
    const c = ThemeMode.choice(); const b = $('#theme-btn');
    const label = `${I18N.t('common.theme_x_click_for_x', THEME_LABEL[c][1], THEME_LABEL[THEME_NEXT[c]][1])}`;
    b.innerHTML = c === 'auto' ? AUTO_ICON : `<i class="fa-solid ${THEME_LABEL[c][0]}"></i>`; b.title = label; b.setAttribute('aria-label', label);
  }
  $('#theme-btn').addEventListener('click', () => { ThemeMode.cycle(); updateThemeColor(); });
  window.addEventListener('thememodechange', () => { paintThemeBtn(); if (!$('#settings').hidden) paintLook(); });
  paintThemeBtn();
  // Passage automatique selon l'heure (en fondu) : couleur de la barre du navigateur après le fondu
  window.addEventListener('themechange', (e) => setTimeout(updateThemeColor, e.detail && e.detail.fade ? ThemeMode.FADE_MS : 0));
  function updateThemeColor() {
    const bg = getComputedStyle(document.documentElement).getPropertyValue('--n-950').trim().split(/\s+/).join(',');
    if (bg) $('meta[name="theme-color"]').setAttribute('content', `rgb(${bg})`);
  }

  // Réglages du lecteur : pochettes gardées sur cet appareil (par le service worker)
  const ART_CACHE = 'lecteur-pochettes-2'; // même nom que dans sw.js
  async function deviceArtCount() { try { return (await (await caches.open(ART_CACHE)).keys()).length; } catch (e) { return null; } }
  // --- Fenêtre « Réglages du lecteur » (⚙) --------------------------------------------------------------------
  // Apparence : le même thème que le site (enregistré sur le serveur, comme dans Réglages › Apparence : choisi ici ou
  // là-bas, c'est le même) et le mode clair / sombre de cet appareil. Cache : pochettes de la bibliothèque gardées sur
  // le serveur (préchargement) et sur cet appareil.
  let settingsTimer = null;
  const fmtBytes = (n) => (n >= 1e9 ? `${I18N.t('common.x_gb', (n / 1e9).toFixed(1))}` : n >= 1e6 ? `${I18N.t('common.x_mb', (n / 1e6).toFixed(1))}` : `${I18N.t('common.x_kb', Math.round(n / 1e3))}`);
  function closeSettings() { clearTimeout(settingsTimer); clearTimeout(aiSetTimer); $('#settings').hidden = true; if (!pop && !confirmResolve) $('#sheet-bg').hidden = true; }
  // --- Menu des rubriques (haut de la fenêtre, collé en haut quand on défile) -----------------------------------------
  function jumpTo(sec, smooth = true) {
    const box = $('#settings'); const nav = $('#set-nav'); const head = $('.set-head', box);
    const top = sec.getBoundingClientRect().top - box.getBoundingClientRect().top + box.scrollTop - (nav ? nav.offsetHeight : 0) - (head && getComputedStyle(head).position === 'sticky' ? head.offsetHeight : 0) - 4;
    box.scrollTo({ top: Math.max(0, top), behavior: smooth && !matchMedia('(prefers-reduced-motion: reduce)').matches ? 'smooth' : 'auto' });
  }
  function paintSetNav() {
    const nav = $('#set-nav'); const box = $('#settings'); if (!nav) return;
    const secs = $$('.set-sec[data-nav]', box);
    nav.innerHTML = secs.map((s) => `<button type="button" class="set-nav-b" data-jump="${esc(s.id)}">${esc(s.dataset.nav)}</button>`).join('');
    const mark = () => {
      const limit = nav.getBoundingClientRect().bottom + 24;
      let cur = secs[0];
      for (const s of secs) if (s.getBoundingClientRect().top <= limit) cur = s;
      if (box.scrollTop + box.clientHeight >= box.scrollHeight - 4) cur = secs[secs.length - 1]; // tout en bas : la dernière
      $$('.set-nav-b', nav).forEach((b) => b.classList.toggle('is-on', b.dataset.jump === cur.id));
    };
    box.onscroll = () => requestAnimationFrame(mark);
    nav.onclick = (e) => { const b = e.target.closest('[data-jump]'); if (b) jumpTo(document.getElementById(b.dataset.jump)); };
    mark();
  }

  // --- Égaliseur (⚙) : courbe et 10 poignées à faire glisser ----------------------------------------------------------
  const fmtHz = (f) => (f >= 1000 ? `${f / 1000}k` : String(f));
  function paintEq() {
    const box = $('#set-eq'); if (!box) return;
    if (!EQ.supported) { box.innerHTML = `<p class="set-note">${I18N.t('player.eq_not_available')}</p>`; return; }
    const s = EQ.state; const isCustom = s.preset.startsWith('c:'); const mod = EQ.modified();
    const opt = (id, name) => `<option value="${esc(id)}"${!mod && s.preset === id ? ' selected' : ''}>${esc(name)}</option>`;
    box.innerHTML = `
      <div class="set-row"><div><b>${I18N.t('player.eq_on')}</b><div class="set-note">${I18N.t('player.eq_note')}</div></div>
        <label class="switch"><input type="checkbox" role="switch" id="eq-on" ${s.on ? 'checked' : ''}><span class="switch-track"><span class="switch-knob"></span></span></label></div>
      <div class="peq${s.on ? '' : ' is-off'}">
        <div class="peq-bar">
          <select class="set-select" id="eq-preset" aria-label="${I18N.ta('player.eq_preset')}">
            ${mod ? `<option value="" selected>${esc(I18N.t('player.eq_modified_x', EQ.nameOf(s.preset)))}</option>` : ''}
            <optgroup label="${I18N.ta('player.eq_presets')}">${Object.keys(EQ.BUILTIN).map((id) => opt(id, EQ.nameOf(id))).join('')}</optgroup>
            ${EQ.custom.length ? `<optgroup label="${I18N.ta('player.eq_my_presets')}">${EQ.custom.map((c) => opt(`c:${c.id}`, c.name)).join('')}</optgroup>` : ''}
          </select>
          <span class="peq-acts">
            ${isCustom && mod ? `<button type="button" class="chip" data-eq="update">${I18N.t('common.save')}</button>` : ''}
            ${mod || isCustom ? `<button type="button" class="chip" data-eq="saveas">${I18N.t('player.eq_save_as')}</button>` : ''}
            ${isCustom ? `<button type="button" class="round sm" data-eq="rename" title="${I18N.ta('player.eq_rename')}" aria-label="${I18N.ta('player.eq_rename')}"><i class="fa-solid fa-pen"></i></button>
              <button type="button" class="round sm" data-eq="delete" title="${I18N.ta('player.eq_delete')}" aria-label="${I18N.ta('player.eq_delete')}"><i class="fa-solid fa-trash-can"></i></button>` : ''}
          </span>
        </div>
        <form class="peq-form" id="eq-form" hidden><input type="text" id="eq-name" maxlength="40" autocomplete="off" placeholder="${I18N.ta('player.eq_name')}" aria-label="${I18N.ta('player.eq_name')}">
          <button type="submit" class="chip is-on">${I18N.t('common.ok')}</button><button type="button" class="chip" data-eq="cancel">${I18N.t('common.cancel')}</button></form>
        <div class="peq-graph" id="eq-graph"><canvas></canvas>
          ${EQ.FREQS.map((f, i) => `<button type="button" class="peq-h" data-i="${i}" role="slider" aria-valuemin="${-EQ.MAX}" aria-valuemax="${EQ.MAX}" aria-label="${esc(fmtHz(f))} Hz"><span class="peq-v"></span></button>`).join('')}
        </div>
        <div class="peq-freqs">${EQ.FREQS.map((f) => `<span style="left:${(eqX(f) * 100).toFixed(2)}%">${fmtHz(f)}</span>`).join('')}</div>
        <p class="set-note">${I18N.t('player.eq_help')}</p>
      </div>`;
    drawEq();
  }
  /** Position (0–1) d'une fréquence sur l'axe (échelle logarithmique, poignées aux bords à 4 % près). */
  const eqX = (f) => 0.04 + 0.92 * (Math.log2(f / EQ.FREQS[0]) / Math.log2(EQ.FREQS[EQ.FREQS.length - 1] / EQ.FREQS[0]));
  const RANGE = 15; // dB montrés en haut et en bas
  function drawEq() {
    const g = $('#eq-graph'); if (!g) return;
    const cv = $('canvas', g); const w = g.clientWidth; const h = g.clientHeight; const dpr = window.devicePixelRatio || 1;
    if (!w) return;
    cv.width = w * dpr; cv.height = h * dpr; cv.style.width = `${w}px`; cv.style.height = `${h}px`;
    const c = cv.getContext('2d'); c.scale(dpr, dpr); c.clearRect(0, 0, w, h);
    const cs = getComputedStyle(g); const acc = cs.color; const line = cs.borderTopColor;
    const y = (db) => h / 2 - (Math.max(-RANGE, Math.min(RANGE, db)) / RANGE) * (h / 2 - 10);
    c.strokeStyle = line; c.lineWidth = 1;
    for (const db of [-12, -6, 0, 6, 12]) { c.globalAlpha = db === 0 ? 0.9 : 0.45; c.beginPath(); c.moveTo(0, Math.round(y(db)) + 0.5); c.lineTo(w, Math.round(y(db)) + 0.5); c.stroke(); }
    c.globalAlpha = 1;
    // Courbe : réponse réelle des filtres, de 20 Hz à 20 kHz
    const N = 160; const freqs = Array.from({ length: N }, (_, k) => 20 * (1000 ** (k / (N - 1))));
    const gains = EQ.state.gains; const resp = EQ.response(gains, freqs);
    const xs = freqs.map((f) => Math.max(0, Math.min(1, eqX(f))) * w);
    const grad = c.createLinearGradient(0, 0, 0, h);
    grad.addColorStop(0, acc); grad.addColorStop(0.5, 'transparent'); grad.addColorStop(1, acc);
    c.beginPath(); c.moveTo(xs[0], y(0)); resp.forEach((v, k) => c.lineTo(xs[k], y(v))); c.lineTo(xs[N - 1], y(0)); c.closePath();
    c.globalAlpha = 0.22; c.fillStyle = grad; c.fill(); c.globalAlpha = 1;
    c.beginPath(); resp.forEach((v, k) => (k ? c.lineTo(xs[k], y(v)) : c.moveTo(xs[k], y(v)))); c.strokeStyle = acc; c.lineWidth = 2.5; c.lineJoin = 'round'; c.stroke();
    // Poignées
    $$('.peq-h', g).forEach((b) => {
      const i = Number(b.dataset.i); const v = gains[i];
      b.style.left = `${eqX(EQ.FREQS[i]) * 100}%`; b.style.top = `${y(v)}px`;
      b.setAttribute('aria-valuenow', String(v)); b.setAttribute('aria-valuetext', `${v > 0 ? '+' : ''}${v} dB`);
      $('.peq-v', b).textContent = `${v > 0 ? '+' : ''}${v}`;
    });
  }
  function eqGainFromY(g, clientY) {
    const r = g.getBoundingClientRect(); const h = r.height;
    const db = ((h / 2 - (clientY - r.top)) / (h / 2 - 10)) * RANGE;
    return Math.max(-EQ.MAX, Math.min(EQ.MAX, Math.round(db * 2) / 2));
  }
  let eqDrag = null;
  document.addEventListener('pointerdown', (e) => {
    const b = e.target.closest('.peq-h'); if (!b || !EQ.state.on) return;
    e.preventDefault(); b.setPointerCapture(e.pointerId); b.focus();
    eqDrag = { b, i: Number(b.dataset.i), was: EQ.modified() }; b.classList.add('is-drag');
  });
  document.addEventListener('pointermove', (e) => {
    if (!eqDrag) return;
    const g = $('#eq-graph'); if (!g) return;
    const v = eqGainFromY(g, e.clientY);
    if (v !== EQ.state.gains[eqDrag.i]) { EQ.setGain(eqDrag.i, v); drawEq(); }
  });
  const eqDragEnd = () => { if (!eqDrag) return; eqDrag.b.classList.remove('is-drag'); const changed = eqDrag.was !== EQ.modified(); const i = eqDrag.i; eqDrag = null; if (changed) { paintEq(); const nb = $(`.peq-h[data-i="${i}"]`); if (nb) nb.focus(); } };
  document.addEventListener('pointerup', eqDragEnd); document.addEventListener('pointercancel', eqDragEnd);
  document.addEventListener('dblclick', (e) => { const b = e.target.closest('.peq-h'); if (!b || !EQ.state.on) return; const was = EQ.modified(); EQ.setGain(Number(b.dataset.i), 0); if (was !== EQ.modified()) paintEq(); else drawEq(); });
  document.addEventListener('keydown', (e) => {
    const b = e.target.closest && e.target.closest('.peq-h'); if (!b || !EQ.state.on) return;
    const i = Number(b.dataset.i); const v = EQ.state.gains[i];
    const nv = { ArrowUp: v + 0.5, ArrowRight: v + 0.5, ArrowDown: v - 0.5, ArrowLeft: v - 0.5, PageUp: v + 3, PageDown: v - 3, Home: 0 }[e.key];
    if (nv === undefined) return;
    e.preventDefault(); e.stopPropagation();
    const was = EQ.modified(); EQ.setGain(i, nv);
    if (was !== EQ.modified()) { paintEq(); const nb = $(`.peq-h[data-i="${i}"]`); if (nb) nb.focus(); } else drawEq();
  }, true);
  window.addEventListener('resize', () => { if (!$('#settings').hidden) drawEq(); });
  // Préréglages : choisir, enregistrer, renommer, supprimer
  let eqFormMode = null;
  document.addEventListener('change', (e) => {
    if (e.target.id === 'eq-on') { EQ.setOn(e.target.checked); paintEq(); toast(e.target.checked ? I18N.t('player.eq_turned_on') : I18N.t('player.eq_turned_off')); }
    if (e.target.id === 'eq-preset' && e.target.value) { EQ.choose(e.target.value); paintEq(); }
  });
  document.addEventListener('click', async (e) => {
    const b = e.target.closest('[data-eq]'); if (!b) return;
    const act = b.dataset.eq; const form = $('#eq-form'); const input = $('#eq-name');
    if (act === 'saveas' || act === 'rename') {
      eqFormMode = act; form.hidden = false;
      input.value = act === 'rename' ? EQ.nameOf(EQ.state.preset) : ''; input.focus(); input.select();
    } else if (act === 'cancel') { form.hidden = true; eqFormMode = null; }
    else if (act === 'update') { EQ.update(); paintEq(); toast(I18N.t('player.eq_saved_x', EQ.nameOf(EQ.state.preset))); }
    else if (act === 'delete') {
      const name = EQ.nameOf(EQ.state.preset);
      if (!await askConfirm(I18N.t('player.eq_delete_x', `<b>${esc(name)}</b>`), I18N.t('common.delete'))) return;
      EQ.remove(); paintEq(); toast(I18N.t('player.eq_deleted_x', name));
    }
  });
  document.addEventListener('submit', (e) => {
    if (e.target.id !== 'eq-form') return;
    e.preventDefault();
    const name = $('#eq-name').value.trim(); if (!name) { $('#eq-name').focus(); return; }
    if (eqFormMode === 'rename') EQ.rename(name); else EQ.saveAs(name);
    eqFormMode = null; paintEq(); toast(I18N.t('player.eq_saved_x', name));
  });

  async function openSettings(section) {
    closeMenu();
    const el = $('#settings');
    el.innerHTML = `<div class="set-head"><h2>${I18N.t('player.player_settings_2')}</h2><button type="button" class="round" data-set-close aria-label="${I18N.ta('common.close')}"><i class="fa-solid fa-xmark"></i></button></div><div class="set-body">${loading()}</div><div class="set-foot"><button type="button" class="round" data-set-close aria-label="${I18N.ta('player.close_settings')}"><i class="fa-solid fa-xmark"></i></button></div>`;
    el.hidden = false; $('#sheet-bg').hidden = false;
    el.classList.toggle('is-sheet', isPhone());
    let st;
    try { st = await api('/api/settings/appearance'); } catch (err) { $('.set-body', el).innerHTML = errorHtml(err); return; }
    if (el.hidden) return;
    LOOK.a = st.appearance || {};
    $('.set-body', el).innerHTML = `
      <nav class="set-nav" id="set-nav" aria-label="${I18N.ta('player.settings_sections')}"></nav>
      <section class="set-sec" id="set-sec-look" data-nav="${I18N.ta('common.appearance')}"><h3><i class="fa-solid fa-palette"></i>${I18N.t('common.appearance')}</h3>
        <div id="set-look"></div>
        <p class="set-note" id="set-style-msg"></p>
      </section>
      ${(window.I18N && (I18N.langs || []).length > 1) ? `<section class="set-sec" id="set-sec-lang" data-nav="${I18N.ta('common.language')}"><h3><i class="fa-solid fa-language"></i>${I18N.t('settings.language_and_dates')}</h3>
        <div class="set-row"><div><b>${I18N.t('common.language')}</b><div class="set-note">${I18N.t('player.for_the_whole_app_and_all')}</div></div>
          <select class="set-select" id="set-lang" translate="no">${I18N.langs.map((l) => `<option value="${esc(l.code)}"${l.code === I18N.lang ? ' selected' : ''}>${esc(l.name)}</option>`).join('')}</select></div>
        ${dateFormatRow()}
      </section>` : `<section class="set-sec" id="set-sec-lang" data-nav="${I18N.ta('settings.date_format')}"><h3><i class="fa-solid fa-calendar-day"></i>${I18N.t('settings.date_format')}</h3>${dateFormatRow()}</section>`}
      ${Lib.list.length > 1 ? `<section class="set-sec" id="set-sec-lib" data-nav="${I18N.ta('common.library')}"><h3><i class="fa-solid fa-layer-group"></i>${I18N.t('common.library')}</h3>
        <div class="set-row"><div><b>${I18N.t('player.on_this_device')}</b><div class="set-note">${I18N.t('player.specific_to_this_device_the_site')}</div></div>
          <select id="set-library" class="set-select" aria-label="${I18N.ta('player.library_played_on_this_device')}">${Lib.list.map((p) => `<option value="${esc(p.id)}"${p.id === Lib.effective() ? ' selected' : ''}>${esc(p.name)} · ${esc(p.server)}${p.id === Lib.active ? ` ${I18N.t('player.site')}` : ''}</option>`).join('')}</select></div>
      </section>` : ''}
      <section class="set-sec" id="set-sec-home" data-nav="${I18N.ta('common.home')}"><h3><i class="fa-solid fa-house"></i>${I18N.t('common.home')}</h3>
        <p class="set-note">${I18N.t('player.home_rows_and_their_order_the')}</p>
        <div id="set-home"></div>
      </section>
      <section class="set-sec" id="set-sec-play" data-nav="${I18N.ta('player.playback')}"><h3><i class="fa-solid fa-hand"></i>${I18N.t('player.getting_started')}</h3>
        <div class="set-row"><div><b>${I18N.t('player.guided_tour')}</b><div class="set-note">${I18N.t('player.a_tour_of_the_player_s')}</div></div>
          <button type="button" class="chip" id="set-tour">${I18N.t('player.see_again')}</button></div>
        <div class="set-row"><div><b>${I18N.t('player.left_handed_mode')}</b><div class="set-note">${I18N.t('player.phone_the_mini_player_s_buttons')}</div></div>
          <label class="switch"><input type="checkbox" role="switch" id="set-lefty" ${store.get('lefty', false) ? 'checked' : ''}><span class="switch-track"><span class="switch-knob"></span></span></label></div>
        <div class="set-row"><div><b>${I18N.t('player.autoplay')}</b><div class="set-note">${I18N.t('player.at_the_end_of_the_queue')}</div></div>
          <label class="switch"><input type="checkbox" role="switch" id="set-autoplay" ${store.get('autoplay', true) ? 'checked' : ''}><span class="switch-track"><span class="switch-knob"></span></span></label></div>
        <div class="set-row"><div><b>${I18N.t('player.crossfade')}</b><div class="set-note">${Fade.supported ? I18N.t('player.the_end_of_a_track_blends') : I18N.t('player.not_available_on_iphone_and_ipad')}</div></div>
          <select class="set-select" id="set-crossfade" ${Fade.supported ? '' : 'disabled'}>${[[0, I18N.t('common.off')], [3, '3 s'], [6, '6 s'], [10, '10 s']].map(([v, l]) => `<option value="${v}"${Fade.secs() === v ? ' selected' : ''}>${l}</option>`).join('')}</select></div>
        <div class="set-row"><div><b>${I18N.t('player.reco_setting')}</b><div class="set-note">${I18N.t('player.reco_setting_note')}</div></div>
          <select class="set-select" id="set-reco">${[['varied', I18N.t('player.reco_varied')], ['classic', I18N.t('player.reco_classic')]].map(([v, l]) => `<option value="${v}"${recoMode() === v ? ' selected' : ''}>${l}</option>`).join('')}</select></div>
        <div class="set-row"><div><b>${I18N.t('player.show_what_s_missing')}</b><div class="set-note">${I18N.t('player.on_an_artist_s_page_their')}</div></div>
          <label class="switch"><input type="checkbox" role="switch" id="set-missing" ${showMissing() ? 'checked' : ''}><span class="switch-track"><span class="switch-knob"></span></span></label></div>
        <div class="set-row"><div><b>${I18N.t('player.download_badge')}</b><div class="set-note">${I18N.t('player.download_badge_note')}</div></div>
          <label class="switch"><input type="checkbox" role="switch" id="set-dl-badge" ${store.get('downloadBadge', true) ? 'checked' : ''}><span class="switch-track"><span class="switch-knob"></span></span></label></div>
        <div class="set-row set-desktop"><div><b>${I18N.t('player.keyboard_shortcuts')}</b><div class="set-note">${I18N.t('player.on_a_computer_space_arrows_l')} <kbd>?</kbd>.</div></div>
          <button type="button" class="${HOME_BTN.filterOff}" data-kbd-open>${I18N.t('common.view')}</button></div>
        <p class="set-note">${I18N.t('player.these_settings_are_the_same_on')}</p>
      </section>
      <section class="set-sec" id="set-sec-eq" data-nav="${I18N.ta('player.equalizer')}"><h3><i class="fa-solid fa-sliders"></i>${I18N.t('player.equalizer')}</h3>
        <div id="set-eq"></div>
      </section>
      <section class="set-sec" id="set-sec-covers" data-nav="${I18N.ta('player.covers')}"><h3><i class="fa-solid fa-image"></i>${I18N.t('player.cover_cache')}</h3>
        <div class="set-row"><div><b>${I18N.t('player.on_the_server')}</b><div class="set-note" id="set-srv">…</div></div>
          <button type="button" class="chip" id="set-preload"><i class="fa-solid fa-download"></i> ${I18N.t('player.preload_everything')}</button></div>
        <div class="set-note" id="set-preload-msg"></div>
        <div class="set-row"><div><b>${I18N.t('player.on_this_device')}</b><div class="set-note" id="set-dev">…</div></div>
          <button type="button" class="chip" id="set-dev-clear"><i class="fa-solid fa-trash-can"></i> ${I18N.t('common.empty')}</button></div>
        <p class="set-note">${I18N.t('player.library_covers_are_never_deleted_by')}</p>
      </section>
      <section class="set-sec" id="set-sec-offline" data-nav="${I18N.ta('player.offline_short')}"><h3><i class="fa-solid fa-cloud-arrow-down"></i>${I18N.t('player.offline_music')}</h3>
        <div class="set-row"><div><b>${I18N.t('player.on_this_device')}</b><div class="set-note" id="set-off">…</div></div>
          <button type="button" class="chip" id="set-off-clear"><i class="fa-solid fa-trash-can"></i> ${I18N.t('player.remove_all')}</button></div>
        <p class="set-note">${I18N.t('player.to_keep_a_playlist_offline_switch')} <a href="/player/offline" data-go data-close-settings>${I18N.t('player.on_this_device_2')}</a>.</p>
        <div class="set-row"><div><b>${I18N.t('player.diag_settings_row')}</b><div class="set-note">${I18N.t('player.diag_settings_note')}</div></div>
          <a class="chip" href="/player/diagnostics" data-go data-close-settings>${I18N.t('player.diag_open_btn')}</a></div>
      </section>
      <section class="set-sec" id="set-sec-ai" data-nav="${I18N.ta('player.assistant_short')}"><h3><i class="fa-solid fa-wand-magic-sparkles"></i>${I18N.t('player.local_assistant')}</h3>
        <p class="set-note">${I18N.t('player.for_the_custom_playlist_whisper_rereads')}</p>
        <div class="set-row"><div><b>${I18N.t('player.dictation_checked_by_whisper_2')}</b><div class="set-note" id="set-ai-whisper-note">…</div>
          <button type="button" class="set-ai-rm" data-ai-rm="whisper" hidden><i class="fa-solid fa-trash-can"></i> ${I18N.t('player.uninstall')}</button></div>
          <label class="switch"><input type="checkbox" role="switch" id="set-ai-whisper" data-ai-feat="whisper" disabled><span class="switch-track"><span class="switch-knob"></span></span></label></div>
        <label class="set-ai-size"><span>${I18N.t('player.whisper_model')}</span><select class="set-select" id="set-ai-wsize"><option value="base">${I18N.t('player.fast_base_75_mb')}</option><option value="small">${I18N.t('player.accurate_small_250_mb_3_to_2')}</option></select></label>
        <div class="set-row"><div><b>${I18N.t('player.understanding_moods')}</b><div class="set-note" id="set-ai-embed-note">…</div><button type="button" class="set-ai-rm" data-ai-rm="embed" hidden><i class="fa-solid fa-trash-can"></i> ${I18N.t('player.uninstall')}</button></div>
          <label class="switch"><input type="checkbox" role="switch" id="set-ai-embed" data-ai-feat="embed" disabled><span class="switch-track"><span class="switch-knob"></span></span></label></div>
        <p class="set-note" id="set-ai"></p>
      </section>
      <section class="set-sec" id="set-sec-account" hidden><h3><i class="fa-solid fa-user"></i>${I18N.t('settings.account')}</h3>
        <div class="set-row"><div><b>${I18N.t('settings.sign_out')}</b><div class="set-note">${I18N.t('player.sign_out_note')}</div></div>
          <button type="button" class="chip" id="set-sign-out">${I18N.t('settings.sign_out')}</button></div>
      </section>
      <p class="set-note set-version">${I18N.t('player.player_version_x_x', esc(PLAYER_VERSION), IOS ? ` · ${I18N.t('player.iphone_ipad')}` : '')}</p>`;
    paintLook();
    paintHomeRows();
    paintEq();
    paintSetNav();
    // Section « Compte » : seulement si une session est ouverte (rien à fermer quand MusicAmp tourne sans mot de passe)
    if (window.SignOut) SignOut.active().then((on) => { const sec = $('#set-sec-account'); if (!on || !sec) return; sec.dataset.nav = I18N.t('settings.account'); sec.hidden = false; paintSetNav(); });
    loadCoverState();
    loadAiState();
    if (typeof section === 'string' && section) { const sec = $(`#set-sec-${section}`); if (sec) jumpTo(sec, false); }
  }

  // --- Apparence : thème du site et thème du lecteur, liés par un cadenas -----------------------------------
  // Cadenas fermé : un seul réglage (celui du site, enregistré sur le serveur) ; changer l'un change l'autre.
  // Cadenas ouvert : le lecteur garde son propre style et son propre mode (sur cet appareil, js/ui-style.js et
  // js/theme-mode.js) ; le site garde le sien.
  const LOOK = { a: {} };
  function lookOptions() {
    const a = LOOK.a;
    const themes = (a.installedThemes && a.installedThemes.themes) || [];
    const builtIn = themes.find((t) => t.id === a.defaultUiStyle);
    const styles = a.uiStyles && a.uiStyles.length ? a.uiStyles : [{ id: 'apple', label: I18N.t('common.apple') }, { id: 'classic', label: I18N.t('common.classic') }];
    return { themes, groups: [[I18N.t('common.built_in_styles'), [...(builtIn ? [{ id: builtIn.id, label: `${I18N.t('common.x_default', builtIn.label)}` }] : []), ...styles]], [I18N.t('common.installed_themes'), themes.filter((t) => t !== builtIn)]] };
  }
  /** Identifiant d'option du style gardé pour une portée (style intégré, ou thème installé d'après son dossier). */
  function lookId(scope) {
    const t = UiStyle.storedTheme(scope);
    if (t) { const m = lookOptions().themes.find((x) => x.slug === t.slug); if (m) return m.id; }
    return UiStyle.stored(scope) || UiStyle.DEFAULT;
  }
  function paintLook() {
    const box = $('#set-look'); if (!box) return;
    const locked = !UiStyle.isFree();
    const { groups } = lookOptions();
    const siteId = LOOK.a.uiStyle || LOOK.a.defaultUiStyle || lookId('site');
    const select = (scope, value) => `<select class="select set-select" data-look="${scope}" aria-label="${I18N.ta(scope === 'site' ? 'player.site_theme' : 'player.player_theme')}">${groups.filter(([, l]) => l.length).map(([g, l]) => `<optgroup label="${esc(g)}">${l.map((x) => `<option value="${esc(x.id)}"${x.id === value ? ' selected' : ''}>${esc(x.label)}</option>`).join('')}</optgroup>`).join('')}</select>`;
    const mode = (scope) => {
      const m = ThemeMode.get(locked ? 'site' : scope); const cur = m.auto.on ? 'auto' : m.mode;
      return `<div class="set-seg set-seg-3" role="radiogroup" aria-label="${I18N.ta(scope === 'site' ? 'player.site_mode' : 'player.player_mode')}">
        ${[['light', 'fa-sun', I18N.t('common.light')], ['dark', 'fa-moon', I18N.t('common.dark')], ['auto', 'fa-clock', I18N.t('common.auto')]].map(([v, i, l]) => `<button type="button" role="radio" data-mode="${v}" data-scope="${scope}" aria-checked="${cur === v}">${v === 'auto' ? AUTO_ICON : `<i class="fa-solid ${i}"></i>`}${l}</button>`).join('')}
      </div>${m.auto.on ? `<div class="set-auto"><span>${I18N.t('common.light_from')}</span><input type="time" data-auto="day" data-scope="${scope}" value="${m.auto.day}" aria-label="${I18N.ta('common.light_mode_starts')}"><span>${I18N.t('common.to_lower')}</span><input type="time" data-auto="night" data-scope="${scope}" value="${m.auto.night}" aria-label="${I18N.ta('common.dark_mode_starts')}"></div>` : ''}`;
    };
    box.innerHTML = `<div class="set-look ${locked ? 'is-locked' : ''}">
        <div class="set-look-col"><span class="set-label">${I18N.t('player.site_2')}</span>${select('site', siteId)}${mode('site')}</div>
        <div class="set-look-link"><button type="button" class="set-lock" data-lock aria-pressed="${locked}" title="${locked ? I18N.t('player.synced_open_the_lock_to_give') : I18N.t('player.independent_close_the_lock_so_the')}" aria-label="${locked ? I18N.t('player.open_the_lock_independent_themes') : I18N.t('player.close_the_lock_synced_themes')}"><i class="fa-solid fa-${locked ? 'lock' : 'lock-open'}"></i></button><span>${locked ? I18N.t('player.synced') : I18N.t('player.independent')}</span></div>
        <div class="set-look-col"><span class="set-label">${I18N.t('common.player')}</span>${select('player', locked ? siteId : lookId('player'))}${mode('player')}</div>
      </div>`;
    $('#set-style-msg').textContent = locked
      ? `${I18N.t('player.lock_closed_the_site_and_the', LOOK.a.profile && !LOOK.a.profile.builtin ? `, ${I18N.t('player.x_profile', LOOK.a.profile.name)}` : '')}`
      : I18N.t('player.lock_open_the_player_has_its');
  }
  async function setSiteLook(id) {
    const msg = $('#set-style-msg'); msg.textContent = I18N.t('common.saving');
    $$('[data-look]', $('#settings')).forEach((x) => { x.disabled = true; });
    try {
      const r = await post('/api/settings/appearance', { style: id });
      LOOK.a = (r.settings && r.settings.appearance) || LOOK.a;
      const t = ((LOOK.a.installedThemes && LOOK.a.installedThemes.themes) || []).find((x) => x.id === id);
      UiStyle.setLook(t ? t.base : id, t ? { slug: t.slug, href: t.href } : null, 'site'); // appliqué au lecteur s'il suit le site
      if (window.Accent) await Accent.syncFromServer(true);
      updateThemeColor();
    } catch (err) { toast(err.message); }
    paintLook();
  }
  function setPlayerLook(id) {
    const t = lookOptions().themes.find((x) => x.id === id);
    UiStyle.setLook(t ? t.base : id, t ? { slug: t.slug, href: t.href } : null, 'player');
    ThemeMode.setPlayerStyleId(id); // enregistré sur le serveur : le même lecteur sur tous les appareils
    setTimeout(updateThemeColor, 300);
    paintLook();
  }
  $('#settings').addEventListener('click', (e) => {
    if (e.target.closest('[data-lock]')) {
      const open = !UiStyle.isFree();
      UiStyle.setLock(open); ThemeMode.setLock(open);
      if (!open && window.Accent) Accent.syncFromServer(true).catch(() => {});
      setTimeout(updateThemeColor, 300);
      paintLook();
      return;
    }
    const m = e.target.closest('[data-mode][data-scope]');
    if (m) {
      const scope = UiStyle.isFree() ? m.dataset.scope : 'site';
      if (m.dataset.mode === 'auto') ThemeMode.setAuto({ on: true }, scope); else ThemeMode.set(m.dataset.mode, scope);
      updateThemeColor(); paintLook();
    }
  });
  $('#settings').addEventListener('change', (e) => {
    if (e.target.id === 'set-lefty') { Prefs.set('lefty', e.target.checked); document.documentElement.classList.toggle('lefty', e.target.checked); return; }
    if (e.target.id === 'set-library') { switchLibrary(e.target.value); return; }
    if (e.target.id === 'set-dl-badge') { Prefs.set('downloadBadge', e.target.checked); document.documentElement.classList.toggle('no-dl-badge', !e.target.checked); return; }
    if (e.target.id === 'set-missing') { Prefs.set('showMissing', e.target.checked); store.set('show-missing', e.target.checked); render(false); return; }
    if (e.target.id === 'set-datefmt') { // réglage commun (serveur) : la page est redessinée sur place, la musique continue
      const sel = e.target; const was = I18N.dateFormat; sel.disabled = true;
      post('/api/settings/date-format', { dateFormat: sel.value }).then(() => { I18N.dateFormat = sel.value; render(true, true).catch(() => {}); })
        .catch((err) => { sel.value = was; toast(err.message || String(err)); }).finally(() => { sel.disabled = false; });
      return;
    }
    if (e.target.id === 'set-lang') { // réglage commun (serveur) ; la musique ne s'arrête jamais (voir changeLanguage)
      const sel = e.target; sel.disabled = true;
      changeLanguage(sel.value).catch((err) => { sel.disabled = false; toast(err.message || String(err)); });
      return;
    }
    if (e.target.id === 'set-reco') { store.set('reco-mode', e.target.value === 'classic' ? 'classic' : 'varied'); toast(I18N.t('player.reco_changed')); }
    if (e.target.id === 'set-crossfade') { store.set('crossfade', Number(e.target.value) || 0); toast(Number(e.target.value) ? `${I18N.t('player.x_s_crossfade', e.target.value)}` : I18N.t('player.crossfade_off')); return; }
    if (e.target.id === 'set-autoplay') { Prefs.set('autoplay', e.target.checked); if (e.target.checked) Autoplay.prepare(); return; }
    const sel = e.target.closest('[data-look]');
    if (sel) { if (sel.dataset.look === 'player' && UiStyle.isFree()) setPlayerLook(sel.value); else setSiteLook(sel.value); return; }
    const tm = e.target.closest('[data-auto]');
    if (tm && tm.value) { ThemeMode.setAuto({ [tm.dataset.auto]: tm.value }, UiStyle.isFree() ? tm.dataset.scope : 'site'); updateThemeColor(); }
  });

  // Assistant local : état, place sur le disque, installation / activation / désinstallation
  let aiSetTimer = null;
  async function loadAiState() {
    clearTimeout(aiSetTimer);
    const note = $('#set-ai'); if (!note) return;
    let a; try { a = await api('/api/ai/status'); } catch (e) { note.textContent = e.message; return; }
    if (!$('#set-ai')) return;
    const STEP = { moteur: I18N.t('player.installing_the_engine'), sens: I18N.t('player.downloading_the_meaning_model'), whisper: I18N.t('player.downloading_whisper') };
    const SIZE = { whisper: (a.whisper || {}).size === 'small' ? I18N.t('player.250_mb') : I18N.t('player.75_mb'), embed: I18N.t('player.135_mb') };
    const ws = $('#set-ai-wsize');
    if (ws) {
      ws.value = (a.whisper || {}).size || 'base'; ws.disabled = a.installing;
      const o = ws.querySelector('option[value="small"]'); const m = a.mem || {};
      o.disabled = !a.smallOk;
      o.textContent = a.smallOk ? I18N.t('player.accurate_small_250_mb_3_to') : `${I18N.t('player.accurate_small_unavailable_3_gb_of', m.limitMb ? ` ${I18N.t('player.current_limit_x', fmtBytes(m.limitMb * 1e6))}` : '')}`;
    }
    const WHAT = { whisper: I18N.t('player.rereads_the_dictation_recording_more_accurate'), embed: I18N.t('player.matches_unknown_expressions_to_a_mood') };
    for (const f of ['whisper', 'embed']) {
      const x = a[f] || {}; const sw = $(`#set-ai-${f}`); const n = $(`#set-ai-${f}-note`);
      n.textContent = `${WHAT[f]} ${a.installing && ((f === 'whisper' && a.step === 'whisper') || (f === 'embed' && a.step === 'sens')) ? (a.progress >= 100 ? I18N.t('player.loading_into_memory_the_server_may_2') : `${I18N.t('player.downloading_x', a.totalMb ? ` ${I18N.t('player.x_x_x_mb', a.progress, a.loadedMb, a.totalMb)}` : a.progress ? ` (${a.progress} %)` : '')}`)
        : x.broken ? `${I18N.t('player.not_ready_x_turn_it_back', a.error ? ` : ${a.error}` : '')}`
        : x.enabled ? I18N.t('player.active') : x.installed ? I18N.t('player.off_model_kept') : `${I18N.t('player.not_installed_turning_it_on_downloads', SIZE[f], a.installed ? '' : `, ${I18N.t('player.and_the_shared_engine_the_first')}`)}`}`;
      sw.checked = Boolean(x.enabled); sw.disabled = a.installing;
      const rm = $(`[data-ai-rm="${f}"]`); rm.hidden = !(f === 'whisper' ? x.any : x.installed) || a.installing; const other = a[f === 'whisper' ? 'embed' : 'whisper'] || {}; rm.dataset.last = (f === 'whisper' ? other.installed : other.any) ? '' : '1';
    }
    const m = a.mem || {};
    const memLine = m.availMb ? ` ${I18N.t('player.memory_for_musicamp_x_x_available', m.limitMb ? `${I18N.t('player.its_service_limit_x', fmtBytes(m.limitMb * 1e6))}, ` : `${I18N.t('player.no_limit_of_its_own_the')}, `, fmtBytes(m.availMb * 1e6))}` : '';
    note.textContent = (a.installing ? `${I18N.t('player.installing_x_x', STEP[a.step] || I18N.t('player.preparing'), a.step === 'moteur' ? ` ${I18N.t('player.a_few_minutes')}` : '')}`
      : a.installed ? `${I18N.t('player.on_the_server_x_shared_engine', a.bytes ? fmtBytes(a.bytes) : I18N.t('player.calculating'))}`
      : I18N.t('player.the_shared_engine_95_mb_is')) + memLine;
    if (a.installing) aiSetTimer = setTimeout(loadAiState, 3000);
  }
  $('#settings').addEventListener('change', async (e) => {
    if (e.target.id === 'set-ai-wsize') {
      try { await post('/api/ai/whisper-size', { size: e.target.value }); } catch (err) { toast(err.message); }
      loadAiState(); window.dispatchEvent(new Event('ai-changed')); return;
    }
    const f = e.target.dataset && e.target.dataset.aiFeat; if (!f) return;
    const on = e.target.checked;
    try {
      const a = await api('/api/ai/status'); const x = a[f] || {};
      if (on && (!x.installed || x.broken)) await post('/api/ai/install', { feature: f }); else await post('/api/ai/enabled', { feature: f, enabled: on });
    } catch (err) { toast(err.message); }
    loadAiState(); window.dispatchEvent(new Event('ai-changed')); // page « Playlist sur mesure » ouverte derrière : son encart suit
  });
  $('#settings').addEventListener('click', async (e) => {
    const b = e.target.closest('[data-ai-rm]'); if (!b) return;
    const f = b.dataset.aiRm; const name = f === 'whisper' ? I18N.t('player.whisper_dictation_reread') : I18N.t('player.the_word_meaning_model_mood_understanding');
    const last = b.dataset.last === '1';
    if (!await askConfirm(`${I18N.t('player.uninstall_x', name)}<br><span class="muted">${I18N.t('player.x_nothing_else_is_touched_can', last ? I18N.t('player.this_is_the_last_installed_part') : I18N.t('player.its_model_is_deleted_from_the'))}</span>`, I18N.t('player.uninstall'))) return;
    try { await post('/api/ai/uninstall', { feature: f }); toast(`${I18N.t('player.x_uninstalled', f === 'whisper' ? I18N.t('player.whisper') : I18N.t('player.meaning_model'))}`); } catch (err) { toast(err.message); }
    loadAiState(); window.dispatchEvent(new Event('ai-changed'));
  });
  async function loadCoverState() {
    clearTimeout(settingsTimer);
    const el = $('#settings'); if (el.hidden) return;
    try {
      const r = await api('/api/player/covers');
      const p = r.preload;
      // Compte tenu à jour par le serveur (réponse immédiate) ; juste après un démarrage, il est encore en cours
      $('#set-srv').textContent = r.counting ? I18N.t('player.calculating_2') : `${I18N.t('player.x_covers_x', r.covers.toLocaleString(LOCALE), fmtBytes(r.bytes))}`;
      const btn = $('#set-preload');
      btn.innerHTML = p.running ? `<i class="fa-solid fa-stop"></i> ${I18N.t('common.stop')}` : `<i class="fa-solid fa-download"></i> ${I18N.t('player.preload_everything')}`;
      btn.dataset.running = p.running ? '1' : '';
      $('#set-preload-msg').textContent = p.running ? `${I18N.t(p.phase === 'artists' ? 'player.preloading_artists_x_x' : 'player.preloading_albums_x_x', p.done.toLocaleString(LOCALE), p.total ? ` / ${p.total.toLocaleString(LOCALE)}` : '')}`
        : p.finishedAt ? `${I18N.t('player.last_preload_x_ready_x_without', p.fetched.toLocaleString(LOCALE), p.missing.toLocaleString(LOCALE))}` : '';
      if (p.running || r.counting) settingsTimer = setTimeout(loadCoverState, 2000);
    } catch (err) { $('#set-srv').textContent = err.message; }
    Offline.size().then((o) => {
      const lists = Object.values(Offline.all());
      if ($('#set-off')) $('#set-off').textContent = Offline.supported() ? `${I18N.n('common.count_playlists', lists.length)} · ${I18N.n('common.count_titles', o.tracks)} · ${fmtBytes(o.bytes)}` : I18N.t('player.not_possible_on_this_device_insecure');
      if ($('#set-off-clear')) $('#set-off-clear').disabled = !o.tracks && !lists.length;
    }).catch(() => {});
    const n = 'caches' in window ? await deviceArtCount() : null;
    $('#set-dev').textContent = n === null ? I18N.t('player.no_cache_on_this_device_insecure') : `${I18N.t('player.x_covers_kept', n.toLocaleString(LOCALE))}`;
    $('#set-dev-clear').disabled = !n;
  }
  $('#settings').addEventListener('click', async (e) => {
    if (e.target.closest('[data-set-close]')) { closeSettings(); return; }
    if (e.target.closest('#set-preload')) {
      const running = e.target.closest('#set-preload').dataset.running;
      try { await post('/api/player/covers/preload', running ? { stop: true } : {}); } catch (err) { toast(err.message); }
      setTimeout(loadCoverState, 300);
      return;
    }
    if (e.target.closest('[data-close-settings]')) closeSettings();
    if (e.target.closest('#set-off-clear')) {
      if (!await askConfirm(`${I18N.t('player.remove_all_offline_music_from_this')}<br><span class="muted">${I18N.t('player.the_playlists_stay_on_the_server')}</span>`, I18N.t('player.remove_all'))) return;
      await Offline.clear().catch(() => {});
      $$('[data-offline]').forEach((x) => { x.checked = false; });
      toast(I18N.t('player.offline_music_removed_from_this_device')); loadCoverState();
      return;
    }
    if (e.target.closest('#set-sign-out')) {
      const b = $('#set-sign-out'); b.disabled = true; // la musique ne s'arrête que si la déconnexion a marché
      try { await SignOut.run('/player'); pauseNow(); } catch (err) { toast(err.message); b.disabled = false; }
      return;
    }
    if (e.target.closest('#set-dev-clear')) {
      try { await caches.delete(ART_CACHE); ART.ok.clear(); toast(I18N.t('player.covers_on_this_device_cleared')); } catch (err) { toast(err.message); }
      loadCoverState();
    }
  });
  $('#settings-btn').addEventListener('click', openSettings);
  $('#tab-settings').addEventListener('click', openSettings); // téléphone : onglet du bas
  // Thème changé dans les Réglages du site (autre onglet, autre appareil) : repris en revenant sur le lecteur
  document.addEventListener('visibilitychange', () => { if (!document.hidden && window.Accent) Accent.syncFromServer(); });
  // Retour sur l'onglet du lecteur : playlists relues (une playlist créée ou complétée depuis le site, dans un autre onglet,
  // apparaît dans la colonne de gauche sans recharger la page). Au plus toutes les 30 s, et seulement si le serveur répond.
  let plReadAt = Date.now();
  document.addEventListener('visibilitychange', () => {
    if (document.hidden || Date.now() - plReadAt < 30000 || !Net.reachable() || document.body.classList.contains('no-library')) return;
    plReadAt = Date.now(); refreshPlaylists();
  });

  // Playlists de la colonne de gauche (ordinateur), même si on n'arrive pas par l'Accueil
  function loadSide() {
    if (homeData) return;
    api('/api/player/home').then((d) => { homeData = d; if (d.server !== SERVER) { SERVER = d.server; store.set('server', SERVER); } renderSidePlaylists(d.playlists); }).catch(() => renderSidePlaylists([]));
  }

  // Application installable : le service worker garde la page pour qu'elle s'ouvre vite (et hors connexion, sans musique)
  if ('serviceWorker' in navigator && window.isSecureContext) {
    window.addEventListener('load', () => navigator.serviceWorker.register('/player/sw.js', { scope: '/player' }).catch(() => {}));
  }

  // Pour les tests et les plugins
  window.MusicPlayer = { playList, playNext, addToQueue, next, prev, toggle, state: P, audio, art: ART };

  // iPhone, application installée : iOS place parfois le bas de la page au-dessus du bas de l'écran (bande vide sous
  // les onglets, écart d'environ la hauteur de la barre d'état). L'écart mesuré est rattrapé par les éléments du bas.
  function fixStandaloneGap() {
    const standalone = navigator.standalone === true || matchMedia('(display-mode: standalone)').matches;
    const portrait = window.innerHeight > window.innerWidth;
    // Mesure abandonnée : sur iPhone, l'écart mesuré décalait les onglets trop bas (coupés). Seul le contournement CSS
    // (html min-height) reste ; --ios-gap vaut 0.
    const gap = 0; void standalone; void portrait;
    document.documentElement.style.setProperty('--ios-gap', `${gap}px`);
    placeAz();
  }
  window.addEventListener('resize', fixStandaloneGap);
  window.addEventListener('orientationchange', () => setTimeout(fixStandaloneGap, 300));
  fixStandaloneGap();

  // Écoutes faites sans réseau : mises de côté sur l'appareil, envoyées au serveur quand le réseau revient
  // Le titre part avec l'écoute : MusicAmp la note dans son journal (statistiques, rangées de l'accueil)
  const listenOf = (t) => ({ title: t.title, artist: t.artist, albumArtist: t.albumArtist || '', album: t.album, albumId: t.albumId || '', art: t.art || '', duration: t.duration || 0 });
  function sendPlayed(t) {
    const at = Date.now(); const profile = t.profile || Lib.effective() || undefined;
    post('/api/player/played', { id: t.id, profile, at, track: listenOf(t) }).catch((err) => {
      if (!err.offline) return; // refus du serveur : pas la peine de réessayer
      const q = store.get('played-later', []); q.push({ id: t.id, profile: profile || null, at, track: listenOf(t) }); store.set('played-later', q.slice(-500));
    });
  }
  async function flushPlayed() {
    const q = store.get('played-later', []); if (!q.length || !navigator.onLine) return;
    store.set('played-later', []);
    for (let i = 0; i < q.length; i++) {
      const it = typeof q[i] === 'string' ? { id: q[i] } : q[i]; // anciennes écoutes en attente : identifiant seul
      try { await post('/api/player/played', { id: it.id, profile: it.profile || undefined, at: it.at, track: it.track }); } catch (err) { if (err.offline) { store.set('played-later', [...q.slice(i), ...store.get('played-later', [])]); return; } }
    }
  }
  window.addEventListener('online', () => setTimeout(flushPlayed, 2000));
  setTimeout(flushPlayed, 5000);

  // Hors connexion : un repère en haut, et l'ouverture sans réseau va droit à la musique gardée sur l'appareil
  const paintOnline = () => { document.body.classList.toggle('is-offline', !navigator.onLine || !Net.reachable()); NetInd.update(); };
  Net.onChange(paintOnline);
  window.addEventListener('online', () => { paintOnline(); loadSide(); });
  window.addEventListener('offline', paintOnline);
  paintOnline();
  if (!navigator.onLine && (location.pathname === '/player' || location.pathname === '/player/') && Object.keys(Offline.all()).length) history.replaceState(null, '', '/player/offline');

  updateThemeColor();
  restore();
  renderVolume();
  render(false).then(loadSide);
})();
