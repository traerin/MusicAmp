/**
 * Plugin « Bonjour », partie serveur : un exemple de chaque outil (événements, filtre, adresse d'API, commande Telegram).
 */
module.exports = (plugin) => {
  plugin.on('app:ready', () => plugin.log('Bonjour ! Le plugin est prêt.'));

  // Un album ou un titre vient d'être rangé dans la bibliothèque : on garde les 5 derniers
  plugin.on('download:completed', (item) => {
    const recent = plugin.store.get('recent', []);
    recent.unshift({ title: item.title, artist: item.artist, mode: item.mode, at: item.completedAt });
    plugin.store.set('recent', recent.slice(0, 5));
    plugin.store.set('count', plugin.store.get('count', 0) + 1);
  });

  // Filtre : retirer « (Original Mix) » du texte envoyé à Soulseek, si l'option est cochée (Réglages › Plugins)
  plugin.filter('search:query', (query) => {
    if (!plugin.settings.get('cleanMix')) return query;
    return query.replace(/\(?\boriginal mix\b\)?/ig, ' ').replace(/\s+/g, ' ').trim() || query;
  });

  // Adresse d'API du plugin : GET /api/plugin/bonjour/stats
  plugin.router.get('/stats', (req, res) => {
    res.json({ count: plugin.store.get('count', 0), recent: plugin.store.get('recent', []) });
  });

  // Commande Telegram : /bonjour
  plugin.telegram.command('bonjour', {
    description: 'Combien de téléchargements depuis l\'activation du plugin Bonjour',
    run: () => `👋 ${plugin.store.get('count', 0)} téléchargement(s) terminé(s) depuis l'activation du plugin Bonjour.`
  });
};
