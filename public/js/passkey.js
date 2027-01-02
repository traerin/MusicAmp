/*
 * Passkeys : partagé entre la page de connexion (js/login.js), Réglages › Sécurité (views/settings.html) et la version light (lite/settings.html).
 *   Passkey.supported()                      ce navigateur, à cette adresse (https et nom de domaine)
 *   Passkey.signIn({ remember, next })       connexion ; renvoie { next } ou lève une erreur lisible (cancelled : la personne a fermé la fenêtre)
 *   Passkey.mount(box, { info, authEnabled, codeNeeded, css, date(ms), badge(text, kind), onChange(info) })   liste, ajout, retrait
 * L'empreinte ou le visage ne quittent jamais l'appareil : le serveur ne reçoit qu'une signature.
 */
(function () {
  'use strict';
  const I18N = window.I18N;
  const bytes = (s) => { const t = s.replace(/-/g, '+').replace(/_/g, '/'); return Uint8Array.from(atob(t + '='.repeat((4 - t.length % 4) % 4)), (c) => c.charCodeAt(0)); };
  const b64 = (buf) => { let s = ''; for (const b of new Uint8Array(buf)) s += String.fromCharCode(b); return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''); };
  const isIp = /^[\d.]+$|^\[/;
  const secure = () => window.isSecureContext && !isIp.test(location.hostname);
  const supported = () => Boolean(secure() && window.PublicKeyCredential && navigator.credentials);

  async function post(name, body) {
    let r; try { r = await fetch(`/api/auth/passkey/${name}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }); } catch (e) { throw new Error(I18N.t('twofactor.server_unreachable')); }
    let d = {}; try { d = await r.json(); } catch (e) { /* réponse vide */ }
    if (!r.ok || !d.ok) throw new Error(d.error || `HTTP ${r.status}`);
    return d;
  }
  /** Erreurs du navigateur en clair. NotAllowedError : fenêtre fermée, délai passé, ou aucune passkey sur cet appareil (il ne dit pas laquelle des trois). */
  function readable(e, adding) {
    if (e.name === 'InvalidStateError' && adding) return new Error(I18N.t('passkey.already_here'));
    if (e.name === 'NotAllowedError' || e.name === 'AbortError') return Object.assign(new Error(I18N.t(adding ? 'passkey.add_cancelled' : 'passkey.sign_in_cancelled')), { cancelled: true });
    if (/^(NotSupportedError|SecurityError|ConstraintError|UnknownError)$/.test(e.name)) return new Error(I18N.t('passkey.device_cannot'));
    return e;
  }
  async function signIn({ remember, next }) {
    const { options } = await post('options', {}); let c;
    try { c = await navigator.credentials.get({ publicKey: { challenge: bytes(options.challenge), rpId: options.rpId, timeout: options.timeout, userVerification: options.userVerification } }); } catch (e) { throw readable(e, false); }
    const r = c.response;
    return post('login', { remember, next, response: { id: c.id, rawId: c.id, type: c.type, clientExtensionResults: {}, response: { clientDataJSON: b64(r.clientDataJSON), authenticatorData: b64(r.authenticatorData), signature: b64(r.signature), userHandle: r.userHandle && r.userHandle.byteLength ? b64(r.userHandle) : undefined } } });
  }
  async function create(proof) {
    const { options: o } = await post('begin', proof); let c;
    try { c = await navigator.credentials.create({ publicKey: { ...o, challenge: bytes(o.challenge), user: { ...o.user, id: bytes(o.user.id) }, excludeCredentials: (o.excludeCredentials || []).map((k) => ({ ...k, id: bytes(k.id) })) } }); } catch (e) { throw readable(e, true); }
    const r = c.response;
    return post('finish', { response: { id: c.id, rawId: c.id, type: c.type, clientExtensionResults: {}, response: { clientDataJSON: b64(r.clientDataJSON), attestationObject: b64(r.attestationObject), transports: r.getTransports ? r.getTransports() : [] } } });
  }

  const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text !== undefined) e.textContent = text; return e; };
  let uid = 0;
  function mount(box, opt) {
    const css = { fields: '', field: '', label: '', input: '', main: '', plain: '', danger: '', row: '', text: '', warn: '', list: '', item: '', name: '', ...opt.css }; let info = opt.info; const n = ++uid;
    const msg = el('p', css.text); msg.setAttribute('role', 'status'); msg.style.marginTop = '12px';
    const say = (text, bad) => { msg.textContent = text || ''; msg.style.color = bad ? 'rgb(var(--red-400, 248 113 113))' : ''; };
    const button = (label, cls, work) => { const b = el('button', cls, label); b.type = 'button'; b.addEventListener('click', async () => { b.disabled = true; say(''); try { await work(); } catch (e) { say(e.message, !e.cancelled); } b.disabled = false; }); return b; };
    const row = (...list) => { const r = el('div', css.row); r.append(...list); return r; };
    const paint = (...list) => box.replaceChildren(...list, msg);
    const field = (name, label, attrs, hint) => {
      const w = el('div', css.field); const l = el('label', css.label, label); const i = el('input', css.input); i.id = l.htmlFor = `pk-${name}-${n}`; i.dataset.pk = name;
      for (const [k, v] of Object.entries(attrs)) i.setAttribute(k, v); w.append(l, i); if (hint) w.append(el('p', css.text, hint)); return w;
    };
    const val = (name) => { const i = box.querySelector(`[data-pk="${name}"]`); return i ? i.value : ''; };
    const changed = (next) => { info = next; if (opt.onChange) opt.onChange(next); };
    /** Mot de passe (et code si la double authentification est active), puis l'action. */
    function ask(title, extra, label, cls, work) {
      const fields = el('div', css.fields); fields.append(...extra, field('password', I18N.t('twofactor.password'), { type: 'password', autocomplete: 'current-password', maxlength: '200' }));
      if (opt.codeNeeded()) fields.append(field('code', I18N.t('twofactor.code'), { type: 'text', autocomplete: 'one-time-code', autocapitalize: 'characters', spellcheck: 'false', maxlength: '24' }, I18N.t('twofactor.code_hint')));
      const go = button(label, cls, () => work({ password: val('password'), code: val('code').trim() || undefined }));
      fields.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); go.click(); } });
      paint(el('p', css.text, title), fields, row(go, button(I18N.t('twofactor.cancel'), css.plain, async () => home()))); const first = fields.querySelector('input'); if (first) first.focus();
    }
    function home() {
      const keys = info.keys; if (opt.badge) opt.badge(keys.length ? I18N.t('passkey.count_x', keys.length) : I18N.t('passkey.none'), keys.length ? 'ok' : 'off');
      if (!opt.authEnabled) return paint(el('p', css.text, I18N.t('twofactor.needs_login')));
      const list = el('ul', css.list); list.style.listStyle = 'none'; list.style.padding = '0';
      for (const k of keys) {
        const li = el('li', css.item); const d = el('div'); d.style.minWidth = '0'; d.style.overflowWrap = 'anywhere'; d.append(el('div', css.name, k.name || I18N.t('passkey.unnamed')));
        d.append(el('div', css.text, [k.usedAt ? I18N.t('passkey.used_x', opt.date(k.usedAt)) : I18N.t('passkey.added_x', opt.date(k.at)), k.host === location.hostname ? '' : I18N.t('passkey.only_on_x', k.host)].filter(Boolean).join(' · ')));
        li.append(d, button(I18N.t('passkey.remove'), css.danger, async () => ask(I18N.t('passkey.remove_x', k.name), [], I18N.t('passkey.remove'), css.danger, async (proof) => {
          const r = await post('remove', { ...proof, ref: k.ref }); changed(r.passkeys); home(); say(I18N.t('passkey.removed_msg'));
        }))); list.append(li);
      }
      const why = !info.available ? 'passkey.unavailable' : !secure() ? 'passkey.needs_https' : !supported() ? 'passkey.browser_cannot' : info.full ? 'passkey.full' : '';
      const add = button(I18N.t('passkey.add'), css.main, async () => ask(I18N.t('passkey.add_text'), [field('name', I18N.t('passkey.name'), { type: 'text', maxlength: '40', autocomplete: 'off', placeholder: I18N.t('passkey.name_example') })], I18N.t('passkey.continue'), css.main, async (proof) => {
        const r = await create({ ...proof, name: val('name').trim() }); changed(r.passkeys); home(); say(I18N.t('passkey.added_msg'));
      }));
      const notes = [I18N.t('passkey.together'), I18N.t('passkey.lost')].map((t) => el('p', css.text, t)); if (keys.length && !opt.codeNeeded()) notes.push(el('p', css.warn, I18N.t('passkey.protect_password')));
      return paint(...notes, ...(info.broken ? [el('p', css.warn, I18N.t('passkey.broken'))] : []), ...(keys.length ? [list] : []), why ? el('p', css.text, I18N.t(why)) : row(add));
    }
    home();
    return { update(next, authEnabled) { info = next; opt.authEnabled = authEnabled; home(); } };
  }
  window.Passkey = { supported, signIn, mount };
}());
