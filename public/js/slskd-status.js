/**
 * État de slskd dans la barre du haut du site (entre le logo et le lien du lecteur), sur toutes les pages.
 * Avant, la pastille et le bouton veille n'existaient que sur la page de recherche (views/home.html).
 *
 * Trois états, distingués par la couleur ET par l'icône et le texte (pas seulement la couleur) :
 *   - connecté au réseau Soulseek            : point vert, icône prise
 *   - joignable mais déconnecté / en veille  : point orange, icône lune (en cours de connexion : point qui pulse)
 *   - slskd injoignable                      : point rouge, icône triangle
 * Un clic ouvre un petit panneau : état complet, bouton Veille / Réactiver (même confirmation qu'avant si des
 * téléchargements tournent), message d'erreur éventuel. Mis à jour toutes les 10 s quand l'onglet est visible.
 * À ne pas confondre avec l'état de connexion du LECTEUR (réseau / serveur MusicAmp), qui est dans le lecteur.
 */
(function () {
  'use strict';
  var root = document.getElementById('slsk-status');
  if (!root) return;
  var t = function (k) { return window.I18N ? I18N.t.apply(I18N, arguments) : k; };
  var esc = function (s) { return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); };

  var pill = root.querySelector('.slsk-pill');
  var panel = root.querySelector('.slsk-panel');
  var inline = root.querySelector('.slsk-inline');
  var state = { kind: 'loading', instance: '', sk: null, busy: false, confirmUntil: 0, activeDownloads: 0, error: '', connectingSince: 0 };
  // « Connexion… » qui dure : slskd peut rester bloqué dans ses propres tentatives (après une coupure réseau). Au-delà de
  // ce délai, le bouton redevient cliquable : « Reconnecter » (réveil avec reconnexion forcée côté serveur).
  var STUCK_MS = 20000;
  function stuck() { return state.kind === 'connecting' && state.connectingSince && Date.now() - state.connectingSince > STUCK_MS; }
  // État à réparer (bloqué ou inconnu) : le bouton dit « Reconnecter » et envoie un réveil
  function needsReconnect() { return stuck() || state.kind === 'unknown'; }
  var timer = null;

  // kind -> point, couleur du texte, icône, libellé court (barre) et libellé complet (panneau, lecteurs d'écran)
  function look() {
    var sk = state.sk;
    switch (state.kind) {
      case 'ok': return { dot: 'bg-green-500', text: 'text-green-400', icon: 'fa-plug', short: t('site.slskd_short_ok'), long: t('home.slskd_connected_x', state.instance) };
      case 'connecting': return { dot: 'bg-amber-500 animate-pulse', text: 'text-amber-400', icon: 'fa-plug', short: t('site.slskd_short_connecting'), long: t('home.connecting_to_soulseek') };
      case 'sleep': return { dot: 'bg-amber-500', text: 'text-amber-400', icon: 'fa-moon', short: sk && sk.asleep ? t('site.slskd_short_asleep') : t('site.slskd_short_disconnected'), long: sk && sk.asleep ? t('home.slskd_asleep_zzz') : t('home.slskd_disconnected_from_soulseek') };
      case 'unknown': return { dot: 'bg-amber-500', text: 'text-amber-400', icon: 'fa-circle-question', short: t('site.slskd_short_unknown'), long: t('site.slskd_unknown_long') };
      case 'down': return { dot: 'bg-red-500', text: 'text-red-400', icon: 'fa-triangle-exclamation', short: t('site.slskd_short_unreachable'), long: t('site.slskd_unreachable_long') };
      default: return { dot: 'bg-zinc-500 animate-pulse', text: 'text-zinc-400', icon: 'fa-plug', short: t('site.slskd_short_checking'), long: t('home.connecting_to_slskd') };
    }
  }

  function canToggle() { return state.sk && (state.kind === 'ok' || state.kind === 'sleep' || state.kind === 'connecting' || state.kind === 'unknown'); }

  // Bouton Veille / Réactiver (et sa confirmation si des téléchargements tournent) ; '' si l'état ne le permet pas
  function actHtml() {
    if (!canToggle()) return '';
    var asleep = state.kind === 'sleep';
    var confirming = !asleep && state.confirmUntil > Date.now();
    var dis = state.busy || (state.kind === 'connecting' && !stuck()) ? ' disabled' : '';
    if (needsReconnect()) return '<button type="button" class="slsk-act" data-slsk-act' + dis + ' title="' + esc(t('site.slskd_reconnect_title')) + '"><i class="fa-solid fa-rotate-right"></i><span>' + esc(t('site.slskd_reconnect')) + '</span></button>';
    if (asleep) return '<button type="button" class="slsk-act" data-slsk-act' + dis + ' title="' + esc(t('home.reconnect_slskd_to_the_soulseek_network')) + '"><i class="fa-solid fa-power-off"></i><span>' + esc(t('home.wake_up')) + '</span></button>';
    if (confirming) return '<button type="button" class="slsk-act is-warn" data-slsk-act' + dis + ' title="' + esc(t('home.downloads_are_in_progress_sleep_mode')) + '"><i class="fa-solid fa-triangle-exclamation"></i><span>' + esc(t('home.interrupt_x_download_s_confirm', Number(state.activeDownloads) || 0)) + '</span></button>';
    return '<button type="button" class="slsk-act" data-slsk-act' + dis + ' title="' + esc(t('home.put_slskd_to_sleep_disconnected_from')) + '"><i class="fa-solid fa-moon"></i><span>' + esc(t('home.sleep')) + '</span></button>';
  }
  // Ligne d'état : point, icône, texte complet (« Slskd connecté (pseudo) », raccourci par « … » s'il est trop long),
  // puis le bouton, le tout sur UNE ligne
  // Seul le pseudo peut être raccourci (« … ») : les libellés d'état, eux, s'affichent toujours en entier. Deux versions :
  // longue (« Slskd connecté (pseudo) », ordinateur large) et courte (« Connecté (pseudo) », « Déconnecté »… : panneau du
  // téléphone, ordinateur moins large) ; la phrase d'aide du panneau donne le détail.
  function labelHtml(kind) {
    var l = look();
    if (state.kind === 'ok') {
      var tpl = kind === 'long' ? t('home.slskd_connected_x', '\u0001') : t('site.slskd_connected_x', '\u0001');
      var parts = tpl.split('\u0001');
      return '<span class="slsk-text slsk-' + kind + ' ' + l.text + '">' + esc(parts[0]) + '<span class="slsk-who" title="' + esc(state.instance) + '">' + esc(state.instance) + '</span>' + esc(parts[1] || '') + '</span>';
    }
    return '<span class="slsk-text slsk-' + kind + ' ' + l.text + '">' + esc(kind === 'long' ? l.long : l.short) + '</span>';
  }
  function lineHtml(where) {
    var l = look();
    return '<span class="slsk-dot ' + l.dot + '" aria-hidden="true"></span><i class="fa-solid ' + l.icon + ' ' + l.text + '" aria-hidden="true"></i>'
      + (where === 'panel' ? labelHtml('short') : labelHtml('long') + labelHtml('short')) + actHtml();
  }

  function paint() {
    var l = look();
    // Téléphone et tablette : pastille compacte, un clic ouvre le panneau
    pill.innerHTML = '<span class="slsk-dot ' + l.dot + '" aria-hidden="true"></span>'
      + '<i class="fa-solid ' + l.icon + ' ' + l.text + '" aria-hidden="true"></i>'
      + '<span class="slsk-label ' + l.text + '">' + esc(l.short) + '</span>';
    pill.setAttribute('aria-label', t('site.slskd_status_x', l.long));
    pill.title = l.long;
    // Ordinateur : comme avant le déplacement, état complet avec le pseudo et bouton Veille à côté, sans panneau
    if (inline) inline.innerHTML = lineHtml() + (state.error ? '<span class="slsk-err" role="alert">' + esc(state.error) + '</span>' : '');
    root.dataset.kind = state.kind;
    if (!panel.hidden) paintPanel();
  }

  function paintPanel() {
    var help = state.kind === 'down' ? '<p class="slsk-help">' + esc(t('site.slskd_unreachable_help')) + '</p>'
      : state.kind === 'sleep' ? '<p class="slsk-help">' + esc(t('site.slskd_sleep_help')) + '</p>'
      : state.kind === 'unknown' ? '<p class="slsk-help">' + esc(t('site.slskd_unknown_help')) + '</p>'
      : stuck() ? '<p class="slsk-help">' + esc(t('site.slskd_stuck_help')) + '</p>' : '';
    panel.innerHTML = '<div class="slsk-head">' + lineHtml('panel') + '</div>'
      + help + (state.error ? '<p class="slsk-err" role="alert">' + esc(state.error) + '</p>' : '');
  }

  function apply(data) {
    var sk = data && data.soulseek;
    state.instance = data.instance || data.name || state.instance || t('common.ok');
    if (!(data.success === true || data.status === 'ok' || data.connected === true)) throw new Error('down');
    var was = state.kind;
    // slskd répond, mais pas son état Soulseek (/api/v0/server) : « inconnu », plus « connecté » par défaut
    state.sk = sk || { unknown: true };
    if (!sk || sk.unknown) state.kind = 'unknown';
    else if (sk.online) state.kind = 'ok';
    else if (sk.transitioning) { state.kind = 'connecting'; schedule(2000); }
    else state.kind = 'sleep';
    if (state.kind === 'connecting' && was !== 'connecting') state.connectingSince = Date.now();
    if (state.kind !== 'connecting') state.connectingSince = 0;
    paint();
  }

  async function check() {
    if (document.hidden) return schedule(10000);
    try {
      var res = await fetch('/api/slskd/status', { headers: { Accept: 'application/json' } });
      if (res.status === 401) return; // déconnecté du site : la page de connexion prend la main
      if (!res.ok) throw new Error('http');
      apply(await res.json());
    } catch (e) {
      state.kind = 'down'; state.sk = null; paint();
    }
    schedule(10000);
  }
  function schedule(ms) { clearTimeout(timer); timer = setTimeout(check, ms); }

  async function toggle() {
    if (!canToggle() || state.busy) return;
    state.error = '';
    // Réveil pour : la veille, « Connexion… » bloquée, l'état inconnu ; veille seulement depuis « connecté »
    var action = state.kind === 'sleep' || needsReconnect() ? 'wake' : state.kind === 'ok' ? 'sleep' : null;
    if (!action) return;
    var force = action === 'sleep' && state.confirmUntil > Date.now(); // 2e clic : confirmé
    state.busy = true; paint();
    try {
      var res = await fetch('/api/slskd/connection', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: action, force: force }) });
      var data = await res.json().catch(function () { return {}; });
      if (res.status === 409 && data.activeDownloads) {
        state.busy = false; state.activeDownloads = data.activeDownloads; state.confirmUntil = Date.now() + 6000;
        paint(); setTimeout(paint, 6100);
        return;
      }
      if (!res.ok) throw new Error(data.error || t('common.error_x', res.status));
      state.busy = false; state.confirmUntil = 0;
      state.kind = 'loading'; // nouveau départ : une « Connexion… » qui suit le clic a de nouveau 20 s avant « Reconnecter »
      apply({ success: true, instance: state.instance, soulseek: data.soulseek });
    } catch (err) {
      state.busy = false; state.confirmUntil = 0; state.error = err.message;
      paint();
      setTimeout(function () { if (state.error === err.message) { state.error = ''; paint(); } }, 8000);
    }
  }

  function setOpen(open) {
    // Barre en bas de l'écran (style « Apple » sur téléphone) : le panneau s'ouvre vers le haut
    if (open) root.classList.toggle('is-up', root.getBoundingClientRect().top > window.innerHeight / 2);
    panel.hidden = !open;
    pill.setAttribute('aria-expanded', open ? 'true' : 'false');
    if (open) { paint(); check(); }
  }
  pill.addEventListener('click', function () { setOpen(panel.hidden); });
  root.addEventListener('click', function (e) { if (e.target.closest('[data-slsk-act]')) toggle(); });
  document.addEventListener('click', function (e) { if (!panel.hidden && !root.contains(e.target)) setOpen(false); });
  document.addEventListener('keydown', function (e) { if (e.key === 'Escape' && !panel.hidden) { setOpen(false); pill.focus(); } });
  document.addEventListener('visibilitychange', function () { if (!document.hidden) check(); });
  // Langue changée sans rechargement (Réglages) : libellés repeints
  window.addEventListener('musicamp:lang', paint);
  // Une autre page peut demander une mise à jour immédiate (ex. après un réglage de slskd)
  window.SlskdStatus = { refresh: check };

  paint();
  check();
})();
