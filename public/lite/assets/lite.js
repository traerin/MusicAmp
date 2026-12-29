/**
 * Version light du site (adresse /lite) : outils communs à toutes les pages.
 *
 * Pensée pour une connexion très lente : aucune bibliothèque, aucune police ni icône à télécharger, aucun temps réel.
 * Chaque page appelle les mêmes adresses du serveur (/api/...) que le site normal : mêmes recherches, mêmes
 * téléchargements, même historique. Rien n'est enregistré à part.
 */
(function () {
  'use strict';

  const $ = (id) => document.getElementById(id);

  /** Texte sûr à insérer dans du HTML. */
  const esc = (value) => String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  /**
   * Appel au serveur. Renvoie le JSON de la réponse, ou lève une erreur avec le message du serveur.
   * @param {string} url adresse /api/...
   * @param {object} [body] données envoyées en POST (JSON) ; sans body : GET
   */
  async function api(url, body) {
    const options = body === undefined ? {} : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) };
    const res = await fetch(url, options);
    let data = null;
    try { data = await res.json(); } catch (e) { /* réponse sans JSON */ }
    if (!res.ok) throw new Error((data && (data.error || data.message)) || `${I18N.t('lite.server_error_x', res.status)}`);
    return data;
  }

  /**
   * Pochette en miniature : les sites qui le permettent (Deezer, Apple, SoundCloud) donnent directement une petite
   * image, puis elle passe par le serveur comme sur le site normal (/api/cover).
   */
  function thumb(url, size = 96) {
    if (!url || url.includes('placeholder')) return '';
    let raw = url;
    if (raw.startsWith('/api/cover?url=')) {
      try { raw = decodeURIComponent(raw.slice('/api/cover?url='.length)); } catch (e) { return url; }
    }
    raw = raw
      .replace(/\/(\d{2,4})x(\d{2,4})(-\d+-\d+-\d+-\d+\.jpg)$/, `/${size}x${size}$3`)  // Deezer
      .replace(/\/(\d{2,4})x(\d{2,4})(bb|cc|sr)?\.(jpg|png|webp)$/, `/${size}x${size}bb.$4`) // Apple
      .replace(/-(t500x500|t300x300|crop|original)\.(jpg|png)$/, '-large.$2');           // SoundCloud (100 px)
    return `/api/cover?url=${encodeURIComponent(raw)}`;
  }

  const coverImg = (url, size) => {
    const src = thumb(url, size);
    return src ? `<img class="cover" src="${esc(src)}" alt="" loading="lazy" width="48" height="48">` : '<span class="cover"></span>';
  };

  /** « 3:25 » à partir de secondes. */
  function duration(seconds) {
    const total = parseInt(seconds, 10);
    if (!total) return '';
    return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
  }

  /** « 12,3 Mo » à partir d'octets. */
  function size(bytes) {
    if (!bytes) return '';
    const units = [I18N.t('lite.bytes_unit'), I18N.t('batch.kb'), I18N.t('batch.mb'), I18N.t('lite.gb')];
    let value = bytes; let unit = 0;
    while (value >= 1024 && unit < units.length - 1) { value /= 1024; unit++; }
    return `${value.toLocaleString(I18N.locale, { maximumFractionDigits: unit > 1 ? 1 : 0 })} ${units[unit]}`;
  }

  /** Date et heure courtes (« 07/11 14:32 »). */
  const when = (value) => {
    const d = new Date(typeof value === 'number' ? value : String(value || ''));
    return isNaN(d) ? '' : I18N.dateTime(d, { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' });
  };

  /** Message en haut de la page (remplace les notifications du site normal). */
  function notice(text, tone = 'info') {
    const box = $('notice');
    if (!box) return;
    box.className = `notice ${tone}`;
    box.textContent = text;
    box.hidden = !text;
  }

  // ---------------------------------------------------------------------------------------------------------------
  // Boutons de téléchargement : même déroulement que le site normal (recherche Soulseek, puis choix automatique)
  // ---------------------------------------------------------------------------------------------------------------
  const QUALITIES = [['greater', I18N.t('common.lossless')], ['exact', '320k'], ['lower', '< 320k']];
  const pending = new Map(); // numéro -> données du téléchargement (évite de mettre du JSON dans le HTML)
  let nextId = 1;

  /**
   * Les 3 boutons de téléchargement.
   * @param {{ query: string, type: 'track'|'album', meta: object, officialTracks?: Array }} data
   */
  function dlButtons(data) {
    const id = nextId++;
    pending.set(id, data);
    return `<span class="dl">${QUALITIES.map(([mode, label]) => `<button type="button" data-dl="${id}" data-q="${mode}">${esc(label)}</button>`).join('')}</span>`;
  }

  /** Oublie les boutons d'un affichage précédent (à appeler avant de redessiner une liste). */
  const resetDownloads = () => pending.clear();

  async function startDownload(button) {
    const data = pending.get(Number(button.dataset.dl));
    if (!data) return;
    const group = button.parentElement;
    const label = [data.meta?.artist, data.meta?.title].filter(Boolean).join(' – ') || data.query;
    group.querySelectorAll('button').forEach((b) => { b.disabled = true; });
    button.textContent = '…';
    notice(`${I18N.t('lite.soulseek_search_x', label)}`);
    try {
      const found = await api('/api/slskd/search', { query: data.query });
      if (!found.success || !found.search?.id) throw new Error(found.error || I18N.t('lite.soulseek_search_failed'));
      const result = await api(`/api/slskd/search/${encodeURIComponent(found.search.id)}/auto-download`, {
        // Comme le site normal (download-toast.js) : image par défaut si la fiche n'a pas de pochette
        mode: data.type, qualityMode: button.dataset.q, meta: { ...data.meta, cover: data.meta.cover || '/assets/placeholder.svg' }, officialTracks: data.officialTracks || []
      });
      if (result.success) notice(`${I18N.t('lite.x_x_tracked_in_downloads', label, result.message || I18N.t('lite.download_started'))}`, 'ok');
      else notice(`${label} : ${result.message || I18N.t('lite.no_source_found')}`, 'warn');
    } catch (err) {
      notice(`${label} : ${err.message}`, 'error');
    } finally {
      group.querySelectorAll('button').forEach((b, i) => { b.disabled = false; b.textContent = QUALITIES[i][1]; });
    }
  }

  document.addEventListener('click', (event) => {
    const button = event.target.closest('button[data-dl]');
    if (button) startDownload(button);
  });

  /**
   * Données de téléchargement d'un résultat de recherche (mêmes champs que le site normal, voir views/home.html).
   * @param {object} item résultat de /api/search
   * @param {string} typedQuery texte cherché (recherche de repli si rien n'est trouvé)
   */
  function downloadDataOf(item, typedQuery) {
    const isAlbum = item.type === 'album';
    const artist = typeof item.artist === 'object' ? (item.artist?.name || '') : (item.artistName || item.artist || '');
    const downloadArtist = item.artistIsAccount ? '' : artist;
    const cover = item.cover || item.cover_medium || item.album?.cover || '';
    const dirty = item.source === 'soundcloud' || Boolean(item.isVideo);
    return {
      query: `${downloadArtist} ${item.title || ''}`.trim(),
      type: item.type || 'track',
      meta: {
        id: item.id || null,
        title: item.title || '',
        artist: downloadArtist,
        album: item.album || (isAlbum ? item.title : ''),
        year: item.year || null,
        cover: cover && !cover.startsWith('/api/') ? `/api/cover?url=${encodeURIComponent(cover)}` : cover,
        scOnly: dirty,
        fallbackQueries: [dirty ? item.searchText : '', typedQuery]
          .map((text) => String(text || '').replace(/\s+/g, ' ').trim().slice(0, 200)).filter(Boolean)
      }
    };
  }

  // Logo du site (loupe + vinyle, même dessin que /assets/logo.svg) : quelques centaines d'octets, rien à télécharger
  const LOGO = '<svg class="logo" viewBox="0 0 64 64" aria-hidden="true"><line class="ink" x1="41.5" y1="41.5" x2="57" y2="57" stroke-width="7" stroke-linecap="round"/>'
    + '<circle class="ink" cx="26" cy="26" r="20.5" fill="none" stroke-width="5.5"/><circle class="disc" cx="26" cy="26" r="16.7"/>'
    + '<circle class="groove" cx="26" cy="26" r="15.2" fill="none" stroke-width="1.2"/><circle class="groove" cx="26" cy="26" r="12.2" fill="none" stroke-width="1.2"/>'
    + '<circle class="label" cx="26" cy="26" r="8.2"/><circle class="disc" cx="26" cy="26" r="2"/></svg>';

  /** Nom du site (Réglages › Apparence) : celui gardé de la dernière visite tout de suite, puis celui du serveur. */
  function appName(target) {
    let known = '';
    try { known = localStorage.getItem('lite-appname') || ''; } catch (e) { /* stockage indisponible */ }
    target.textContent = known || I18N.t('common.musicamp');
    fetch('/api/appearance').then((r) => (r.ok ? r.json() : null)).then((data) => {
      if (data && data.look && data.look.saved) { try { localStorage.setItem('lite-look', JSON.stringify(data.look.site || {})); } catch (e) { /* stockage indisponible */ } window.LiteTheme.apply(); }
      if (!data || !data.appName) return;
      target.textContent = data.appName;
      try { localStorage.setItem('lite-appname', data.appName); } catch (e) { /* stockage indisponible */ }
    }).catch(() => {});
  }

  /**
   * En-tête commun : logo, nom du site, liens entre les pages, thème, retour au site complet.
   * Sur ordinateur, en haut. Sur téléphone, une barre en bas (comme le site normal) avec un bouton « Menu ».
   */
  function header(current) {
    const pages = [['/lite/', I18N.t('common.search_2')], ['/lite/downloads.html', I18N.t('common.downloads')], ['/lite/import.html', I18N.t('common.import')], ['/lite/tools.html', I18N.t('common.tools')], ['/lite/settings.html', I18N.t('common.settings')]];
    const links = pages.map(([href, label]) => (href === current ? `<b aria-current="page">${label}</b>` : `<a href="${href}">${label}</a>`)).join('');
    const box = document.createElement('header');
    box.className = 'top';
    box.innerHTML = `<a class="brand" href="/lite/">${LOGO}<span class="name"></span><span class="tag">${I18N.t('lite.light')}</span></a>
      <button type="button" class="menu-btn" aria-expanded="false" aria-controls="lite-menu">${I18N.t('site.menu')}</button>
      <div class="menu" id="lite-menu"><nav>${links}</nav><span class="tools"><button type="button" class="theme-toggle"></button><a class="full" href="/">${I18N.t('lite.full_site')}</a></span></div>`;
    document.body.prepend(box);
    appName(box.querySelector('.name'));

    const menuButton = box.querySelector('.menu-btn');
    menuButton.addEventListener('click', () => {
      const open = !box.classList.contains('open');
      box.classList.toggle('open', open);
      menuButton.setAttribute('aria-expanded', String(open));
      menuButton.textContent = open ? I18N.t('common.close') : I18N.t('site.menu');
    });

    const button = box.querySelector('.theme-toggle');
    const show = () => { button.textContent = `${I18N.t('lite.theme_x', THEMES[themeChoice()])}`; };
    button.addEventListener('click', () => {
      const order = Object.keys(THEMES);
      setTheme(order[(order.indexOf(themeChoice()) + 1) % order.length]);
      show();
    });
    show();
  }

  // ---------------------------------------------------------------------------------------------------------------
  // Clair / sombre : « Auto » suit le site complet (theme.js) ; le choix est gardé dans ce navigateur (appliqué avant l'affichage par
  // le petit script en tête de chaque page, pour éviter un flash)
  // ---------------------------------------------------------------------------------------------------------------
  const THEMES = { auto: I18N.t('common.auto'), light: I18N.t('common.light'), dark: I18N.t('common.dark') };
  const themeChoice = () => {
    try { const t = localStorage.getItem('lite-theme'); return THEMES[t] ? t : 'auto'; } catch (e) { return 'auto'; }
  };
  function setTheme(choice) {
    try { if (choice === 'auto') localStorage.removeItem('lite-theme'); else localStorage.setItem('lite-theme', choice); } catch (e) { /* stockage indisponible : le choix vaut pour cette page */ }
    if (choice === 'auto') window.LiteTheme.apply(); else document.documentElement.dataset.theme = choice;
  }

  window.Lite = { $, esc, api, thumb, coverImg, duration, size, when, notice, dlButtons, resetDownloads, downloadDataOf, header };
})();
