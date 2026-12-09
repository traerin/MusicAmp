/**
 * Résumé périodique des téléchargements en échec / en relance, envoyé par mail et/ou par Telegram (Réglages > Téléchargements).
 *
 * Contenu : les demandes sans source (liste « Échecs » de la page Téléchargements) classées en « abandonnées » (plus d'essai
 * automatique), « en attente de relance » (avec la date du prochain essai) et « téléchargement en cours », les nouvelles depuis le
 * dernier résumé étant signalées. Envoi par SMTP (mailer.js) et/ou par le bot Telegram (aux comptes autorisés cochés), à la
 * fréquence choisie ; le compte à rebours est vérifié chaque minute.
 */
const i18n = require('./i18n');
const failures = require('./failedStore');
const settings = require('./settingsStore');
const mailer = require('./mailer');
const { log } = require('./logger');

const MAX_LINES = 100;
const TG_PER_SECTION = 30;        // Telegram : lignes au maximum par bloc (le reste est résumé en « … et N autres »)
const TG_CHUNK = 3800;            // un message Telegram fait au plus 4096 caractères : on découpe en dessous
const CHECK_INTERVAL_MS = 60 * 1000;
let timer = null;
let sending = false;

const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmtDate = (ms) => new Date(ms).toLocaleString(i18n.localeOf(i18n.current()), { dateStyle: 'short', timeStyle: 'short', timeZone: process.env.TZ || undefined });

function labelOf(f) {
  const name = f.mode === 'album' ? (f.album || f.title) : f.title;
  return [f.artist, name].filter(Boolean).join(' – ') || f.query || i18n.t('digest.untitled');
}
function labelWithKind(f) {
  return i18n.t(f.mode === 'album' ? 'digest.album_x' : 'digest.track_x', labelOf(f));
}

const QUALITY_NAMES = { greater: 'FLAC', exact: '320 kbps', lower: '< 320 kbps' };
const qualityOf = (f) => QUALITY_NAMES[f.qualityMode] || f.qualityMode || '?';
const triesText = (n) => i18n.n('digest.count_attempts', n);

/**
 * Profils de bibliothèque : avec un seul profil, le résumé reste tel quel ; avec plusieurs, il est regroupé par profil
 * (nom du profil en titre, puis les blocs habituels). Une demande sans profil figé va dans le profil actif.
 */
function profileTools() {
  let profiles = [];
  let activeId = null;
  try {
    const lp = require('./libraryProfiles');
    profiles = lp.list();
    activeId = lp.current().id;
  } catch (e) { /* profils indisponibles : pas de regroupement */ }
  const order = new Map(profiles.map((p, i) => [p.id, i]));
  const idOf = (f) => f.profileId || activeId;
  const nameOf = (id) => profiles.find((p) => p.id === id)?.name || 'Profil supprimé';
  return { multiple: profiles.length > 1, idOf, nameOf, rank: (id) => (order.has(id) ? order.get(id) : 9999) };
}

/** Les blocs d'un groupe de demandes, dans l'ordre Téléchargés / En attente / Abandonnés. */
const blocksOf = (g, defs) => defs.map((d) => ({ ...d, list: g[d.kind] })).filter((x) => x.list.length);

/**
 * Blocs à afficher : sans regroupement, ceux de `groups` ; avec plusieurs profils, ceux de chaque profil (champ `profile`
 * = nom du profil, à afficher en titre quand il change).
 */
function sectionsFor(groups, defs) {
  if (!groups.byProfile) return blocksOf(groups, defs);
  return groups.byProfile.flatMap((p) => blocksOf(p, defs).map((sec) => ({ ...sec, profile: p.name })));
}

/**
 * Regroupe ce qui doit figurer dans le résumé. `since` : ms du dernier résumé.
 *  - resolved   : demandes d'abord en échec, téléchargées depuis le dernier résumé (qualité obtenue)
 *  - waiting    : en attente d'une relance (qualité demandée, dernière erreur, prochain essai)
 *  - exhausted  : abandonnées (plus d'essai automatique)
 */
function collect(since = 0) {
  const rows = failures.list().map((f) => ({ ...f, isNew: f.createdAt > since }));
  const resolved = failures.resolvedSince(since);
  const exhausted = rows.filter((f) => f.status !== 'downloading' && f.exhausted);
  const waiting = rows.filter((f) => f.status === 'downloading' || !f.exhausted);
  // Plusieurs profils : mêmes listes, réparties par profil (ordre des profils dans Réglages)
  const pt = profileTools();
  let byProfile = null;
  if (pt.multiple) {
    const map = new Map();
    const add = (kind, f) => {
      const id = pt.idOf(f);
      if (!map.has(id)) map.set(id, { id, name: pt.nameOf(id), resolved: [], waiting: [], exhausted: [] });
      map.get(id)[kind].push(f);
    };
    resolved.forEach((f) => add('resolved', f));
    waiting.forEach((f) => add('waiting', f));
    exhausted.forEach((f) => add('exhausted', f));
    byProfile = [...map.values()].sort((a, b) => pt.rank(a.id) - pt.rank(b.id) || a.name.localeCompare(b.name));
  }
  return {
    byProfile,
    resolved, waiting, exhausted,
    total: resolved.length + waiting.length + exhausted.length,
    newCount: rows.filter((f) => f.isNew).length
  };
}

/** Détails d'une ligne : [{ k: libellé, v: valeur }]. */
function detailsOf(kind, f) {
  if (kind === 'resolved') {
    return [i18n.t('digest.downloaded_in_x', f.quality || qualityOf(f)), i18n.t('digest.after_x', triesText(f.attempts || 1)), i18n.t('digest.on_x', fmtDate(f.resolvedAt))];
  }
  const bits = [i18n.t('digest.requested_quality_x', qualityOf(f))];
  if (kind === 'exhausted') bits.push(i18n.t('digest.x_of_y_attempts', f.attempts, f.maxAttempts));
  else {
    bits.push(i18n.t('digest.attempt_x_of_y', Math.min(f.attempts, f.maxAttempts), f.maxAttempts));
    if (f.status === 'downloading') bits.push(i18n.t('digest.source_found_downloading'));
    else if (f.nextAttemptAt) bits.push(i18n.t('digest.next_attempt_x', fmtDate(f.nextAttemptAt)));
  }
  if (f.lastMessage && f.status !== 'downloading') bits.push(i18n.t(kind === 'exhausted' ? 'digest.last_error_x' : 'digest.error_x', i18n.tr(f.lastMessage)));
  return bits;
}

/** Construit le mail : sujet, texte brut et version HTML (mise en page à tableaux et styles en ligne, lisible dans tous les clients mail). */
function build(groups, appName, accentValue) {
  const accent = /^#[0-9a-f]{6}$/i.test(accentValue || '') ? accentValue : '#ff6a1f';
  const parts = [];
  if (groups.resolved.length) parts.push(i18n.n('digest.count_downloaded', groups.resolved.length));
  if (groups.waiting.length) parts.push(i18n.t('digest.x_waiting_retry', groups.waiting.length));
  if (groups.exhausted.length) parts.push(i18n.n('digest.count_abandoned', groups.exhausted.length));
  const subject = groups.total ? i18n.t('digest.subject_x_failed_x', appName, parts.join(', ')) : i18n.t('digest.subject_x_none', appName);

  const sections = sectionsFor(groups, [
    { kind: 'resolved', title: i18n.t('digest.downloaded'), hint: i18n.t('digest.finally_found'), color: '#059669', bg: '#ecfdf5' },
    { kind: 'waiting', title: i18n.t('digest.waiting_retry'), hint: '', color: '#d97706', bg: '#fffbeb' },
    { kind: 'exhausted', title: i18n.t('digest.abandoned'), hint: i18n.t('digest.no_more_auto_retry'), color: '#dc2626', bg: '#fef2f2' }
  ]);

  // Le bilan chiffré est déjà donné par l'objet, les compteurs et les titres de blocs : on ne dit un mot que s'il n'y a rien
  const intro = groups.total ? '' : i18n.t('digest.all_up_to_date');

  // --- texte brut ---
  let budget = MAX_LINES;
  const text = [i18n.t('digest.text_title_x', appName), '='.repeat(40), ...(intro ? [intro] : [])];
  const rendered = sections.map((sec, i) => {
    const shown = sec.list.slice(0, Math.max(0, budget));
    budget -= shown.length;
    const newProfile = sec.profile && sec.profile !== sections[i - 1]?.profile;
    if (newProfile) text.push('', `### ${sec.profile} ###`);
    text.push('', `${sec.title.toUpperCase()} (${sec.list.length})${sec.hint ? ` — ${sec.hint}` : ''}`);
    shown.forEach((f) => text.push(`- ${f.isNew ? `[${i18n.t('digest.new')}] ` : ''}${labelWithKind(f)}`, `    ${detailsOf(sec.kind, f).join(' ; ')}`));
    if (shown.length < sec.list.length) text.push(i18n.t('digest.and_x_more', sec.list.length - shown.length));
    return { ...sec, shown, newProfile };
  });
  text.push('', '—', i18n.t('digest.footer'));

  // --- HTML ---
  const pill = (n, label, color, bg) => `<td style="padding:0 6px 6px 0"><div style="background:${bg};border-radius:10px;padding:10px 14px;text-align:center;min-width:92px"><div style="font-size:22px;font-weight:700;color:${color};line-height:1.1">${n}</div><div style="font-size:11px;color:#6b7280;margin-top:2px">${label}</div></div></td>`;
  const stats = [pill(groups.resolved.length, i18n.t('digest.pill_downloaded'), '#059669', '#ecfdf5'), pill(groups.waiting.length, i18n.t('digest.pill_waiting'), '#d97706', '#fffbeb'), pill(groups.exhausted.length, i18n.t('digest.pill_abandoned'), '#dc2626', '#fef2f2')].join('');
  const rows = rendered.map((sec) => {
    const items = sec.shown.map((f) => `<tr><td style="padding:10px 14px;border-top:1px solid #f1f5f9"><div style="font-size:14px;color:#111827;font-weight:600">${f.isNew ? `<span style="background:#dbeafe;color:#1d4ed8;font-size:10px;font-weight:700;border-radius:4px;padding:2px 6px;margin-right:6px;vertical-align:1px">${esc(i18n.t('digest.new').toUpperCase())}</span>` : ''}${esc(labelWithKind(f))}</div><div style="font-size:12px;color:#6b7280;margin-top:3px;line-height:1.5">${detailsOf(sec.kind, f).map(esc).join(' &middot; ')}</div></td></tr>`).join('');
    const more = sec.shown.length < sec.list.length ? `<tr><td style="padding:8px 14px;font-size:12px;color:#6b7280;border-top:1px solid #f1f5f9">${esc(i18n.t('digest.and_x_more', sec.list.length - sec.shown.length))}</td></tr>` : '';
    const head = sec.newProfile ? `<div style="margin:26px 0 0;font-size:16px;font-weight:700;color:#111827">&#127925; ${esc(sec.profile)}</div>` : '';
    return `${head}<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="margin:${sec.newProfile ? 10 : 18}px 0 0;border:1px solid #e5e7eb;border-radius:12px;border-collapse:separate;overflow:hidden"><tr><td style="background:${sec.bg};padding:10px 14px;font-size:13px;font-weight:700;color:${sec.color}">${esc(sec.title)} (${sec.list.length})${sec.hint ? `<span style="font-weight:400;color:#6b7280"> &middot; ${esc(sec.hint)}</span>` : ''}</td></tr>${items}${more}</table>`;
  }).join('');
  const html = `<!DOCTYPE html><html lang="${esc(i18n.current())}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head><body style="margin:0;padding:0;background:#f3f4f6">
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:#f3f4f6"><tr><td align="center" style="padding:24px 12px">
<table role="presentation" width="600" cellspacing="0" cellpadding="0" style="max-width:600px;width:100%;background:#ffffff;border-radius:16px;overflow:hidden;font-family:-apple-system,'Segoe UI',Roboto,Arial,sans-serif">
<tr><td style="background:${esc(accent)};padding:20px 24px"><div style="font-size:12px;letter-spacing:.08em;text-transform:uppercase;color:rgba(255,255,255,.85)">${esc(appName)}</div><div style="font-size:20px;font-weight:700;color:#ffffff;margin-top:2px">${esc(i18n.t('digest.html_title'))}</div></td></tr>
<tr><td style="padding:22px 24px 24px">
${intro ? `<p style="margin:0 0 16px;font-size:14px;color:#374151;line-height:1.5">${esc(intro)}</p>` : ''}
${groups.total ? `<table role="presentation" cellspacing="0" cellpadding="0"><tr>${stats}</tr></table>` : '<div style="font-size:40px;text-align:center;padding:12px 0;color:#059669">&#10003;</div>'}
${rows}
<p style="margin:22px 0 0;font-size:11px;color:#9ca3af;line-height:1.5">${esc(i18n.t('digest.footer'))}</p>
</td></tr></table></td></tr></table></body></html>`;
  return { subject, text: text.join('\n'), html };
}

/**
 * Version Telegram, volontairement courte : une ligne par demande, « Artiste – Titre · qualité » (qualité obtenue pour les
 * téléchargés, demandée pour les autres). Messages en HTML simple (gras), découpés sous la limite de 4096 caractères.
 * @returns {string[]}
 */
function buildTelegram(groups, appName) {
  const sections = sectionsFor(groups, [
    { kind: 'resolved', icon: '✅', title: i18n.t('digest.downloaded') },
    { kind: 'waiting', icon: '⏳', title: i18n.t('digest.waiting_retry') },
    { kind: 'exhausted', icon: '⛔', title: i18n.t('digest.abandoned') }
  ]);

  const lines = [`<b>${esc(i18n.t('digest.tg_title_x', appName))}</b>`];
  if (!groups.total) lines.push('', esc(i18n.t('digest.nothing_failed')));
  sections.forEach((sec, i) => {
    if (sec.profile && sec.profile !== sections[i - 1]?.profile) lines.push('', `🎵 <b><u>${esc(sec.profile)}</u></b>`);
    const shown = sec.list.slice(0, TG_PER_SECTION);
    lines.push('', `${sec.icon} <b>${esc(sec.title)} (${sec.list.length})</b>`);
    for (const f of shown) {
      const quality = sec.kind === 'resolved' ? (f.quality || qualityOf(f)) : qualityOf(f);
      lines.push(`• ${esc(labelOf(f))} · ${esc(quality)}`);
    }
    if (shown.length < sec.list.length) lines.push(esc(i18n.t('digest.and_x_more', sec.list.length - shown.length)));
  });

  // Découpage par lignes entières
  const messages = [];
  let current = '';
  for (const line of lines) {
    const piece = line.length > TG_CHUNK ? `${line.slice(0, TG_CHUNK - 1)}…` : line;
    if (current && current.length + 1 + piece.length > TG_CHUNK) { messages.push(current); current = piece; } else current = current ? `${current}\n${piece}` : piece;
  }
  if (current) messages.push(current);
  return messages;
}

/** Destinataires Telegram encore valables : cochés ET toujours autorisés à parler au bot. */
const telegramRecipients = (cfg) => cfg.telegramTo.filter((id) => settings.getTelegramChatIds().map(String).includes(String(id)));

/**
 * Envoie le résumé maintenant, par chaque moyen activé (mail, Telegram).
 * @param {{ test?: boolean }} opts test : envoie même s'il n'y a aucun échec, sans toucher au compte à rebours
 * @returns {Promise<{sent: boolean, reason?: string, to?: string[], telegram?: string[], errors?: string[]}>}
 *   to : adresses mail servies ; telegram : identifiants Telegram servis ; errors : moyens en échec (si un autre a réussi)
 */
async function sendDigest({ test = false } = {}) {
  const cfg = settings.getDigestSettings();
  const mailOn = cfg.enabled && Boolean(cfg.email);
  const tgTo = cfg.telegram ? telegramRecipients(cfg) : [];
  if (!mailOn && !cfg.telegram) throw new Error('Coche au moins un moyen d\'envoi (mail ou Telegram) et enregistre.');
  if (cfg.telegram && !tgTo.length && !mailOn) throw new Error('Aucun destinataire Telegram valable : coche au moins un compte autorisé.');

  const since = settings.getDigestLastSent();
  const groups = collect(since);
  if (!test && cfg.onlyIfAny && groups.total === 0) return { sent: false, reason: 'aucun échec' };

  const errors = [];
  let to = [];
  if (mailOn) {
    try {
      to = settings.parseEmails(cfg.email);
      if (!mailer.isConfigured()) throw new Error('envoi de mails non configuré : renseigne le serveur d\'envoi (SMTP) et l\'adresse d\'expédition dans Réglages > Téléchargements');
      const mail = build(groups, settings.getAppName(), settings.getAccent());
      if (cfg.format === 'text') delete mail.html; // « mail brut » : texte seul
      if (test) mail.subject = `[Test] ${mail.subject}`;
      await mailer.sendMail({ to, ...mail });
      log(`${i18n.t('log.failures_summary_sent_to_x_x', to.join(', '), groups.total)}`);
    } catch (err) {
      to = [];
      errors.push(`Mail : ${err.message}`);
    }
  }

  const telegram = [];
  if (cfg.telegram) {
    if (!tgTo.length) errors.push('Telegram : aucun destinataire valable (les comptes cochés ne sont plus autorisés)');
    const { sendTelegramHtml } = require('./telegramBot'); // chargé ici : évite une dépendance circulaire au démarrage
    const messages = buildTelegram(groups, settings.getAppName());
    if (test) messages[0] = `<b>[Test]</b> ${messages[0]}`;
    for (const chatId of tgTo) {
      try {
        for (const m of messages) await sendTelegramHtml(chatId, m);
        telegram.push(chatId);
      } catch (err) {
        const why = err.response?.body?.description || err.message;
        errors.push(`Telegram (${chatId}) : ${/chat not found|bot was blocked|user is deactivated/i.test(why) ? `${why} — cette personne doit d'abord écrire au bot (ou l'a bloqué)` : why}`);
      }
    }
    if (telegram.length) log(`${i18n.t('log.failures_summary_sent_by_telegram_to', telegram.length, groups.total)}`);
  }

  if (!to.length && !telegram.length) throw new Error(errors.join(' · ') || 'Rien n\'a pu être envoyé.');
  if (errors.length) log(`${i18n.t('log.failures_summary_partially_sent_x', errors.join(' · '))}`);
  if (!test) settings.setDigestLastSent(Date.now());
  return { sent: true, to, telegram, errors };
}

async function tick() {
  if (sending) return;
  const cfg = settings.getDigestSettings();
  if (!settings.digestActive(cfg)) return;
  const last = settings.getDigestLastSent();
  if (!last) { settings.setDigestLastSent(Date.now()); return; }
  if (Date.now() - last < settings.digestIntervalMs(cfg)) return;
  sending = true;
  try {
    const result = await sendDigest();
    nextRetryAt = 0;
    if (!result.sent) settings.setDigestLastSent(Date.now()); // rien à signaler : on attend la prochaine échéance
  } catch (err) {
    // Échec d'envoi : nouvel essai dans ~15 min (sans réécrire le dernier envoi, pour ne pas décaler les échéances ensuite)
    log(`${i18n.t('log.failures_summary_not_sent_x', err.message)}`);
    nextRetryAt = Date.now() + 15 * 60 * 1000;
  } finally {
    sending = false;
  }
}

let nextRetryAt = 0;
function start() {
  if (timer) return;
  timer = setInterval(() => { if (Date.now() >= nextRetryAt) tick().catch(() => {}); }, CHECK_INTERVAL_MS);
  if (timer.unref) timer.unref();
}

module.exports = { start, sendDigest, build, buildTelegram, collect, tick };
