/*
 * Page de connexion. Après plusieurs échecs, le serveur demande une preuve de travail (security.js) : on cherche un
 * nombre n tel que SHA-256(sel + n) commence par `bits` bits à zéro. SHA-256 est écrit ici en JavaScript : la version
 * du navigateur (crypto.subtle) n'existe pas en http simple (adresse locale 192.168…), et elle serait plus lente ici.
 */
(function () {
  'use strict';
  const $ = (id) => document.getElementById(id);
  const next = new URLSearchParams(location.search).get('next') || '/';

  // ---------- SHA-256 (texte ASCII → octets) ----------
  const K = new Uint32Array([0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2]);
  const W = new Uint32Array(64);
  function sha256First32(str) { // renvoie le premier mot de 32 bits de l'empreinte (assez pour compter les zéros visés)
    const n = str.length;
    const blocks = ((n + 9 + 63) >> 6);
    const m = new Uint32Array(blocks * 16);
    for (let i = 0; i < n; i++) m[i >> 2] |= (str.charCodeAt(i) & 0xff) << (24 - (i & 3) * 8);
    m[n >> 2] |= 0x80 << (24 - (n & 3) * 8);
    m[blocks * 16 - 1] = n * 8;
    let h0 = 0x6a09e667, h1 = 0xbb67ae85, h2 = 0x3c6ef372, h3 = 0xa54ff53a, h4 = 0x510e527f, h5 = 0x9b05688c, h6 = 0x1f83d9ab, h7 = 0x5be0cd19;
    for (let b = 0; b < blocks; b++) {
      for (let t = 0; t < 16; t++) W[t] = m[b * 16 + t];
      for (let t = 16; t < 64; t++) {
        const x = W[t - 15], y = W[t - 2];
        const s0 = ((x >>> 7) | (x << 25)) ^ ((x >>> 18) | (x << 14)) ^ (x >>> 3);
        const s1 = ((y >>> 17) | (y << 15)) ^ ((y >>> 19) | (y << 13)) ^ (y >>> 10);
        W[t] = (W[t - 16] + s0 + W[t - 7] + s1) | 0;
      }
      let a = h0, bb = h1, c = h2, d = h3, e = h4, f = h5, g = h6, h = h7;
      for (let t = 0; t < 64; t++) {
        const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
        const t1 = (h + S1 + ((e & f) ^ (~e & g)) + K[t] + W[t]) | 0;
        const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
        const t2 = (S0 + ((a & bb) ^ (a & c) ^ (bb & c))) | 0;
        h = g; g = f; f = e; e = (d + t1) | 0; d = c; c = bb; bb = a; a = (t1 + t2) | 0;
      }
      h0 = (h0 + a) | 0; h1 = (h1 + bb) | 0; h2 = (h2 + c) | 0; h3 = (h3 + d) | 0; h4 = (h4 + e) | 0; h5 = (h5 + f) | 0; h6 = (h6 + g) | 0; h7 = (h7 + h) | 0;
    }
    return h0 >>> 0;
  }
  /** Cherche le nombre par petits paquets, pour que la page reste fluide. */
  function solve(salt, bits) {
    const limit = bits >= 32 ? 0 : 2 ** (32 - bits); // premier mot < limit ⇔ `bits` premiers bits à zéro
    return new Promise((resolve) => {
      let nonce = 0;
      (function chunk() {
        const end = nonce + 20000;
        for (; nonce < end; nonce++) if (sha256First32(salt + nonce) < limit) return resolve(nonce);
        setTimeout(chunk, 0);
      })();
    });
  }
  window.__loginSha256First32 = sha256First32; // pour les tests

  // ---------- Formulaire ----------
  // Mêmes couleurs que les messages du site (classes Tailwind, adaptées par le thème actif)
  const MSG = { err: 'border border-red-500/40 bg-red-500/10 text-red-300', info: 'border border-slate-700/60 bg-slate-800/60 text-slate-300' };
  function show(text, kind = 'err', id = 'msg') { const m = $(id); m.textContent = text; m.className = `text-sm rounded-xl px-4 py-2.5 mb-4 ${MSG[kind] || MSG.err}`; m.style.display = ''; }
  const hideMsg = () => { $('msg').style.display = 'none'; $('passkey-msg').style.display = 'none'; };
  let powNeeded = false; let passkey = false; let codeOpen = false;
  const paintPasskey = () => { $('passkey-wrap').style.display = passkey && !codeOpen ? '' : 'none'; };
  async function checkChallenge() {
    try { const r = await fetch('/api/auth/challenge', { cache: 'no-store' }); const d = await r.json(); powNeeded = !!d.required; if (d.days && d.days !== 90) $('remember-label').textContent = I18N.t('login.remember_me_x_days', d.days); passkey = Boolean(d.passkey && window.Passkey && Passkey.supported()); paintPasskey(); if (d.blocked) show(I18N.t('site.too_many_attempts_from_this_address')); return d; } catch (e) { return null; }
  }
  checkChallenge();

  /** Envoie la connexion, avec la preuve de travail si le serveur la demande. Renvoie la réponse du serveur, ou null : déjà connecté, ou serveur injoignable. */
  async function send(btn, otp) {
    const body = { user: $('user').value.trim(), password: $('password').value, remember: $('remember').checked, next, ...(otp ? { otp } : {}) }; btn.disabled = true; let leaving = false;
    try {
      if (powNeeded) {
        const ch = await checkChallenge();
        if (ch && ch.required) {
          show(I18N.t('site.anti_bot_check_in_progress_a'), 'info'); btn.textContent = I18N.t('common.checking');
          body.pow = { salt: ch.salt, signature: ch.signature, nonce: String(await solve(ch.salt, ch.bits)) };
        }
      }
      btn.textContent = I18N.t('site.connecting');
      const r = await fetch('/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      let d = {}; try { d = await r.json(); } catch (e) { /* rien */ }
      if (r.ok && d.ok) { leaving = true; location.replace(d.next || '/'); return null; }
      powNeeded = Boolean(d.pow) || powNeeded; return { ...d, error: d.error || (d.codeNeeded ? '' : I18N.t('site.can_t_connect_error_x', r.status)) };
    } catch (e) { show(I18N.t('site.server_unreachable_check_your_connection_and')); return null; } finally { if (!leaving) { btn.disabled = false; btn.textContent = I18N.t('common.sign_in_2'); } }
  }

  // ---------- Premier écran : identifiant et mot de passe ----------
  $('login').addEventListener('submit', async (ev) => {
    ev.preventDefault(); if ($('submit').disabled) return;
    if (!$('user').value.trim() || !$('password').value) { show(I18N.t('site.enter_your_username_and_password')); return; }
    const d = await send($('submit')); if (!d) return;
    if (d.codeNeeded) { openCode(); return; }
    show(d.error); await checkChallenge(); $('password').select();
  });

  // ---------- Second écran : le code ----------
  // Le mot de passe reste dans le champ caché du premier écran, le temps d'entrer le code : cinq minutes au plus, puis il est effacé
  let recovery = false; let tried = ''; let timer = null;
  function setRecovery(on) {
    recovery = on; const i = $('otp'); i.value = ''; tried = ''; i.inputMode = on ? 'text' : 'numeric'; i.autocomplete = on ? 'off' : 'one-time-code';
    $('otp-label').textContent = I18N.t(on ? 'login.recovery_code' : 'login.code'); $('code-intro').textContent = I18N.t(on ? 'login.recovery_intro' : 'login.code_intro'); $('code-other').textContent = I18N.t(on ? 'login.use_app' : 'login.use_recovery');
  }
  const swap = (code) => { codeOpen = code; paintPasskey(); $('login').style.display = code ? 'none' : ''; $('code-step').style.display = code ? '' : 'none'; $(code ? 'code-step' : 'login').querySelector('h2').after($('msg')); hideMsg(); };
  function openCode() { setRecovery(false); swap(true); $('otp').focus(); clearTimeout(timer); timer = setTimeout(() => closeCode(I18N.t('login.start_again')), 5 * 60 * 1000); }
  function closeCode(text) { clearTimeout(timer); $('otp').value = ''; $('password').value = ''; swap(false); if (text) show(text, 'info'); $('password').focus(); }
  $('code-step').addEventListener('submit', async (ev) => {
    ev.preventDefault(); if ($('code-submit').disabled) return; const otp = $('otp').value.trim();
    if (!otp) { show(I18N.t(recovery ? 'login.enter_recovery' : 'login.enter_the_code')); $('otp').focus(); return; }
    tried = otp; const d = await send($('code-submit'), otp); if (!d) return;
    if (d.codeNeeded) { show(d.error); $('otp').value = ''; $('otp').focus(); return; }
    closeCode(''); show(d.error); // mot de passe changé entre-temps, adresse bloquée : retour au premier écran, avec la raison
  });
  // Six chiffres entrés (ou remplis par le téléphone) : envoyés sans avoir à toucher le bouton
  $('otp').addEventListener('input', () => { const v = $('otp').value.replace(/\s/g, ''); if (!recovery && /^\d{6}$/.test(v) && v !== tried) $('code-step').requestSubmit(); });
  $('code-other').addEventListener('click', () => { setRecovery(!recovery); hideMsg(); $('otp').focus(); });
  $('code-back').addEventListener('click', () => closeCode(''));

  // Passkey : l'appareil vérifie l'empreinte, le visage ou son code ; ni mot de passe ni code à six chiffres
  $('passkey').addEventListener('click', async () => {
    const btn = $('passkey'); btn.disabled = true; hideMsg();
    try { const d = await Passkey.signIn({ remember: $('remember').checked, next }); location.replace(d.next || '/'); } catch (e) { show(e.message, e.cancelled ? 'info' : 'err', 'passkey-msg'); btn.disabled = false; }
  });
  $('user').focus();
}());
