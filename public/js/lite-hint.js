/**
 * Version légère du site (/lite) : la proposer, discrètement, quand la connexion semble lente.
 *
 * Mesures (sans rien télécharger de plus) :
 *   - ce que le navigateur sait de la connexion, quand il le dit (Chrome / Android) : « économie de données », 2G ou 3G ;
 *   - le temps réel de chargement de la page (plus de 3 s), et de chaque fichier reçu ensuite (vues, scripts, styles) :
 *     deux gros fichiers à moins de 100 Ko/s, ou deux fichiers du site qui mettent plus de 1,5 s à arriver (même
 *     petits ou déjà en cache : le délai de réponse compte aussi), et la connexion est jugée lente.
 * Repères (mesurés avec la simulation de réseau de Chrome) : en « 3G » la page d'accueil met 3,5 à 5 s, en « 3G lente »
 * plus de 12 s ; en 4G ou en Wi-Fi, moins de 2 s.
 * Affichage : une petite étiquette, au plus une fois par session. « × » la cache pour 14 jours. Sur grand écran, dans
 * l'en-tête à droite du titre ; ailleurs, à droite de l'écran (voir style.css), loin du bouton des notifications (en bas à gauche).
 * Le lien ouvre la page équivalente de la version légère (Téléchargements -> Téléchargements, etc.).
 */
(function () {
  'use strict';

  const DISMISS_KEY = 'lite-hint-dismissed';
  const DISMISS_DAYS = 14;
  const MIN_BYTES = 20000;    // en dessous, la durée d'un fichier dépend surtout du délai de réponse, pas du débit
  const SLOW_BPS = 100000;    // gros fichier reçu à moins de 100 Ko/s
  const SLOW_FILE_MS = 1500;  // ou fichier du site (vue, script, style) qui met plus de 1,5 s à arriver
  const SLOW_SAMPLES = 2;     // il en faut deux pour ne pas réagir à un simple à-coup
  const SLOW_PAGE_MS = 3000;  // page complète chargée en plus de 3 s
  // Fichiers servis tels quels par le site : leur durée ne dépend que de la connexion (les réponses de /api/, elles,
  // peuvent être longues parce que le serveur travaille : une recherche, par exemple)
  const STATIC_FILE = /^\/(views|js|css|vendor|fonts|themes|plugins)\//;

  const store = (kind) => { try { return window[kind]; } catch (e) { return null; } };

  /** Adresse de la page légère qui correspond à la page affichée. */
  function liteUrl() {
    const path = location.pathname; const params = new URLSearchParams(location.search);
    if (path.startsWith('/download')) return '/lite/downloads.html';
    if (path.startsWith('/import')) return '/lite/import.html';
    if (path.startsWith('/settings')) return '/lite/settings.html';
    if (path.startsWith('/log')) return '/lite/logs.html';
    if (path.startsWith('/tools')) return '/lite/tools.html';
    if (path.startsWith('/album') && params.get('mbid')) return `/lite/album.html?mbid=${encodeURIComponent(params.get('mbid'))}`;
    if (path.startsWith('/artist') && (params.get('id') || params.get('q'))) return `/lite/artist.html?${params.get('id') ? `id=${encodeURIComponent(params.get('id'))}` : `q=${encodeURIComponent(params.get('q'))}`}`;
    const input = document.getElementById('search-input');
    const q = input && input.value.trim();
    return q ? `/lite/?q=${encodeURIComponent(q)}` : '/lite/';
  }

  function recentlyDismissed() {
    const ls = store('localStorage');
    const at = ls ? Number(ls.getItem(DISMISS_KEY) || 0) : 0;
    return at && Date.now() - at < DISMISS_DAYS * 86400000;
  }

  let shown = false;
  function show(reason) {
    const ss = store('sessionStorage');
    if (shown || recentlyDismissed() || (ss && ss.getItem('lite-hint-shown'))) return;
    shown = true;
    if (ss) ss.setItem('lite-hint-shown', '1');
    const box = document.createElement('div');
    box.id = 'lite-hint';
    box.setAttribute('role', 'status');
    box.title = reason;
    box.innerHTML = `<span>${I18N.t('site.slow_connection')}</span> <a href="#">${I18N.t('site.light_version')}</a> <button type="button" aria-label="${I18N.ta('site.don_t_suggest_for_14_days')}" title="${I18N.ta('site.don_t_suggest_for_14_days')}"><i class="fa-solid fa-xmark" aria-hidden="true"></i></button>`;
    box.querySelector('a').addEventListener('click', (event) => { event.preventDefault(); location.href = liteUrl(); });
    box.querySelector('button').addEventListener('click', () => {
      const ls = store('localStorage');
      if (ls) ls.setItem(DISMISS_KEY, String(Date.now()));
      box.remove();
      window.removeEventListener('resize', onResize);
    });
    // Grand écran : dans l'en-tête, à droite du titre, si elle n'y raccourcit pas le nom de l'application ;
    // sinon flottante (sous l'en-tête à droite, ou au-dessus de la barre du bas sur téléphone : voir style.css)
    function place() {
      const titleBlock = document.querySelector('#app-header > div > div');
      const name = document.getElementById('app-name');
      let inHeader = WIDE.matches && Boolean(titleBlock);
      if (inHeader) {
        box.classList.add('lite-hint-inline');
        titleBlock.appendChild(box);
        if (name && name.scrollWidth > name.clientWidth + 1) inHeader = false; // le nom serait coupé (« Mu… »)
      }
      if (!inHeader) { box.classList.remove('lite-hint-inline'); document.body.appendChild(box); }
    }
    let timer = 0;
    const onResize = () => { clearTimeout(timer); timer = setTimeout(place, 150); };
    place();
    window.addEventListener('resize', onResize);
  }
  const WIDE = window.matchMedia('(min-width: 1024px)');

  // Liens « Version légère » du menu : ouvrent la page légère qui correspond à la page affichée
  document.querySelectorAll('a[data-lite-link]').forEach((link) => link.addEventListener('click', () => { link.href = liteUrl(); }));

  window.LiteHint = { liteUrl };
  if (recentlyDismissed()) return;

  // 1. Ce que le navigateur sait de la connexion
  const conn = navigator.connection;
  if (conn && (conn.saveData || /(^|-)[23]g$/.test(conn.effectiveType || ''))) show(conn.saveData ? I18N.t('site.data_saver_on') : `${I18N.t('site.x_connection', conn.effectiveType)}`);

  // 2. Fichiers reçus lentement (vues, scripts, styles), y compris ceux chargés avant ce script
  let slow = 0;
  function check(entry) {
    if (!entry.responseEnd || !entry.requestStart) return; // fichier venu du cache sans requête : rien à mesurer
    let url;
    try { url = new URL(entry.name); } catch (e) { return; }
    if (url.origin !== location.origin) return;
    const ms = entry.responseEnd - entry.requestStart;
    const download = entry.responseEnd - entry.responseStart;
    const bigAndSlow = entry.transferSize >= MIN_BYTES && download > 0 && entry.transferSize / (download / 1000) < SLOW_BPS;
    const late = STATIC_FILE.test(url.pathname) && ms > SLOW_FILE_MS;
    if (!bigAndSlow && !late) return;
    slow++;
    if (slow >= SLOW_SAMPLES) show(bigAndSlow ? `${I18N.t('site.x_kb_s_measured', Math.round(entry.transferSize / download))}` : `${I18N.t('site.x_s_for_a_file_from', (ms / 1000).toFixed(1))}`);
  }
  try {
    performance.getEntriesByType('resource').forEach(check);
    new PerformanceObserver((list) => list.getEntries().forEach(check)).observe({ type: 'resource', buffered: false });
  } catch (e) { /* navigateur sans ces mesures : on n'affiche rien */ }

  // 3. Page complète trop longue à charger
  window.addEventListener('load', () => setTimeout(() => {
    const nav = performance.getEntriesByType && performance.getEntriesByType('navigation')[0];
    if (nav && nav.loadEventEnd > SLOW_PAGE_MS) show(`${I18N.t('site.page_loaded_in_x_s', (nav.loadEventEnd / 1000).toFixed(1).replace('.', ','))}`);
  }, 0));

})();
