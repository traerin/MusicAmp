/**
 * Bot Telegram : permet de demander un téléchargement en envoyant au bot un
 * lien (YouTube, Spotify, Deezer…) ou un simple texte « artiste titre ».
 *
 * Déroulement d'une conversation :
 *   1. l'utilisateur envoie un lien/texte      -> on cherche (recherche unifiée : Deezer, MusicBrainz, SoundCloud, YouTube Music)
 *   2. le bot affiche les résultats (5 / page) -> l'utilisateur en choisit un   (callback « sel:N », « page:N »)
 *   3. le bot propose 3 qualités               -> l'utilisateur choisit          (callback « q:... »)
 *   4. on déclenche le téléchargement Soulseek (voir index.js : triggerDownload)
 *
 * L'état de chaque conversation (résultats, choix) est écrit dans
 * telegram_sessions.json pour survivre aux redémarrages du serveur (nodemon).
 */
const TelegramBot = require('./telegramClient'); // client minimal de l'API Bot (sans dépendance)
const axios = require('axios');
const { safeGet } = require('./security');
const cheerio = require('cheerio');
const fs = require('fs');
const path = require('path');
const config = require('./config');
const settings = require('./settingsStore');
const { log } = require('./logger');
const { resolveMetadata } = require('./metadata');

const SESSIONS_FILE = path.join(__dirname, 'telegram_sessions.json');
const PAGE_SIZE = 5;

let botInstance = null;

// Dernières discussions vues par le bot (en mémoire) : la page Réglages les propose pour les autoriser en un clic,
// ce qui évite d'aller chercher l'identifiant dans les logs.
const MAX_RECENT_CHATS = 10;
const recentChats = new Map(); // identifiant de discussion -> { chatId, userId, name, username, groupTitle, allowed, at }

function rememberChat(chatId, from, chat, allowed) {
  const name = [from?.first_name, from?.last_name].filter(Boolean).join(' ') || from?.username || chat?.title || 'Inconnu';
  // Titre affiché seulement pour un groupe / canal (en conversation privée, « title » n'existe pas)
  const isGroup = ['group', 'supergroup', 'channel'].includes(chat?.type) || Boolean(chat?.title);
  recentChats.delete(String(chatId)); // remis en tête de liste
  recentChats.set(String(chatId), {
    chatId: String(chatId),
    userId: from?.id ? String(from.id) : '',
    name,
    username: from?.username || '',
    groupTitle: isGroup ? (chat?.title || '') : '',
    allowed,
    at: Date.now()
  });
  while (recentChats.size > MAX_RECENT_CHATS) recentChats.delete(recentChats.keys().next().value);

  // Si cette discussion (ou cet utilisateur) est dans la liste autorisée, on retient son nom / @ pour l'afficher dans les Réglages.
  try {
    const entry = recentChats.get(String(chatId));
    const allowedIds = settings.getTelegramChatIds();
    const userId = entry.userId;
    if (allowedIds.includes(entry.chatId)) {
      // Discussion privée : l'identifiant est celui de la personne. Groupe : on garde le titre du groupe, pas le nom de l'expéditeur.
      const isPrivate = entry.chatId === userId;
      settings.rememberTelegramInfo(entry.chatId, isPrivate
        ? { name: entry.name, username: entry.username, groupTitle: '' }
        : { name: '', username: '', groupTitle: entry.groupTitle });
    }
    if (userId !== '' && userId !== entry.chatId && allowedIds.includes(userId)) {
      settings.rememberTelegramInfo(userId, { name: entry.name, username: entry.username, groupTitle: '' });
    }
  } catch (e) { /* ne doit jamais gêner le bot */ }
}

/** Discussions récentes, la plus récente d'abord. Chaque entrée dit si elle est actuellement autorisée. */
function getRecentChats() {
  const allowedIds = settings.getTelegramChatIds();
  return Array.from(recentChats.values()).reverse().map((chat) => ({
    ...chat,
    allowed: allowedIds.length === 0 || allowedIds.includes(chat.chatId) || (chat.userId !== '' && allowedIds.includes(chat.userId))
  }));
}

/** Le bot est-il démarré (token défini) ? */
const isBotActive = () => botInstance !== null;

// =============================================================================
// SESSIONS (persistées sur disque)
// =============================================================================

/** Lit toutes les sessions : Map<chatId, { query, results, selectedItem }>. */
function readSessions() {
  try {
    if (fs.existsSync(SESSIONS_FILE)) {
      return new Map(JSON.parse(fs.readFileSync(SESSIONS_FILE, 'utf8')));
    }
  } catch (err) {
    // Fichier corrompu : on repart de zéro
  }
  return new Map();
}

function writeSessions(sessions) {
  try {
    fs.writeFileSync(SESSIONS_FILE, JSON.stringify(Array.from(sessions.entries()), null, 2));
  } catch (err) {
    log(`⚠️ Erreur écriture sessions Telegram : ${err.message}`);
  }
}

const getSession = (chatId) => readSessions().get(String(chatId)) || null;

function saveSession(chatId, sessionData) {
  const sessions = readSessions();
  sessions.set(String(chatId), sessionData);
  writeSessions(sessions);
}

function deleteSession(chatId) {
  const sessions = readSessions();
  sessions.delete(String(chatId));
  writeSessions(sessions);
}

// =============================================================================
// EXTRACTION DE LA RECHERCHE
// =============================================================================

/** Retire d'un titre les mots parasites (site, « official video », « feat. »…). */
function cleanSearchQuery(str) {
  if (!str) return '';
  return str
    .replace(/^(youtube|spotify|deezer|soundcloud|apple music)\s*[-:]?\s*/gi, '')
    .replace(/\s*[-|:]?\s*(youtube|spotify|deezer|soundcloud|apple music)$/gi, '')
    .replace(/\|.*/, '')
    .replace(/\[.*?\]/g, '')
    .replace(/\((?:official|video|audio|clip|lyric|remastered|radio edit|hd|4k|hq|full album).*?\)/gi, '')
    .replace(/\b(ft|feat|featuring)\b.*$/gi, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Transforme un lien en texte de recherche « artiste titre ».
 * @returns {Promise<string|null>} null si rien n'a pu être extrait
 */
async function extractSearchQueryFromUrl(url) {
  try {
    // YouTube : l'API oEmbed donne directement le titre
    if (url.includes('youtube.com') || url.includes('youtu.be')) {
      const { data } = await axios.get(`https://www.youtube.com/oembed?url=${encodeURIComponent(url)}&format=json`);
      if (data && data.title) return cleanSearchQuery(data.title);
    }

    // Autres sites : balises OpenGraph de la page
    const { data } = await safeGet(url, { headers: { 'User-Agent': config.BROWSER_USER_AGENT }, timeout: 10000, maxContentLength: 5 * 1024 * 1024 });
    const $ = cheerio.load(data);

    const rawTitle = $('meta[property="og:title"]').attr('content') || $('title').text();
    const rawArtist = $('meta[property="music:musician"]').attr('content') || $('meta[property="og:site_name"]').attr('content');
    if (!rawTitle) return null;

    const title = cleanSearchQuery(rawTitle);
    if (rawArtist) {
      const artist = cleanSearchQuery(rawArtist);
      if (!title.toLowerCase().includes(artist.toLowerCase())) return `${artist} ${title}`;
    }
    return title;
  } catch (err) {
    log(`⚠️ Erreur extraction URL (${url}) : ${err.message}`);
    return null;
  }
}

// =============================================================================
// CLAVIERS (boutons sous les messages)
// =============================================================================

/** Libellé d'un résultat : « Artiste - Titre » (ou le texte seul pour une recherche directe, sans artiste connu). */
const itemLabel = (item) => (item.artist ? `${item.artist} - ${item.title}` : item.title);

/** Liste paginée des résultats : un bouton par résultat + « Résultats suivants ». */
function buildPaginationKeyboard(chatId, offset = 0) {
  const session = getSession(chatId);
  if (!session || !session.results) return { inline_keyboard: [] };

  const inline_keyboard = session.results.slice(offset, offset + PAGE_SIZE).map((item, index) => {
    const badge = item.type === 'album' ? '[A]' : '[T]';
    const remix = item.remix ? ` (${item.remix})` : '';
    return [{
      text: item.raw ? `🔎 Chercher directement : ${item.title}` : `${badge} ${item.artist} - ${item.title}${remix}`,
      callback_data: `sel:${offset + index}`
    }];
  });

  if (offset + PAGE_SIZE < session.results.length) {
    inline_keyboard.push([{ text: '➡️ Résultats suivants', callback_data: `page:${offset + PAGE_SIZE}` }]);
  }

  return { inline_keyboard };
}

/**
 * Les 3 qualités, même ordre / mêmes libellés / mêmes icônes que les boutons de téléchargement du site
 * (gem = Lossless, download = 320k, bolt = < 320k). Un bouton par ligne, comme sur les cartes du site.
 * `style` (Bot API 9.4+) colore le bouton comme sur le site : bleu = Lossless (indigo), vert = 320k (emerald),
 * gris par défaut = < 320k (slate). Les clients Telegram trop anciens ignorent simplement la couleur.
 */
const QUALITY_KEYBOARD = {
  inline_keyboard: [
    [{ text: '💎 DL Lossless', callback_data: 'q:greater', style: 'primary' }],
    [{ text: '⬇️ DL 320kbps', callback_data: 'q:exact', style: 'success' }],
    [{ text: '⚡ DL < 320kbps', callback_data: 'q:lower' }]
  ]
};

const QUALITY_LABELS = { greater: 'Lossless', exact: '320 kbps', lower: '< 320 kbps' };

// =============================================================================
// BOT
// =============================================================================

/**
 * Liste blanche : seuls les identifiants de discussion autorisés peuvent utiliser le bot (page Réglages, ou
 * TELEGRAM_ALLOWED_CHAT_IDS). Relue à chaque message : un changement s'applique tout de suite. Liste vide = ouvert à tous.
 */
const isAllowedChat = (chatId, from, chat) => {
  const allowedChats = settings.getTelegramChatIds();
  const userId = from?.id;
  const allowed = allowedChats.length === 0 || allowedChats.includes(String(chatId)) || allowedChats.includes(String(userId));
  rememberChat(chatId, from, chat, allowed);
  if (!allowed) log(`⛔ [TELEGRAM] Message ignoré : discussion ${chatId} (utilisateur ${userId}) non autorisée. Pour l'autoriser, ajoute cet identifiant dans la page Réglages (roue crantée) ou dans TELEGRAM_ALLOWED_CHAT_IDS.`);
  return allowed;
};
/** Envoie un message dans une discussion. */
const send = (chatId, text, options) => botInstance.sendMessage(chatId, text, options);
const markdown = { parse_mode: 'Markdown' };

/**
 * 1. Message reçu (lien ou texte) : recherche, puis liste des résultats avec un bouton par élément.
 * @param {object} msg message Telegram
 * @param {{ performInternalSearch: Function }} deps
 */
async function handleMessage(msg, { performInternalSearch }) {
  const chatId = msg.chat.id;
  if (!isAllowedChat(chatId, msg.from, msg.chat)) return;
  const text = msg.text?.trim();
  if (text && text.startsWith('/')) {
    // Commande ajoutée par un plugin (ex. /stats) ; les autres commandes sont ignorées, comme avant
    const reply = await require('./plugins').runTelegramCommand(text, { chatId, user: msg.from?.username || msg.from?.first_name || '' });
    if (reply) send(chatId, reply).catch((err) => log(`❌ Erreur envoi Telegram : ${err.message}`));
    return;
  }
  if (!text) return;

  log(`📩 [TELEGRAM] Message de ${msg.from?.first_name || 'Inconnu'} : "${text}"`);

  try {
    let searchQuery;
    let hint = {};
    const urlMatch = text.match(/https?:\/\/[^\s]+/);

    if (urlMatch) {
      send(chatId, '🔍 Extraction des infos du lien...');
      // Même analyse que sur le site (artiste et titre séparés et nettoyés) ; l'ancienne extraction sert de secours
      const meta = await resolveMetadata({ url: urlMatch[0] }).catch((err) => {
        log(`⚠️ [TELEGRAM] Analyse du lien impossible (${err.message}), extraction simple.`);
        return null;
      });
      if (meta && meta.artist && meta.title) {
        hint = { artist: meta.artist, title: meta.title };
        searchQuery = meta.title.toLowerCase().includes(meta.artist.toLowerCase()) ? meta.title : `${meta.artist} ${meta.title}`;
      } else {
        searchQuery = await extractSearchQueryFromUrl(urlMatch[0]); // artiste inconnu : extraction d'avant
      }
      if (!searchQuery) {
        return send(chatId, '❌ Impossible d\'extraire l\'artiste et le morceau depuis ce lien.');
      }
    } else {
      searchQuery = cleanSearchQuery(text);
    }

    send(chatId, `🔎 Recherche pour : *${searchQuery}*...`, markdown);

    const results = await performInternalSearch(searchQuery, hint);
    if (!results || results.length === 0) {
      return send(chatId, `❌ Aucun résultat trouvé pour : *${searchQuery}*`, markdown);
    }

    if (results.rawOnly) {
      send(chatId, `ℹ️ Aucune fiche ne correspond à *${searchQuery}*. Tu peux lancer la recherche Soulseek directement avec ce texte :`, markdown);
    }

    if (results.searchInfo) {
      send(chatId, `ℹ️ Aucun résultat pour *${results.searchInfo.original}* : recherche relancée sur *${results.searchInfo.used}* (${results.searchInfo.why}).`, markdown);
    }

    saveSession(chatId, { query: searchQuery, results, selectedItem: null });

    await send(chatId, `Sélectionne l'élément à télécharger pour *${searchQuery}* :`, {
      ...markdown,
      reply_markup: buildPaginationKeyboard(chatId, 0)
    });
  } catch (err) {
    log(`❌ Erreur traitement Telegram : ${err.stack || err.message}`);
    send(chatId, '❌ Une erreur est survenue lors du traitement.');
  }
}

/**
 * 2. Clic sur un bouton : page suivante des résultats, choix d'un résultat (on demande la qualité), ou choix de la
 * qualité (on lance le téléchargement).
 * @param {object} query clic Telegram (callback_query)
 * @param {{ triggerDownload: Function }} deps
 */
async function handleButtonClick(query, { triggerDownload }) {
  const chatId = query.message?.chat?.id || query.from.id;
  if (!isAllowedChat(chatId, query.from, query.message?.chat)) return;
  const messageId = query.message?.message_id;
  const [action, value] = query.data.split(':');

  // Répondre tout de suite à Telegram stoppe le spinner du bouton
  botInstance.answerCallbackQuery(query.id).catch(() => {});

  const session = getSession(chatId);
  if (!session || !session.results) {
    return send(chatId, '⚠️ Session expirée. Relance ta recherche.');
  }

  const editMessage = (text, options = {}) =>
    botInstance.editMessageText(text, { chat_id: chatId, message_id: messageId, ...options });

  // A. Pagination : on remplace seulement le clavier
  if (action === 'page') {
    await botInstance.editMessageReplyMarkup(buildPaginationKeyboard(chatId, parseInt(value, 10)), {
      chat_id: chatId,
      message_id: messageId
    }).catch((err) => log(`⚠️ Erreur éditer pagination : ${err.message}`));
    return;
  }

  // B. Un résultat est choisi -> on demande la qualité
  if (action === 'sel') {
    const selectedItem = session.results[parseInt(value, 10)];
    if (!selectedItem) return send(chatId, '⚠️ Élément introuvable.');

    session.selectedItem = selectedItem;
    saveSession(chatId, session);

    const typeLabel = selectedItem.type === 'album' ? 'Album' : 'Morceau';
    editMessage(`Qualité souhaitée pour le ${typeLabel} :\n*${itemLabel(selectedItem)}*`, {
      ...markdown,
      reply_markup: QUALITY_KEYBOARD
    }).catch((err) => log(`⚠️ Erreur édition message qualité : ${err.message}`));
    return;
  }

  // C. La qualité est choisie -> on lance le téléchargement
  if (action === 'q') {
    const item = session.selectedItem;
    if (!item) return send(chatId, '⚠️ Aucun morceau sélectionné. Relance la recherche.');

    editMessage(`🚀 *Lancement du téléchargement Slskd...*\n*${itemLabel(item)}* (Qualité : ${value})`, markdown)
      .catch((err) => log(`⚠️ Erreur édition message lancement : ${err.message}`));

    // La session est conservée : en cas d'échec on réaffiche les 3 qualités sur le même morceau / album
    const label = `*${itemLabel(item)}*`;

    // Lancé en arrière-plan : on ne bloque pas la conversation
    triggerDownload({
      artist: item.artist,
      title: item.title,
      album: item.album || '',
      type: item.type,
      qualityMode: value,
      noisy: Boolean(item.noisy),
      // Recherches de repli si rien n'est trouvé : texte nettoyé de la fiche (SoundCloud / vidéo), puis ce qui a été saisi / extrait du lien
      fallbackQueries: [item.searchText, session.query],
      telegramChatId: chatId,
      onRetry: (simpleQuery) => send(chatId, `🔁 Aucune source trouvée avec la recherche initiale. Nouvel essai avec une recherche simplifiée : *${simpleQuery}*`, markdown)
    }).then((result) => {
      if (result && result.success) {
        deleteSession(chatId);
        return;
      }
      const tried = result?.retriedWith ? ' (recherche initiale puis simplifiée)' : '';
      // Rien trouvé : la demande est gardée dans « Échecs » et sera réessayée toute seule (si la relance est activée)
      const later = result?.nextAttemptAt
        ? `\n🕒 Je réessaierai automatiquement vers ${new Date(result.nextAttemptAt).toLocaleString('fr-FR', { dateStyle: 'short', timeStyle: 'short' })} (liste « Échecs » de la page Téléchargements).`
        : (result?.failureId ? '\n📋 Elle est gardée dans la liste « Échecs » de la page Téléchargements.' : '');
      return send(
        chatId,
        `❌ Aucune source trouvée en qualité ${QUALITY_LABELS[value] || value}${tried} pour ${label}.${later}\nChoisis une autre qualité pour relancer la recherche :`,
        { ...markdown, reply_markup: QUALITY_KEYBOARD }
      );
    }).catch((err) => log(`❌ Erreur lors du déclenchement du téléchargement : ${err.message}`));
  }
}

/**
 * Démarre le bot (si TELEGRAM_BOT_TOKEN est défini).
 * @param {object} deps
 * @param {(query: string, hint?: object) => Promise<Array>} deps.performInternalSearch recherche unifiée (voir index.js)
 * @param {(payload: object) => Promise<void>} deps.triggerDownload lance le téléchargement Soulseek
 */
let lastDeps = null; // dépendances du dernier démarrage (pour redémarrer le bot après un changement de jeton)

function initTelegramBot({ performInternalSearch, triggerDownload }) {
  lastDeps = { performInternalSearch, triggerDownload };
  const token = process.env.TELEGRAM_TOKEN || process.env.TELEGRAM_BOT_TOKEN;
  if (!token) {
    log('⚠️ TELEGRAM_BOT_TOKEN non défini. Bot Telegram désactivé.');
    return null;
  }

  botInstance = new TelegramBot(token, { polling: true });

  // Liste blanche : seuls ces identifiants de discussion peuvent utiliser le bot (page Réglages, ou TELEGRAM_ALLOWED_CHAT_IDS
  // dans le docker-compose, séparés par des virgules). La liste est relue à chaque message : un changement s'applique tout de suite.
  // Si la liste est vide, le bot reste ouvert à tous : on le signale (les identifiants refusés s'affichent dans les logs).
  if (settings.getTelegramChatIds().length === 0) {
    log('⚠️ SÉCURITÉ : aucun identifiant Telegram autorisé (page Réglages ou TELEGRAM_ALLOWED_CHAT_IDS), n\'importe qui peut utiliser le bot Telegram.');
  }

  botInstance.on('message', (msg) => handleMessage(msg, { performInternalSearch }));
  publishPluginCommands();
  botInstance.on('callback_query', (query) => handleButtonClick(query, { triggerDownload }));

  log('🤖 Bot Telegram prêt et à l\'écoute.');
  return botInstance;
}

/** Envoie un message depuis l'extérieur du bot (ex : fin d'import). Sans effet si le bot est inactif. */
function sendTelegramMessage(chatId, text) {
  if (botInstance && chatId) {
    return botInstance.sendMessage(chatId, text, { parse_mode: 'Markdown' })
      .catch((err) => log(`❌ Erreur envoi Telegram : ${err.message}`));
  }
  return Promise.resolve();
}

/** Envoie un texte brut (sans mise en forme, donc sans risque d'erreur de syntaxe) et SIGNALE l'échec : sert aux plugins. */
async function sendTelegramText(chatId, text) {
  if (!botInstance) throw new Error('le bot Telegram n\'est pas actif (jeton manquant ou invalide)');
  await botInstance.sendMessage(chatId, text, { disable_web_page_preview: true });
}

/**
 * Commandes des plugins (ex. /stats) dans le menu « / » du bot. Seulement s'il y en a : sinon, on laisse la liste
 * réglée chez BotFather telle quelle.
 */
function publishPluginCommands() {
  if (!botInstance) return;
  const commands = require('./plugins').telegramCommands().slice(0, 100).map(({ command, description }) => ({ command, description: (description || command).slice(0, 256) }));
  if (!commands.length) return;
  botInstance.call('setMyCommands', { commands })
    .then(() => log(`🤖 Commandes des plugins publiées dans Telegram : ${commands.map((c) => `/${c.command}`).join(', ')}`))
    .catch((err) => log(`⚠️ Commandes des plugins non publiées dans Telegram : ${err.message}`));
}

/**
 * Envoie un message en HTML (balises <b>, <i>… ; le texte doit déjà être échappé) et SIGNALE l'échec, contrairement à
 * sendTelegramMessage : sert au résumé des échecs, qui doit savoir si le message est parti.
 */
async function sendTelegramHtml(chatId, html) {
  if (!botInstance) throw new Error('le bot Telegram n\'est pas actif (jeton manquant ou invalide)');
  await botInstance.sendMessage(chatId, html, { parse_mode: 'HTML', disable_web_page_preview: true });
}

/** Arrête le bot en cours (s'il tourne) et le relance avec le jeton actuel (assistant d'installation). */
async function restartTelegramBot() {
  if (botInstance) {
    try { await botInstance.stopPolling(); } catch (e) { /* déjà arrêté */ }
    botInstance.removeAllListeners();
    botInstance = null;
  }
  if (lastDeps) return initTelegramBot(lastDeps);
  return null;
}

module.exports = {
  initTelegramBot,
  restartTelegramBot,
  sendTelegramMessage,
  sendTelegramHtml,
  sendTelegramText,
  publishPluginCommands,
  getRecentChats,
  isBotActive,
  cleanSearchQuery,
  extractSearchQueryFromUrl
};
