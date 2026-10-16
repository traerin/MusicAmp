/**
 * Envoi de mails par SMTP, sans dépendance (modules `net` et `tls` de Node).
 *
 * Configuration : Réglages > Téléchargements > Résumé des échecs par mail (enregistrée dans data/settings.json, mot de passe jamais
 * renvoyé à l'interface), sinon variables d'environnement (docker-compose) :
 *   SMTP_HOST      serveur (ex. smtp.gmail.com)                      — obligatoire
 *   SMTP_PORT      587 (STARTTLS, défaut) ou 465 (TLS direct)
 *   SMTP_SECURE    « true » : TLS direct dès la connexion (défaut : vrai si le port est 465)
 *   SMTP_USER / SMTP_PASS   identifiants (Gmail : « mot de passe d'application »)
 *   SMTP_FROM      adresse d'expédition (défaut : SMTP_USER)
 *   SMTP_TLS_REJECT_UNAUTHORIZED=false   accepter un certificat auto-signé (déconseillé)
 * Les identifiants ne sont jamais envoyés sur une connexion non chiffrée (sauf vers la machine locale).
 */
const net = require('net');
const tls = require('tls');
const crypto = require('crypto');
const os = require('os');

const env = process.env;
const TIMEOUT_MS = 30000;

function smtpConfig() {
  const st = require('./settingsStore').getSmtpStored(); // réglages de l'interface d'abord, puis variables d'environnement
  const port = st.port || Number(env.SMTP_PORT) || 587;
  const secureRaw = st.secure || env.SMTP_SECURE || '';
  const user = st.user || env.SMTP_USER || '';
  return {
    host: String(st.host || env.SMTP_HOST || '').trim(),
    port,
    secure: secureRaw ? /^(1|true|yes|oui)$/i.test(secureRaw) : port === 465,
    user,
    pass: st.pass || env.SMTP_PASS || '',
    from: String(st.from || env.SMTP_FROM || user).trim(),
    rejectUnauthorized: !/^(0|false|no|non)$/i.test(env.SMTP_TLS_REJECT_UNAUTHORIZED || '')
  };
}

const isConfigured = () => {
  const c = smtpConfig();
  return Boolean(c.host && c.from);
};

/** Infos affichables (jamais le mot de passe). */
function publicInfo() {
  const c = smtpConfig();
  return { configured: Boolean(c.host && c.from), host: c.host, port: c.port, from: c.from };
}

const addressOf = (value) => { const m = String(value).match(/<([^>]+)>/); return (m ? m[1] : String(value)).trim(); };
const encodeHeader = (text) => (/^[\x20-\x7e]*$/.test(text) ? text : `=?UTF-8?B?${Buffer.from(text, 'utf8').toString('base64')}?=`);
const wrap64 = (text) => Buffer.from(text, 'utf8').toString('base64').replace(/.{1,76}/g, '$&\r\n').trimEnd();

/** Construit le message (texte + HTML). Les adresses ne doivent contenir ni retour à la ligne ni chevron parasite. */
function buildMessage({ from, to, subject, text, html }) {
  const boundary = `b_${crypto.randomBytes(12).toString('hex')}`;
  const domain = (addressOf(from).split('@')[1] || os.hostname() || 'localhost').replace(/[^\w.-]/g, '');
  const headers = [
    `From: ${from}`,
    `To: ${to.join(', ')}`,
    `Subject: ${encodeHeader(subject.replace(/[\r\n]+/g, ' '))}`,
    `Date: ${new Date().toUTCString().replace('GMT', '+0000')}`,
    `Message-ID: <${crypto.randomBytes(12).toString('hex')}@${domain}>`,
    'MIME-Version: 1.0',
    `Content-Type: multipart/alternative; boundary="${boundary}"`
  ];
  if (!html) { // texte brut : un seul bloc, sans multipart
    return `${headers.slice(0, -1).join('\r\n')}\r\nContent-Type: text/plain; charset=UTF-8\r\nContent-Transfer-Encoding: base64\r\n\r\n${wrap64(text)}\r\n`;
  }
  const part = (type, body) => `--${boundary}\r\nContent-Type: ${type}; charset=UTF-8\r\nContent-Transfer-Encoding: base64\r\n\r\n${wrap64(body)}\r\n`;
  return `${headers.join('\r\n')}\r\n\r\n${part('text/plain', text)}${html ? part('text/html', html) : ''}--${boundary}--\r\n`;
}

/**
 * Envoie un mail. Lève une Error au message lisible en cas d'échec.
 * @param {{ to: string[], subject: string, text: string, html?: string }} mail
 */
function sendMail({ to, subject, text, html }) {
  // html absent : mail en texte brut uniquement
  const c = smtpConfig();
  if (!c.host || !c.from) return Promise.reject(new Error('SMTP non configuré (serveur et adresse d\'expédition à renseigner dans Réglages > Téléchargements > Résumé des échecs par mail).'));
  const recipients = (Array.isArray(to) ? to : [to]).map(addressOf).filter(Boolean);
  if (!recipients.length) return Promise.reject(new Error('Aucun destinataire.'));
  const message = buildMessage({ from: c.from, to: recipients, subject, text, html });

  return new Promise((resolve, reject) => {
    let socket = null;
    let buffer = '';
    let waiting = null;           // { resolve, reject } de la réponse attendue
    let encrypted = false;
    let finished = false;
    const timer = setTimeout(() => fail(new Error('Délai dépassé en parlant au serveur SMTP.')), TIMEOUT_MS);

    function done(err) {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      try { socket && socket.destroy(); } catch (e) { /* déjà fermé */ }
      if (err) reject(err); else resolve();
    }
    const fail = (err) => { if (waiting) { const w = waiting; waiting = null; w.reject(err); } done(err); };

    function attach(s) {
      socket = s;
      buffer = '';
      s.setEncoding('utf8');
      s.on('data', (chunk) => { buffer += chunk; flush(); });
      s.on('error', (err) => fail(new Error(`Connexion SMTP : ${err.message}`)));
      s.on('close', () => { if (!finished) fail(new Error('Le serveur SMTP a fermé la connexion.')); });
    }

    /** Une réponse est complète quand une ligne « NNN texte » (sans tiret) arrive. */
    function flush() {
      const lines = buffer.split('\r\n');
      const complete = lines.slice(0, -1);
      const last = complete[complete.length - 1];
      if (!last || !/^\d{3}( |$)/.test(last) || !waiting) return;
      buffer = lines[lines.length - 1];
      const w = waiting;
      waiting = null;
      w.resolve({ code: Number(last.slice(0, 3)), lines: complete });
    }

    const read = () => new Promise((res, rej) => { waiting = { resolve: res, reject: rej }; flush(); });
    async function cmd(line, ok) {
      if (line !== null) socket.write(`${line}\r\n`);
      const reply = await read();
      if (!ok.includes(reply.code)) throw new Error(`Le serveur SMTP a répondu « ${reply.lines[reply.lines.length - 1]} »${line && !/^(AUTH|\s)/.test(line) ? ` à ${line.split(' ')[0]}` : ''}.`);
      return reply;
    }

    (async () => {
      const connectOpts = { host: c.host, port: c.port };
      const tlsOpts = { servername: c.host, rejectUnauthorized: c.rejectUnauthorized };
      await new Promise((res, rej) => {
        const s = c.secure ? tls.connect({ ...connectOpts, ...tlsOpts }, res) : net.connect(connectOpts, res);
        s.once('error', rej);
        attach(s);
      });
      encrypted = c.secure;
      await cmd(null, [220]);
      const name = (os.hostname() || 'localhost').replace(/[^\w.-]/g, '') || 'localhost';
      let ehlo = await cmd(`EHLO ${name}`, [250]);

      if (!encrypted && ehlo.lines.some((l) => /STARTTLS/i.test(l))) {
        await cmd('STARTTLS', [220]);
        const plain = socket;
        plain.removeAllListeners('data'); plain.removeAllListeners('close'); plain.removeAllListeners('error');
        await new Promise((res, rej) => {
          const s = tls.connect({ socket: plain, ...tlsOpts }, res);
          s.once('error', rej);
          attach(s);
        });
        encrypted = true;
        ehlo = await cmd(`EHLO ${name}`, [250]);
      }

      if (c.user) {
        const local = /^(127\.|localhost$|::1$)/.test(c.host);
        if (!encrypted && !local) throw new Error('Le serveur n\'offre pas de connexion chiffrée (STARTTLS) : identifiants non envoyés.');
        const methods = (ehlo.lines.find((l) => /AUTH/i.test(l)) || '').toUpperCase();
        if (/PLAIN/.test(methods) || !/LOGIN/.test(methods)) {
          await cmd(`AUTH PLAIN ${Buffer.from(`\0${c.user}\0${c.pass}`).toString('base64')}`, [235]);
        } else {
          await cmd('AUTH LOGIN', [334]);
          await cmd(Buffer.from(c.user).toString('base64'), [334]);
          await cmd(Buffer.from(c.pass).toString('base64'), [235]);
        }
      }

      await cmd(`MAIL FROM:<${addressOf(c.from)}>`, [250]);
      for (const r of recipients) await cmd(`RCPT TO:<${r}>`, [250, 251]);
      await cmd('DATA', [354]);
      const body = message.replace(/\r?\n/g, '\r\n').replace(/^\./gm, '..');
      await cmd(`${body}\r\n.`, [250]);
      try { socket.write('QUIT\r\n'); } catch (e) { /* sans importance */ }
    })().then(() => done(), (err) => fail(err instanceof Error ? err : new Error(String(err))));
  });
}

module.exports = { sendMail, isConfigured, publicInfo, buildMessage };
