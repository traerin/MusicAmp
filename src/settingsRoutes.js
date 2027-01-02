/**
 * Routes de la page Réglages (roue crantée) :
 *
 *   GET  /api/settings                lit tous les réglages (jamais de mot de passe)
 *   POST /api/settings/security       connexion, Telegram, politique CSP, sites autorisés
 *   POST /api/settings/cache          nettoyage du cache des pochettes
 *   POST /api/settings/cache/clean    lance le nettoyage tout de suite
 *   POST /api/settings/cache/clear    vide tout le cache des pochettes
 *   GET  /api/appearance              couleur d'accentuation, nom de l'application et style de l'interface effectifs (profil actif sinon réglages ; léger : appelé à chaque chargement de page)
 *   POST /api/settings/appearance     change ou réinitialise la couleur d'accentuation et / ou le nom de l'application (du profil de bibliothèque actif),
 *                                     et / ou le style de l'interface (style : « apple » / « classic »), du profil actif lui aussi
 *   POST /api/settings/albums         albums (sources par album, album incomplet) et durée de la liste noire des sources
 *   POST /api/settings/queue-limit    limite de file d'attente des sources (activée ou non, taille maximale)
 *   POST /api/settings/youtube        YouTube Music : inclure ou non les vidéos dans la recherche
 *   POST /api/settings/brave-key      clé de l'API Brave Search (trouver les morceaux Bandcamp)
 *   POST /api/settings/discovery      recommandations du lecteur : source et clé Last.fm
 *   POST /api/settings/search-sources Bandcamp / Beatport : interroger ou non ces sources de recherche
 *   POST /api/settings/retry          relance automatique des recherches sans résultat (délai, nombre d'essais)
 *   POST /api/settings/digest         résumé des échecs par mail (fréquence, adresse) ; /digest/test envoie un mail d'essai
 *   POST /api/settings/soulseek       veille automatique de Slskd quand plus personne n'est sur le site
 *   POST /api/settings/peers          choix des peers Soulseek (pénalités de file d'attente, plafond de vitesse)
 *   POST /api/settings/api-keys/create|profile|delete   clés d'API pour d'autres applications (ex. l'extension Firefox), voir extApi.js
 *   GET  /api/tutorial                tutoriels pas à pas à ouvrir tout seuls ({ pending, seen }) : première visite de chaque page
 *   POST /api/tutorial/done { tour }  tour vu (home, downloads, import, tools ou player ; terminé ou fermé) : il ne s'ouvre plus tout seul
 *
 * Ces routes passent comme toutes les autres par la connexion (authMiddleware) et la protection anti-CSRF (csrfGuard).
 * Changer ou retirer les identifiants de connexion exige en plus le mot de passe actuel (et le code, si le second facteur est actif).
 */
const i18n = require('./i18n');
const path = require('path');
const config = require('./config');
const security = require('./security');
const twoFactor = require('./twoFactor');
const settings = require('./settingsStore');
const telegram = require('./telegramBot');
const coverCleanup = require('./coverCleanup');
const libraryProfiles = require('./libraryProfiles');
const themes = require('./themes');
const { log } = require('./logger');

const hasEnv = (name) => Boolean(process.env[name]);

/**
 * Réglages > Apparence concernent le profil de bibliothèque ACTIF : si c'est un profil créé (pas « Par défaut »), on affiche et on
 * modifie sa couleur et son nom (valeurs générales si le profil n'en a pas encore).
 */
function appearanceOfActiveProfile(general) {
  const look = lookOfActiveProfile(general);
  // Thème installé choisi mais introuvable (fichier retiré ou renommé) : signalé dans les Réglages
  const resolved = themes.resolve(look.uiStyle);
  return { ...look, uiStyleMissing: resolved.missing ? resolved.missingSlug : null };
}

function lookOfActiveProfile(general) {
  const p = libraryProfiles.current();
  const base = { ...general, profile: { name: p.name, builtin: Boolean(p.builtin), count: libraryProfiles.list().length } };
  if (p.builtin) return base;
  return {
    ...base,
    accent: p.accent || general.accent,
    source: p.accent ? 'interface' : general.source,
    appName: p.appName || general.appName,
    appNameSource: p.appName ? 'interface' : general.appNameSource,
    uiStyle: p.uiStyle || general.uiStyle,
    uiStyleSource: p.uiStyle ? 'interface' : general.uiStyleSource
  };
}

/** Node trop ancien (plus de correctifs de sécurité) : l'image Docker est à reconstruire une fois. null : rien à faire. */
const NODE_MIN = 22;
function nodeNotice() {
  if (Number(process.versions.node.split('.')[0]) >= NODE_MIN) return null;
  return { version: process.versions.node, docker: require('fs').existsSync('/.dockerenv') };
}

async function describeAll() {
  const state = settings.describe();
  return {
    nodeNotice: nodeNotice(),
    security: {
      ...state,
      twoFactor: twoFactor.describe(),
      passkeys: require('./passkeys').describe(),
      proxyNotice: security.proxyNotice(),
      telegram: {
        ...state.telegram,
        botActive: telegram.isBotActive(),
        tokenDefined: hasEnv('TELEGRAM_TOKEN') || hasEnv('TELEGRAM_BOT_TOKEN'),
        recentChats: telegram.getRecentChats()
      },
      proxyHosts: {
        ...state.proxyHosts,
        builtin: security.BUILTIN_HOSTS
      }
    },
    cache: {
      ...state.cache,
      stats: await coverCleanup.getCoverCacheStats(),
      defaults: { coverMaxAgeDays: 30, cleanupIntervalHours: 24 }
    },
    peers: state.peers,
    uploads: state.uploads,
    retry: state.retry,
    youtube: state.youtube,
    queueLimit: state.queueLimit,
    queueLimitRetry: state.queueLimitRetry,
    albums: state.albums,
    blacklist: state.blacklist,
    soulseek: state.soulseek,
    digest: { ...state.digest, smtp: { ...require('./mailer').publicInfo(), source: state.smtp.source, hasPass: state.smtp.hasPass, stored: { host: state.smtp.host, port: state.smtp.port, secure: state.smtp.secure, user: state.smtp.user, from: state.smtp.from } } },
    searchSources: state.searchSources,
    braveSearch: state.braveSearch,
    discovery: state.discovery,
    appearance: appearanceOfActiveProfile(state.appearance),
    sessionSecret: settings.sessionSecretSource(), // 'environnement' | 'automatique' | 'temporaire' | 'aucun'
    apiKeys: {
      keys: settings.listApiKeys(),
      profiles: libraryProfiles.list().map((p) => ({ id: p.id, name: p.name })),
      activeProfile: libraryProfiles.current().name
    }
  };
}

function registerSettingsRoutes(app) {
  // Plafond bas : ces routes sont rarement utilisées, et l'une d'elles teste des mots de passe
  const limiter = security.rateLimit({ windowMs: 60 * 1000, max: 30 });

  /** Enveloppe les routes : renvoie les erreurs de saisie en 400 avec leur message, les autres en 500. */
  const guarded = (handler) => async (req, res) => {
    try {
      await handler(req, res);
    } catch (err) {
      if (err instanceof settings.SettingsError) return res.status(400).json({ error: err.message });
      log(`${i18n.t('log.settings_page_error_x', err.message)}`);
      return res.status(500).json({ error: 'Erreur interne, réessaie.' });
    }
  };

  app.get('/api/settings', guarded(async (req, res) => {
    res.json(await describeAll());
  }));

  app.post('/api/settings/security', limiter, guarded(async (req, res) => {
    const body = req.body || {};
    const patch = {};
    for (const key of ['auth', 'telegramChatIds', 'telegramChatInfo', 'telegramOpen', 'cspEnforce', 'proxyHosts']) {
      if (body[key] !== undefined) patch[key] = body[key];
    }
    if (Object.keys(patch).length === 0) return res.status(400).json({ error: 'Rien à enregistrer.' });

    // Changer ou retirer les identifiants exige le mot de passe actuel (quelqu'un qui trouve une session ouverte ne peut pas s'approprier le compte)
    const authBefore = settings.getAuth();
    if (patch.auth !== undefined && authBefore.enabled) {
      if (config.AUTH_REQUIRED && ((patch.auth && patch.auth.enabled === false) || (patch.auth === null && !(config.AUTH_USER && config.AUTH_PASSWORD)))) return res.status(400).json({ error: i18n.t('server.auth_required_cannot_turn_off') });
      const attempt = security.checkPasswordAttempt(req, body.currentPassword, body.currentCode);
      if (!attempt.ok) return res.status(attempt.blocked ? 429 : 403).json({ error: attempt.error });
    }

    const changed = settings.update(patch);
    // Connexion retirée (mot de passe et code vérifiés juste au-dessus) : le second facteur n'a plus d'objet
    const turnedOff = patch.auth !== undefined && (patch.auth === null ? !(config.AUTH_USER && config.AUTH_PASSWORD) : patch.auth.enabled === false);
    if (turnedOff && twoFactor.status() === 'on') twoFactor.disable();
    if (turnedOff) require('./passkeys').clear();
    log(`${i18n.t('log.settings_changed_from_the_interface_x', changed.join(', '))}`);

    // Les sessions ouvertes avec l'ancien mot de passe ne sont plus valides : on rouvre la session de celui qui vient de le changer
    if (patch.auth !== undefined && settings.getAuth().enabled) security.issueSession(req, res);

    res.json({ ok: true, message: 'Réglages enregistrés.', settings: await describeAll() });
  }));

  app.post('/api/settings/cache', limiter, guarded(async (req, res) => {
    const body = req.body || {};
    if (body.cache === undefined) return res.status(400).json({ error: 'Rien à enregistrer.' });

    const changed = settings.update({ cache: body.cache });
    coverCleanup.rescheduleCoverCleanup();
    log(`${i18n.t('log.settings_changed_from_the_interface_x', changed.join(', '))}`);

    res.json({ ok: true, message: 'Réglages enregistrés.', settings: await describeAll() });
  }));

  // Tutoriels pas à pas (public/js/tutorial.js) : lesquels ouvrir tout seuls à la première visite de leur page ?
  app.get('/api/tutorial', guarded(async (req, res) => res.json(settings.getTutorialState())));
  app.post('/api/tutorial/done', guarded(async (req, res) => { settings.markTutorialDone(String((req.body || {}).tour || '')); res.json({ ok: true, ...settings.getTutorialState() }); }));

  // Léger (pas de statistiques de cache) : lu par chaque page pour appliquer la même couleur sur tous les appareils
  // Version publique pour la page de connexion (/login, sans session) : seulement l'apparence, sans nom de profil
  // ni serveur de bibliothèque. Elle permet à la page de connexion d'avoir le même thème que le site.
  app.get('/api/auth/appearance', guarded(async (req, res) => {
    const profile = libraryProfiles.appearanceOverride();
    const look = themes.resolve(profile.uiStyle || settings.getUiStyle());
    res.set('Cache-Control', 'no-store');
    res.json({ ok: true, accent: profile.accent || settings.getAccent(), appName: profile.appName || settings.getAppName(), style: look.style, theme: look.theme, look: settings.getLook(), playerLook: null });
  }));
  // Réglages du lecteur : seulement l'apparence (styles, thèmes installés, profil) ; /api/settings calcule aussi les
  // statistiques du cache des pochettes, inutiles et lentes ici
  app.get('/api/settings/appearance', guarded(async (req, res) => res.json({ appearance: appearanceOfActiveProfile(settings.describe().appearance) })));
  app.get('/api/appearance', guarded(async (req, res) => {
    // Valeurs EFFECTIVES : celles du profil de bibliothèque actif s'il en a, sinon celles de Réglages > Apparence
    const profile = libraryProfiles.appearanceOverride();
    // Style : un style intégré (apple, classic) ou un thème installé (dossier themes/), dont on donne le style de départ et le CSS
    const look = themes.resolve(profile.uiStyle || settings.getUiStyle());
    // Mode clair / sombre, cadenas et thème du lecteur : les mêmes sur tous les appareils
    const shared = settings.getLook();
    const playerLook = shared.player.style ? themes.resolve(shared.player.style) : null;
    res.json({ ok: true, accent: profile.accent || settings.getAccent(), appName: profile.appName || settings.getAppName(), style: look.style, theme: look.theme, profile: profile.builtin ? null : profile.name,
      openAccess: require('./exposure').openAccess(req), // site sans mot de passe : bandeau (public/js/open-warning.js)
      look: shared, playerLook: playerLook ? { style: playerLook.style, theme: playerLook.theme } : null,
      mediaServer: require('./mediaServer').serverOf(libraryProfiles.current()) }); // Plex ou Jellyfin (message de fin des notifications)
  }));

  // Langue de l'interface, pour toute l'installation (dossier lang/, voir src/i18n.js)
  app.post('/api/settings/language', limiter, guarded(async (req, res) => {
    const code = String((req.body || {}).language || '');
    settings.update({ language: code });
    log(`${i18n.t('log.interface_language_x', code)}`);
    res.json({ ok: true, language: code });
  }));

  app.post('/api/settings/date-format', limiter, guarded(async (req, res) => {
    settings.update({ dateFormat: String((req.body || {}).dateFormat || '') });
    res.json({ ok: true, dateFormat: settings.getDateFormat() });
  }));

  app.post('/api/settings/appearance', limiter, guarded(async (req, res) => {
    const body = req.body || {};
    if (body.accent === undefined && body.appName === undefined && body.style === undefined) return res.status(400).json({ error: 'Rien à enregistrer.' });

    const patch = {};
    if (body.accent !== undefined) patch.accent = body.accent;
    if (body.appName !== undefined) patch.appName = body.appName;
    if (body.style !== undefined) patch.uiStyle = body.style;

    const active = libraryProfiles.current();
    if (active.builtin) {
      const changed = settings.update(patch);
      log(`${i18n.t('log.settings_changed_from_the_interface_x', changed.join(', '))}`);
    } else {
      // Profil créé actif : la couleur et le nom sont ceux de ce profil
      try { libraryProfiles.setLook(active.id, patch); } catch (err) {
        if (err instanceof libraryProfiles.ProfileError) throw new settings.SettingsError(err.message);
        throw err;
      }
    }

    res.json({ ok: true, message: 'Réglages enregistrés.', settings: await describeAll() });
  }));

  // Mode clair / sombre, cadenas et thème du lecteur (js/theme-mode.js) : enregistrés ici pour être les mêmes partout
  app.post('/api/settings/look', limiter, guarded(async (req, res) => {
    const body = req.body || {};
    if (body.look === undefined) return res.status(400).json({ error: 'Rien à enregistrer.' });
    settings.update({ look: body.look });
    res.json({ ok: true, look: settings.getLook() });
  }));

  // Préférences du lecteur partagées entre appareils (mode gaucher, lecture automatique)
  app.get('/api/settings/player-prefs', guarded(async (req, res) => res.json({ ok: true, prefs: settings.getPlayerPrefs() })));
  app.post('/api/settings/player-prefs', limiter, guarded(async (req, res) => {
    const body = req.body || {};
    if (!body.prefs) return res.status(400).json({ error: 'Rien à enregistrer.' });
    settings.update({ playerPrefs: body.prefs });
    res.json({ ok: true, prefs: settings.getPlayerPrefs() });
  }));

  // Dossier des téléchargements (là où slskd dépose les fichiers, avant le rangement par Beets). Modifiable seulement s'il
  // reste le même que celui de slskd (sinon MusicAmp ne trouverait plus les fichiers), s'il existe et est inscriptible,
  // et sans téléchargement en cours. Installation automatique (installer.sh) : fixé par le docker-compose, lecture seule.
  const downloadsDirView = async () => {
    const setup = require('./setupWizard');
    let slskd = null;
    try { slskd = (await setup.testSlskd({ url: config.SLSKD_URL, apiKey: config.SLSKD_API_KEY })).downloads || null; } catch (e) { /* slskd injoignable */ }
    // Nommé autrement chez slskd : même dossier ? Vérifié en y posant un petit fichier (voir setupWizard.sharedDownloads)
    const shared = slskd && path.resolve(slskd) !== path.resolve(config.DOWNLOADS_DIR) ? await setup.sharedDownloads({ url: config.SLSKD_URL, apiKey: config.SLSKD_API_KEY, dir: config.DOWNLOADS_DIR }) : null;
    return { shared, path: config.DOWNLOADS_DIR, source: (settings.getCoreView().downloadsDir || {}).source || null, managed: setup.MANAGED, slskd, status: setup.dirStatus(config.DOWNLOADS_DIR) };
  };
  app.get('/api/settings/downloads-dir', guarded(async (req, res) => res.json({ ok: true, ...(await downloadsDirView()) })));
  app.post('/api/settings/downloads-dir', limiter, guarded(async (req, res) => {
    const setup = require('./setupWizard');
    if (setup.MANAGED) return res.status(400).json({ error: 'Installation automatique : ce dossier est fixé par le docker-compose (voir la carte).' });
    const raw = (req.body || {}).path;
    const { activeDownloadsTracker } = require('./downloads/core');
    if (activeDownloadsTracker && activeDownloadsTracker.size > 0) return res.status(409).json({ error: 'Des téléchargements sont en cours : attends qu\'ils soient terminés avant de changer de dossier.' });
    if (raw === null || raw === '') { settings.setCore({ downloadsDir: '' }); return res.json({ ok: true, ...(await downloadsDirView()) }); } // retour au docker-compose
    const target = String(raw || '').trim().replace(/\/+$/, '');
    if (!target.startsWith('/') || target.length > 400 || /[\r\n\0]/.test(target)) return res.status(400).json({ error: 'Indique un chemin complet, tel que le voit le conteneur (ex. /NAS/downloads).' });
    if (path.resolve(target) === path.resolve(config.MUSIC_DIR)) return res.status(400).json({ error: 'Ce dossier ne peut pas être celui de la bibliothèque.' });
    if ((req.body || {}).create) { try { require('fs').mkdirSync(target, { recursive: true }); } catch (e) { /* signalé ci-dessous */ } }
    const st = setup.dirStatus(target);
    if (!st.exists) return res.status(400).json({ error: `Le dossier ${target} n'existe pas (coche « Le créer » ou vérifie le chemin).` });
    if (!st.writable) return res.status(400).json({ error: `MusicAmp ne peut pas écrire dans ${target} (droits du dossier).` });
    let slskd = null;
    try { slskd = (await setup.testSlskd({ url: config.SLSKD_URL, apiKey: config.SLSKD_API_KEY })).downloads || null; } catch (e) {
      return res.status(503).json({ error: 'slskd ne répond pas : impossible de vérifier que c\'est aussi son dossier. Réessaie quand il est joignable.' });
    }
    // Chemins différents : peut-être le même dossier, nommé autrement dans chaque conteneur (vérifié en y posant un petit fichier)
    if (slskd && path.resolve(slskd) !== path.resolve(target) && await setup.sharedDownloads({ url: config.SLSKD_URL, apiKey: config.SLSKD_API_KEY, dir: target }) !== true) {
      return res.status(409).json({ error: `slskd dépose ses fichiers dans ${slskd}. Les deux doivent être le même dossier : change d'abord celui de slskd (directories.downloads de slskd.yml, et le volume du docker-compose), puis reviens ici.` });
    }
    settings.setCore({ downloadsDir: target });
    res.json({ ok: true, ...(await downloadsDirView()) });
  }));

  app.post('/api/settings/peers', limiter, guarded(async (req, res) => {
    const body = req.body || {};
    if (body.peers === undefined) return res.status(400).json({ error: 'Rien à enregistrer.' });

    const changed = settings.update({ peers: body.peers });
    log(`${i18n.t('log.settings_changed_from_the_interface_x', changed.join(', '))}`);

    res.json({ ok: true, message: 'Réglages enregistrés.', settings: await describeAll() });
  }));

  app.post('/api/settings/retry', limiter, guarded(async (req, res) => {
    const body = req.body || {};
    if (body.retry === undefined) return res.status(400).json({ error: 'Rien à enregistrer.' });

    const changed = settings.update({ retry: body.retry });
    log(`${i18n.t('log.settings_changed_from_the_interface_x', changed.join(', '))}`);

    res.json({ ok: true, message: 'Réglages enregistrés.', settings: await describeAll() });
  }));

  // Taille maximale des fichiers envoyés depuis l'ordinateur (Import › Envoyer des fichiers) ; null = valeur par défaut
  app.post('/api/settings/uploads', limiter, guarded(async (req, res) => {
    const body = req.body || {};
    if (body.uploadMaxMb === undefined) return res.status(400).json({ error: 'Rien à enregistrer.' });
    const changed = settings.update({ uploadMaxMb: body.uploadMaxMb });
    log(`${i18n.t('log.settings_changed_from_the_interface_x', changed.join(', '))}`);
    res.json({ ok: true, message: 'Réglages enregistrés.', settings: await describeAll() });
  }));

  app.post('/api/settings/albums', limiter, guarded(async (req, res) => {
    const body = req.body || {};
    if (body.albums === undefined && body.blacklist === undefined) return res.status(400).json({ error: 'Rien à enregistrer.' });
    const patch = {};
    if (body.albums !== undefined) patch.albums = body.albums;
    if (body.blacklist !== undefined) patch.blacklist = body.blacklist;
    const changed = settings.update(patch);
    log(`${i18n.t('log.settings_changed_from_the_interface_x', changed.join(', '))}`);
    res.json({ ok: true, message: 'Réglages enregistrés.', settings: await describeAll() });
  }));

  app.post('/api/settings/queue-limit', limiter, guarded(async (req, res) => {
    const body = req.body || {};
    // kind : 'direct' (recherche, premier essai) ou 'retry' (relances des échecs et import par lot)
    if (body.queueLimit === undefined) return res.status(400).json({ error: 'Rien à enregistrer.' });
    const changed = settings.update(body.kind === 'retry' ? { queueLimitRetry: body.queueLimit } : { queueLimit: body.queueLimit });
    log(`${i18n.t('log.settings_changed_from_the_interface_x', changed.join(', '))}`);

    res.json({ ok: true, message: 'Réglages enregistrés.', settings: await describeAll() });
  }));

  app.post('/api/settings/youtube', limiter, guarded(async (req, res) => {
    const body = req.body || {};
    if (body.youtube === undefined) return res.status(400).json({ error: 'Rien à enregistrer.' });

    const changed = settings.update({ youtube: body.youtube });
    log(`${i18n.t('log.settings_changed_from_the_interface_x', changed.join(', '))}`);

    res.json({ ok: true, message: 'Réglages enregistrés.', settings: await describeAll() });
  }));

  app.post('/api/settings/smtp', limiter, guarded(async (req, res) => {
    const body = req.body || {};
    if (body.smtp === undefined) return res.status(400).json({ error: 'Rien à enregistrer.' });

    const changed = settings.update({ smtp: body.smtp });
    log(`${i18n.t('log.settings_changed_from_the_interface_x', changed.join(', '))}`);

    res.json({ ok: true, message: 'Réglages enregistrés.', settings: await describeAll() });
  }));

  app.post('/api/settings/digest', limiter, guarded(async (req, res) => {
    const body = req.body || {};
    if (body.digest === undefined) return res.status(400).json({ error: 'Rien à enregistrer.' });

    const changed = settings.update({ digest: body.digest });
    log(`${i18n.t('log.settings_changed_from_the_interface_x', changed.join(', '))}`);

    res.json({ ok: true, message: 'Réglages enregistrés.', settings: await describeAll() });
  }));

  /** Envoie tout de suite un résumé d'essai aux destinataires ENREGISTRÉS (mail et/ou Telegram), même s'il n'y a aucun échec. */
  app.post('/api/settings/digest/test', limiter, async (req, res) => {
    try {
      const result = await require('./failureDigest').sendDigest({ test: true });
      const done = [];
      if (result.to.length) done.push(`par mail à ${result.to.join(', ')}`);
      if (result.telegram.length) done.push(`par Telegram à ${result.telegram.length} destinataire${result.telegram.length > 1 ? 's' : ''}`);
      const message = `Essai envoyé ${done.join(' et ')}.${result.errors.length ? ` Échec : ${result.errors.join(' · ')}` : ''}`;
      res.json({ ok: true, partial: result.errors.length > 0, message });
    } catch (err) {
      log(`${i18n.t('log.test_summary_not_sent_x', err.message)}`);
      res.status(400).json({ error: err.message });
    }
  });

  // ---------- Clés d'API (accès d'autres applications à /api/ext/v1) ----------
  app.post('/api/settings/api-keys/create', limiter, guarded(async (req, res) => {
    const body = req.body || {};
    const { key, entry } = settings.createApiKey({ name: body.name, profileId: body.profileId || null });
    log(`${i18n.t('log.api_key_x_created_from_the', entry.name)}`);
    // La clé complète n'est renvoyée qu'ici, une seule fois
    res.json({ ok: true, key, entry, message: 'Clé créée.', settings: await describeAll() });
  }));

  app.post('/api/settings/api-keys/profile', limiter, guarded(async (req, res) => {
    const body = req.body || {};
    settings.setApiKeyProfile(String(body.id || ''), body.profileId || null);
    res.json({ ok: true, message: 'Profil de la clé enregistré.', settings: await describeAll() });
  }));

  app.post('/api/settings/api-keys/delete', limiter, guarded(async (req, res) => {
    const id = String((req.body || {}).id || '');
    const name = settings.listApiKeys().find((k) => k.id === id)?.name;
    settings.deleteApiKey(id);
    log(`${i18n.t('log.api_key_x_deleted_from_the', name || id)}`);
    res.json({ ok: true, message: 'Clé supprimée : l\'application qui l\'utilisait n\'a plus accès.', settings: await describeAll() });
  }));

  app.post('/api/settings/soulseek', limiter, guarded(async (req, res) => {
    const body = req.body || {};
    if (body.soulseek === undefined) return res.status(400).json({ error: 'Rien à enregistrer.' });

    const changed = settings.update({ soulseek: body.soulseek });
    log(`${i18n.t('log.settings_changed_from_the_interface_x', changed.join(', '))}`);
    require('./downloader').autoSleepSettingChanged(); // prend en compte tout de suite (armer la veille, ou réveiller slskd si on décoche)

    res.json({ ok: true, message: 'Réglages enregistrés.', settings: await describeAll() });
  }));

  /** Clé Brave Search (Bandcamp) : { key } pour l'enregistrer, { key: null } pour l'effacer. Jamais renvoyée. */
  app.post('/api/settings/brave-key', limiter, guarded(async (req, res) => {
    const body = req.body || {};
    if (body.key === undefined) return res.status(400).json({ error: 'Rien à enregistrer.' });
    const changed = settings.update({ braveSearchKey: body.key === null ? null : body.key });
    log(`${i18n.t('log.settings_changed_from_the_interface_x', changed.join(', '))}`);
    res.json({ ok: true, message: 'Réglages enregistrés.', settings: await describeAll() });
  }));

  /** Recommandations du lecteur : { source: 'both'|'lastfm'|'deezer' } et / ou { key } (clé Last.fm, null pour l'effacer ; jamais renvoyée). */
  app.post('/api/settings/discovery', limiter, guarded(async (req, res) => {
    const body = req.body || {}; const patch = {};
    if (body.source !== undefined) patch.discoverySource = body.source;
    if (body.fresh !== undefined) patch.discoveryFresh = body.fresh; // part de nouveautés : 'auto', 0, 25, 50, 75 ou 100
    if (body.months !== undefined) patch.discoveryMonths = body.months; // âge d'une nouveauté, en mois : 0.25 (une semaine), 1, 3, 6 ou 12
    if (body.key !== undefined) patch.lastfmKey = body.key === null ? null : String(body.key).trim();
    if (!Object.keys(patch).length) return res.status(400).json({ error: 'Rien à enregistrer.' });
    if (/^[a-f0-9]{32}$/i.test(patch.lastfmKey || '')) { const refused = await require('./discovery').checkKey(patch.lastfmKey); if (refused) return res.status(400).json({ error: refused }); }
    const changed = settings.update(patch);
    log(`${i18n.t('log.settings_changed_from_the_interface_x', changed.join(', '))}`);
    res.json({ ok: true, message: 'Réglages enregistrés.', settings: await describeAll() });
  }));

  app.post('/api/settings/search-sources', limiter, guarded(async (req, res) => {
    const body = req.body || {};
    if (body.searchSources === undefined) return res.status(400).json({ error: 'Rien à enregistrer.' });

    const changed = settings.update({ searchSources: body.searchSources });
    log(`${i18n.t('log.settings_changed_from_the_interface_x', changed.join(', '))}`);

    res.json({ ok: true, message: 'Réglages enregistrés.', settings: await describeAll() });
  }));

  app.post('/api/settings/cache/clear', limiter, guarded(async (req, res) => {
    const result = await coverCleanup.clearCoverCacheNow();
    res.json({ ok: true, result, settings: await describeAll() });
  }));

  app.post('/api/settings/cache/clean', limiter, guarded(async (req, res) => {
    const result = await coverCleanup.cleanCoverCacheNow();
    res.json({ ok: true, result, settings: await describeAll() });
  }));
}

module.exports = { nodeNotice, registerSettingsRoutes };
