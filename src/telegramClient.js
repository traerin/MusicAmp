/**
 * Client minimal de l'API Bot de Telegram (remplace la bibliothèque node-telegram-bot-api, qui embarquait le paquet
 * « request », abandonné et signalé pour des failles connues).
 *
 * Ne fait que ce dont le bot a besoin, avec les mêmes noms de méthodes et d'événements que l'ancienne bibliothèque :
 *   - écoute des messages par « long polling » (getUpdates) → événements 'message' et 'callback_query' ;
 *   - sendMessage, editMessageText, editMessageReplyMarkup, answerCallbackQuery ;
 *   - stopPolling.
 * Documentation de l'API : https://core.telegram.org/bots/api
 */
const i18n = require('./i18n');
const EventEmitter = require('events');
const axios = require('axios');
const { log } = require('./logger');

const LONG_POLL_S = 10;      // Telegram garde la requête ouverte jusqu'à 10 s s'il n'y a rien de nouveau
const PAUSE_MS = 300;        // pause entre deux demandes de nouveaux messages
const ERROR_PAUSE_MS = 5000; // pause après une erreur (réseau coupé, jeton refusé…)

class TelegramClient extends EventEmitter {
  /**
   * @param {string} token jeton du bot (donné par @BotFather)
   * @param {{ polling?: boolean, apiBase?: string }} options `apiBase` sert seulement aux tests
   */
  constructor(token, { polling = false, apiBase = 'https://api.telegram.org' } = {}) {
    super();
    this.apiUrl = `${apiBase}/bot${token}`;
    this.nextUpdateId = 0;      // premier message pas encore traité (offset de getUpdates)
    this.polling = false;
    this.pollAbort = null;      // permet d'interrompre la demande en cours quand on arrête
    this.lastErrorLogged = '';  // évite de répéter la même erreur dans les logs à chaque tentative
    if (polling) this.startPolling();
  }

  /**
   * Appelle une méthode de l'API. Renvoie son résultat, ou lève une erreur « ETELEGRAM: 400 Bad Request: … »
   * (même forme qu'avec l'ancienne bibliothèque). Le jeton, présent dans l'adresse, n'apparaît jamais dans le message.
   */
  async call(method, params = {}, { signal, timeoutMs = 30000 } = {}) {
    // Textes encore écrits en français ailleurs (boutons, messages composés) : traduits ici, ligne par ligne
    if (typeof params.text === 'string') params = { ...params, text: i18n.tr(params.text) };
    if (params.reply_markup && Array.isArray(params.reply_markup.inline_keyboard)) {
      params = { ...params, reply_markup: { ...params.reply_markup, inline_keyboard: params.reply_markup.inline_keyboard.map((row) => row.map((b) => (b && typeof b.text === 'string' ? { ...b, text: i18n.tr(b.text) } : b))) } };
    }
    let response;
    try {
      response = await axios.post(`${this.apiUrl}/${method}`, params, { timeout: timeoutMs, signal, validateStatus: () => true });
    } catch (err) {
      if (axios.isCancel(err)) throw err;
      throw new Error(`EFATAL: ${err.code || err.message}`);
    }
    const body = response.data || {};
    if (!body.ok) throw new Error(`ETELEGRAM: ${body.error_code || response.status} ${body.description || 'réponse invalide'}`);
    return body.result;
  }

  sendMessage(chatId, text, options = {}) {
    return this.call('sendMessage', { chat_id: chatId, text, ...options });
  }

  /** `options` contient chat_id et message_id du message à modifier. */
  editMessageText(text, options = {}) {
    return this.call('editMessageText', { text, ...options });
  }

  editMessageReplyMarkup(replyMarkup, options = {}) {
    return this.call('editMessageReplyMarkup', { reply_markup: replyMarkup, ...options });
  }

  answerCallbackQuery(callbackQueryId, options = {}) {
    return this.call('answerCallbackQuery', { callback_query_id: callbackQueryId, ...options });
  }

  startPolling() {
    if (this.polling) return;
    this.polling = true;
    this.pollLoop();
  }

  async stopPolling() {
    this.polling = false;
    if (this.pollAbort) this.pollAbort.abort();
  }

  /** Boucle d'écoute : demande les nouveaux messages, les distribue, recommence (jusqu'à stopPolling). */
  async pollLoop() {
    while (this.polling) {
      this.pollAbort = new AbortController();
      let pause = PAUSE_MS;
      try {
        const updates = await this.call('getUpdates', {
          offset: this.nextUpdateId,
          timeout: LONG_POLL_S,
          allowed_updates: ['message', 'callback_query']
        }, { signal: this.pollAbort.signal, timeoutMs: (LONG_POLL_S + 20) * 1000 });
        this.lastErrorLogged = '';
        for (const update of updates || []) {
          this.nextUpdateId = Math.max(this.nextUpdateId, update.update_id + 1);
          this.dispatch(update);
        }
      } catch (err) {
        if (!this.polling) break; // arrêt demandé pendant l'attente
        pause = ERROR_PAUSE_MS;
        if (err.message !== this.lastErrorLogged) {
          this.lastErrorLogged = err.message;
          log(`${i18n.t('log.telegram_listening_for_messages_x_new', err.message, ERROR_PAUSE_MS / 1000)}`);
        }
        this.emit('polling_error', err);
      }
      if (this.polling) await new Promise((resolve) => setTimeout(resolve, pause));
    }
  }

  /** Transmet un message ou un clic aux écouteurs ; une erreur d'un écouteur n'arrête jamais l'écoute. */
  dispatch(update) {
    const kind = update.message ? 'message' : update.callback_query ? 'callback_query' : null;
    if (!kind) return;
    try {
      this.emit(kind, update[kind]);
    } catch (err) {
      log(`${i18n.t('log.telegram_error_while_handling_a_x', kind === 'message' ? 'message' : 'clic', err.message)}`);
    }
  }
}

module.exports = TelegramClient;
