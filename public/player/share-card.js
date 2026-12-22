/**
 * Carte de partage d'un morceau (image PNG), dessinée dans le navigateur : aucune requête au serveur en plus de la
 * pochette (même site : pas de souci de CORS, le canvas reste exportable).
 * Formats :
 *   full     carré 1080×1080 : grande pochette, titre, artiste (écran « En cours »)
 *   story    vertical 1080×1920 (stories) : même composition que le carré, centrée, hors des zones que les applications
 *            couvrent en haut et en bas (nom du compte, champ de réponse)
 *   compact  horizontal 1200×630 : capsule du mini-lecteur (petite pochette, titre, artiste)
 * Thème : 'dark' (fond assombri, texte blanc) ou 'light' (fond éclairci, texte noir).
 * Couleurs tirées de la pochette (fond dégradé, pochette floutée derrière). Volontairement sans barre de progression,
 * sans bouton de lecture, sans nom d'album et sans nom d'application.
 */
(function (root) {
  'use strict';
  const SIZES = { full: [1080, 1080], story: [1080, 1920], compact: [1200, 630] };
  const lum = ([r, g, b]) => { const f = (c) => { c /= 255; return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; }; return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b); };
  const rgb = (c, a = 1) => `rgba(${c[0]},${c[1]},${c[2]},${a})`;
  const mix = (a, b, t) => a.map((x, i) => Math.round(x + (b[i] - x) * t));

  /** Couleurs de la pochette : moyenne (fond, assombrie ou éclaircie) et la plus vive ; texte blanc ou noir selon le fond. */
  function palette(img, light) {
    if (!img && light) return { bg: [240, 240, 243], bg2: [222, 222, 228], fg: [20, 20, 20], muted: [92, 92, 98], vivid: [170, 170, 180] };
    if (!img) return { bg: [40, 40, 44], bg2: [18, 18, 20], fg: [255, 255, 255], muted: [190, 190, 196], vivid: [120, 120, 130] };
    const c = document.createElement('canvas'); c.width = c.height = 24;
    const x = c.getContext('2d'); x.drawImage(img, 0, 0, 24, 24);
    const d = x.getImageData(0, 0, 24, 24).data;
    let sum = [0, 0, 0]; let vivid = null; let best = -1;
    for (let i = 0; i < d.length; i += 4) {
      const p = [d[i], d[i + 1], d[i + 2]]; sum = sum.map((s, k) => s + p[k]);
      const mx = Math.max(...p); const mn = Math.min(...p); const score = (mx ? (mx - mn) / mx : 0) * (mx / 255);
      if (score > best) { best = score; vivid = p; }
    }
    const avg = sum.map((s) => Math.round(s / (d.length / 4)));
    if (light) {
      const bg = mix(avg, [255, 255, 255], 0.8);
      return { bg, bg2: mix(avg, [255, 255, 255], 0.68), fg: [20, 20, 20], muted: mix([20, 20, 20], bg, 0.28), vivid: vivid || avg };
    }
    const bg = mix(avg, [0, 0, 0], 0.55);
    const fg = lum(bg) > 0.35 ? [20, 20, 20] : [255, 255, 255];
    return { bg, bg2: mix(bg, [0, 0, 0], 0.5), fg, muted: mix(fg, bg, 0.4), vivid: vivid || avg };
  }
  function rr(x, X, Y, W, H, r) { x.beginPath(); x.moveTo(X + r, Y); x.arcTo(X + W, Y, X + W, Y + H, r); x.arcTo(X + W, Y + H, X, Y + H, r); x.arcTo(X, Y + H, X, Y, r); x.arcTo(X, Y, X + W, Y, r); x.closePath(); }
  function fit(x, text, maxW) { let t = String(text || ''); if (x.measureText(t).width <= maxW) return t; while (t.length > 1 && x.measureText(`${t}…`).width > maxW) t = t.slice(0, -1); return `${t.trimEnd()}…`; }
  /**
   * Texte qui doit tenir en largeur SANS être coupé : police réduite (de `max` à `min` px) jusqu'à tenir sur une ligne ;
   * à la taille minimale, il passe sur plusieurs lignes (au plus `lines`), coupé par « … » seulement au-delà.
   * Rend { size, rows } ; la police est laissée réglée sur `size`.
   */
  function wrap(x, t, maxW) {
    const rows = [''];
    for (const w of t.split(/\s+/)) {
      const tryRow = rows[rows.length - 1] ? `${rows[rows.length - 1]} ${w}` : w;
      if (x.measureText(tryRow).width <= maxW || !rows[rows.length - 1]) rows[rows.length - 1] = tryRow;
      else rows.push(w);
    }
    return rows;
  }
  /**
   * Texte qui doit tenir en largeur SANS être coupé. On descend de la taille `max` à `min` : grande taille sur une
   * ligne d'abord, puis deux lignes à taille moyenne, puis jusqu'à `lines` lignes à petite taille. Coupé par « … »
   * seulement si rien ne tient (titre démesuré). Rend { size, rows } ; la police est laissée réglée sur `size`.
   */
  function fitText(x, text, maxW, max, min, weight, font, lines = 3) {
    const t = String(text || '');
    const step = Math.max(1, Math.round(max / 40));
    for (let size = max; size >= min; size -= step) {
      x.font = `${weight} ${size}px ${font}`;
      const allowed = Math.min(lines, size > max * 0.82 ? 1 : size > max * 0.66 ? 2 : lines);
      const rows = wrap(x, t, maxW);
      if (rows.length <= allowed && rows.every((r) => x.measureText(r).width <= maxW)) return { size, rows };
    }
    x.font = `${weight} ${min}px ${font}`;
    const rows = wrap(x, t, maxW);
    if (rows.length > lines) { rows.length = lines; rows[lines - 1] = fit(x, `${rows[lines - 1]} …`, maxW); }
    return { size: min, rows: rows.map((r) => fit(x, r, maxW)) };
  }
  /**
   * Pochette floutée sans ctx.filter (Safari, donc tous les navigateurs d'iPhone, l'ignore : la pochette restait nette
   * derrière la carte). Réduite à 64 × 64, floutée ici (trois moyennes glissantes, proches d'un flou gaussien), puis
   * agrandie par l'appelant. `ratio` : rayon du flou, en part de la largeur de l'image.
   */
  function blurred(img, ratio) {
    const N = 64; const c = document.createElement('canvas'); c.width = c.height = N;
    const x = c.getContext('2d'); x.drawImage(img, 0, 0, N, N);
    const im = x.getImageData(0, 0, N, N); let a = Float32Array.from(im.data); let b = new Float32Array(a.length);
    const r = Math.max(1, Math.round(ratio * N)); const at = (v) => Math.min(N - 1, Math.max(0, v));
    for (let pass = 0; pass < 6; pass++) { // en alternance : lignes, colonnes
      for (let i = 0; i < N; i++) for (let k = 0; k < N; k++) for (let ch = 0; ch < 4; ch++) {
        let sum = 0;
        for (let d = -r; d <= r; d++) sum += a[(pass % 2 ? at(i + d) * N + k : i * N + at(k + d)) * 4 + ch];
        b[(i * N + k) * 4 + ch] = sum / (2 * r + 1);
      }
      [a, b] = [b, a];
    }
    im.data.set(a); x.putImageData(im, 0, 0);
    return c;
  }
  function cover(x, img, X, Y, S, r, pal) {
    x.save(); x.shadowColor = 'rgba(0,0,0,.35)'; x.shadowBlur = S * 0.08; x.shadowOffsetY = S * 0.03;
    rr(x, X, Y, S, S, r); x.fillStyle = rgb(pal.bg2); x.fill(); x.restore();
    x.save(); rr(x, X, Y, S, S, r); x.clip(); if (img) x.drawImage(img, X, Y, S, S); x.restore();
  }

  /**
   * @param {HTMLCanvasElement} canvas
   * @param {{ format: 'full'|'story'|'compact', theme?: 'dark'|'light', title: string, artist: string, cover: CanvasImageSource|null, font?: string }} o
   */
  function draw(canvas, o) {
    const [W, H] = SIZES[o.format] || SIZES.full; canvas.width = W; canvas.height = H;
    const x = canvas.getContext('2d'); const light = o.theme === 'light'; const pal = palette(o.cover, light);
    const font = o.font || 'system-ui, -apple-system, Segoe UI, Helvetica, Arial, sans-serif';
    const g = x.createLinearGradient(0, 0, W * 0.4, H); g.addColorStop(0, rgb(mix(pal.bg, pal.vivid, 0.18))); g.addColorStop(1, rgb(pal.bg2));
    x.fillStyle = g; x.fillRect(0, 0, W, H);
    if (o.cover) {
      const S = Math.max(W, H) * 1.3; const radius = Math.min(W, H) * 0.08;
      x.save(); x.globalAlpha = light ? 0.28 : 0.35;
      if (typeof x.filter === 'string') { x.filter = `blur(${Math.round(radius)}px)`; x.drawImage(o.cover, (W - S) / 2, (H - S) / 2, S, S); }
      else { x.imageSmoothingEnabled = true; x.imageSmoothingQuality = 'high'; x.drawImage(blurred(o.cover, radius / S), (W - S) / 2, (H - S) / 2, S, S); }
      x.restore();
      x.fillStyle = light ? rgb(pal.bg, 0.6) : rgb(pal.bg2, 0.35); x.fillRect(0, 0, W, H);
    }
    const U = Math.min(W, H) / 100;
    if (o.format === 'compact') {
      const PW = Math.min(W * 0.86, 1000); const PH = PW * 0.22; const PX = (W - PW) / 2; const PY = (H - PH) / 2;
      x.save(); x.shadowColor = 'rgba(0,0,0,.3)'; x.shadowBlur = PH * 0.2; rr(x, PX, PY, PW, PH, PH * 0.16); x.fillStyle = light ? rgb(mix(pal.bg, [255, 255, 255], 0.6), 0.94) : rgb(mix(pal.bg2, pal.fg, 0.08), 0.92); x.fill(); x.restore();
      const pad = PH * 0.12; const C = PH - pad * 2; cover(x, o.cover, PX + pad, PY + pad, C, PH * 0.09, pal);
      const TX = PX + pad * 2 + C; const TW = PW - (TX - PX) - pad * 1.5;
      // Titre et artiste : police réduite jusqu'à tenir en entier ; titre très long : deux lignes
      const ti = fitText(x, o.title, TW, PH * 0.2, PH * 0.11, 800, font, 2);
      const ar = fitText(x, o.artist, TW, PH * 0.14, PH * 0.09, 500, font, 1);
      const lineH = ti.size * 1.15; const block = ti.rows.length * lineH + ar.size * 1.5;
      let y = PY + (PH - block) / 2 + ti.size * 0.9;
      x.fillStyle = rgb(pal.fg); x.font = `800 ${ti.size}px ${font}`; ti.rows.forEach((r) => { x.fillText(r, TX, y); y += lineH; });
      x.fillStyle = rgb(pal.muted); x.font = `500 ${ar.size}px ${font}`; x.fillText(ar.rows[0], TX, y + ar.size * 0.35);
      return canvas;
    }
    if (o.format === 'story') {
      // Vertical : la composition du carré (pochette, titre et artiste alignés sur son bord gauche), plus grande, au centre
      // de la zone sûre (14 % en haut et 16 % en bas restent libres : les applications y posent leurs boutons)
      const top = H * 0.14; const bottom = H * 0.84; const V = W / 100;
      let C = W * 0.78; let ti; let ar; let lineH; let arH; let block; const gap = V * 2;
      for (let i = 0; i < 3; i++) {
        ti = fitText(x, o.title, C, V * 7.5, V * 4.2, 800, font, 3);
        ar = fitText(x, o.artist, C, V * 5, V * 3.4, 500, font, 2);
        lineH = ti.size * 1.16; arH = ar.size * 1.25;
        block = (ti.rows.length - 1) * lineH + ti.size + gap + ar.rows.length * arH;
        if (C + V * 7 + block <= bottom - top) break;
        C = Math.max(W * 0.6, bottom - top - V * 7 - block);
      }
      const total = C + V * 7 + block; const CX = (W - C) / 2; const CY = top + (bottom - top - total) / 2;
      cover(x, o.cover, CX, CY, C, V * 4, pal);
      let y = CY + C + V * 7 + ti.size * 0.85;
      x.fillStyle = rgb(pal.fg); x.font = `800 ${ti.size}px ${font}`; ti.rows.forEach((r) => { x.fillText(r, CX, y); y += lineH; });
      y += gap - lineH + ar.size * 1.05;
      x.fillStyle = rgb(pal.muted); x.font = `500 ${ar.size}px ${font}`; ar.rows.forEach((r) => { x.fillText(r, CX, y); y += arH; });
      return canvas;
    }
    // Carré (mise en page retenue : pochette centrée, titre et artiste alignés sur son bord gauche). Le texte est
    // mesuré d'abord (titre en entier : remix, featuring… compris) ; si le titre a besoin de plusieurs lignes, la
    // pochette rapetisse pour lui laisser la place, et le texte suit sa largeur.
    let C = W * 0.62; let ti; let ar; let lineH; let arH; let block; const gap = U * 1.4;
    for (let i = 0; i < 3; i++) {
      ti = fitText(x, o.title, C, U * 6.5, U * 3.6, 800, font, 3);
      ar = fitText(x, o.artist, C, U * 4.4, U * 3, 500, font, 2);
      lineH = ti.size * 1.16; arH = ar.size * 1.25;
      block = (ti.rows.length - 1) * lineH + ti.size + gap + ar.rows.length * arH;
      const room = H - U * 7 - U * 5 - block - U * 6;
      if (room >= C) break;
      C = Math.max(W * 0.5, room);
    }
    const CX = (W - C) / 2; const CY = U * 7;
    cover(x, o.cover, CX, CY, C, U * 4, pal);
    let y = CY + C + U * 5 + ti.size * 0.85;
    x.fillStyle = rgb(pal.fg); x.font = `800 ${ti.size}px ${font}`; ti.rows.forEach((r) => { x.fillText(r, CX, y); y += lineH; });
    y += gap - lineH + ar.size * 1.05;
    x.fillStyle = rgb(pal.muted); x.font = `500 ${ar.size}px ${font}`; ar.rows.forEach((r) => { x.fillText(r, CX, y); y += arH; });
    return canvas;
  }
  root.ShareCard = { draw, SIZES };
})(window);
