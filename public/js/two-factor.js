/*
 * Réglages › Sécurité › Double authentification : même bloc dans le site (views/settings.html) et la version light (lite/settings.html), qui donnent
 * seulement leurs classes. Le secret et les codes de secours ne sont jamais gardés ici : affichés une fois, puis effacés de la page.
 *   TwoFactor.mount(box, { info, authEnabled, css, badge(text, kind), onChange(info) })
 */
(function () {
  'use strict';
  const I18N = window.I18N;
  const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text !== undefined) e.textContent = text; return e; };
  async function post(name, body) {
    let r; try { r = await fetch(`/api/auth/two-factor/${name}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }); } catch (e) { throw new Error(I18N.t('twofactor.server_unreachable')); }
    let d = {}; try { d = await r.json(); } catch (e) { /* réponse vide */ }
    if (!r.ok || !d.ok) throw new Error(d.error || `HTTP ${r.status}`);
    return d;
  }
  let uid = 0;
  function mount(box, opt) {
    const css = { field: '', label: '', input: '', main: '', plain: '', danger: '', row: '', text: '', warn: '', mono: '', qr: '', ...opt.css };
    let info = opt.info; const n = ++uid;
    const field = (name, label, attrs, hint) => {
      const w = el('div', css.field); const l = el('label', css.label, label); const i = el('input', css.input); i.id = l.htmlFor = `tf-${name}-${n}`; i.dataset.tf = name;
      for (const [k, v] of Object.entries(attrs)) i.setAttribute(k, v); w.append(l, i); if (hint) w.append(el('p', css.text, hint)); return w;
    };
    const codeAttrs = { type: 'text', inputmode: 'text', autocomplete: 'one-time-code', autocapitalize: 'characters', spellcheck: 'false', maxlength: '24' };
    const val = (name) => { const i = box.querySelector(`[data-tf="${name}"]`); return i ? i.value.trim() : ''; };
    const msg = el('p', css.text); msg.setAttribute('role', 'status'); msg.style.marginTop = '12px';
    const say = (text, bad) => { msg.textContent = text || ''; msg.style.color = bad ? 'rgb(var(--red-400, 248 113 113))' : ''; };
    const button = (label, cls, work) => { const b = el('button', cls, label); b.type = 'button'; b.addEventListener('click', async () => { b.disabled = true; say(''); try { await work(); } catch (e) { say(e.message, true); } b.disabled = false; }); return b; };
    const row = (...list) => { const r = el('div', css.row); r.append(...list); return r; };
    const paint = (...list) => { box.replaceChildren(...list, msg); };
    const proof = () => { const body = { password: (box.querySelector('[data-tf="password"]') || {}).value || '' }; const c = val('code'); if (c) body.code = c; return body; };
    const changed = (next) => { info = next; if (opt.onChange) opt.onChange(next); };

    function home() {
      if (opt.badge) opt.badge(I18N.t(info.status === 'on' ? 'twofactor.on' : info.status === 'broken' ? 'twofactor.broken' : 'twofactor.off'), info.status === 'on' ? 'ok' : 'warn');
      if (info.status === 'broken') return paint(el('p', css.warn, I18N.t('twofactor.broken_text')));
      if (!opt.authEnabled) return paint(el('p', css.text, I18N.t('twofactor.needs_login')));
      const on = info.status === 'on'; const password = field('password', I18N.t('twofactor.password'), { type: 'password', autocomplete: 'current-password', maxlength: '200' });
      const fields = el('div', css.fields); fields.append(password); if (on) fields.append(field('code', I18N.t('twofactor.code'), codeAttrs, I18N.t('twofactor.code_hint')));
      if (!on) return paint(el('p', css.text, I18N.t('twofactor.recovery_note')), fields, row(button(I18N.t('twofactor.turn_on'), css.main, start)));
      const left = el('p', info.recoveryLeft <= 3 ? css.warn : css.text, I18N.t('twofactor.left_x', info.recoveryLeft) + (info.recoveryLeft <= 3 ? `. ${I18N.t('twofactor.few_left')}` : ''));
      const clock = info.clockAhead ? [el('p', css.warn, I18N.t('twofactor.clock'))] : [];
      return paint(...clock, left, el('p', css.text, [I18N.t('twofactor.codes_why'), I18N.t('twofactor.codes_how', I18N.t('login.use_recovery')), I18N.t('twofactor.codes_lost')].join(' ')), el('p', css.text, I18N.t('twofactor.to_change')), fields, row(
        button(I18N.t('twofactor.change_phone'), css.plain, start),
        button(I18N.t('twofactor.new_codes'), css.plain, async () => { const d = await post('codes', proof()); changed(d.twoFactor); codes(d.codes, ''); }),
        button(I18N.t('twofactor.turn_off'), css.danger, async () => { const d = await post('disable', proof()); changed(d.twoFactor); home(); say(I18N.t('twofactor.disabled_msg')); })));
    }
    async function start() {
      const d = await post('start', proof());
      const img = el('img', css.qr); img.alt = I18N.t('twofactor.qr_alt'); img.width = img.height = 200; img.src = `data:image/svg+xml,${encodeURIComponent(d.svg)}`;
      const key = el('p', css.mono, d.secret); key.style.userSelect = 'all';
      const first = field('first', I18N.t('twofactor.first_code'), { ...codeAttrs, inputmode: 'numeric', maxlength: '7' });
      const ok = button(I18N.t('twofactor.confirm'), css.main, async () => { const r = await post('confirm', { code: val('first') }); changed(r.twoFactor); if (opt.badge) opt.badge(I18N.t('twofactor.on'), 'ok'); codes(r.codes, I18N.t('twofactor.enabled_msg')); });
      paint(el('p', css.text, I18N.t('twofactor.scan')), img, el('p', css.text, I18N.t('twofactor.or_type')), key, first, row(ok, button(I18N.t('twofactor.cancel'), css.plain, async () => home())));
      const input = first.querySelector('input'); input.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); ok.click(); } }); input.focus();
    }
    function codes(list, note) {
      const text = list.join('\n'); const pre = el('pre', css.mono, text); pre.style.userSelect = 'all'; pre.style.whiteSpace = 'pre-wrap';
      const title = el('p', css.name || css.label, I18N.t('twofactor.save_codes')); const how = I18N.t('twofactor.codes_how', I18N.t('login.use_recovery'));
      // « Terminer » ne s'ouvre qu'une fois la case cochée : ces codes ne seront plus jamais affichés
      const kept = el('input'); kept.type = 'checkbox'; kept.dataset.tf = 'kept'; kept.style.cssText = 'width:18px;height:18px;flex:none;accent-color:rgb(var(--acc-600, 124 58 237))'; const line = el('label', css.check, ''); line.style.cssText = 'display:flex;align-items:center;gap:10px;margin:14px 0;cursor:pointer'; line.append(kept, el('span', '', I18N.t('twofactor.codes_kept')));
      const done = button(I18N.t('twofactor.done'), css.main, async () => home()); done.disabled = true; kept.addEventListener('change', () => { done.disabled = !kept.checked; });
      const copy = button(I18N.t('twofactor.copy'), css.plain, async () => {
        try { await navigator.clipboard.writeText(text); } catch (e) { const r = document.createRange(); r.selectNodeContents(pre); const s = getSelection(); s.removeAllRanges(); s.addRange(r); document.execCommand('copy'); } // http simple : pas de presse-papiers moderne
        say(I18N.t('twofactor.copied'));
      });
      const down = button(I18N.t('twofactor.download'), css.plain, async () => { const a = el('a'); a.href = URL.createObjectURL(new Blob([`MusicAmp - ${location.host}\n\n${I18N.t('twofactor.codes_why')}\n${how}\n\n${text}\n`], { type: 'text/plain' })); a.download = 'musicamp-recovery-codes.txt'; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 1000); });
      paint(title, ...[I18N.t('twofactor.codes_why'), how, I18N.t('twofactor.codes_where')].map((t) => el('p', css.note || css.text, t)), pre, row(copy, down), line, row(done));
      say(note);
    }
    home();
    return { update(next, authEnabled) { info = next; opt.authEnabled = authEnabled; home(); } };
  }
  window.TwoFactor = { mount };
}());
