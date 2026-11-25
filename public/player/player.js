/*
 * Lecteur maison (/player) : écouter sa bibliothèque Plex, Jellyfin ou Navidrome, comme dans Deezer ou Spotify.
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
  document.documentElement.classList.toggle('lefty', store.get('lefty', false) === true); // mode gaucher (⚙)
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
        const l = document.getElementById('set-lefty'); if (l) l.checked = prefs.lefty === true;
        const a = document.getElementById('set-autoplay'); if (a) a.checked = prefs.autoplay !== false;
        const sm = document.getElementById('set-missing'); if (sm) sm.checked = prefs.showMissing !== false;
      } catch (e) { /* hors ligne : on garde la copie locale */ }
    },
    set(k, v) {
      store.set(k, v);
      fetch('/api/settings/player-prefs', { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify({ prefs: { [k]: v } }) }).catch(() => {});
    }
  };
  Prefs.pull();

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
      try {
        const r = await fetch('/api/library-profiles', { headers: { Accept: 'application/json' } });
        if (!r.ok) return;
        const v = await r.json();
        this.list = (v.profiles || []).map((p) => ({ id: p.id, name: p.name, server: p.serverLabel || p.server, section: p.sectionTitle || '' }));
        this.active = v.active || null;
        if (this.chosen() && !this.list.some((p) => p.id === this.chosen())) store.set('library', null); // profil supprimé : on suit le site
      } catch (e) { /* hors ligne : on garde le dernier choix */ }
    },
    choose(id) { store.set('library', id || null); }
  };
  const libReady = Lib.load();
  /** Ajoute le profil à une adresse du lecteur (sauf s'il y est déjà). */
  const withProfile = (url, pid = Lib.effective()) => (!pid || /[?&]profile=/.test(url) ? url : `${url}${url.includes('?') ? '&' : '?'}profile=${enc(pid)}`);

  async function api(url, opts = {}) {
    if (/^\/api\/(player|playlists)\//.test(url)) {
      await libReady; // la liste des bibliothèques arrive avant la première requête (choix de l'appareil vérifié)
      // Bibliothèque de l'appareil : dans l'adresse, et dans le corps des envois (s'il ne la précise pas déjà)
      if (typeof opts.body === 'string' && Lib.effective()) {
        try { const b = JSON.parse(opts.body); if (b && typeof b === 'object' && !Array.isArray(b) && b.profile === undefined) opts = { ...opts, body: JSON.stringify({ ...b, profile: Lib.effective() }) }; } catch (e) { /* pas du JSON */ }
      }
      url = withProfile(url);
    }
    let res;
    try { res = await fetch(url, { ...opts, headers: { Accept: 'application/json', ...(opts.headers || {}) } }); } catch (e) {
      throw Object.assign(new Error('Pas de connexion au serveur.'), { offline: true }); // réseau coupé, serveur injoignable
    }
    if (res.status === 401) {
      // Session expirée ou révoquée : page de connexion, sauf pendant une écoute (on ne la coupe pas ; message à la place)
      let idle = true; try { idle = audio.paused; } catch (e) { /* lecteur pas encore prêt */ }
      if (idle) location.replace('/login?next=%2Fplayer');
      throw Object.assign(new Error('Session expirée : reconnecte-toi.'), { auth: true });
    }
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.success === false) throw new Error(data.error || `Erreur ${res.status}`);
    return data;
  }
  const post = (url, body) => api(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

  // Tailles : 'card' (cartes, 320 px), true / 'big' (en-têtes, écran « En cours », 600 px), false (listes, 160 px)
  const artUrl = (id, size = true, profile) => (id ? withProfile(`/api/playlists/art?id=${enc(id)}${size === 'card' ? '&size=card' : size ? '&size=big' : ''}`, profile || Lib.effective()) : '');
  const fmt = (s) => { s = Math.max(0, Math.floor(Number(s) || 0)); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; };
  const fmtLong = (s) => { const m = Math.round((Number(s) || 0) / 60); return m >= 60 ? `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, '0')} min` : `${m} min`; };
  const plural = (n, one, many) => `${n} ${n > 1 ? many : one}`;
  /** Nom de l'application (Réglages › Apparence), gardé par js/accent.js ; titre de l'onglet quand rien ne joue. */
  const appName = () => { try { return localStorage.getItem('appName') || 'Music App'; } catch (e) { return 'Music App'; } };
  window.addEventListener('appname', () => { if (!P.queue[P.index]) document.title = `Lecteur · ${appName()}`; });

  /** Couleur stable tirée d'un texte : fond des pochettes absentes et des en-têtes. */
  function hue(text) { let h = 0; for (const c of String(text)) h = (h * 31 + c.charCodeAt(0)) % 360; return h; }
  const phHtml = (text, icon) => `<div class="ph${icon ? '' : ' ph-letter'}" style="background:linear-gradient(135deg,hsl(${hue(text)} 55% 45%),hsl(${(hue(text) + 50) % 360} 50% 25%))">${icon ? `<i class="fa-solid ${icon}"></i>` : esc(String(text || '?').trim().charAt(0).toUpperCase())}</div>`;
  /** Image avec repli : si la pochette manque, un dégradé avec une icône ou une initiale. */
  /** Pochette : chargée par la file ci-dessous quand elle approche de l'écran (pas d'attribut src d'emblée). */
  function imgHtml(id, alt, icon, size = 'card') {
    if (!id) return phHtml(alt, icon);
    return `<img data-art="${esc(artUrl(id, size))}" alt="" data-ph="${esc(alt)}" data-icon="${esc(icon || '')}">`;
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
  function artPump() {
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
    if (sticky) el.insertAdjacentHTML('beforeend', '<button type="button" class="toast-x" aria-label="Fermer"><i class="fa-solid fa-xmark"></i></button>');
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
  let hls = null;
  let SERVER = store.get('server', null); // plex | jellyfin | navidrome (donné par /api/player/home)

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
  const withUid = (t) => ({ id: t.id, title: t.title, artist: t.artist || '', album: t.album || '', albumId: t.albumId || '', art: t.art || '', duration: Number(t.duration) || 0, ...(t.auto ? { auto: t.auto } : {}), profile: t.profile || Lib.effective() || '', uid: P.uidSeq++ });

  function shuffled(list) { const a = list.slice(); for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; }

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
    if (tracks[start] && Gone.has(tracks[start].id)) start = 0;
    const startTrack = tracks[start];
    tracks = tracks.filter((t) => t && !Gone.has(t.id));
    start = Math.max(0, tracks.indexOf(startTrack));
    const list = tracks.filter((t) => t && t.id).map(withUid);
    if (!list.length) return;
    if (shuffle !== null) { P.shuffle = shuffle; store.set('shuffle', P.shuffle); }
    P.source = source;
    if (P.shuffle) {
      const first = shuffle === true && start === 0 ? list[Math.floor(Math.random() * list.length)] : list[start];
      P.original = list;
      P.queue = [first, ...shuffled(list.filter((t) => t !== first))];
      P.index = 0;
    } else {
      P.original = null; P.queue = list; P.index = Math.min(Math.max(0, start), list.length - 1);
    }
    load(true);
  }

  function setShuffle(on) {
    P.shuffle = on; store.set('shuffle', on);
    const cur = current();
    if (cur) {
      if (on) {
        P.original = P.queue.slice();
        P.queue = [...P.queue.slice(0, P.index + 1), ...shuffled(P.queue.slice(P.index + 1))];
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
    const list = tracks.map(withUid);
    if (!current()) return playList(tracks, 0);
    P.queue.splice(P.index + 1, 0, ...list);
    if (P.original) P.original.push(...list);
    saveState(); renderQueue(); toast(list.length > 1 ? `${list.length} titres lus ensuite` : 'Lu ensuite');
  }
  function addToQueue(tracks) {
    const list = tracks.map(withUid);
    if (!current()) return playList(tracks, 0);
    P.queue.push(...list);
    if (P.original) P.original.push(...list);
    saveState(); renderQueue(); toast(list.length > 1 ? `${list.length} titres ajoutés à la file d'attente` : 'Ajouté à la file d\'attente');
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
        const timer = setTimeout(() => done(false), 10000);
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
    async function download(url) {
      const res = await fetch(url);
      if (res.status === 429) { const e = new Error('Trop de requêtes'); e.retryAfter = Number(res.headers.get('Retry-After')) || 30; throw e; }
      if (!res.ok) throw new Error(`Erreur ${res.status}`);
      const blob = await res.blob();
      if (!blob.size) throw new Error('fichier vide');
      return { blob, type: (res.headers.get('content-type') || '').split(';')[0] || 'audio/mpeg' };
    }
    async function fetchTrack(id, profile) {
      const url = withProfile(`/api/playlists/stream?id=${enc(id)}`, profile || Lib.effective());
      let f = await download(url).catch((e) => { if (e.retryAfter) throw e; return null; });
      if (!f || !audio.canPlayType(f.type) || !(await playable(f.blob))) f = await download(`${url}&mp3=1`); // pas lisible ici : version MP3 du serveur
      await (await open()).put(trackKey(id), new Response(f.blob, { headers: { 'Content-Type': f.type, 'Content-Length': String(f.blob.size) } }));
      notifySW();
    }
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    function emit(pid) { document.dispatchEvent(new CustomEvent('offline-progress', { detail: { pid, ...progress[pid] } })); }
    /** Télécharge les morceaux de la playlist qui manquent (un à la fois). */
    function sync(pid) {
      busy = busy.then(async () => {
        const rec = all()[pid]; if (!rec) return;
        const missing = [];
        for (const id of rec.ids) if (!(await has(id))) missing.push(id);
        progress[pid] = { done: rec.ids.length - missing.length, total: rec.ids.length, failed: 0, running: missing.length > 0 };
        emit(pid);
        for (const id of missing) {
          if (!all()[pid]) break; // interrupteur coupé entre-temps
          // Un morceau à la fois, espacés de 2 s : la lecture garde la priorité. Si le serveur demande d'attendre (429),
          // on attend le délai indiqué puis on reprend le même morceau (3 essais au plus).
          let ok = false;
          for (let attempt = 0; attempt < 3 && !ok; attempt++) {
            try { await fetchTrack(id, rec.profile); ok = true; } catch (e) { if (!e.retryAfter) break; await wait(e.retryAfter * 1000 + 500); }
          }
          if (ok) progress[pid].done++; else progress[pid].failed++;
          emit(pid);
          await wait(2000);
        }
        progress[pid].running = false; emit(pid);
      }).catch(() => {});
      return busy;
    }
    async function enable(pid, data) {
      if (!supported()) throw new Error('Cet appareil ne peut pas garder de musique (connexion non sécurisée : https nécessaire).');
      if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
      const lib = Lib.current();
      const v = all(); v[pid] = { title: data.playlist.title, ids: [...new Set(data.tracks.map((t) => t.id))], at: Date.now(), profile: Lib.effective() || null, profileName: lib ? lib.name : '' }; save(v);
      await (await open()).put(listKey(pid), new Response(JSON.stringify(data), { headers: { 'Content-Type': 'application/json' } }));
      sync(pid);
    }
    async function disable(pid) {
      const v = all(); const rec = v[pid]; delete v[pid]; save(v);
      delete progress[pid];
      if (!rec) return;
      const kept = new Set(Object.values(v).flatMap((r) => r.ids));
      const c = await open();
      for (const id of rec.ids) if (!kept.has(id)) await c.delete(trackKey(id));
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
      await c.put(listKey(pid), new Response(JSON.stringify(data), { headers: { 'Content-Type': 'application/json' } }));
      const kept = new Set(Object.values(v).flatMap((r) => r.ids));
      for (const id of gone) if (!kept.has(id)) await c.delete(trackKey(id));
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
        if (d) for (const t of d.tracks || []) if (cached.has(t.id) && !byId.has(t.id)) byId.set(t.id, { ...t, profile: t.profile || recs[pid].profile || '' });
      }
      return [...byId.values()];
    }
    /** Contenu gardé d'une playlist hors ligne (pour l'ouvrir sans réseau), ou null. */
    async function saved(pid) {
      if (!supported() || !all()[pid]) return null;
      const hit = await (await open()).match(listKey(pid));
      return hit ? hit.json() : null;
    }
    async function size() {
      if (!supported()) return { tracks: 0, bytes: 0 };
      const c = await open(); let bytes = 0; let tracks = 0;
      for (const req of await c.keys()) {
        if (/\/playlist\//.test(req.url)) continue;
        tracks++; bytes += Number((await c.match(req)).headers.get('content-length')) || 0;
      }
      return { tracks, bytes };
    }
    async function clear() { save({}); for (const k of Object.keys(progress)) delete progress[k]; if (supported()) await caches.delete(CACHE); notifySW(); }
    /** Taille de chaque morceau gardé : Map id → octets. */
    async function sizes() {
      const out = new Map(); if (!supported()) return out;
      const c = await open();
      for (const req of await c.keys()) {
        const m = /\/player\/hors-ligne\/([^/]+)$/.exec(new URL(req.url).pathname);
        if (m) out.set(decodeURIComponent(m[1]), Number((await c.match(req)).headers.get('content-length')) || 0);
      }
      return out;
    }
    /** Titres supprimés de la bibliothèque : retirés de l'appareil et des playlists gardées hors ligne. */
    async function forget(ids) {
      if (!supported()) return;
      const v = all(); let changed = false;
      for (const pid of Object.keys(v)) { const keep = v[pid].ids.filter((x) => !ids.includes(String(x))); if (keep.length !== v[pid].ids.length) { v[pid] = { ...v[pid], ids: keep }; changed = true; } }
      if (changed) save(v);
      const c = await open();
      for (const id of ids) await c.delete(trackKey(id));
      notifySW();
    }
    return { all, enable, disable, refresh, saved, tracksOnDevice, sync, size, sizes, clear, progress, supported, has, forget };
  })();

  const streamUrl = (t) => withProfile(`/api/playlists/stream?id=${enc(t.id)}`, t.profile || Lib.effective());
  const hlsUrl = (t) => withProfile(`/api/playlists/hls?id=${enc(t.id)}`, t.profile || Lib.effective());

  function stopHls() { if (hls) { hls.destroy(); hls = null; } }

  /** Charge le morceau courant ; `autoplay` : lance la lecture. `at` : position de reprise (secondes). */
  function load(autoplay, at = 0) {
    const t = current();
    stopHls();
    if (!t) { audio.removeAttribute('src'); audio.load(); renderAll(); return; }
    t.conv = 0; // 0 : fichier d'origine, 1 : converti par le serveur, 2 : dernier recours
    P.scrobbled = false;
    audio.src = streamUrl(t);
    if (at > 0) audio.addEventListener('loadedmetadata', () => { try { audio.currentTime = at; } catch (e) { /* flux sans saut */ } }, { once: true });
    if (autoplay) play();
    renderAll(); saveState();
  }

  /** Le navigateur ne lit pas le fichier (ALAC, AIFF…) : version convertie par le serveur. */
  function useConverted(t) {
    const resume = audio.currentTime > 1 ? audio.currentTime : 0;
    t.conv = (t.conv || 0) + 1;
    stopHls();
    if (SERVER === 'plex' && t.conv === 1) {
      // Plex convertit en flux HLS : on peut avancer dans le morceau
      if (audio.canPlayType('application/vnd.apple.mpegurl')) { audio.src = hlsUrl(t); play(); return; } // Safari, iPhone
      if (window.Hls && window.Hls.isSupported()) {
        hls = new window.Hls({ enableWorker: true });
        hls.on(window.Hls.Events.ERROR, (ev, err) => { if (err.fatal && current() === t) { stopHls(); useConverted(t); } });
        hls.on(window.Hls.Events.MANIFEST_PARSED, () => { if (resume) audio.currentTime = resume; play(); });
        hls.loadSource(hlsUrl(t)); hls.attachMedia(audio);
        return;
      }
      t.conv = 2;
    }
    if (t.conv <= 2) { audio.src = `${streamUrl(t)}&mp3=1`; play(); return; }
    console.warn('[lecteur] titre illisible :', t.title, '—', t.id);
    // Plusieurs titres de suite illisibles (serveur injoignable, trop de requêtes…) : on s'arrête au lieu de
    // parcourir toute la file en demandant chaque titre au serveur
    P.failStreak = (P.failStreak || 0) + 1;
    if (P.failStreak >= 3) { P.failStreak = 0; audio.pause(); renderAll(); toast('Lecture arrêtée : plusieurs titres de suite n\'ont pas pu être lus. Réessaie dans un instant.', { sticky: true }); return; }
    toast('Ce morceau ne peut pas être lu');
    next(true);
  }

  function play() { audio.play().catch((e) => { if (e.name !== 'AbortError' && e.name !== 'NotAllowedError') console.warn('Lecture impossible :', e); }); }
  function toggle() {
    if (!current()) return;
    if (!audio.src && !hls) { load(true); return; }
    if (audio.paused) play(); else audio.pause();
  }

  /**
   * Lecture automatique (⚙, activée par défaut) : quand le dernier titre de la file commence, on demande la suite au
   * serveur (/api/player/autoplay) et on l'ajoute à la file. Rien ne s'arrête : la suite est là avant la fin du titre.
   * Jamais avec « Répéter ». Les titres ajoutés portent la marque `auto` (affichée dans la file).
   */
  const Autoplay = (() => {
    let pending = null; let lastSeed = null;
    const on = () => store.get('autoplay', true) !== false && P.repeat === 'off';
    function prepare() {
      const t = current();
      if (!on() || !t || P.index < P.queue.length - 1 || pending || lastSeed === t.uid) return pending;
      lastSeed = t.uid;
      const exclude = [...new Set(P.queue.slice(-200).map((x) => x.id))].join(',');
      pending = api(withProfile(`/api/player/autoplay?seed=${enc(t.id)}&count=10&exclude=${enc(exclude)}`, t.profile || Lib.effective()))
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

  function next(auto = false) {
    if (!P.queue.length) return;
    if (P.index < P.queue.length - 1) { P.index++; load(true); return; }
    if (P.repeat === 'all') { P.index = 0; load(true); return; }
    // Fin de la file : la lecture automatique a normalement déjà ajouté la suite ; sinon on l'attend
    if (auto && Autoplay.on()) {
      const wait = Autoplay.pending || Autoplay.prepare();
      if (wait) { wait.then((n) => { if (n && P.index < P.queue.length - 1) { P.index++; load(true); } else { audio.pause(); renderAll(); } }); return; }
    }
    if (auto) { audio.pause(); try { audio.currentTime = 0; } catch (e) { /* rien */ } renderAll(); return; } // fin de la file
  }
  function prev() {
    if (!P.queue.length) return;
    if (audio.currentTime > 3 || P.index === 0) { try { audio.currentTime = 0; } catch (e) { /* rien */ } play(); return; }
    P.index--; load(true);
  }
  function jump(i) { if (i >= 0 && i < P.queue.length) { P.index = i; load(true); } }

  /** Durée : celle du fichier, sinon (flux converti sans durée) celle connue du morceau. */
  const duration = () => (Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : (current() ? current().duration : 0));
  const canSeek = () => Number.isFinite(audio.duration) && audio.duration > 0;
  function seekTo(ratio) { if (canSeek()) audio.currentTime = Math.max(0, Math.min(1, ratio)) * audio.duration; }

  audio.addEventListener('error', () => {
    const t = current();
    if (!t || !audio.src || hls) return;
    if (!audio.error || audio.error.code === 1) return; // lecture interrompue volontairement
    onPlayError(t, audio.src, audio.currentTime);
  });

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
  async function onPlayError(t, src, pos) {
    const d = await probe(src);
    if (current() !== t) return; // l'utilisateur a changé de titre entre-temps
    console.warn(`[lecteur] échec de lecture : ${t.title} — réponse ${d.status || 'aucune'} — ${src}`);
    if (d.status === 429) { waitAndRetry(t, src, pos, d.retryAfter || 30); return; }
    if (d.status === 401) { audio.pause(); renderAll(); toast(`Session expirée : <a href="/login?next=%2Fplayer">se reconnecter</a>`, { sticky: true, html: true }); return; }
    if (d.status === 0) { audio.pause(); renderAll(); toast(navigator.onLine === false ? 'Pas de réseau : seule la musique gardée sur l\'appareil peut être lue.' : 'Serveur injoignable. Réessaie dans un instant.', { sticky: true }); return; }
    useConverted(t);
  }
  /** Le serveur limite les écoutes : on attend le délai qu'il indique, puis on reprend le même titre, au même endroit.
   *  Ce n'est pas un échec du morceau : on ne passe pas au suivant. */
  function waitAndRetry(t, src, pos, secs) {
    clearInterval(retryTimer);
    t.waits = (t.waits || 0) + 1;
    if (t.waits > 4) { t.waits = 0; audio.pause(); renderAll(); toast('Le serveur refuse encore les écoutes. Relance la lecture dans une minute.', { sticky: true }); return; }
    let left = Math.min(Math.max(secs, 2), 120);
    const show = () => toast(`Le serveur limite les écoutes : reprise de ce titre dans ${left} s`, { sticky: true });
    show();
    retryTimer = setInterval(() => {
      if (current() !== t) { clearInterval(retryTimer); return; }
      left--; if (left > 0) { show(); return; }
      clearInterval(retryTimer); hideToast();
      audio.src = src;
      if (pos > 1) audio.addEventListener('loadedmetadata', () => { try { audio.currentTime = pos; } catch (e) { /* rien */ } }, { once: true });
      play();
    }, 1000);
  }
  audio.addEventListener('ended', () => {
    markPlayed(true);
    if (P.repeat === 'one') { audio.currentTime = 0; play(); return; }
    next(true);
  });
  audio.addEventListener('play', () => { renderPlayState(); });
  audio.addEventListener('playing', () => { P.failStreak = 0; const t = current(); if (t) t.waits = 0; Autoplay.prepare(); });
  audio.addEventListener('pause', () => { renderPlayState(); saveState(); });
  audio.addEventListener('timeupdate', () => { renderProgress(); markPlayed(false); savePosition(); });
  audio.addEventListener('durationchange', renderProgress);

  /** Écoute comptée par le serveur : plus de la moitié du morceau, ou 4 minutes (comme Last.fm). */
  function markPlayed(ended) {
    const t = current();
    if (!t || P.scrobbled) return;
    const d = duration(); const pos = audio.currentTime;
    if (!ended && !(d > 30 && (pos >= d / 2 || pos >= 240))) return;
    P.scrobbled = true;
    sendPlayed(t.id, t.profile);
  }

  // Volume
  const vol = $('#volume');
  audio.volume = Math.min(1, Math.max(0, store.get('volume', 1)));
  audio.muted = store.get('muted', false);
  vol.value = Math.round(audio.volume * 100);
  vol.addEventListener('input', () => { audio.volume = vol.value / 100; audio.muted = false; store.set('volume', audio.volume); store.set('muted', false); renderVolume(); });
  function renderVolume() {
    const v = audio.muted ? 0 : audio.volume;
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
    if (!force && Date.now() - lastPosSave < 5000) return;
    lastPosSave = Date.now(); store.set('pos', { index: P.index, at: audio.currentTime || 0 });
  }
  window.addEventListener('pagehide', () => savePosition(true));
  function restore() {
    const s = store.get('state', null);
    if (!s || !Array.isArray(s.queue) || !s.queue.length) return;
    P.queue = s.queue.map(withUid);
    P.index = Math.min(Math.max(0, Number(s.index) || 0), P.queue.length - 1);
    P.source = s.source || null;
    // Ordre d'origine gardé : désactiver l'aléatoire après un rechargement remet bien la file dans l'ordre
    P.original = P.shuffle && Array.isArray(s.order) ? s.order.map((i) => P.queue[i]).filter(Boolean) : null;
    if (P.shuffle && P.original && !P.original.length) P.original = null;
    const pos = store.get('pos', null);
    const at = pos && pos.index === P.index ? Number(pos.at) || 0 : 0;
    const t = current();
    t.conv = 0;
    audio.src = streamUrl(t);
    if (at > 0) audio.addEventListener('loadedmetadata', () => { try { audio.currentTime = at; } catch (e) { /* rien */ } renderProgress(); }, { once: true });
    renderAll();
  }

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
    on('play', () => play());
    on('pause', () => audio.pause());
    on('previoustrack', () => prev());
    on('nexttrack', () => next());
    on('seekto', (d) => { if (canSeek() && d.seekTime != null) audio.currentTime = d.seekTime; });
    if (IOS) { on('seekbackward', null); on('seekforward', null); } else {
      on('seekbackward', (d) => { if (canSeek()) audio.currentTime = Math.max(0, audio.currentTime - (d.seekOffset || 10)); });
      on('seekforward', (d) => { if (canSeek()) audio.currentTime = Math.min(audio.duration, audio.currentTime + (d.seekOffset || 10)); });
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
  const TrackInfo = (() => {
    const cache = new Map();
    const label = (q) => {
      if (!q || !q.codec) return '';
      const parts = [q.codec];
      if (q.lossless && q.bitDepth && q.sampleRate) parts.push(`${q.bitDepth} bits / ${(q.sampleRate / 1000).toLocaleString('fr-FR')} kHz`);
      else if (q.bitrate) parts.push(`${Math.round(q.bitrate)} kbps`);
      return parts.join(' · ');
    };
    /** Cœur : état du titre en cours (null = inconnu : cœur masqué, par exemple serveur injoignable). */
    function paintLike(liked) {
      $$('[data-act="like"]').forEach((b) => {
        b.hidden = liked == null;
        b.classList.toggle('is-on', !!liked);
        b.setAttribute('aria-pressed', String(!!liked));
        const label = liked ? 'Retirer des titres aimés' : 'Ajouter aux titres aimés';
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
        toast(on ? `Ajouté aux titres aimés (${r.where})` : 'Retiré des titres aimés');
      } catch (err) { info.liked = !on; if (current() === t) paintLike(!on); toast(err.message); }
    }
    function paint(t, info) {
      if (current() !== t) return;
      paintLike(info ? info.liked : null);
      const q = label(info && info.quality);
      const el = $('#np-quality');
      if (el) { el.textContent = q; el.hidden = !q; el.classList.toggle('is-lossless', !!(info && info.quality && info.quality.lossless)); }
      if (info && info.artistId) {
        const a = `<a data-go href="/player/artiste/${enc(info.artistId)}">${esc(t.artist)}</a>`;
        $('#np-artist').innerHTML = a; $('#bar-artist').innerHTML = a;
      }
    }
    function show(t) {
      const el = $('#np-quality'); if (el) { el.textContent = ''; el.hidden = true; }
      paintLike(null);
      if (!t || !t.id) return;
      if (cache.has(t.id)) { paint(t, cache.get(t.id)); return; } // (identifiants : uniques par serveur)
      api(withProfile(`/api/player/track-info?id=${enc(t.id)}`, t.profile || Lib.effective())).then((info) => { cache.set(t.id, info); if (cache.size > 300) cache.delete(cache.keys().next().value); paint(t, info); }).catch(() => {});
    }
    return { show, toggleLike };
  })();

  // Album grisé (pas dans la bibliothèque) : ouvre sa page du catalogue, sauf clic sur un bouton de qualité
  document.addEventListener('click', (e) => {
    const c = e.target.closest('.card[data-catalog]');
    if (c && !e.target.closest('button, a, [data-on-act] span')) go(c.dataset.catalog);
  });
  document.addEventListener('click', (e) => {
    const b = e.target.closest('[data-src-info]');
    if (b) toast(`La liste des morceaux de cet album a été récupérée sur ${b.dataset.srcInfo}.`);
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
    $('#bar-title').innerHTML = t ? (t.albumId ? `<a data-go href="/player/album/${enc(t.albumId)}">${esc(t.title)}</a>` : esc(t.title)) : 'Rien en cours';
    $('#bar-artist').textContent = t ? t.artist : '';
    set($('#np-art'), t && t.art); set($('#np-bg'), t && t.art);
    $('#np-title').textContent = t ? t.title : '';
    $('#np-title').setAttribute('href', t && t.albumId ? `/player/album/${enc(t.albumId)}` : '/player');
    $('#np-artist').textContent = t ? t.artist : '';
    TrackInfo.show(t);
    const src = P.source;
    $('#np-source').textContent = src ? src.label : (t ? t.album : '');
    $('#np-source').setAttribute('href', src ? src.href : '/player');
    document.title = t ? `${t.title} · ${t.artist} — Lecteur` : `Lecteur · ${appName()}`;
    placeAz(); // barre # A … Z (téléphone) : s'arrête au-dessus du mini-lecteur quand il apparaît
  }

  function renderControls() {
    $$('[data-act="shuffle"]').forEach((b) => { b.classList.toggle('is-on', P.shuffle); b.setAttribute('aria-pressed', String(P.shuffle)); });
    $$('[data-act="repeat"]').forEach((b) => {
      b.classList.toggle('is-on', P.repeat !== 'off');
      b.innerHTML = `<i class="fa-solid fa-repeat"></i>${P.repeat === 'one' ? '<span class="one">1</span>' : ''}`;
      b.title = { off: 'Répéter', all: 'Répéter la file', one: 'Répéter le titre' }[P.repeat];
      b.setAttribute('aria-label', b.title);
    });
    $$('[data-act="prev"]').forEach((b) => { b.disabled = !current(); });
    $$('[data-act="next"]').forEach((b) => { b.disabled = !current() || (P.index >= P.queue.length - 1 && P.repeat !== 'all'); });
  }

  function renderPlayState() {
    const playing = !audio.paused && !!current();
    document.body.classList.toggle('is-paused', !playing);
    $$('[data-act="play"]').forEach((b) => {
      b.innerHTML = `<i class="fa-solid ${playing ? 'fa-pause' : 'fa-play'}"></i>`;
      b.setAttribute('aria-label', playing ? 'Pause' : 'Lecture'); b.title = playing ? 'Pause' : 'Lecture';
    });
    // Bouton ▶ de la page affichée (album, playlist…) : pause si c'est elle qui joue
    $$('[data-play-page]').forEach((b) => {
      const mine = playing && P.source && P.source.href === b.dataset.playPage;
      b.innerHTML = `<i class="fa-solid ${mine ? 'fa-pause' : 'fa-play'}"></i>`;
    });
    $$('.card[data-play-href]').forEach((c) => {
      const mine = playing && P.source && P.source.href === c.dataset.playHref;
      c.classList.toggle('is-playing', mine);
      const i = c.querySelector('.card-play i'); if (i) i.className = `fa-solid ${mine ? 'fa-pause' : 'fa-play'}`;
    });
    if ('mediaSession' in navigator) navigator.mediaSession.playbackState = current() ? (playing ? 'playing' : 'paused') : 'none';
  }

  let seeking = false;
  function renderProgress() {
    const d = duration(); const pos = audio.currentTime || 0;
    const pct = d > 0 ? Math.min(100, (pos / d) * 100) : 0;
    $$('.seek').forEach((s) => {
      if (!seeking) s.value = Math.round(pct * 10);
      s.style.setProperty('--fill', `${seeking ? s.value / 10 : pct}%`);
      s.disabled = !current();
      s.title = current() && !canSeek() ? 'Ce morceau est converti pendant la lecture : on ne peut pas y avancer' : '';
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
      ${isCurrent ? '' : `<button type="button" class="q-rm" data-q-rm="${i}" aria-label="Retirer de la file" title="Retirer de la file"><i class="fa-solid fa-xmark"></i></button>
      <button type="button" class="q-drag" data-q-drag="${i}" aria-label="Déplacer" title="Faire glisser pour déplacer"><i class="fa-solid fa-grip-lines"></i></button>`}
    </div>`;
  }
  function renderQueue() {
    const body = $('#queue-body');
    if ($('#queue').hidden) return;
    const t = current();
    if (!t) { body.innerHTML = '<p class="q-empty">La file d\'attente est vide. Lance un album, une playlist ou un titre.</p>'; return; }
    const upcoming = P.queue.slice(P.index + 1, P.index + 301);
    // « À suivre » : rien de plus, sauf quand la suite vient de la lecture automatique (dès le premier titre à suivre,
    // y compris après plusieurs séries) ; si des titres à toi passent avant, le repère s'affiche là où elle commence
    const autoNext = upcoming.length > 0 && !!upcoming[0].auto;
    body.innerHTML = `<div class="q-label">En cours</div>${qrowHtml(t, P.index, true)}
      <div class="q-label"><span>À suivre${autoNext ? ' · <i class="fa-solid fa-wand-magic-sparkles q-auto-ic"></i> Lecture automatique' : ''}</span>${upcoming.length ? '<button type="button" data-q-clear>Vider</button>' : ''}</div>
      ${upcoming.length ? upcoming.map((x, k) => `${k && x.auto && !upcoming[k - 1].auto ? '<div class="q-label q-sub"><span><i class="fa-solid fa-wand-magic-sparkles q-auto-ic"></i> Lecture automatique</span></div>' : ''}${qrowHtml(x, P.index + 1 + k, false)}`).join('') : `<p class="q-empty">${Autoplay.on() ? 'Rien après ce titre : la lecture automatique prendra le relais.' : 'Rien après ce titre.'}</p>`}
      ${P.queue.length - P.index - 1 > upcoming.length ? `<p class="q-empty">… et ${P.queue.length - P.index - 1 - upcoming.length} autres titres</p>` : ''}`;
  }
  function openQueue(open) {
    const q = $('#queue');
    q.hidden = open === undefined ? !q.hidden : !open;
    $$('[data-act="queue"]').forEach((b) => b.classList.toggle('is-on', !q.hidden));
    requestAnimationFrame(() => { if (typeof placeAz === 'function') placeAz(); });
    renderQueue();
  }
  $('#queue-close').addEventListener('click', () => openQueue(false));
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
  function openNowPlaying(open) {
    const np = $('#np');
    if (open && !current()) return;
    if (open === !np.hidden && !npAnim) return;
    const still = matchMedia('(prefers-reduced-motion: reduce)').matches;
    const seq = (npAnim = {});
    if (open) {
      np.hidden = false; openQueue(false);
      if (still) { npAnim = null; return; }
      npMotion(true).then((anims) => { anims.forEach((a) => a.cancel()); if (npAnim === seq) npAnim = null; });
    } else {
      if (still) { np.hidden = true; npAnim = null; return; }
      npMotion(false).then((anims) => { if (npAnim === seq) { np.hidden = true; npAnim = null; } anims.forEach((a) => a.cancel()); });
    }
  }
  $('#bar-open').addEventListener('click', () => openNowPlaying(true));
  $('#np-close').addEventListener('click', () => openNowPlaying(false));
  // Téléphone : un toucher sur le mini-lecteur (ailleurs que sur ses boutons) ouvre l'écran « En cours »
  $('#bar').addEventListener('click', (e) => {
    if (!window.matchMedia('(max-width: 899px)').matches) return;
    if (e.target.closest('.bar-track') || !e.target.closest('button, a, input')) { e.preventDefault(); e.stopPropagation(); openNowPlaying(true); }
  }, true);
  // Glisser vers le bas pour refermer l'écran « En cours » (téléphone)
  (() => {
    let y0 = null;
    $('#np').addEventListener('touchstart', (e) => { if (!e.target.closest('input')) y0 = e.touches[0].clientY; }, { passive: true });
    $('#np').addEventListener('touchend', (e) => { if (y0 != null && e.changedTouches[0].clientY - y0 > 120) openNowPlaying(false); y0 = null; }, { passive: true });
  })();

  // Boutons du lecteur (barre et écran « En cours »)
  document.addEventListener('click', (e) => {
    const b = e.target.closest('[data-act]');
    if (!b) return;
    const act = b.dataset.act;
    if (act === 'play') toggle();
    else if (act === 'next') next();
    else if (act === 'prev') prev();
    else if (act === 'shuffle') setShuffle(!P.shuffle);
    else if (act === 'repeat') cycleRepeat();
    else if (act === 'queue') { if (!$('#np').hidden) openNowPlaying(false); openQueue(); }
    else if (act === 'like') TrackInfo.toggleLike();
    else if (act === 'mute') { audio.muted = !audio.muted; store.set('muted', audio.muted); renderVolume(); }
  });

  // Clavier : espace (lecture / pause), Maj + flèches (titre précédent / suivant)
  document.addEventListener('keydown', (e) => {
    if (e.target.closest('input, textarea, select, [contenteditable]')) return;
    if (e.code === 'Space') { e.preventDefault(); toggle(); }
    else if (e.shiftKey && e.key === 'ArrowRight') next();
    else if (e.shiftKey && e.key === 'ArrowLeft') prev();
    else if (e.key === 'Escape') { openNowPlaying(false); closeMenu(); closePlaylistPop(); closeConfirm(false); if (!$('#settings').hidden) closeSettings(); }
  });

  // ===========================================================================
  // MENU « … » D'UN TITRE OU D'UN ALBUM
  // ===========================================================================
  let menuItems = null;
  let menuAnchor = null; // bouton qui a ouvert le menu : un nouveau clic dessus le referme
  function openMenu(anchor, items) {
    const m = $('#menu');
    if (!m.hidden && menuAnchor === anchor) { closeMenu(); return; }
    menuAnchor = anchor;
    menuItems = items;
    m.innerHTML = items.map((it, i) => (it.href ? `<a data-go href="${esc(it.href)}" data-mi="${i}"><i class="fa-solid ${it.icon}"></i>${esc(it.label)}</a>` : `<button type="button" data-mi="${i}"${it.danger ? ' class="is-danger"' : ''}><i class="fa-solid ${it.icon}"></i>${esc(it.label)}</button>`)).join('');
    m.hidden = false;
    const r = anchor.getBoundingClientRect(); const mw = m.offsetWidth; const mh = m.offsetHeight;
    m.style.left = `${Math.max(8, Math.min(window.innerWidth - mw - 8, r.right - mw))}px`;
    m.style.top = `${r.bottom + mh + 8 > window.innerHeight ? Math.max(8, r.top - mh - 4) : r.bottom + 4}px`;
  }
  function closeMenu() { $('#menu').hidden = true; menuItems = null; menuAnchor = null; $$('[data-card-more][aria-expanded="true"]').forEach((b) => b.setAttribute('aria-expanded', 'false')); }
  $('#menu').addEventListener('click', (e) => {
    const el = e.target.closest('[data-mi]');
    if (!el || !menuItems) return;
    const it = menuItems[Number(el.dataset.mi)];
    if (it.run) it.run();
    closeMenu();
  });
  // Clic ailleurs : le menu se ferme. Sur son propre bouton, c'est le clic qui le referme (openMenu) ; sur un autre « … », il s'ouvre là.
  document.addEventListener('pointerdown', (e) => { if (!$('#menu').hidden && !e.target.closest('#menu') && !(menuAnchor && menuAnchor.contains(e.target))) closeMenu(); });
  document.addEventListener('scroll', closeMenu, true);

  function trackMenu(anchor, t) {
    const inPlaylist = location.pathname.startsWith('/player/playlist/') && t.entry;
    openMenu(anchor, [
      { icon: 'fa-forward', label: 'Lire après le titre en cours', run: () => playNext([t]) },
      { icon: 'fa-list-ul', label: 'Ajouter à la fin de la file d\'attente', run: () => addToQueue([t]) },
      { icon: 'fa-plus', label: 'Ajouter à une playlist', run: () => openPlaylistPop(anchor, [t], t.title) },
      ...(inPlaylist ? [{ icon: 'fa-minus', label: 'Retirer de cette playlist', run: () => removeFromPlaylist(t) }] : []),
      ...(t.albumId && location.pathname !== `/player/album/${enc(t.albumId)}` ? [{ icon: 'fa-compact-disc', label: 'Voir l\'album', href: `/player/album/${enc(t.albumId)}` }] : []),
      { icon: 'fa-trash-can', label: 'Supprimer le fichier…', danger: true, run: () => deleteFromLibrary('track', t.id, t.title, t.profile) }
    ]);
  }

  /**
   * Supprimer un titre ou un album : ses fichiers sont effacés du disque (pas de corbeille), son entrée Beets retirée et
   * le serveur rescanné ; il disparaît aussi des playlists et des titres aimés. Dans le lecteur, il est retiré tout de suite
   * de la file d'attente, de l'appareil (hors ligne) et des pages.
   */
  async function deleteFromLibrary(kind, id, name, profile) {
    const album = kind === 'album';
    const ok = await askConfirm(`Supprimer définitivement ${album ? 'l\'album' : 'le titre'} <b>${esc(name || '')}</b> ?<br><span class="muted">${album ? 'Tous ses fichiers seront effacés' : 'Son fichier sera effacé'} du disque, sans corbeille. ${album ? 'Ses titres disparaîtront' : 'Il disparaîtra'} aussi des playlists et des titres aimés.</span>`, 'Supprimer');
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
    toast(album ? `Album supprimé (${plural(r.deleted, 'fichier', 'fichiers')})` : 'Titre supprimé');
    if (album && location.pathname === `/player/album/${enc(id)}`) { if (history.length > 1) history.back(); else go('/player/bibliotheque', { replace: true }); return; }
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
    if (!list.length) { toast('Rien à ajouter'); return; }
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
    const what = pop.ids.length > 1 ? `${pop.ids.length} titres` : (pop.label || pop.tracks[0].title);
    const rowHtml = (p) => {
      const busy = pop.busy.has(p.id);
      const st = busy ? pop.busy.get(p.id) : stateOf(p.id);
      return `<label class="plpop-row${busy ? ' is-busy' : ''}" data-row="${esc(fold(p.title))}"${f && !fold(p.title).includes(f) ? ' style="display:none"' : ''}>
        <input type="checkbox" data-pl-check="${esc(p.id)}"${st === true ? ' checked' : ''}${busy ? ' disabled' : ''}>
        <span class="plpop-name">${esc(p.title)}</span><span class="plpop-count${p.draft ? ' is-draft' : ''}">${p.count}</span></label>`;
    };
    const create = pop.creating
      ? `<form class="plpop-new-form" data-pl-create><input type="text" id="plpop-name" maxlength="120" placeholder="Nom de la nouvelle playlist" autocomplete="off" aria-label="Nom de la nouvelle playlist" required>
          <button type="submit" class="plpop-create">Créer</button></form>`
      : '<button type="button" class="plpop-new" data-pl-new><span class="plpop-plus"><i class="fa-solid fa-plus"></i></span>Nouvelle playlist</button>';
    el.innerHTML = `<div class="plpop-head"><div><div class="plpop-title" id="plpop-title">Ajouter à une playlist</div><div class="plpop-sub">${esc(what)}</div></div>
        <button type="button" class="round" data-pl-close aria-label="Fermer"><i class="fa-solid fa-xmark"></i></button></div>
      <div class="plpop-search"><i class="fa-solid fa-magnifying-glass"></i>
        <input type="text" id="plpop-filter" value="${esc(pop.filter)}" placeholder="Rechercher une playlist" autocomplete="off" aria-label="Rechercher une playlist">
        <button type="button" class="plpop-clear" data-pl-clear aria-label="Vider"${pop.filter ? '' : ' hidden'}><i class="fa-solid fa-xmark"></i></button></div>
      ${create}
      ${pop.error ? `<p class="plpop-error">${esc(pop.error)}</p>` : ''}
      <div class="plpop-list">${loadingList && !PL.list ? loading() : rows.map(rowHtml).join('')}
        <p class="plpop-none"${rows.some((p) => !f || fold(p.title).includes(f)) || !rows.length ? ' hidden' : ''}>Aucune playlist ne correspond.</p>
        ${PL.list && !rows.length ? '<p class="plpop-none">Aucune playlist pour l\'instant : crée la première ci-dessus.</p>' : ''}</div>`;
    // Cases « en partie » : quelques titres seulement sont déjà dans la playlist
    $$('[data-pl-check]', el).forEach((c) => { if (!pop.busy.has(c.dataset.plCheck) && stateOf(c.dataset.plCheck) === 'some') c.indeterminate = true; });
    const wasHidden = el.hidden;
    el.hidden = false;
    if (isPhone()) { $('#sheet-bg').hidden = false; el.classList.add('is-sheet'); el.style.left = el.style.top = ''; }
    else {
      $('#sheet-bg').hidden = true; el.classList.remove('is-sheet');
      if (wasHidden) {
        const r = pop.anchor && document.contains(pop.anchor) ? pop.anchor.getBoundingClientRect() : { left: window.innerWidth / 2, right: window.innerWidth / 2, top: 120, bottom: 120 };
        const w = el.offsetWidth; const h = Math.min(el.offsetHeight, 460);
        el.style.left = `${Math.max(8, Math.min(window.innerWidth - w - 8, r.right - w))}px`;
        el.style.top = `${Math.max(8, Math.min(window.innerHeight - h - 8, r.bottom + 4))}px`;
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
      const r = await post('/api/playlists/set', { playlistId: pid, tracks: cur.ids, on });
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
    const btn = $('.plpop-create', popEl()); if (btn) { btn.disabled = true; btn.textContent = 'Création…'; }
    try {
      const r = await post('/api/playlists/set', { title: name, tracks: cur.ids, on: true });
      const p = { id: r.playlist.id, title: r.playlist.title, count: r.added, updatedAt: Date.now(), touchedAt: Date.now() };
      PL.list.unshift(p); PL.members[p.id] = cur.ids.slice();
      cur.order.unshift(p.id); cur.creating = false; cur.filter = '';
      if (draftKey) { const k = DRAFTS.indexOf(name); if (k >= 0) DRAFTS.splice(k, 1); saveDrafts(); }
      playlistsChanged();
      toast(`Playlist « ${p.title} » créée`);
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
    el.innerHTML = `<p id="confirm-text">${text}</p><div class="confirm-actions"><button type="button" class="chip" data-confirm="0">Annuler</button><button type="button" class="btn-danger" data-confirm="1">${esc(okLabel)}</button></div>`;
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

  async function deletePlaylist(id, title) {
    const ok = await askConfirm(`Supprimer la playlist <b>${esc(title || 'sans nom')}</b> ?<br><span class="muted">Elle sera supprimée du serveur. Les morceaux restent dans la bibliothèque.</span>`, 'Supprimer');
    if (!ok) return;
    try {
      await post('/api/playlists/delete', { id });
      if (PL.list) { PL.list = PL.list.filter((p) => p.id !== id); delete PL.members[id]; }
      if (homeData) homeData.playlists = homeData.playlists.filter((p) => p.id !== id);
      renderSidePlaylists(homeData ? homeData.playlists : (PL.list || []));
      toast(`Playlist « ${title} » supprimée`);
      if (location.pathname === `/player/playlist/${enc(id)}`) go('/player/bibliotheque?onglet=playlists', { replace: true });
      else $$(`.card[data-play-playlist="${CSS.escape(id)}"]`).forEach((c) => c.remove());
    } catch (err) { toast(err.message); }
  }

  /** Page d'une playlist : retirer un titre (cette entrée-là, même si le titre y est deux fois). */
  async function removeFromPlaylist(t) {
    const pid = decodeURIComponent(location.pathname.split('/').pop());
    try {
      await post('/api/playlists/remove-entry', { id: pid, entry: t.entry, key: t.id });
      PL.list = null; // listes et contenus relus à la prochaine ouverture de la mini-fenêtre
      if (homeData) { const h = homeData.playlists.find((x) => x.id === pid); if (h) { h.count = Math.max(0, h.count - 1); h.updatedAt = Date.now(); h.touchedAt = Date.now(); homeData.playlists.sort(byRecent); renderSidePlaylists(homeData.playlists); } }
      toast('Retiré de la playlist');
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

  const cardHtml = {
    album: (a) => `<div class="card"${Gone.has(a.id) ? ' hidden' : ''} data-href="/player/album/${enc(a.id)}" data-play-href="/player/album/${enc(a.id)}" data-play-album="${esc(a.id)}">
      <div class="card-cover">${imgHtml(a.art, a.title, 'fa-compact-disc')}<button type="button" class="card-play" aria-label="Lire ${esc(a.title)}"><i class="fa-solid fa-play"></i></button><button type="button" class="card-more" data-card-more aria-label="Plus d'options pour ${esc(a.title)}" aria-haspopup="menu" title="Plus d'options"><i class="fa-solid fa-ellipsis"></i></button></div>
      <div class="card-title" title="${esc(a.title)}">${esc(a.title)}</div><div class="card-sub">${esc([a.year, a.artist].filter(Boolean).join(' · '))}</div></div>`,
    artist: (a) => `<div class="card is-round" data-href="/player/artiste/${enc(a.id)}" data-play-href="/player/artiste/${enc(a.id)}" data-play-artist="${esc(a.id)}">
      <div class="card-cover">${imgHtml(a.art, a.name, null)}<button type="button" class="card-play" aria-label="Lire ${esc(a.name)}"><i class="fa-solid fa-play"></i></button><button type="button" class="card-more" data-card-more aria-label="Plus d'options pour ${esc(a.name)}" aria-haspopup="menu" title="Plus d'options"><i class="fa-solid fa-ellipsis"></i></button></div>
      <div class="card-title">${esc(a.name)}</div><div class="card-sub">Artiste</div></div>`,
    playlist: (p) => `<div class="card" data-href="/player/playlist/${enc(p.id)}" data-play-href="/player/playlist/${enc(p.id)}" data-play-playlist="${esc(p.id)}">
      <div class="card-cover">${p.art ? imgHtml(p.art, p.title, 'fa-list') : phHtml(p.title, 'fa-list')}<button type="button" class="card-play" aria-label="Lire ${esc(p.title)}"><i class="fa-solid fa-play"></i></button><button type="button" class="card-more" data-card-more aria-label="Plus d'options pour ${esc(p.title)}" aria-haspopup="menu" title="Plus d'options"><i class="fa-solid fa-ellipsis"></i></button></div>
      <div class="card-title">${esc(p.title)}</div><div class="card-sub">${esc(plural(p.count || 0, 'titre', 'titres'))}</div></div>`
  };
  const shelfHtml = (title, html, more) => (html ? `<section class="section"><div class="section-head"><h2>${esc(title)}</h2>${more ? `<a data-go href="${esc(more)}">Tout afficher</a>` : ''}</div><div class="shelf">${html}</div></section>` : '');

  /** Une ligne de titre ; `i` : sa place dans les titres de la page (pageTracks). */
  function trackRowHtml(t, i, { numbered = false, showArt = true, showAlbum = true, pos = null } = {}) {
    return `<div class="trow${numbered ? ' numbered' : ''}" data-i="${i}" data-id="${esc(t.id)}"${Gone.has(t.id) ? ' hidden' : ''}>
        <div class="trow-no"><span class="n">${numbered ? (t.no || i + 1) : (pos || i + 1)}</span><span class="p"><i class="fa-solid fa-play"></i></span><span class="eq"><b></b><b></b><b></b></span></div>
        <div class="trow-main">${showArt ? imgHtml(t.art, t.album || t.title, 'fa-music', false) : ''}<div class="trow-text"><div class="trow-title">${esc(t.title)}</div><div class="trow-artist">${esc(t.artist)}</div></div></div>
        ${showAlbum ? `<div class="trow-album">${t.albumId ? `<a data-go href="/player/album/${enc(t.albumId)}">${esc(t.album)}</a>` : esc(t.album)}</div>` : ''}
        <div class="trow-dur">${t.duration ? fmt(t.duration) : ''}</div>
        <button type="button" class="trow-more" data-more="${i}" aria-label="Plus d'options" title="Plus d'options"><i class="fa-solid fa-ellipsis"></i></button>
      </div>`;
  }
  function trackRowsHtml(tracks, { numbered = false, showArt = true, showAlbum = true, discs = false } = {}) {
    let lastDisc = null;
    const multiDisc = discs && new Set(tracks.map((t) => t.disc)).size > 1;
    const rows = tracks.map((t, i) => {
      let head = '';
      if (multiDisc && t.disc !== lastDisc) { lastDisc = t.disc; head = `<div class="disc"><i class="fa-solid fa-compact-disc"></i>Disque ${t.disc}</div>`; }
      return head + trackRowHtml(t, i, { numbered, showArt, showAlbum });
    }).join('');
    return `<div class="tracks${showAlbum ? '' : ' no-album'}${numbered ? ' numbered' : ''}">
      <div class="tracks-head"><span style="text-align:right">#</span><span>Titre</span>${showAlbum ? '<span>Album</span>' : ''}<span style="text-align:right"><i class="fa-regular fa-clock"></i></span><span></span></div>
      ${rows}</div>`;
  }

  const loading = () => '<div class="spinner" role="status" aria-label="Chargement"></div>';
  // Sans réseau : la musique gardée sur l'appareil reste écoutable ; session expirée : lien pour se reconnecter
  // (?connexion : la page est alors demandée au serveur, jamais reprise de l'appareil)
  /** Filtre « Disponibles hors ligne » de Bibliothèque › Titres (propre à l'appareil). Sans réseau, la recherche et Titres
   *  cherchent de toute façon sur l'appareil. */
  const deviceOnly = () => store.get('offline-only', false) === true;
  /** Réglage partagé « Afficher ce qui manque » (albums grisés d'un artiste, morceaux manquants d'un album). */
  const showMissing = () => store.get('show-missing', true) !== false;
  const offlineToggleHtml = () => `<label class="off-only"><input type="checkbox" id="off-only"${deviceOnly() ? ' checked' : ''}> <i class="fa-solid fa-circle-down"></i> Disponibles hors ligne</label>`;
  function bindOfflineToggle(onChange) {
    const cb = $('#off-only'); if (!cb) return;
    cb.addEventListener('change', () => { store.set('offline-only', cb.checked); onChange(); });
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
    ? `<div class="off-warn"><i class="fa-solid fa-plane"></i><div><b>Pas de connexion</b><p>Cette page a besoin du serveur. La musique gardée sur l'appareil reste écoutable : <a href="/player/hors-ligne" data-go>Sur l'appareil</a>, ou <a href="/player/bibliotheque?onglet=titres" data-go>ses titres</a> (recherche comprise).</p></div></div>`
    : err && err.auth
      ? `<div class="off-warn"><i class="fa-solid fa-key"></i><div><b>Session expirée</b><p><a href="/login?next=%2Fplayer">Se reconnecter</a></p></div></div>`
      : `<p class="error"><i class="fa-solid fa-triangle-exclamation"></i> ${esc(err.message || err)}</p>`);

  function setTitle(text) { $('#topbar-title').textContent = text || ''; }

  // --- Accueil ---
  /** Pastilles « bibliothèque » de l'accueil (plusieurs profils seulement) : le choix vaut pour cet appareil. */
  function libChipsHtml() {
    if (Lib.list.length < 2) return '';
    const cur = Lib.effective();
    return `<div class="lib-chips" role="tablist" aria-label="Bibliothèque écoutée sur cet appareil">${Lib.list.map((p) => `<button type="button" class="chip${p.id === cur ? ' is-on' : ''}" role="tab" aria-selected="${p.id === cur}" data-lib="${esc(p.id)}" title="${esc(`${p.server}${p.section ? ` · ${p.section}` : ''}`)}">${esc(p.name)}</button>`).join('')}</div>`;
  }
  function switchLibrary(id) {
    if (id === Lib.effective()) return;
    Lib.choose(id === Lib.active ? null : id); // le profil actif du site : on le suit (il pourra changer)
    homeData = null;
    const p = Lib.current();
    toast(`Bibliothèque « ${p ? p.name : ''} » sur cet appareil. La file en cours continue.`);
    go('/player', { replace: location.pathname === '/player' });
    api('/api/player/home').then((d) => { homeData = d; renderSidePlaylists(d.playlists); }).catch(() => renderSidePlaylists([]));
  }
  document.addEventListener('click', (e) => { const b = e.target.closest('[data-lib]'); if (b) switchLibrary(b.dataset.lib); });

  async function viewHome(seq) {
    await libReady;
    view.classList.add('no-hero'); setTitle(''); // la page commence déjà par sa salutation : pas de titre en haut
    view.innerHTML = loading();
    const d = homeData = await api('/api/player/home');
    if (seq !== renderSeq) return;
    if (d.server !== SERVER) { SERVER = d.server; store.set('server', SERVER); }
    renderSidePlaylists(d.playlists);
    const h = new Date().getHours();
    const hello = h < 5 ? 'Bonne nuit' : h < 18 ? 'Bonjour' : 'Bonsoir';
    const nothing = !d.recent.length && !d.played.length && !d.random.length;
    view.innerHTML = `<h1 class="greeting">${hello}</h1>${libChipsHtml()}
      ${nothing ? `<p class="empty">Aucun album trouvé dans ta bibliothèque ${esc(d.label)}.</p>` : ''}
      ${shelfHtml('Écoutés récemment', d.played.map(cardHtml.album).join(''), '/player/bibliotheque?onglet=albums&tri=played')}
      ${shelfHtml('Tes playlists', d.playlists.slice(0, 20).map(cardHtml.playlist).join(''), '/player/bibliotheque?onglet=playlists')}
      ${shelfHtml('Ajoutés récemment', d.recent.map(cardHtml.album).join(''), '/player/bibliotheque?onglet=albums&tri=recent')}
      ${shelfHtml('À redécouvrir', d.random.map(cardHtml.album).join(''), '/player/bibliotheque?onglet=albums&tri=random')}`;
    renderPlayState();
  }

  // --- Rechercher ---
  let searchTimer = null; let lastQuery = '';
  /**
   * « Trouver en ligne » : chercher un titre absent de la bibliothèque dans les catalogues (Deezer, MusicBrainz, Beatport…)
   * et le faire télécharger. Mêmes routes que l'API externe (src/extApi.js), avec la session : /api/player/online.
   * La recherche en ligne ne part que sur demande (bouton), jamais à chaque frappe.
   */
  const Online = (() => {
    // Mêmes trois qualités que la page de recherche du site (Lossless, 320k, < 320k), à droite de chaque ligne
    const QUALITIES = [['flac', 'fa-gem', 'Lossless', 'Lossless (sans perte)'], ['320', 'fa-download', '320k', 'MP3 320 kbps'], ['mp3', 'fa-bolt', '< 320k', 'MP3 moins de 320 kbps']];
    const STATUS = {
      queued: ['En file', 'fa-hourglass-half', ''], searching: ['Recherche…', 'fa-magnifying-glass', ''], downloading: ['Téléchargement…', 'fa-arrow-down', ''],
      done: ['Ajouté', 'fa-check', 'is-ok'], waiting: ['Pas de source : nouvel essai plus tard', 'fa-clock', 'is-warn'],
      failed: ['Échec', 'fa-triangle-exclamation', 'is-err'], cancelled: ['Annulé', 'fa-ban', 'is-err']
    };
    const FILTERS = [['all', 'Tous'], ['album', 'Albums'], ['track', 'Titres']];
    const norm = (x) => String(x || '').toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '').replace(/\(.*?\)|\[.*?\]/g, '').replace(/[^a-z0-9]+/g, ' ').trim();
    const reqs = store.get('online-requests', {}); // résultat → id de la demande (suivi après rechargement)
    let poll = null; let filter = 'all';
    const sectionHtml = (q) => `<section class="section online" id="online"><div class="section-head"><h2>Trouver en ligne</h2>
        <a href="/?q=${enc(q)}" class="muted on-more" title="Ouvrir la recherche complète de Musicamp (sources, recherche avancée, liens)">Recherche avancée <i class="fa-solid fa-arrow-up-right-from-square"></i></a></div>
      <p class="muted online-hint">Pas dans ta bibliothèque ? Cherche « ${esc(q)} » dans les catalogues et ajoute-le : il sera téléchargé puis rangé.</p>
      <button type="button" class="chip" id="online-go"><i class="fa-solid fa-globe"></i> Chercher en ligne</button><div id="online-results" data-on-list></div></section>`;
    function statusHtml(r) {
      const [label, icon, cls] = STATUS[r.status] || [r.status, 'fa-circle-info', ''];
      const got = r.status === 'done' && r.obtainedQuality ? ` · ${esc(r.obtainedQuality)}` : '';
      return `<span class="on-status ${cls}" title="${esc(r.message || '')}"><i class="fa-solid ${icon}"></i> ${esc(label)}${got}</span>`;
    }
    const buttonsHtml = () => QUALITIES.map(([id, icon, label, title]) => `<button type="button" class="on-q on-q-${id}" data-on-add="${id}" title="${title}" aria-label="${title}"><i class="fa-solid ${icon}"></i><span>${esc(label)}</span></button>`).join('');
    function rowHtml(x, inLib) {
      const rid = reqs[x.key];
      const isAlbum = x.type === 'album';
      return `<div class="on-row" data-on="${esc(x.key)}" data-type="${isAlbum ? 'album' : 'track'}">
        <div class="on-art">${x.coverLocal ? `<img src="${esc(x.coverLocal)}" alt="" loading="lazy">` : x.cover ? `<img src="/api/cover?url=${enc(x.cover)}" alt="" loading="lazy">` : `<i class="fa-solid ${isAlbum ? 'fa-compact-disc' : 'fa-music'}"></i>`}</div>
        <div class="on-meta"><div class="on-line"><span class="on-badge${isAlbum ? ' is-album' : ''}">${isAlbum ? esc(x.release || 'Album') : 'Titre'}</span><span class="on-title">${esc(x.title)}</span></div>
          <div class="on-sub">${esc([x.artist, isAlbum ? '' : x.album, x.year].filter(Boolean).join(' • '))}</div>
          ${inLib ? '<span class="on-lib"><i class="fa-solid fa-circle-check"></i> Déjà dans ta bibliothèque</span>' : ''}</div>
        <div class="on-act" data-on-act>${rid ? '<span class="on-status"><i class="fa-solid fa-spinner fa-spin"></i></span>' : buttonsHtml()}</div></div>`;
    }
    async function refresh() {
      const ids = [...new Set(Object.values(reqs))];
      const boxes = $$('[data-on-list]');
      if (!boxes.length || !ids.length) { clearInterval(poll); poll = null; return; }
      let list = [];
      try { list = (await api(`/api/player/online/requests?ids=${enc(ids.join(','))}`)).requests || []; } catch (e) { return; }
      const byId = new Map(list.map((r) => [r.id, r]));
      let active = false;
      for (const row of boxes.flatMap((bx) => [...bx.querySelectorAll('[data-on]')])) {
        const r = byId.get(reqs[row.dataset.on]);
        if (!r) continue;
        row.querySelector('[data-on-act]').innerHTML = statusHtml(r);
        if (['queued', 'searching', 'downloading'].includes(r.status)) active = true;
      }
      if (!active) { clearInterval(poll); poll = null; }
    }
    /** Rangées « à télécharger » dans `box` : rendu, clics sur les qualités, suivi des demandes. Partagé (recherche, artiste). */
    function mountRows(box, items, inLibOf = () => false) {
      box.insertAdjacentHTML('beforeend', items.map((x) => rowHtml(x, inLibOf(x))).join(''));
      attach(box, items);
    }
    /** Clics sur les qualités et suivi, pour tout élément [data-on] (rangée ou carte) contenant un [data-on-act]. */
    function attach(box, items) {
      box._onItems = items;
      if (box.dataset.onBound) return;
      box.dataset.onBound = '1';
      box.addEventListener('click', async (e) => {
        const add = e.target.closest('[data-on-add]');
        if (!add) return;
        const row = add.closest('[data-on]'); const x = (box._onItems || []).find((i) => i.key === row.dataset.on);
        if (!x) return;
        row.querySelectorAll('[data-on-add]').forEach((b) => { b.disabled = true; });
        try {
          const d = await api('/api/player/online/requests', { method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ kind: x.type === 'album' ? 'album' : 'track', id: x.id, artist: x.artist, title: x.title, album: x.album, year: Number.isInteger(x.year) ? x.year : undefined, cover: x.cover, quality: add.dataset.onAdd }) });
          reqs[x.key] = d.request.id; store.set('online-requests', reqs);
          row.querySelector('[data-on-act]').innerHTML = statusHtml(d.request);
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
          if (!res.length) { box.innerHTML = '<p class="empty">Rien trouvé en ligne non plus.</p>'; return; }
          const items = res.map((x) => ({ ...x, key: `${x.type}:${x.source}:${x.id || norm(x.artist + ' ' + x.title)}` }));
          box.innerHTML = `<div class="on-filters" role="tablist">${FILTERS.map(([id, l]) => `<button type="button" class="chip" role="tab" data-on-f="${id}">${l}</button>`).join('')}</div>`;
          box._onItems = items;
          mountRows(box, items, (x) => x.type !== 'album' && inLib.has(`${norm(x.artist)}|${norm(x.title)}`));
          box.insertAdjacentHTML('beforeend', '<p class="empty on-empty" hidden>Aucun résultat de ce type.</p>');
          applyFilter(box);
          // Colonne de droite qui défile (ordinateur) : on amène les résultats en vue, sans bouger le reste de la page
          const side = box.closest('.top-side');
          if (side && side.scrollHeight > side.clientHeight) side.scrollTo({ top: $('#online').offsetTop - side.offsetTop - 8, behavior: 'smooth' });
          box.addEventListener('click', (e) => { const fb = e.target.closest('[data-on-f]'); if (fb) { filter = fb.dataset.onF; applyFilter(box); } });
          refresh(); if (!poll) poll = setInterval(refresh, 4000);
        } catch (err) { go.disabled = false; box.innerHTML = errorHtml(err); }
      });
    }
    /**
     * Page artiste : la discographie du catalogue (Deezer, comme la page Artiste du site) est fondue dans la grille, à sa
     * place chronologique. Les sorties qu'on n'a pas sont grisées, avec les trois qualités pour les télécharger — comme les
     * morceaux manquants d'une page album. Chargée après la page, sans la retarder ; sans catalogue, la grille reste telle quelle.
     */
    const RELEASE = { album: 'Album', ep: 'EP', single: 'Single', compile: 'Compilation' };
    function missingCardHtml(x) {
      const rid = reqs[x.key];
      return `<div class="card is-missing" data-on="${esc(x.key)}" data-type="album" data-catalog="/player/catalogue/${enc(x.id)}?type=${enc(x.release || 'Album')}" role="link" tabindex="0" title="Voir l'album et ses morceaux">
        <div class="card-cover">${x.coverLocal ? `<img src="${esc(x.coverLocal)}" alt="" loading="lazy">` : phHtml(x.title, 'fa-compact-disc')}</div>
        <div class="card-title" title="${esc(x.title)}">${esc(x.title)}</div><div class="card-sub">${esc([x.release, x.year].filter(Boolean).join(' · '))}</div>
        <div class="card-dl" data-on-act>${rid ? '<span class="on-status"><i class="fa-solid fa-spinner fa-spin"></i></span>' : buttonsHtml()}</div></div>`;
    }
    async function artistDiscography(seq, artist, libAlbums) {
      const grid = $('#artist-disco'); if (!grid) return;
      let prof;
      try { prof = await api(`/api/artist/search?q=${enc(artist.name)}`); } catch (e) { return; } // introuvable ou hors ligne : la grille reste telle quelle
      if (seq !== renderSeq || !grid.isConnected) return;
      const shown = libAlbums.length;
      // Ses albums peuvent être rangés sous une autre fiche artiste du serveur (même nom en double, artiste crédité
      // autrement…) : on cherche aussi par son nom dans toute la bibliothèque, pour ne pas griser un album qu'on a
      try {
        const r = await api(`/api/player/albums?sort=name&start=0&size=200&q=${enc(artist.name)}`);
        const ids = new Set(libAlbums.map((x) => String(x.id)));
        libAlbums = [...libAlbums, ...(r.items || []).filter((x) => !ids.has(String(x.id)) && Match.artist(x.artist, artist.name))];
      } catch (e) { /* seulement la fiche de l'artiste */ }
      if (seq !== renderSeq || !grid.isConnected) return;
      const name = prof.artist && prof.artist.name ? prof.artist.name : artist.name;
      const missing = (prof.albums || []).filter((a) => a.title && !libAlbums.some((own) => Match.album(own.title, a.title))).map((a) => ({
        key: `album:deezer:${a.id}`, id: String(a.id), type: 'album', release: RELEASE[a.type] || 'Album', source: 'deezer', artist: name, title: a.title,
        year: a.release_date ? Number(String(a.release_date).slice(0, 4)) || null : null, coverLocal: a.cover || '' }));
      if (!missing.length && libAlbums.length === shown) return; // rien de plus que la fiche de l'artiste
      // D'abord ce qu'on a (en entier ou en partie), puis ce qui manque, grisé ; chaque groupe du plus récent au plus ancien
      const byYear = (x, y) => (y.year || -1) - (x.year || -1) || x.title.localeCompare(y.title, 'fr', { sensitivity: 'base' });
      const all = [...libAlbums.map((a) => ({ own: a, year: a.year || 0, title: a.title })).sort(byYear), ...missing.map((m) => ({ miss: m, year: m.year || 0, title: m.title })).sort(byYear)];
      grid.innerHTML = all.map((x) => (x.own ? cardHtml.album(x.own) : missingCardHtml(x.miss))).join('');
      grid.setAttribute('data-on-list', '');
      attach(grid, missing);
      const meta = $('#artist-disco-meta');
      if (meta) meta.textContent = `${libAlbums.length} dans ta bibliothèque · ${missing.length} à télécharger`;
      refresh(); if (!poll) poll = setInterval(refresh, 4000);
    }
    return { sectionHtml, bind, artistDiscography };
  })();

  function viewSearch(seq) {
    view.classList.add('no-hero'); setTitle('Rechercher');
    const q = new URLSearchParams(location.search).get('q') || '';
    view.innerHTML = `<div class="searchbox"><i class="fa-solid fa-magnifying-glass"></i>
      <input type="search" id="q" placeholder="Artistes, albums ou titres" value="${esc(q)}" autocomplete="off" enterkeyhint="search" aria-label="Rechercher dans ta bibliothèque">
      <button type="button" class="clear" id="q-clear" aria-label="Effacer"${q ? '' : ' hidden'}><i class="fa-solid fa-xmark"></i></button></div>
      <div id="results"></div>`;
    const input = $('#q');
    input.addEventListener('input', () => {
      $('#q-clear').hidden = !input.value;
      clearTimeout(searchTimer);
      searchTimer = setTimeout(() => {
        const url = input.value.trim() ? `/player/recherche?q=${enc(input.value.trim())}` : '/player/recherche';
        history.replaceState(history.state, '', url);
        runSearch(input.value.trim(), seq);
      }, 300);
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
    const note = noNetwork ? '<p class="muted off-note"><i class="fa-solid fa-plane"></i> Pas de connexion : résultats parmi les morceaux gardés sur l\'appareil.</p>'
      : '<p class="muted off-note"><i class="fa-solid fa-circle-down"></i> Seulement les morceaux disponibles hors ligne.</p>';
    if (!found.length) { box.innerHTML = `${note}<p class="empty">Aucun morceau gardé sur l'appareil ne correspond à « ${esc(q)} ».</p>`; return; }
    saveRecent(q);
    pageTracks = found; pageSource = { label: `Recherche « ${q} »`, href: `/player/recherche?q=${enc(q)}` };
    box.innerHTML = `${note}<section class="section"><div class="section-head"><h2>Titres</h2><span class="muted">${found.length}</span></div>${trackRowsHtml(found)}</section>`;
    markCurrent(); renderPlayState();
  }
  async function runSearch(q, seq) {
    const box = $('#results');
    if (!box || q === lastQuery) return;
    lastQuery = q;
    if (q.length < 2) {
      const recent = store.get('recent-searches', []);
      box.innerHTML = recent.length ? `<section class="section recent-searches"><div class="section-head"><h2>Recherches récentes</h2><a href="#" data-rs-clear>Effacer</a></div>
        ${recent.map((r) => `<div class="rs" data-rs="${esc(r)}"><i class="fa-solid fa-clock-rotate-left"></i><span>${esc(r)}</span></div>`).join('')}</section>`
        : '<p class="empty">Cherche un artiste, un album ou un titre de ta bibliothèque.</p>';
      return;
    }
    box.innerHTML = loading();
    let r;
    try { r = await api(`/api/playlists/search?q=${enc(q)}`); } catch (err) {
      if (seq !== renderSeq || lastQuery !== q) return;
      if (err.offline) return searchDevice(box, q, seq, true); // pas de réseau : on cherche parmi les morceaux de l'appareil
      box.innerHTML = errorHtml(err); return;
    }
    if (seq !== renderSeq || lastQuery !== q) return;
    saveRecent(q);
    const tracks = (r.tracks || []).map((t) => ({ ...t, art: t.art || t.albumId }));
    const albums = r.albums || []; const artists = r.artists || [];
    if (!tracks.length && !albums.length && !artists.length) { box.innerHTML = `<p class="empty">Rien trouvé pour « ${esc(q)} » dans ta bibliothèque.</p>${Online.sectionHtml(q)}`; Online.bind(q, []); return; }
    pageTracks = tracks; pageSource = { label: `Recherche « ${q} »`, href: `/player/recherche?q=${enc(q)}` };
    const best = artists[0] ? { kind: 'Artiste', round: true, title: artists[0].name, art: artists[0].art, href: `/player/artiste/${enc(artists[0].id)}`, play: `data-play-artist="${esc(artists[0].id)}"` }
      : albums[0] ? { kind: 'Album', title: albums[0].title, art: albums[0].art, href: `/player/album/${enc(albums[0].id)}`, play: `data-play-album="${esc(albums[0].id)}"` }
        : { kind: 'Titre', title: tracks[0].title, art: tracks[0].art, href: tracks[0].albumId ? `/player/album/${enc(tracks[0].albumId)}` : '', play: 'data-play-track="0"' };
    const shown = Math.min(tracks.length, 50);
    const bestHtml = `<section class="section"><div class="section-head"><h2>Meilleur résultat</h2></div>
          <div class="best card${best.round ? ' is-round' : ''}" data-href="${esc(best.href)}" data-play-href="${esc(best.href)}" ${best.play}>
            <div class="best-art">${imgHtml(best.art, best.title, best.round ? null : 'fa-compact-disc')}</div>
            <div class="best-title">${esc(best.title)}</div><span class="best-kind">${best.kind}</span>
            <button type="button" class="card-play" aria-label="Lire"><i class="fa-solid fa-play"></i></button></div></section>`;
    const titlesHtml = tracks.length ? `<section class="section"><div class="section-head"><h2>Titres</h2></div>${trackRowsHtml(tracks.slice(0, 4), { showAlbum: false })}</section>` : '';
    const restHtml = `${shelfHtml('Artistes', artists.map(cardHtml.artist).join(''))}
      ${shelfHtml('Albums', albums.map(cardHtml.album).join(''))}
      ${tracks.length > 4 ? `<section class="section"><div class="section-head"><h2>Tous les titres</h2><span class="muted">${tracks.length}${r.more ? '+' : ''}</span></div><div id="all-tracks">${trackRowsHtml(tracks.slice(0, shown))}</div>
        ${tracks.length > shown ? '<button type="button" class="chip" id="more-tracks">Afficher plus</button>' : ''}</section>` : ''}`;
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
    albums: [['recent', 'Ajoutés récemment'], ['played', 'Écoutés récemment'], ['name', 'Nom (A → Z)'], ['name-desc', 'Nom (Z → A)'], ['year', 'Année de sortie'], ['random', 'Au hasard']],
    artistes: [['name', 'Nom (A → Z)'], ['name-desc', 'Nom (Z → A)']],
    titres: [['title', 'Titre (A → Z)'], ['title-desc', 'Titre (Z → A)'], ['artist', 'Artiste (A → Z)'], ['album', 'Album (A → Z)'], ['recent', 'Ajoutés récemment']],
    playlists: [['updated', 'Dernière mise à jour'], ['name', 'Nom (A → Z)'], ['name-desc', 'Nom (Z → A)']]
  };
  const LIB_DEFAULT = { albums: 'recent', artistes: 'name', titres: 'title', playlists: 'updated' };
  const sortsFor = (tab) => LIB_SORTS[tab].filter(([k]) => SERVER !== 'navidrome' || !((tab === 'albums' && k === 'name-desc') || tab === 'titres'));

  async function viewLibrary(seq) {
    view.classList.add('no-hero'); setTitle('Bibliothèque');
    const params = new URLSearchParams(location.search);
    const tab = LIB_SORTS[params.get('onglet')] ? params.get('onglet') : store.get('lib-tab', 'albums');
    const sorts = sortsFor(tab);
    const saved = store.get(`lib-sort-${tab}`, LIB_DEFAULT[tab]);
    const sort = sorts.some(([k]) => k === params.get('tri')) ? params.get('tri') : (sorts.some(([k]) => k === saved) ? saved : (sorts[0] || [''])[0]);
    const q = (params.get('q') || '').slice(0, 100);
    store.set('lib-tab', tab); if (sort) store.set(`lib-sort-${tab}`, sort);
    const urlOf = (o) => { const u = new URLSearchParams({ onglet: tab, ...(sort ? { tri: sort } : {}), ...(q ? { q } : {}), ...o }); [...u.keys()].forEach((k) => { if (!u.get(k)) u.delete(k); }); return `/player/bibliotheque?${u}`; };
    const chip = (k, label) => `<a class="chip${tab === k ? ' is-on' : ''}" data-go data-replace href="/player/bibliotheque?onglet=${k}">${label}</a>`;
    const what = { albums: 'les albums', artistes: 'les artistes', titres: 'les titres', playlists: 'les playlists' }[tab];
    view.innerHTML = `<h1 class="page">Bibliothèque</h1>
      <div class="chips">${chip('albums', 'Albums')}${chip('artistes', 'Artistes')}${chip('titres', 'Titres')}${chip('playlists', 'Playlists')}<a class="chip chip-offline" data-go href="/player/hors-ligne"><i class="fa-solid fa-circle-down"></i> Sur l'appareil</a>
        ${tab === 'playlists' ? '<button type="button" class="chip" data-new-playlist style="margin-left:auto"><i class="fa-solid fa-plus"></i> Nouvelle playlist</button>' : ''}</div>
      <div class="lib-tools">
        <div class="lib-filter"><i class="fa-solid fa-filter"></i>
          <input type="search" id="lib-q" value="${esc(q)}" placeholder="Filtrer ${what}" autocomplete="off" enterkeyhint="search" aria-label="Filtrer ${what}">
          <button type="button" class="clear" id="lib-q-clear" aria-label="Vider le filtre"${q ? '' : ' hidden'}><i class="fa-solid fa-xmark"></i></button></div>
        ${sorts.length > 1 ? `<select class="select" id="lib-sort" aria-label="Trier ${what}">${sorts.map(([k, l]) => `<option value="${k}"${k === sort ? ' selected' : ''}>${l}</option>`).join('')}</select>` : ''}
        ${tab === 'titres' ? offlineToggleHtml() : ''}
      </div>
      <div class="grid" id="lib-grid"></div><div class="sentinel" id="lib-more"></div><div id="lib-status">${loading()}</div>`;
    const sel = $('#lib-sort');
    if (sel) sel.addEventListener('change', () => go(urlOf({ tri: sel.value }), { replace: true }));
    // Filtre : la liste est relue au serveur (elle n'est chargée qu'en partie), sauf pour les playlists
    const input = $('#lib-q'); let timer = null;
    const apply = () => { const v = input.value.trim(); if (v === q) return; go(urlOf({ q: v }), { replace: true, keepFocus: true }); };
    input.addEventListener('input', () => { $('#lib-q-clear').hidden = !input.value; if (tab === 'playlists') return filterPlaylists(); clearTimeout(timer); timer = setTimeout(apply, 400); });
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter') { clearTimeout(timer); apply(); } if (e.key === 'Escape' && input.value) { e.stopPropagation(); input.value = ''; input.dispatchEvent(new Event('input')); } });
    $('#lib-q-clear').addEventListener('click', () => { input.value = ''; input.dispatchEvent(new Event('input')); if (tab !== 'playlists') { clearTimeout(timer); apply(); } input.focus(); });
    const grid = $('#lib-grid'); const status = $('#lib-status');

    if (tab === 'playlists') {
      try {
        let lists = homeData ? homeData.playlists : (await api('/api/player/home')).playlists;
        if (seq !== renderSeq) return;
        lists = lists.slice();
        if (sort === 'name' || sort === 'name-desc') lists.sort((a, b) => a.title.localeCompare(b.title, 'fr', { sensitivity: 'base' }) * (sort === 'name-desc' ? -1 : 1));
        grid.innerHTML = DRAFTS.map((d) => `<div class="card is-draft" data-name="${esc(fold(d))}" title="Vide : ajoute-lui un titre avec « … » › Ajouter à une playlist">
            <div class="card-cover">${phHtml(d, 'fa-list')}<button type="button" class="card-more" data-draft-rm="${esc(d)}" aria-label="Abandonner ${esc(d)}" title="Abandonner"><i class="fa-solid fa-xmark"></i></button></div>
            <div class="card-title">${esc(d)}</div><div class="card-sub">Vide · créée au premier titre ajouté</div></div>`).join('')
          + lists.map((p) => cardHtml.playlist(p).replace('<div class="card"', `<div class="card" data-name="${esc(fold(p.title))}"`)).join('');
        status.innerHTML = lists.length || DRAFTS.length ? '' : '<p class="empty">Aucune playlist. Crée-en une avec « Nouvelle playlist », puis ajoute-lui des titres avec « … » › Ajouter à une playlist.</p>';
        filterPlaylists();
      } catch (err) { status.innerHTML = errorHtml(err); }
      renderPlayState(); return;
    }
    if (tab === 'titres') {
      bindOfflineToggle(() => go(urlOf({}), { replace: true }));
      if (deviceOnly() || navigator.onLine === false) return libraryTracksDevice(seq, sort, q, urlOf({}), !deviceOnly());
      return libraryTracks(seq, sort, q, urlOf({}));
    }

    let start = 0; let busy = false; let done = false;
    const url = (s) => (tab === 'albums' ? `/api/player/albums?sort=${sort}` : `/api/player/artists?sort=${sort}`) + `&start=${s}&size=60${q ? `&q=${enc(q)}` : ''}`;
    const more = async () => {
      if (busy || done || seq !== renderSeq) return;
      busy = true;
      try {
        const r = await api(url(start));
        if (seq !== renderSeq) return;
        if (serverChanged(r)) return;
        grid.insertAdjacentHTML('beforeend', r.items.map(tab === 'albums' ? cardHtml.album : cardHtml.artist).join(''));
        start += r.items.length; done = !r.more || !r.items.length;
        status.innerHTML = done && !start ? `<p class="empty">${q ? `Rien ne correspond à « ${esc(q)} ».` : tab === 'albums' ? (sort === 'played' ? 'Aucun album écouté pour l\'instant.' : 'Aucun album.') : 'Aucun artiste.'}</p>`
          : done ? (q && r.sorted === false ? '<p class="muted lib-note">Filtré par le serveur : dans l\'ordre de sa recherche.</p>' : '') : loading();
        renderPlayState();
      } catch (err) { busy = false; return loadFailed(status, err, more); }
      busy = false;
      if (!done && $('#lib-more') && $('#lib-more').getBoundingClientRect().top < window.innerHeight + 400) more();
    };
    watchSentinel(more);
    more();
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
  function filterPlaylists() {
    const f = fold($('#lib-q') ? $('#lib-q').value : ''); let any = false;
    $$('#lib-grid .card').forEach((c) => { const ok = !f || (c.dataset.name || '').includes(f); c.style.display = ok ? '' : 'none'; any = any || ok; });
    const st = $('#lib-status');
    if (st && f && !any) st.innerHTML = '<p class="empty">Aucune playlist ne correspond.</p>';
    else if (st && st.querySelector('.empty') && f) st.innerHTML = '';
  }

  /** Une page n'a pas pu être chargée (serveur occupé, trop de requêtes…) : on s'arrête et on propose de réessayer. */
  function loadFailed(status, err, retry) {
    status.innerHTML = `${errorHtml(err)}<button type="button" class="chip" data-retry>Réessayer</button>`;
    $('[data-retry]', status).addEventListener('click', () => { status.innerHTML = loading(); retry(); });
  }
  /** Chargement au fil du défilement : la suite quand on approche du bas. */
  function watchSentinel(more) {
    const io = new IntersectionObserver((entries) => { if (entries.some((e) => e.isIntersecting)) more(); }, { root: $('#main'), rootMargin: '800px' });
    io.observe($('#lib-more'));
    cleanup = () => io.disconnect();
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
    pageTracks = list; pageSource = { label: q ? `Titres « ${q} » (sur l'appareil)` : 'Titres sur l\'appareil', href };
    $('#lib-grid').outerHTML = `${noNetwork ? '<p class="muted off-note"><i class="fa-solid fa-plane"></i> Pas de connexion : seulement les morceaux gardés sur l\'appareil.</p>' : ''}
      <div class="actions" style="padding-top:0">
        <button type="button" class="btn-play" data-play-page="${esc(href)}" aria-label="Lire les titres"${list.length ? '' : ' disabled'}><i class="fa-solid fa-play"></i></button>
        <button type="button" class="btn-icon" data-page-shuffle aria-label="Lecture aléatoire" title="Lecture aléatoire"${list.length ? '' : ' disabled'}><i class="fa-solid fa-shuffle"></i></button>
        <span class="muted" id="lib-count">${plural(list.length, 'titre', 'titres')} sur l'appareil</span></div>
      <div class="tracks" id="lib-tracks">${list.length ? trackRowsHtml(list) : ''}</div>`;
    $('#lib-status').innerHTML = list.length ? '' : `<p class="empty">${q ? `Aucun morceau gardé sur l'appareil ne correspond à « ${esc(q)} ».` : 'Aucun morceau sur l\'appareil. Active « Garder sur l\'appareil » sur une playlist pour l\'écouter sans réseau.'}</p>`;
    markCurrent(); renderPlayState();
  }
  function libraryTracks(seq, sort, q, href) {
    const PAGE = 500;
    pageTracks = []; pageSource = { label: q ? `Titres « ${q} »` : 'Tous les titres', href };
    $('#lib-grid').outerHTML = `<div class="actions" style="padding-top:0">
        <button type="button" class="btn-play" data-play-page="${esc(href)}" aria-label="Lire les titres"><i class="fa-solid fa-play"></i></button>
        <button type="button" class="btn-icon" data-page-shuffle aria-label="Lecture aléatoire" title="Lecture aléatoire"><i class="fa-solid fa-shuffle"></i></button>
        <span class="muted" id="lib-count"></span></div>
      <div id="lib-prev"></div>
      <div class="tracks" id="lib-tracks"><div class="tracks-head"><span style="text-align:right">#</span><span>Titre</span><span>Album</span><span style="text-align:right"><i class="fa-regular fa-clock"></i></span><span></span></div></div>
      <nav class="az" id="lib-az" hidden aria-label="Aller à la lettre"></nav>`;
    const list = $('#lib-tracks'); const status = $('#lib-status');
    const win = { start: 0, busy: false, done: false, total: null, gen: 0 }; // gen : change à chaque saut (réponses d'avant ignorées)
    const rowsHtml = (items, from) => items.map((t, k) => trackRowHtml(t, from + k, { pos: win.start + from + k + 1 })).join('');
    const renumber = () => { $$('.trow', list).forEach((r, k) => { r.dataset.i = k; const m = r.querySelector('[data-more]'); if (m) m.dataset.more = k; }); };
    const url = (start, size) => `/api/player/tracks?sort=${sort}&start=${start}&size=${size}${q ? `&q=${enc(q)}` : ''}`;
    // Après un saut à une lettre : en remontant, les titres d'avant se chargent tout seuls (zone en haut de la liste)
    const prevBtn = () => {
      $('#lib-prev').innerHTML = win.start > 0 ? `<div class="lib-prev"><span class="spinner"></span> ${plural(win.start, 'titre', 'titres')} avant</div>` : '';
    };

    const more = async () => {
      if (win.busy || win.done || seq !== renderSeq) return;
      win.busy = true;
      try {
        const gen = win.gen;
        const r = await api(url(win.start + pageTracks.length, PAGE));
        if (seq !== renderSeq || gen !== win.gen) return;
        if (serverChanged(r)) return;
        const from = pageTracks.length;
        pageTracks.push(...r.items);
        list.insertAdjacentHTML('beforeend', rowsHtml(r.items, from));
        win.done = !r.more || !r.items.length;
        if (r.total) win.total = r.total;
        $('#lib-count').textContent = win.total ? plural(win.total, 'titre', 'titres') : (win.done ? plural(win.start + pageTracks.length, 'titre', 'titres') : '');
        status.innerHTML = win.done && !pageTracks.length && !win.start ? `<p class="empty">${q ? `Aucun titre ne correspond à « ${esc(q)} ».` : 'Aucun titre.'}</p>` : win.done ? '' : loading();
        markCurrent(); renderPlayState();
      } catch (err) { win.busy = false; return loadFailed(status, err, more); }
      win.busy = false;
      if (!win.done && $('#lib-more') && $('#lib-more').getBoundingClientRect().top < window.innerHeight + 600) more();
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
        renumber(); prevBtn();
        main.scrollTop += list.offsetHeight - before;
        markCurrent(); renderPlayState();
      } catch (err) { toast(err.message); win.busy = false; return; }
      win.busy = false;
      // Toujours en haut (défilement rapide vers le haut) : le paquet d'avant
      const z = $('#lib-prev'); const m = $('#main').getBoundingClientRect();
      if (win.start && z && z.getBoundingClientRect().bottom > m.top - 800) previous();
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

    watchSentinel(more);
    const topIO = new IntersectionObserver((entries) => { if (entries.some((e) => e.isIntersecting) && win.start) previous(); }, { root: $('#main'), rootMargin: '800px 0px 0px 0px' });
    topIO.observe($('#lib-prev'));
    const bottomCleanup = cleanup;
    let cleanupAz = null; // bulle de la lettre (barre # A … Z), posée sur la page
    cleanup = () => { if (bottomCleanup) bottomCleanup(); topIO.disconnect(); if (cleanupAz) cleanupAz(); };
    more();

    // Index alphabétique (titre A → Z ou Z → A, sans filtre)
    api(`/api/player/tracks/index?sort=${sort}${q ? `&q=${enc(q)}` : ''}`).then((r) => {
      if (seq !== renderSeq || !r.letters) return;
      const az = $('#lib-az');
      az.innerHTML = r.letters.map((l) => `<button type="button" data-az="${l.offset}"${l.count ? '' : ' disabled'} title="${l.count ? `${l.letter} : ${plural(l.count, 'titre', 'titres')}` : `Aucun titre en ${l.letter}`}">${l.letter}</button>`).join('');
      az.hidden = false; placeAz();
      // Toucher et glisser le long de la barre (téléphone) : la liste suit le doigt, lettre par lettre (comme les
      // contacts de l'iPhone), avec la lettre en grand à côté. Seule la hauteur compte : le doigt peut déborder de la barre.
      let target = null; let lastJump = 0; let jumpTimer = null;
      const bubble = document.createElement('div'); bubble.className = 'az-bubble'; bubble.hidden = true; document.body.appendChild(bubble);
      cleanupAz = () => bubble.remove();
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
    }).catch(() => {});
  }

  // --- Album ---
  async function viewAlbum(seq, id) {
    view.classList.remove('no-hero'); view.innerHTML = loading();
    const d = await api(`/api/player/album?id=${enc(id)}`);
    if (seq !== renderSeq) return;
    const a = d.album; const tracks = d.tracks.map((t) => ({ ...t, album: t.album || a.title, albumId: t.albumId || a.id, art: t.art || a.art }));
    const href = `/player/album/${enc(a.id)}`;
    pageTracks = tracks; pageSource = { label: a.title, href };
    setTitle(a.title);
    const total = tracks.reduce((s, t) => s + (t.duration || 0), 0);
    view.innerHTML = `<div class="hero" style="--hero:hsl(${hue(a.title)} 45% 35%)">
        <div class="hero-art">${imgHtml(a.art, a.title, 'fa-compact-disc', 'big')}</div>
        <div class="hero-text"><div class="hero-kind">Album</div><h1 class="hero-title">${esc(a.title)}</h1>
          <div class="hero-meta">${a.artistId ? `<a data-go href="/player/artiste/${enc(a.artistId)}">${esc(a.artist)}</a>` : `<b>${esc(a.artist)}</b>`}${a.year ? ` · ${a.year}` : ''} · ${plural(tracks.length, 'titre', 'titres')}${total ? `, ${fmtLong(total)}` : ''}</div></div></div>
      <div class="actions">
        <button type="button" class="btn-play" data-play-page="${esc(href)}" aria-label="Lire l'album"><i class="fa-solid fa-play"></i></button>
        <button type="button" class="btn-icon" data-page-shuffle aria-label="Lecture aléatoire" title="Lecture aléatoire"><i class="fa-solid fa-shuffle"></i></button>
        <button type="button" class="btn-icon" data-page-more aria-label="Plus d'options" title="Plus d'options"><i class="fa-solid fa-ellipsis"></i></button>
      </div>
      <div id="album-dl"></div>
      <div id="album-tracks">${tracks.length ? trackRowsHtml(tracks, { numbered: true, showArt: false, showAlbum: false, discs: true }) : '<p class="empty">Aucun titre dans cet album.</p>'}</div>
      <div id="more-albums"></div>`;
    markCurrent(); renderPlayState();
    if (showMissing()) albumMissing(seq, a); // morceaux manquants (liste officielle), en arrière-plan
    // « Plus de <artiste> » : ses autres albums
    if (a.artistId) {
      api(`/api/player/artist?id=${enc(a.artistId)}`).then((r) => {
        if (seq !== renderSeq) return;
        const others = r.albums.filter((x) => x.id !== a.id);
        if (others.length) { $('#more-albums').innerHTML = shelfHtml(`Plus de ${r.artist.name}`, others.map(cardHtml.album).join(''), `/player/artiste/${enc(a.artistId)}`); renderPlayState(); }
      }).catch(() => {});
    }
  }

  // --- Album : morceaux manquants, à télécharger ----------------------------------------------------------------
  // Les morceaux de la liste officielle (Deezer) qu'on n'a pas sont ajoutés à leur place, grisés, avec les 3 boutons de
  // téléchargement ; « Compléter l'album » les demande tous. Ils passent par l'Import par lot (recherche Soulseek puis
  // téléchargement) ; l'état de chacun est relu toutes les 3 s, et l'album l'est aussi quand un morceau vient d'arriver.
  const QUALITIES = [['greater', 'Lossless', 'fa-gem', 'Lossless (sans perte : FLAC, ALAC…)'], ['exact', '320k', 'fa-download', 'MP3 320 kbps'], ['lower', '< 320k', 'fa-bolt', 'MP3 moins de 320 kbps']];
  const ACTIVE = ['pending', 'working', 'started'];
  function missingRowHtml(t, k, st) {
    const state = st ? st.status : '';
    let right;
    if (state === 'pending') right = '<span class="dl-state is-wait"><i class="fa-regular fa-clock"></i><span>En file d\'attente</span></span>';
    else if (state === 'working') right = '<span class="dl-state is-search"><i class="fa-solid fa-circle-notch fa-spin"></i><span>Recherche…</span></span>';
    else if (state === 'started') right = '<span class="dl-state is-dl"><span class="dl-bar"><b></b></span><span>Téléchargement…</span></span>';
    else if (state === 'done') right = '<span class="dl-state is-done"><i class="fa-solid fa-check"></i><span>Téléchargé · arrive dans la bibliothèque…</span></span>';
    else {
      const failed = state === 'failed' || state === 'error';
      const why = (st && st.message) || 'Le téléchargement n\'a pas abouti.';
      right = `${failed ? `<button type="button" class="dl-state is-fail" data-fail="${k}" data-tip="${esc(why)}" aria-label="Échec : ${esc(why)}"><i class="fa-solid fa-triangle-exclamation"></i><span>Échec</span></button>` : ''}
        <span class="dl-btns">${QUALITIES.map(([q, label, icon, title]) => `<button type="button" class="dl-btn is-${q}" data-dl="${k}" data-q="${q}" title="Télécharger : ${esc(title)}" aria-label="Télécharger ${esc(t.title)} en ${esc(title)}"><i class="fa-solid ${icon}"></i><span>${esc(label)}</span></button>`).join('')}</span>`;
    }
    return `<div class="trow is-missing${state ? ` is-${state}` : ''}" data-miss="${k}">
      <div class="trow-no"><span class="n">${t.pos}</span></div>
      <div class="trow-main"><div class="trow-text"><div class="trow-title">${esc(t.title)}</div><div class="trow-artist">${t.featuring ? `${/^feat/i.test(t.featuring) ? '' : 'feat. '}${esc(t.featuring)} · ` : ''}Pas dans ta bibliothèque</div></div></div>
      <div class="trow-dur">${t.duration ? fmt(t.duration) : ''}</div>
      <div class="dl-cell">${right}</div></div>`;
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
          <div class="album-dl-text"><i class="fa-solid fa-circle-half-stroke"></i> ${catalog ? `<b>Pas dans ta bibliothèque</b> · ${plural(m.missing, 'titre', 'titres')} à télécharger` : `<b>${plural(m.missing, 'titre manque', 'titres manquent')}</b> à cet album`}${active ? ` · ${plural(active, 'en cours', 'en cours')}` : ''}
            <button type="button" class="src-info" data-src-info="${esc(m.source.name || 'Deezer')}" aria-label="D'où vient la liste des morceaux ?" title="D'où vient la liste des morceaux ?"><i class="fa-solid fa-info"></i></button></div>
          ${albumReq && albumReq.status !== 'cancelled' && albumReq.status !== 'failed' ? `<span class="album-req">Album entier : ${esc({ queued: 'en file d\'attente', waiting: 'pas de source pour l\'instant, nouvel essai plus tard', searching: 'recherche…', downloading: 'téléchargement…', done: 'téléchargé, arrive dans la bibliothèque…' }[albumReq.status] || albumReq.status)}</span>`
    : catalog ? '<button type="button" class="btn-accent" data-whole><i class="fa-solid fa-compact-disc"></i> Télécharger l\'album</button>' : ''}
          ${left ? `<button type="button" class="${catalog ? 'chip' : 'btn-accent'}" data-complete><i class="fa-solid fa-download"></i> ${catalog ? 'Titre par titre' : 'Compléter l\'album'}</button>` : ''}
          <div id="album-dl-note"></div></div>`;
      markCurrent(); renderPlayState();
    };
    paint();

    // État des téléchargements (Import par lot) ; quand un morceau est arrivé, on relit l'album
    let timer = null; let lastAlbumCheck = 0;
    const poll = async () => {
      if (seq !== renderSeq) return;
      try {
        const r = await post('/api/player/downloads/status', { tracks: missing.map((t) => ({ artist: a.artist, title: t.title })) });
        statuses = r.statuses || {};
        const note = $('#album-dl-note');
        const waiting = Object.values(statuses).some((x) => x.status === 'pending');
        if (seq !== renderSeq) return;
        paint();
        if (note && r.paused && waiting) {
          $('#album-dl-note').innerHTML = '<span class="paused"><i class="fa-solid fa-pause"></i> La file de l\'Import par lot est en pause : rien ne part tant qu\'elle n\'est pas reprise. <button type="button" class="chip" data-batch-resume>Reprendre la file</button></span>';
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
      if (arrived && !catalog && Date.now() - lastAlbumCheck > 15000) {
        lastAlbumCheck = Date.now();
        try {
          const again = await api(`/api/player/album/missing?id=${enc(a.id)}`);
          if (seq === renderSeq && again.missing !== m.missing) return render(false); // l'album a changé : on le réaffiche
        } catch (e) { /* plus tard */ }
      }
      // Un échec disparaît 5 minutes après (les boutons reviennent) : on repasse à ce moment-là
      const ends = Object.values(statuses).filter((x) => ['failed', 'error', 'cancelled'].includes(x.status) && x.endedAt).map((x) => x.endedAt + 5 * 60 * 1000 - Date.now());
      const failWait = ends.length ? Math.max(5000, Math.min(...ends) + 1000) : null;
      if (seq === renderSeq && (busy || arrived || failWait)) timer = setTimeout(poll, busy ? 3000 : arrived ? 15000 : failWait);
    };
    const start = () => { clearTimeout(timer); poll(); };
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
          const r = await api(`/api/player/albums?sort=name&start=0&size=50&q=${enc(q)}`);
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

    async function enqueue(list, quality) {
      try {
        const r = await post('/api/batch/import', { mode: 'track', qualityMode: quality, items: list.map((t) => ({ artist: a.artist, title: t.title, album: a.title, mode: 'track', qualityMode: quality,
          // Tags de CET album imposés au fichier trouvé (sinon il garde ceux de sa compilation et se range ailleurs)
          albumSlot: { album: a.title, albumArtist: a.artist, year: Number(a.year) || null, track: Number(t.pos) || null, trackCount: (m.tracks || []).length || null } })) });
        toast(r.added > 1 ? `${r.added} titres envoyés au téléchargement` : r.added ? 'Titre envoyé au téléchargement' : 'Déjà en file d\'attente');
        list.forEach((t) => { statuses[keyOf(t)] = { status: 'pending', message: '' }; });
        paint(); start();
      } catch (err) { toast(err.message); }
    }
    box.addEventListener('click', (e) => {
      const f = e.target.closest('[data-fail]');
      if (f) { toast(f.dataset.tip); return; } // téléphone : pas de survol, le message s'affiche en bas
      const b = e.target.closest('[data-dl]');
      if (b) enqueue([missing[Number(b.dataset.dl)]], b.dataset.q);
    });
    $('#album-dl').addEventListener('click', async (e) => {
      if (e.target.closest('[data-batch-resume]')) { try { await post('/api/batch/resume', {}); toast('File reprise'); } catch (err) { toast(err.message); } start(); return; }
      const w = e.target.closest('[data-whole]');
      if (w) { // l'album entier, comme sur la page Album du site (un dossier Soulseek complet)
        openMenu(w, QUALITIES.map(([q, , icon, title]) => ({ icon, label: `L'album en ${title}`, run: async () => {
          try {
            const qual = { greater: 'flac', exact: '320', lower: 'mp3' }[q];
            const r = await api('/api/player/online/requests', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ kind: 'album', id: m.source.id, artist: a.artist, title: a.title, year: Number(a.year) || undefined, quality: qual }) });
            albumReq = r.request || null;
            toast('Album envoyé au téléchargement');
            paint(); start();
          } catch (err) { toast(err.message); }
        } })));
        return;
      }
      const c = e.target.closest('[data-complete]');
      if (!c) return;
      const todo = missing.filter((t) => !statuses[keyOf(t)] || ['failed', 'error', 'cancelled'].includes(statuses[keyOf(t)].status));
      openMenu(c, QUALITIES.map(([q, , icon, title]) => ({ icon, label: `${plural(todo.length, 'titre', 'titres')} en ${title}`, run: () => enqueue(todo, q) })));
    });
    start();
  }

  /**
   * Album du catalogue (Deezer) qu'on n'a pas : ouvert depuis la discographie grisée d'un artiste. Même présentation qu'une
   * page album, tous les morceaux « manquants » : trois qualités par morceau, « Télécharger l'album »
   * (l'album entier, comme sur le site) ou « Titre par titre ». Quand il arrive dans la bibliothèque, il a sa vraie page.
   */
  async function viewCatalogAlbum(seq, id) {
    view.classList.remove('no-hero'); view.innerHTML = loading();
    const d = await api(`/api/album/${enc(id)}`);
    if (seq !== renderSeq) return;
    const kind = new URLSearchParams(location.search).get('type') || 'Album';
    const a = { id: `catalogue-${d.id}`, title: d.title, artist: d.artist, year: d.year && d.year !== 'N/A' ? d.year : '' };
    pageTracks = []; pageSource = null;
    setTitle(d.title);
    const total = (d.tracks || []).reduce((n, t) => n + (t.duration || 0), 0);
    view.innerHTML = `<div class="hero is-catalog" style="--hero:hsl(${hue(d.title)} 25% 35%)">
        <div class="hero-art">${d.cover ? `<img src="${esc(d.cover)}" alt="">` : phHtml(d.title, 'fa-compact-disc')}</div>
        <div class="hero-text"><div class="hero-kind">${esc(kind)} · pas dans ta bibliothèque</div><h1 class="hero-title">${esc(d.title)}</h1>
          <div class="hero-meta"><b>${esc(d.artist)}</b>${a.year ? ` · ${a.year}` : ''} · ${plural((d.tracks || []).length, 'titre', 'titres')}${total ? `, ${fmtLong(total)}` : ''}</div></div></div>
      <div id="album-dl"></div>
      <div id="album-tracks"></div>`;
    const tracks = (d.tracks || []).map((t, i) => ({ title: t.title, featuring: t.featuring || '', duration: t.duration || 0, pos: t.index || i + 1, missing: true }));
    if (!tracks.length) { $('#album-tracks').innerHTML = '<p class="empty">Le catalogue ne donne pas la liste des morceaux de cet album.</p>'; return; }
    albumMissing(seq, a, { missing: tracks.length, tracks, source: { id: d.id, name: 'Deezer' } });
  }

  // --- Artiste ---
  async function viewArtist(seq, id) {
    view.classList.remove('no-hero'); view.innerHTML = loading();
    const d = await api(`/api/player/artist?id=${enc(id)}`);
    if (seq !== renderSeq) return;
    const a = d.artist; const href = `/player/artiste/${enc(a.id)}`;
    pageTracks = []; pageSource = { label: a.name, href };
    setTitle(a.name);
    view.innerHTML = `<div class="hero is-artist" style="--hero:hsl(${hue(a.name)} 45% 35%)">
        <div class="hero-art">${imgHtml(a.art || (d.albums[0] && d.albums[0].art), a.name, null, 'big')}</div>
        <div class="hero-text"><div class="hero-kind">Artiste</div><h1 class="hero-title">${esc(a.name)}</h1>
          <div class="hero-meta">${plural(d.albums.length, 'album', 'albums')}</div></div></div>
      <div class="actions">
        <button type="button" class="btn-play" data-play-page="${esc(href)}" aria-label="Lire"><i class="fa-solid fa-play"></i></button>
        <button type="button" class="btn-icon" data-page-shuffle aria-label="Lecture aléatoire" title="Lecture aléatoire"><i class="fa-solid fa-shuffle"></i></button>
      </div>
      <section class="section"><div class="section-head"><h2>Discographie</h2><span class="muted disco-meta" id="artist-disco-meta"></span></div>
        <div class="grid" id="artist-disco">${d.albums.map(cardHtml.album).join('')}</div></section>`;
    renderPlayState();
    if (showMissing()) Online.artistDiscography(seq, a, d.albums);
  }

  // --- Playlist ---
  async function viewPlaylist(seq, id) {
    view.classList.remove('no-hero'); view.innerHTML = loading();
    let d; let fromDevice = false;
    try { d = await api(`/api/player/playlist?id=${enc(id)}`); } catch (err) {
      d = await Offline.saved(id).catch(() => null); // sans réseau : la playlist gardée sur l'appareil
      if (!d) throw err;
      fromDevice = true;
    }
    if (seq !== renderSeq) return;
    if (!fromDevice && Offline.all()[id]) Offline.refresh(id, d).catch(() => {});
    const p = d.playlist; const tracks = d.tracks; const href = `/player/playlist/${enc(p.id)}`;
    pageTracks = tracks; pageSource = { label: p.title, href };
    setTitle(p.title);
    const arts = [...new Set(tracks.map((t) => t.art).filter(Boolean))].slice(0, 4);
    // Image de la playlist sur le serveur ; sinon une mosaïque des pochettes de ses titres
    const cover = p.art ? imgHtml(p.art, p.title, 'fa-list', 'big') : arts.length >= 4 ? `<div class="mosaic">${arts.map((x) => `<img src="${esc(artUrl(x, false))}" alt="">`).join('')}</div>` : arts.length ? imgHtml(arts[0], p.title, 'fa-list', 'big') : phHtml(p.title, 'fa-list');
    const total = tracks.reduce((s, t) => s + (t.duration || 0), 0);
    view.innerHTML = `<div class="hero" style="--hero:hsl(${hue(p.title)} 45% 35%)">
        <div class="hero-art">${cover}</div>
        <div class="hero-text"><div class="hero-kind">Playlist</div><h1 class="hero-title">${esc(p.title)}</h1>
          <div class="hero-meta">${plural(tracks.length, 'titre', 'titres')}${total ? `, ${fmtLong(total)}` : ''}</div></div></div>
      <div class="actions">
        <button type="button" class="btn-play" data-play-page="${esc(href)}" aria-label="Lire la playlist"${tracks.length ? '' : ' disabled'}><i class="fa-solid fa-play"></i></button>
        <button type="button" class="btn-icon" data-page-shuffle aria-label="Lecture aléatoire" title="Lecture aléatoire"><i class="fa-solid fa-shuffle"></i></button>
        <button type="button" class="btn-icon" data-page-more aria-label="Plus d'options" title="Plus d'options"><i class="fa-solid fa-ellipsis"></i></button>
        <label class="switch" title="Garder les morceaux de cette playlist sur l'appareil, pour les écouter sans connexion">
          <input type="checkbox" role="switch" data-offline="${esc(p.id)}" ${Offline.all()[p.id] ? 'checked' : ''}${tracks.length ? '' : ' disabled'}><span class="switch-track"><span class="switch-knob"></span></span>
          <span class="switch-label">Hors ligne</span></label>
        <span class="offline-status" id="offline-status" aria-live="polite">${fromDevice ? 'Sans réseau : playlist gardée sur l\'appareil' : ''}</span>
      </div>
      ${tracks.length ? trackRowsHtml(tracks) : '<p class="empty">Cette playlist est vide. Ajoute-lui des titres avec « … » › Ajouter à une playlist, sur un titre ou un album.</p>'}`;
    markCurrent(); renderPlayState();
    if (Offline.all()[p.id]) paintOffline(p.id);
  }
  /** État hors ligne de la playlist affichée : avancement du téléchargement, ou nombre de titres gardés. */
  async function paintOffline(pid) {
    const el = $('#offline-status'); const sw = $(`[data-offline="${CSS.escape(pid)}"]`);
    if (!el || !sw) return;
    if (!Offline.all()[pid]) { el.textContent = ''; return; }
    const pr = Offline.progress[pid];
    if (pr && pr.running) { el.textContent = `Téléchargement… ${pr.done} / ${pr.total}`; return; }
    const rec = Offline.all()[pid]; let n = 0;
    for (const id of rec.ids) if (await Offline.has(id)) n++;
    el.textContent = n === rec.ids.length ? `${plural(n, 'titre', 'titres')} sur l'appareil` : `${n} / ${rec.ids.length} titres sur l'appareil${pr && pr.failed ? ` · ${pr.failed} en échec` : ''}`;
  }
  // Interrupteur « Hors ligne » d'une playlist
  document.addEventListener('change', async (e) => {
    const sw = e.target.closest('[data-offline]'); if (!sw) return;
    const pid = sw.dataset.offline;
    sw.disabled = true;
    try {
      if (sw.checked) {
        const d = await api(`/api/player/playlist?id=${enc(pid)}`);
        await Offline.enable(pid, d);
        toast(`« ${d.playlist.title} » : ${plural(d.tracks.length, 'titre', 'titres')} téléchargés sur l'appareil, un à la fois`);
      } else {
        const rec = Offline.all()[pid];
        const ok = await askConfirm(`Retirer <b>${esc(rec ? rec.title : 'cette playlist')}</b> de l'appareil ?<br><span class="muted">Ses morceaux ne seront plus écoutables sans connexion. Ceux qui sont aussi dans une autre playlist hors ligne restent.</span>`, 'Retirer');
        if (!ok) { sw.checked = true; return; }
        await Offline.disable(pid);
        toast('Playlist retirée de l\'appareil');
      }
    } catch (err) { sw.checked = !sw.checked; toast(err.message); } finally { sw.disabled = false; paintOffline(pid); }
  });
  // Au lancement : reprendre les téléchargements hors ligne interrompus
  if (navigator.onLine && Offline.supported()) setTimeout(() => Object.keys(Offline.all()).forEach((pid) => Offline.sync(pid)), 4000);
  document.addEventListener('offline-progress', (e) => { if ($(`[data-offline="${CSS.escape(e.detail.pid)}"]`)) paintOffline(e.detail.pid); });

  // --- Page « Sur l'appareil » : la musique gardée pour l'écoute hors ligne, playlist par playlist --------------
  const offOpen = new Set(); // playlists dépliées
  async function viewOffline(seq) {
    view.classList.add('no-hero'); view.innerHTML = loading();
    if (!Offline.supported()) {
      view.innerHTML = `<h1 class="page">Sur l'appareil</h1>
        <div class="off-warn"><i class="fa-solid fa-lock-open"></i><div><b>Pas disponible avec cette adresse</b>
        <p>Pour garder de la musique, le navigateur exige une connexion sécurisée : une adresse en <code>https://</code>. Ici, le lecteur est ouvert en <code>${esc(location.origin)}</code>, sans chiffrement : le navigateur bloque le stockage hors ligne, comme l'installation en application.</p>
        <p>Avec une adresse https (par exemple un nom de domaine derrière Caddy : SECURITE.md, partie 3), l'interrupteur « Hors ligne » des playlists et cette page fonctionnent.</p></div></div>`;
      return;
    }
    const lists = Object.entries(Offline.all());
    const [sizes, est] = await Promise.all([Offline.sizes(), navigator.storage && navigator.storage.estimate ? navigator.storage.estimate().catch(() => null) : null]);
    const datas = await Promise.all(lists.map(([pid]) => Offline.saved(pid).catch(() => null)));
    if (seq !== renderSeq) return;
    let total = 0; for (const v of sizes.values()) total += v;
    const free = est && est.quota ? Math.max(0, est.quota - (est.usage || 0)) : null;
    const rows = lists.sort((a, b) => a[1].title.localeCompare(b[1].title, 'fr', { sensitivity: 'base' })).map(([pid, rec]) => {
      const d = datas[lists.findIndex(([x]) => x === pid)];
      const byId = new Map(((d && d.tracks) || []).map((t) => [t.id, t]));
      const kept = rec.ids.filter((id) => sizes.has(id));
      const bytes = kept.reduce((n, id) => n + (sizes.get(id) || 0), 0);
      const pr = Offline.progress[pid];
      const arts = [...new Set(rec.ids.map((id) => (byId.get(id) || {}).art).filter(Boolean))].slice(0, 4);
      const cover = arts.length >= 4 ? `<div class="mosaic">${arts.map((x) => `<img src="${esc(artUrl(x, false))}" alt="">`).join('')}</div>` : arts.length ? imgHtml(arts[0], rec.title, 'fa-list', false) : phHtml(rec.title, 'fa-list');
      const state = pr && pr.running ? `Téléchargement… ${pr.done} / ${pr.total}` : kept.length === rec.ids.length ? 'Tout est sur l\'appareil' : `${rec.ids.length - kept.length} en attente${pr && pr.failed ? ` · ${pr.failed} en échec` : ''}`;
      const pct = rec.ids.length ? Math.round((kept.length / rec.ids.length) * 100) : 100;
      const tracks = rec.ids.map((id) => {
        const t = byId.get(id) || { title: 'Titre', artist: '' }; const sz = sizes.get(id);
        return `<li class="off-track"><span class="off-t-main"><span class="off-t-title">${esc(t.title)}</span><span class="off-t-sub">${esc(t.artist || '')}</span></span>
          <span class="off-t-size">${sz != null ? fmtBytes(sz) : ''}</span>
          <i class="fa-solid ${sz != null ? 'fa-circle-check is-ok' : 'fa-clock'}" title="${sz != null ? 'Sur l\'appareil' : 'Pas encore téléchargé'}"></i></li>`;
      }).join('');
      return `<section class="off-pl${offOpen.has(pid) ? ' is-open' : ''}" data-off-pl="${esc(pid)}">
        <div class="off-head">
          <a class="off-cover" data-go href="/player/playlist/${enc(pid)}">${cover}</a>
          <button type="button" class="off-info" data-off-toggle aria-expanded="${offOpen.has(pid)}">
            <span class="off-title">${esc(rec.title)}</span>
            <span class="off-sub">${plural(kept.length, 'titre', 'titres')}${kept.length !== rec.ids.length ? ` sur ${rec.ids.length}` : ''} · ${fmtBytes(bytes)}${Lib.list.length > 1 && rec.profileName ? ` · ${esc(rec.profileName)}` : ''}</span>
            <span class="off-state">${esc(state)}</span>
            ${pct < 100 ? `<span class="off-bar"><span style="width:${pct}%"></span></span>` : ''}
          </button>
          <button type="button" class="btn-icon" data-off-play aria-label="Lire « ${esc(rec.title)} »" title="Lire"${kept.length ? '' : ' disabled'}><i class="fa-solid fa-play"></i></button>
          <button type="button" class="btn-icon" data-off-remove aria-label="Retirer « ${esc(rec.title)} » de l'appareil" title="Retirer de l'appareil"><i class="fa-solid fa-trash-can"></i></button>
          <button type="button" class="btn-icon off-chev" data-off-toggle aria-label="Voir les titres" title="Voir les titres"><i class="fa-solid fa-chevron-down"></i></button>
        </div>
        <ol class="off-tracks">${tracks}</ol>
      </section>`;
    }).join('');
    view.innerHTML = `<h1 class="page">Sur l'appareil</h1>
      <div class="off-total">
        <div><b>${fmtBytes(total)}</b><span>${plural(lists.length, 'playlist', 'playlists')} · ${plural(sizes.size, 'titre', 'titres')}</span></div>
        ${free != null ? `<div><b>${fmtBytes(free)}</b><span>encore disponibles pour le navigateur</span></div>` : ''}
        ${lists.length ? '<button type="button" class="chip" data-off-clear><i class="fa-solid fa-trash-can"></i> Tout retirer</button>' : ''}
      </div>
      ${lists.length ? `${rows}<p class="set-note off-note">Un titre présent dans plusieurs playlists n'est gardé qu'une fois : le total peut être plus petit que la somme des playlists.</p>`
        : '<p class="empty">Aucune musique sur l\'appareil. Sur la page d\'une playlist, l\'interrupteur « Hors ligne » la garde ici pour l\'écouter sans connexion.</p>'}`;
  }
  view.addEventListener('click', async (e) => {
    const sec = e.target.closest('[data-off-pl]');
    if (e.target.closest('[data-off-clear]')) {
      if (!await askConfirm('Retirer toute la musique hors ligne de cet appareil ?<br><span class="muted">Les playlists restent sur le serveur.</span>', 'Tout retirer')) return;
      await Offline.clear().catch(() => {}); toast('Musique hors ligne retirée de l\'appareil'); render(false); return;
    }
    if (!sec) return;
    const pid = sec.dataset.offPl;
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
      if (!await askConfirm(`Retirer <b>${esc(rec ? rec.title : 'cette playlist')}</b> de l'appareil ?<br><span class="muted">Ses morceaux ne seront plus écoutables sans connexion. Ceux qui sont aussi dans une autre playlist hors ligne restent.</span>`, 'Retirer')) return;
      await Offline.disable(pid); toast('Playlist retirée de l\'appareil'); render(false);
    }
  });
  // Avancement d'un téléchargement : la page se met à jour (au plus une fois par seconde)
  let offPaint = 0;
  document.addEventListener('offline-progress', () => {
    if (location.pathname !== '/player/hors-ligne' || offPaint) return;
    offPaint = setTimeout(() => { offPaint = 0; if (location.pathname === '/player/hors-ligne') render(true); }, 1000);
  });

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
    const label = name ? 'Tri : de A à Z (cliquer pour : modifiées récemment)' : 'Tri : modifiées récemment (cliquer pour : de A à Z)';
    b.innerHTML = `<i class="fa-solid ${name ? 'fa-arrow-down-a-z' : 'fa-clock-rotate-left'}"></i>`;
    b.title = label; b.setAttribute('aria-label', label);
  }
  $('#side-pl-sort').addEventListener('click', () => {
    store.set('side-sort', sideSort() === 'name' ? 'recent' : 'name');
    renderSidePlaylists();
    toast(sideSort() === 'name' ? 'Playlists triées de A à Z' : 'Playlists triées par modification récente');
  });
  /** Vignette d'une playlist dans la colonne de gauche : sa pochette (mosaïque du serveur), un cœur pour les titres aimés. */
  const isLikedList = (p) => fold(p.title) === 'titres aimes';
  const sideThumb = (p) => (isLikedList(p) ? '<span class="side-thumb is-liked"><i class="fa-solid fa-heart"></i></span>'
    : `<span class="side-thumb">${p.art ? imgHtml(p.art, p.title, 'fa-list', false) : phHtml(p.title, 'fa-list')}</span>`);
  function renderSidePlaylists(lists) {
    if (lists) lastSideLists = lists;
    const drafts = DRAFTS.map((d) => `<div class="side-draft" title="Vide : ajoute-lui un titre avec « … » › Ajouter à une playlist"><i class="fa-solid fa-list"></i><span>${esc(d)}</span><em>vide</em>
      <button type="button" data-draft-rm="${esc(d)}" aria-label="Abandonner ${esc(d)}" title="Abandonner"><i class="fa-solid fa-xmark"></i></button></div>`).join('');
    paintSideSort();
    const byName = (a, b) => String(a.title || '').localeCompare(String(b.title || ''), 'fr', { sensitivity: 'base', numeric: true });
    const order = sideSort() === 'name' ? byName : (a, b) => (b.touchedAt || 0) - (a.touchedAt || 0) || (b.updatedAt || 0) - (a.updatedAt || 0) || byName(a, b);
    const sorted = lastSideLists.slice().sort((a, b) => (isLikedList(b) - isLikedList(a)) || order(a, b)); // « Titres aimés » toujours en tête
    $('#side-playlists').innerHTML = drafts + sorted.map((p) => `<a data-go href="/player/playlist/${enc(p.id)}" title="${esc(p.title)}">${sideThumb(p)}<span>${esc(p.title)}</span></a>`).join('')
      || '<p class="muted" style="padding:0 12px;font-size:13px">Aucune playlist.</p>';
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
    el.innerHTML = `<form data-name-form><p id="confirm-text" style="margin-bottom:12px"><b>Nouvelle playlist</b></p>
      <input type="text" class="name-input" maxlength="120" placeholder="Nom de la playlist" autocomplete="off" aria-label="Nom de la playlist" required>
      <p class="name-error" hidden></p>
      <div class="confirm-actions"><button type="button" class="chip" data-confirm="0">Annuler</button><button type="submit" class="btn-accent">Créer</button></div></form>`;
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
        if (taken) { const er = $('.name-error', el); er.textContent = `Une playlist « ${taken} » existe déjà.`; er.hidden = false; input.focus(); return; }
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
    if (location.pathname === '/player/bibliotheque' && /onglet=playlists/.test(location.search)) render(false);
    toast(`« ${name} » est prête : ajoute-lui un titre avec « … » › Ajouter à une playlist`);
  }
  document.addEventListener('click', (e) => {
    if (e.target.closest('[data-new-playlist]')) { newPlaylist(); return; }
    const rm = e.target.closest('[data-draft-rm]');
    if (rm) { const k = DRAFTS.indexOf(rm.dataset.draftRm); if (k >= 0) DRAFTS.splice(k, 1); saveDrafts(); renderSidePlaylists(); if (/onglet=playlists/.test(location.search)) render(false); }
  });

  // --- Lancer un album, un artiste ou une playlist depuis une carte ---
  async function tracksOf(kind, id) {
    if (kind === 'album') { const d = await api(`/api/player/album?id=${enc(id)}`); return { tracks: d.tracks.map((t) => ({ ...t, album: t.album || d.album.title, albumId: t.albumId || d.album.id, art: t.art || d.album.art })), source: { label: d.album.title, href: `/player/album/${enc(id)}` } }; }
    if (kind === 'playlist') { const d = await api(`/api/player/playlist?id=${enc(id)}`).catch(async (err) => { const k = await Offline.saved(id).catch(() => null); if (!k) throw err; return k; }); return { tracks: d.tracks, source: { label: d.playlist.title, href: `/player/playlist/${enc(id)}` } }; }
    // Artiste : tous ses albums, du plus récent au plus ancien (15 albums au plus)
    const d = await api(`/api/player/artist?id=${enc(id)}`);
    const lists = await Promise.all(d.albums.slice(0, 15).map((al) => api(`/api/player/album?id=${enc(al.id)}`).then((x) => x.tracks.map((t) => ({ ...t, album: t.album || x.album.title, albumId: t.albumId || x.album.id, art: t.art || x.album.art }))).catch(() => [])));
    return { tracks: lists.flat(), source: { label: d.artist.name, href: `/player/artiste/${enc(id)}` } };
  }
  async function playCollection(kind, id, shuffle = null) {
    const href = `/player/${kind === 'artist' ? 'artiste' : kind}/${enc(id)}`;
    if (P.source && P.source.href === href && current() && shuffle === null) { toggle(); return; }
    try {
      const { tracks, source } = await tracksOf(kind, id);
      if (!tracks.length) { toast('Rien à lire ici'); return; }
      playList(tracks, 0, { source, shuffle });
    } catch (err) { toast(err.message); }
  }

  /** Menu « … » d'une carte : lire tout ensuite, ou l'ajouter à la fin de la file. */
  function collectionMenu(btn, card) {
    const [kind, id] = card.dataset.playAlbum ? ['album', card.dataset.playAlbum] : card.dataset.playArtist ? ['artist', card.dataset.playArtist] : ['playlist', card.dataset.playPlaylist];
    const add = (fn) => async () => {
      try { const { tracks } = await tracksOf(kind, id); if (tracks.length) fn(tracks); else toast('Rien à lire ici'); } catch (err) { toast(err.message); }
    };
    btn.setAttribute('aria-expanded', 'true');
    const name = card.querySelector('.card-title') ? card.querySelector('.card-title').textContent : '';
    openMenu(btn, [
      { icon: 'fa-forward', label: 'Lire après le titre en cours', run: add(playNext) },
      { icon: 'fa-list-ul', label: 'Ajouter à la fin de la file d\'attente', run: add(addToQueue) },
      { icon: 'fa-shuffle', label: 'Lecture aléatoire', run: () => playCollection(kind, id, true) },
      { icon: 'fa-plus', label: 'Ajouter à une playlist', run: add((tracks) => openPlaylistPop(btn, tracks, name)) },
      ...(kind === 'playlist' ? [{ icon: 'fa-trash-can', label: 'Supprimer la playlist', danger: true, run: () => deletePlaylist(id, name) }] : []),
      ...(kind === 'album' ? [{ icon: 'fa-trash-can', label: 'Supprimer l\'album…', danger: true, run: () => deleteFromLibrary('album', id, name) }] : [])
    ]);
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
    if (playBtn && card) {
      e.stopPropagation();
      if (card.dataset.playAlbum) playCollection('album', card.dataset.playAlbum);
      else if (card.dataset.playArtist) playCollection('artist', card.dataset.playArtist);
      else if (card.dataset.playPlaylist) playCollection('playlist', card.dataset.playPlaylist);
      else if (card.dataset.playTrack !== undefined) playList(pageTracks, Number(card.dataset.playTrack), { source: pageSource });
      return;
    }
    if (card && !e.target.closest('a') && card.dataset.href) { go(card.dataset.href); return; }
    const row = e.target.closest('.trow');
    if (row && row.classList.contains('is-missing')) return; // morceau qu'on n'a pas : seulement ses boutons de téléchargement
    if (row && !e.target.closest('a')) {
      const list = pageTracksFor(row); const i = Number(row.dataset.i);
      const t = list[i];
      if (current() && t && current().id === t.id && P.source && pageSource && P.source.href === pageSource.href) { toggle(); return; }
      // Le titre cliqué d'abord (l'aléatoire, s'il est actif, mélange seulement la suite) : ne pas passer shuffle: true,
      // qui tire le premier titre au hasard quand on clique sur le n° 1 (réservé au bouton « Lecture aléatoire »)
      playList(list, i, { source: pageSource });
      return;
    }
    const pageBtn = e.target.closest('[data-play-page]');
    if (pageBtn) {
      if (P.source && P.source.href === pageBtn.dataset.playPage && current()) { toggle(); return; }
      const m = pageBtn.dataset.playPage.match(/^\/player\/(album|artiste|playlist)\/(.+)$/);
      if (m && m[1] === 'artiste') playCollection('artist', decodeURIComponent(m[2]));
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
        ...(pageTracks.length ? [{ icon: 'fa-forward', label: 'Lire après le titre en cours', run: () => playNext(pageTracks) },
          { icon: 'fa-list-ul', label: 'Ajouter à la fin de la file d\'attente', run: () => addToQueue(pageTracks) },
          { icon: 'fa-plus', label: 'Ajouter à une playlist', run: () => openPlaylistPop(pm, pageTracks, pageSource ? pageSource.label : '') }] : []),
        ...(pid ? [{ icon: 'fa-trash-can', label: 'Supprimer la playlist', danger: true, run: () => deletePlaylist(pid, pageSource ? pageSource.label : '') }] : []),
        ...(/^\/player\/album\/[^/]+$/.test(location.pathname) ? [{ icon: 'fa-trash-can', label: 'Supprimer l\'album…', danger: true, run: () => deleteFromLibrary('album', decodeURIComponent(location.pathname.split('/').pop()), pageSource ? pageSource.label : '') }] : [])
      ]);
      return;
    }
    const rs = e.target.closest('[data-rs]');
    if (rs) { const input = $('#q'); input.value = rs.dataset.rs; input.dispatchEvent(new Event('input')); return; }
    if (e.target.closest('[data-rs-clear]')) { e.preventDefault(); store.set('recent-searches', []); lastQuery = null; runSearch('', renderSeq); }
  });
  /** Titres d'une ligne : ceux de la liste « Tous les titres » ou des 4 premiers (recherche), sinon ceux de la page. */
  function pageTracksFor() { return pageTracks; }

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
  window.addEventListener('popstate', () => render(true));
  $('#nav-back').addEventListener('click', () => { if (history.length > 1) history.back(); else go('/player'); });

  async function render(restoreScroll) {
    if (cleanup) { cleanup(); cleanup = null; }
    const seq = ++renderSeq;
    const path = location.pathname.replace(/\/+$/, '') || '/player';
    const m = path.match(/^\/player(?:\/(recherche|bibliotheque|hors-ligne|album|artiste|playlist|catalogue)(?:\/([^/]+))?)?$/);
    const page = m ? (m[1] || 'home') : 'home';
    const nav = { home: 'home', recherche: 'search', bibliotheque: 'library', 'hors-ligne': 'offline' }[page] || null;
    $$('[data-nav]').forEach((a) => a.classList.toggle('is-active', a.dataset.nav === nav));
    $('#nav-back').style.visibility = page === 'home' || page === 'recherche' || page === 'bibliotheque' || page === 'hors-ligne' ? 'hidden' : 'visible';
    pageTracks = []; pageSource = null;
    $('#main').scrollTop = 0;
    try {
      const id = m && m[2] ? decodeURIComponent(m[2]) : '';
      if (page === 'home') await viewHome(seq);
      else if (page === 'recherche') viewSearch(seq);
      else if (page === 'bibliotheque') await viewLibrary(seq);
      else if (page === 'hors-ligne') await viewOffline(seq);
      else if (page === 'album') await viewAlbum(seq, id);
      else if (page === 'artiste') await viewArtist(seq, id);
      else if (page === 'catalogue') await viewCatalogAlbum(seq, id);
      else if (page === 'playlist') await viewPlaylist(seq, id);
    } catch (err) {
      if (seq === renderSeq) { view.classList.add('no-hero'); view.innerHTML = errorHtml(err); }
    }
    if (seq !== renderSeq) return;
    if (restoreScroll) { const y = scrolls.get(location.pathname + location.search); if (y) $('#main').scrollTop = y; }
    onScroll();
  }

  // Barre du haut : opaque dès qu'on a fait défiler (le titre de la page y apparaît)
  function onScroll() { $('#topbar').classList.toggle('is-solid', $('#main').scrollTop > 140 || view.classList.contains('no-hero') && $('#main').scrollTop > 10); }
  $('#main').addEventListener('scroll', onScroll, { passive: true });

  // Thème clair / sombre : le même choix que le reste du site
  // Bouton du thème : Clair → Sombre → Auto → Clair ; le même réglage que ⚙ › Apparence (et que le site, cadenas fermé)
  const THEME_LABEL = { light: ['fa-sun', 'Clair'], dark: ['fa-moon', 'Sombre'], auto: ['fa-clock', 'Auto (selon l\'heure)'] };
  const THEME_NEXT = { light: 'dark', dark: 'auto', auto: 'light' };
  const AUTO_ICON = '<span class="ico-auto" aria-hidden="true"><i class="fa-solid fa-palette"></i><i class="fa-solid fa-clock"></i></span>'; // palette + horloge (css/theme.css)
  function paintThemeBtn() {
    const c = ThemeMode.choice(); const b = $('#theme-btn');
    const label = `Thème : ${THEME_LABEL[c][1]} — cliquer pour : ${THEME_LABEL[THEME_NEXT[c]][1]}`;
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
  const ART_CACHE = 'lecteur-pochettes';
  async function deviceArtCount() { try { return (await (await caches.open(ART_CACHE)).keys()).length; } catch (e) { return null; } }
  // --- Fenêtre « Réglages du lecteur » (⚙) --------------------------------------------------------------------
  // Apparence : le même thème que le site (enregistré sur le serveur, comme dans Réglages › Apparence : choisi ici ou
  // là-bas, c'est le même) et le mode clair / sombre de cet appareil. Cache : pochettes de la bibliothèque gardées sur
  // le serveur (préchargement) et sur cet appareil.
  let settingsTimer = null;
  const fmtBytes = (n) => (n >= 1e9 ? `${(n / 1e9).toFixed(1)} Go` : n >= 1e6 ? `${(n / 1e6).toFixed(1)} Mo` : `${Math.round(n / 1e3)} Ko`);
  function closeSettings() { clearTimeout(settingsTimer); $('#settings').hidden = true; if (!pop && !confirmResolve) $('#sheet-bg').hidden = true; }
  async function openSettings() {
    closeMenu();
    const el = $('#settings');
    el.innerHTML = `<div class="set-head"><h2>Réglages du lecteur</h2><button type="button" class="round" data-set-close aria-label="Fermer"><i class="fa-solid fa-xmark"></i></button></div><div class="set-body">${loading()}</div><div class="set-foot"><button type="button" class="round" data-set-close aria-label="Fermer les réglages"><i class="fa-solid fa-xmark"></i></button></div>`;
    el.hidden = false; $('#sheet-bg').hidden = false;
    el.classList.toggle('is-sheet', isPhone());
    let st;
    try { st = await api('/api/settings/appearance'); } catch (err) { $('.set-body', el).innerHTML = errorHtml(err); return; }
    if (el.hidden) return;
    LOOK.a = st.appearance || {};
    $('.set-body', el).innerHTML = `
      <section class="set-sec"><h3><i class="fa-solid fa-palette"></i>Apparence</h3>
        <div id="set-look"></div>
        <p class="set-note" id="set-style-msg"></p>
      </section>
      ${Lib.list.length > 1 ? `<section class="set-sec"><h3><i class="fa-solid fa-layer-group"></i>Bibliothèque</h3>
        <div class="set-row"><div><b>Sur cet appareil</b><div class="set-note">Propre à cet appareil : le site et tes autres appareils gardent la leur. La file en cours continue de se lire.</div></div>
          <select id="set-library" class="set-select" aria-label="Bibliothèque écoutée sur cet appareil">${Lib.list.map((p) => `<option value="${esc(p.id)}"${p.id === Lib.effective() ? ' selected' : ''}>${esc(p.name)} · ${esc(p.server)}${p.id === Lib.active ? ' (site)' : ''}</option>`).join('')}</select></div>
      </section>` : ''}
      <section class="set-sec"><h3><i class="fa-solid fa-hand"></i>Prise en main</h3>
        <div class="set-row"><div><b>Mode gaucher</b><div class="set-note">Téléphone : les boutons du mini-lecteur passent à gauche, la pochette et le titre à droite.</div></div>
          <label class="switch"><input type="checkbox" role="switch" id="set-lefty" ${store.get('lefty', false) ? 'checked' : ''}><span class="switch-track"><span class="switch-knob"></span></span></label></div>
        <div class="set-row"><div><b>Lecture automatique</b><div class="set-note">À la fin de la file, la musique continue : titres proches de ce que tu écoutais (selon ton serveur), du même artiste, puis au hasard dans ta bibliothèque.</div></div>
          <label class="switch"><input type="checkbox" role="switch" id="set-autoplay" ${store.get('autoplay', true) ? 'checked' : ''}><span class="switch-track"><span class="switch-knob"></span></span></label></div>
        <div class="set-row"><div><b>Afficher ce qui manque</b><div class="set-note">Sur la page d'un artiste, ses albums que tu n'as pas (grisés, à télécharger) ; sur la page d'un album, ses morceaux manquants.</div></div>
          <label class="switch"><input type="checkbox" role="switch" id="set-missing" ${showMissing() ? 'checked' : ''}><span class="switch-track"><span class="switch-knob"></span></span></label></div>
        <p class="set-note">Ces réglages sont les mêmes sur tous tes appareils.</p>
      </section>
      <section class="set-sec"><h3><i class="fa-solid fa-image"></i>Cache des pochettes</h3>
        <div class="set-row"><div><b>Sur le serveur</b><div class="set-note" id="set-srv">…</div></div>
          <button type="button" class="chip" id="set-preload"><i class="fa-solid fa-download"></i> Tout précharger</button></div>
        <div class="set-note" id="set-preload-msg"></div>
        <div class="set-row"><div><b>Sur cet appareil</b><div class="set-note" id="set-dev">…</div></div>
          <button type="button" class="chip" id="set-dev-clear"><i class="fa-solid fa-trash-can"></i> Vider</button></div>
        <p class="set-note">Les pochettes de la bibliothèque ne sont jamais supprimées par le nettoyage du cache des recherches (Réglages › Cache). Celles de cet appareil se vident ici.</p>
      </section>
      <section class="set-sec"><h3><i class="fa-solid fa-cloud-arrow-down"></i>Musique hors ligne</h3>
        <div class="set-row"><div><b>Sur cet appareil</b><div class="set-note" id="set-off">…</div></div>
          <button type="button" class="chip" id="set-off-clear"><i class="fa-solid fa-trash-can"></i> Tout retirer</button></div>
        <p class="set-note">Pour garder une playlist : interrupteur « Hors ligne » sur sa page. Le détail, playlist par playlist : <a href="/player/hors-ligne" data-go data-close-settings>Sur l'appareil</a>.</p>
      </section>
      <p class="set-note set-version">Version du lecteur : ${esc(PLAYER_VERSION)}${IOS ? ' · iPhone / iPad' : ''}</p>`;
    paintLook();
    loadCoverState();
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
    const styles = a.uiStyles && a.uiStyles.length ? a.uiStyles : [{ id: 'apple', label: 'Apple' }, { id: 'classic', label: 'Classique' }];
    return { themes, groups: [['Styles intégrés', [...(builtIn ? [{ id: builtIn.id, label: `${builtIn.label} (par défaut)` }] : []), ...styles]], ['Thèmes installés', themes.filter((t) => t !== builtIn)]] };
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
    const select = (scope, value) => `<select class="select set-select" data-look="${scope}" aria-label="Thème ${scope === 'site' ? 'du site' : 'du lecteur'}">${groups.filter(([, l]) => l.length).map(([g, l]) => `<optgroup label="${esc(g)}">${l.map((x) => `<option value="${esc(x.id)}"${x.id === value ? ' selected' : ''}>${esc(x.label)}</option>`).join('')}</optgroup>`).join('')}</select>`;
    const mode = (scope) => {
      const m = ThemeMode.get(locked ? 'site' : scope); const cur = m.auto.on ? 'auto' : m.mode;
      return `<div class="set-seg set-seg-3" role="radiogroup" aria-label="Mode ${scope === 'site' ? 'du site' : 'du lecteur'}">
        ${[['light', 'fa-sun', 'Clair'], ['dark', 'fa-moon', 'Sombre'], ['auto', 'fa-clock', 'Auto']].map(([v, i, l]) => `<button type="button" role="radio" data-mode="${v}" data-scope="${scope}" aria-checked="${cur === v}">${v === 'auto' ? AUTO_ICON : `<i class="fa-solid ${i}"></i>`}${l}</button>`).join('')}
      </div>${m.auto.on ? `<div class="set-auto"><span>Clair de</span><input type="time" data-auto="day" data-scope="${scope}" value="${m.auto.day}" aria-label="Début du mode clair"><span>à</span><input type="time" data-auto="night" data-scope="${scope}" value="${m.auto.night}" aria-label="Début du mode sombre"></div>` : ''}`;
    };
    box.innerHTML = `<div class="set-look ${locked ? 'is-locked' : ''}">
        <div class="set-look-col"><span class="set-label">Site</span>${select('site', siteId)}${mode('site')}</div>
        <div class="set-look-link"><button type="button" class="set-lock" data-lock aria-pressed="${locked}" title="${locked ? 'Synchronisés : ouvrir le cadenas pour donner au lecteur son propre thème' : 'Indépendants : fermer le cadenas pour que le lecteur reprenne le thème du site'}" aria-label="${locked ? 'Ouvrir le cadenas (thèmes indépendants)' : 'Fermer le cadenas (thèmes synchronisés)'}"><i class="fa-solid fa-${locked ? 'lock' : 'lock-open'}"></i></button><span>${locked ? 'Synchronisés' : 'Indépendants'}</span></div>
        <div class="set-look-col"><span class="set-label">Lecteur</span>${select('player', locked ? siteId : lookId('player'))}${mode('player')}</div>
      </div>`;
    $('#set-style-msg').textContent = locked
      ? `Cadenas fermé : le site et le lecteur ont le même thème ; changer l'un change l'autre (le style vaut sur tous tes appareils${LOOK.a.profile && !LOOK.a.profile.builtin ? `, profil « ${LOOK.a.profile.name} »` : ''}).`
      : 'Cadenas ouvert : le lecteur a son propre thème et son propre mode, sur cet appareil. Le site garde les siens.';
  }
  async function setSiteLook(id) {
    const msg = $('#set-style-msg'); msg.textContent = 'Enregistrement…';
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
    if (e.target.id === 'set-missing') { Prefs.set('showMissing', e.target.checked); store.set('show-missing', e.target.checked); render(false); return; }
    if (e.target.id === 'set-autoplay') { Prefs.set('autoplay', e.target.checked); if (e.target.checked) Autoplay.prepare(); return; }
    const sel = e.target.closest('[data-look]');
    if (sel) { if (sel.dataset.look === 'player' && UiStyle.isFree()) setPlayerLook(sel.value); else setSiteLook(sel.value); return; }
    const tm = e.target.closest('[data-auto]');
    if (tm && tm.value) { ThemeMode.setAuto({ [tm.dataset.auto]: tm.value }, UiStyle.isFree() ? tm.dataset.scope : 'site'); updateThemeColor(); }
  });

  async function loadCoverState() {
    clearTimeout(settingsTimer);
    const el = $('#settings'); if (el.hidden) return;
    try {
      const r = await api('/api/player/covers');
      const p = r.preload;
      // Compte tenu à jour par le serveur (réponse immédiate) ; juste après un démarrage, il est encore en cours
      $('#set-srv').textContent = r.counting ? 'Calcul en cours…' : `${r.covers.toLocaleString('fr-FR')} pochettes · ${fmtBytes(r.bytes)}`;
      const btn = $('#set-preload');
      btn.innerHTML = p.running ? '<i class="fa-solid fa-stop"></i> Arrêter' : '<i class="fa-solid fa-download"></i> Tout précharger';
      btn.dataset.running = p.running ? '1' : '';
      $('#set-preload-msg').textContent = p.running ? `Préchargement : ${p.phase === 'artists' ? 'artistes' : 'albums'} ${p.done.toLocaleString('fr-FR')}${p.total ? ` / ${p.total.toLocaleString('fr-FR')}` : ''}…`
        : p.finishedAt ? `Dernier préchargement : ${p.fetched.toLocaleString('fr-FR')} prêtes, ${p.missing.toLocaleString('fr-FR')} sans pochette.` : '';
      if (p.running || r.counting) settingsTimer = setTimeout(loadCoverState, 2000);
    } catch (err) { $('#set-srv').textContent = err.message; }
    Offline.size().then((o) => {
      const lists = Object.values(Offline.all());
      if ($('#set-off')) $('#set-off').textContent = Offline.supported() ? `${plural(lists.length, 'playlist', 'playlists')} · ${plural(o.tracks, 'titre', 'titres')} · ${fmtBytes(o.bytes)}` : 'Impossible sur cet appareil (connexion non sécurisée)';
      if ($('#set-off-clear')) $('#set-off-clear').disabled = !o.tracks && !lists.length;
    }).catch(() => {});
    const n = 'caches' in window ? await deviceArtCount() : null;
    $('#set-dev').textContent = n === null ? 'Pas de cache sur cet appareil (connexion non sécurisée)' : `${n.toLocaleString('fr-FR')} pochettes gardées`;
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
      if (!await askConfirm('Retirer toute la musique hors ligne de cet appareil ?<br><span class="muted">Les playlists restent sur le serveur.</span>', 'Tout retirer')) return;
      await Offline.clear().catch(() => {});
      $$('[data-offline]').forEach((x) => { x.checked = false; });
      toast('Musique hors ligne retirée de l\'appareil'); loadCoverState();
      return;
    }
    if (e.target.closest('#set-dev-clear')) {
      try { await caches.delete(ART_CACHE); ART.ok.clear(); toast('Pochettes de cet appareil effacées'); } catch (err) { toast(err.message); }
      loadCoverState();
    }
  });
  $('#settings-btn').addEventListener('click', openSettings);
  $('#tab-settings').addEventListener('click', openSettings); // téléphone : onglet du bas
  // Thème changé dans les Réglages du site (autre onglet, autre appareil) : repris en revenant sur le lecteur
  document.addEventListener('visibilitychange', () => { if (!document.hidden && window.Accent) Accent.syncFromServer(); });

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
  function sendPlayed(id, profile) {
    post('/api/player/played', { id, profile: profile || Lib.effective() || undefined }).catch((err) => {
      if (!err.offline) return; // refus du serveur : pas la peine de réessayer
      const q = store.get('played-later', []); q.push({ id, profile: profile || Lib.effective() || null }); store.set('played-later', q.slice(-500));
    });
  }
  async function flushPlayed() {
    const q = store.get('played-later', []); if (!q.length || !navigator.onLine) return;
    store.set('played-later', []);
    for (let i = 0; i < q.length; i++) {
      const it = typeof q[i] === 'string' ? { id: q[i] } : q[i]; // anciennes écoutes en attente : identifiant seul
      try { await post('/api/player/played', { id: it.id, profile: it.profile || undefined }); } catch (err) { if (err.offline) { store.set('played-later', [...q.slice(i), ...store.get('played-later', [])]); return; } }
    }
  }
  window.addEventListener('online', () => setTimeout(flushPlayed, 2000));
  setTimeout(flushPlayed, 5000);

  // Hors connexion : un repère en haut, et l'ouverture sans réseau va droit à la musique gardée sur l'appareil
  const paintOnline = () => document.body.classList.toggle('is-offline', !navigator.onLine);
  window.addEventListener('online', () => { paintOnline(); loadSide(); });
  window.addEventListener('offline', paintOnline);
  paintOnline();
  if (!navigator.onLine && (location.pathname === '/player' || location.pathname === '/player/') && Object.keys(Offline.all()).length) history.replaceState(null, '', '/player/hors-ligne');

  updateThemeColor();
  restore();
  renderVolume();
  render(false).then(loadSide);
})();
