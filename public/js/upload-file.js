/**
 * Envoi d'UN fichier vers MusicAmp (Import › Envoyer des fichiers ; site et version légère). Voir src/localUpload.js.
 *
 * Petit fichier : une seule requête. Archive, ou fichier de plus de 50 Mo : en morceaux, l'un après l'autre. Un proxy devant le site
 * (Nginx, Cloudflare…) refuse souvent les gros envois (erreur 413) ou coupe quand la réponse tarde (504) : chaque morceau passe sous ces
 * limites, et l'archive est ouverte après la réponse. Morceau refusé pour sa taille : on recommence en plus petit. Coupure : on reprend
 * au même endroit au lieu de tout renvoyer.
 *
 * UploadFile.send({ id, file, name, onProgress, onXhr, stopped }) → { error: null | message, extracted: null | {…} }
 *   onXhr(xhr) : la requête en cours (pour l'arrêter) ; stopped() : l'envoi a-t-il été arrêté ?
 */
window.UploadFile = (() => {
  const MB = 1024 * 1024;
  const SIZES = [50 * MB, 8 * MB, 900 * 1024]; // Cloudflare : 100 Mo au plus ; Nginx sans réglage : 1 Mo
  const RETRIES = [1000, 2000, 5000, 10000, 15000];
  const ARCHIVE_RE = /\.(zip|tar|tgz|tar\.gz)$/i;
  let size = 0; // taille qui passe, gardée pour les fichiers suivants
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));

  /** Une requête ; ne rejette jamais : { status, json } (status 0 : coupure, -1 : arrêtée). */
  function put(url, body, name, onLoaded, onXhr) {
    return new Promise((resolve) => {
      const xhr = new XMLHttpRequest();
      if (onXhr) onXhr(xhr);
      xhr.open('POST', url);
      xhr.setRequestHeader('Content-Type', 'application/octet-stream');
      xhr.setRequestHeader('X-File-Name', encodeURIComponent(name));
      xhr.upload.onprogress = (ev) => { if (ev.lengthComputable) onLoaded(ev.loaded); };
      xhr.onload = () => { let json = null; try { json = JSON.parse(xhr.responseText); } catch (e) { /* réponse d'un proxy */ } resolve({ status: xhr.status, json }); };
      xhr.onerror = () => resolve({ status: 0, json: null });
      xhr.onabort = () => resolve({ status: -1, json: null });
      xhr.send(body);
    });
  }
  /** Message d'échec : celui de MusicAmp, sinon ce que le code veut dire (la réponse vient alors d'un proxy). */
  function reason({ status, json }) {
    if (json && json.error) return json.error;
    if (status === -1) return I18N.t('batch.upload_stopped');
    if (status === 0) return I18N.t('batch.connection_interrupted');
    if (status === 401) return I18N.t('player.session_expired_sign_in_again');
    if (status === 413) return I18N.t('batch.upload_proxy_too_big');
    return I18N.t('batch.upload_proxy_x', status);
  }

  async function whole(o) {
    for (let attempt = 0; ; attempt++) {
      const r = await put(`/api/upload/file?id=${encodeURIComponent(o.id)}`, o.file, o.name, o.onProgress, o.onXhr);
      if (r.status === 429 && attempt < 3) { await wait(5000); continue; } // trop de requêtes : on patiente
      if (r.status >= 200 && r.status < 300 && r.json) return { error: null, extracted: r.json.extracted || null };
      if (r.status === 413 && !r.json) return null; // refusé par un proxy : en morceaux
      return { error: reason(r), extracted: null };
    }
  }

  async function inParts(o) {
    const { id, file, name } = o;
    const key = Array.from(crypto.getRandomValues(new Uint8Array(10)), (b) => b.toString(16).padStart(2, '0')).join('');
    let offset = 0; let failures = 0;
    const giveUp = async (error) => {
      try { await fetch('/api/upload/drop', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id }) }); } catch (e) { /* effacé plus tard par le serveur */ }
      return { error, extracted: null };
    };
    for (;;) {
      if (o.stopped()) return giveUp(I18N.t('batch.upload_stopped'));
      const url = `/api/upload/file?id=${encodeURIComponent(id)}&key=${key}&offset=${offset}&total=${file.size}`;
      const r = await put(url, file.slice(offset, offset + SIZES[size]), name, (n) => o.onProgress(Math.min(file.size, offset + n)), o.onXhr);
      if (r.status === -1) return giveUp(I18N.t('batch.upload_stopped'));
      if (r.status >= 200 && r.status < 300 && r.json) {
        offset = r.json.received; failures = 0; o.onProgress(offset);
        if (r.json.complete) break;
        continue;
      }
      if (r.status === 413 && !r.json) { if (size < SIZES.length - 1) { size++; continue; } return giveUp(reason(r)); }
      // Reprise : coupure, proxy indisponible, trop de requêtes, ou morceau que le serveur attend ailleurs
      const again = !r.json || r.status === 429 || r.status === 409 || (r.status === 500 && Number.isFinite(r.json.received));
      if (!again || r.status === 401 || failures >= RETRIES.length) return giveUp(reason(r));
      // Certains proxys coupent la connexion au lieu de répondre 413 : à la deuxième coupure, on essaie plus petit
      if (r.status === 0 && failures >= 1 && size < SIZES.length - 1) size++;
      await wait(RETRIES[failures++]);
      if (r.json && r.status !== 429 && Number.isFinite(r.json.received)) offset = r.json.received;
    }
    // Tout est arrivé : le serveur ouvre l'archive, on attend le résultat
    for (let lost = 0; ;) {
      let d = null;
      try { const r = await fetch(`/api/upload/result?id=${encodeURIComponent(id)}&key=${key}`); if (r.ok) d = await r.json(); } catch (e) { /* coupure passagère */ }
      if (d && d.done) return { error: d.error || null, extracted: d.extracted || null };
      if (d) lost = 0; else if (++lost > 30) return { error: I18N.t('batch.connection_interrupted'), extracted: null };
      await wait(1000);
    }
  }

  async function send(o) {
    if (!ARCHIVE_RE.test(o.name) && o.file.size <= SIZES[0]) { const r = await whole(o); if (r) return r; size = Math.max(size, 1); }
    return inParts(o);
  }
  return { send };
})();
