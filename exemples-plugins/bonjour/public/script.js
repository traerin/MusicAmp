/**
 * Plugin « Bonjour », partie navigateur : un exemple de chaque outil (page, menu, emplacement, bouton, événement).
 */
MusicApp.register('bonjour', async (app) => {
  const escape = (text) => String(text || '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  // Une page à lui, et son lien dans le menu
  app.addMenuLink({ href: '/p/bonjour', label: 'Bonjour', icon: 'fa-solid fa-hand' });
  app.addPage('/p/bonjour', {
    async render(root) {
      root.innerHTML = '<div class="bonjour-page"><h1>…</h1><p class="bonjour-muted">Chargement…</p></div>';
      const options = await app.settings().catch(() => ({}));
      root.querySelector('h1').textContent = options.greeting || 'Bonjour 👋';
      try {
        const stats = await app.api('/stats');
        const list = stats.recent.map((item) => `<li>${escape(item.artist)} — ${escape(item.title)}</li>`).join('');
        root.querySelector('.bonjour-muted').outerHTML = `
          <p>Cette page vient d'un plugin : elle restera là après chaque mise à jour de l'application.</p>
          <p class="bonjour-count">${stats.count} téléchargement${stats.count > 1 ? 's' : ''} terminé${stats.count > 1 ? 's' : ''} depuis l'activation du plugin.</p>
          ${list ? `<h2>Les derniers</h2><ul>${list}</ul>` : ''}`;
      } catch (err) {
        root.querySelector('.bonjour-muted').textContent = `Partie serveur indisponible (${err.message}). Si tu viens d'activer le plugin, redémarre l'application.`;
      }
    }
  });

  // Un bouton « Discogs » sur chaque titre et album proposé, et sur l'historique
  app.addItemAction({
    label: 'Chercher sur Discogs',
    icon: 'fa-solid fa-record-vinyl',
    where: ['result', 'history'],
    onClick(item) {
      const text = [item.artist, item.kind === 'album' ? (item.album || item.title) : item.title].filter(Boolean).join(' ') || item.query;
      window.open(`https://www.discogs.com/search/?q=${encodeURIComponent(text)}&type=all`, '_blank', 'noopener');
    }
  });

  // Un encadré sous l'en-tête de chaque album
  app.addToSlot('album.below-header', (el, { album }) => {
    el.innerHTML = `<p class="bonjour-note">👋 ${escape(album.title)} : ${album.tracks.length} piste${album.tracks.length > 1 ? 's' : ''}. Le bouton <i class="fa-solid fa-record-vinyl"></i> cherche l'album sur Discogs.</p>`;
  });

  // Une notification quand un téléchargement se termine (si l'option est cochée)
  const options = await app.settings().catch(() => ({}));
  if (options.notify !== false) {
    app.on('download:completed', (item) => app.notify(`👋 Bonjour a vu arriver « ${item.title} »`, 'success'));
  }
});
