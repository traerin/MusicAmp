'use strict';
/**
 * Les playlists suivent les morceaux déplacés par les outils (Nettoyage des tags, Audit des albums, Albums éclatés,
 * Doublons…). Plex, Jellyfin, Emby et Navidrome.
 *
 * Quand un fichier change de place, le serveur de musique y voit un nouveau morceau : l'ancien disparaît des playlists
 * (titres aimés compris). Pour l'éviter :
 *   1. avant de déplacer, l'outil note dans quelles playlists se trouve chaque fichier, et après quel morceau (snapshot) ;
 *   2. après, il garde la liste « ancien fichier → nouveau fichier » (remember), dans data/playlist-follow.json ;
 *   3. le serveur, toutes les 2 minutes tant qu'il reste des entrées (le temps que le serveur de musique ait scanné),
 *      retrouve le nouveau morceau, le met dans chaque playlist à la même place, puis retire l'ancien (resolvePending).
 * Une entrée non retrouvée au bout de 48 h est abandonnée (journalisé).
 *
 * Rien n'est retiré d'une playlist avant que le nouveau morceau y soit. Navidrome : il faut que Navidrome donne les vrais
 * chemins des fichiers (« Report Real Path », voir Réglages) pour reconnaître les morceaux.
 */
const fs = require('fs');
const path = require('path');
const i18n = require('./i18n');
const { log } = require('./logger');

const FILE = process.env.PLAYLIST_FOLLOW_FILE || path.join(path.dirname(process.env.SETTINGS_FILE || path.join(__dirname, '..', 'data', 'settings.json')), 'playlist-follow.json');
const GIVE_UP_MS = 48 * 3600 * 1000;
const EVERY_MS = 2 * 60 * 1000;

const PX = () => require('./plexPlaylists');
const segs = (f) => PX()._internals.segments(f);
const tail = (a, b) => PX()._internals.commonTail(a, b);
const titleGuess = (f) => PX()._internals.titleGuess(f);

function read() { try { const d = JSON.parse(fs.readFileSync(FILE, 'utf8')); return Array.isArray(d) ? d : []; } catch (e) { return []; } }
function write(list) {
  try { fs.mkdirSync(path.dirname(FILE), { recursive: true }); fs.writeFileSync(`${FILE}.tmp`, JSON.stringify(list, null, 1)); fs.renameSync(`${FILE}.tmp`, FILE); } catch (e) { log(i18n.t('log.playlist_follow_save_failed_x', e.message)); }
}

/** Même fichier vu de MusicAmp et du serveur (chemins différents) : au moins Artiste/Album/fichier en commun (2 s'il n'y en a que 2). */
const sameFile = (local, server) => { const a = segs(local); const need = Math.min(3, Math.max(2, a.length)); return tail(a, segs(server)) >= need; };

// ---------------------------------------------------------------------------
// Un adaptateur par serveur : lists() → [{ id, title }] ; entries(id) → [{ entry, key, files }] dans l'ordre ;
// find(file) → identifiant du morceau ou null ; place(id, key, afterKey, oldEntry) : ajoute le morceau après afterKey (en
// tête si afterKey est null et qu'il était premier), puis retire l'ancienne entrée si elle y est encore.
// ---------------------------------------------------------------------------
const ADAPTERS = {
  plex: () => {
    const plex = (...a) => PX()._ops.plex(...a);
    const self = {
      async lists() {
        const c = await plex('get', '/playlists', { playlistType: 'audio' });
        return (c.Metadata || []).filter((p) => !PX()._ops.isSmart(p) && (!p.playlistType || p.playlistType === 'audio')).map((p) => ({ id: String(p.ratingKey), title: p.title || '' }));
      },
      async entries(id) {
        const out = []; let start = 0;
        for (;;) {
          const c = await plex('get', `/playlists/${encodeURIComponent(id)}/items`, { 'X-Plex-Container-Start': start, 'X-Plex-Container-Size': 200 });
          const list = c.Metadata || [];
          for (const m of list) {
            const files = [];
            for (const md of m.Media || []) for (const pt of md.Part || []) if (pt.file) files.push(pt.file);
            out.push({ entry: String(m.playlistItemID), key: String(m.ratingKey), files });
          }
          start += list.length;
          const total = Number(c.totalSize);
          if (!list.length || (Number.isFinite(total) && start >= total) || (!Number.isFinite(total) && list.length < 200)) break;
        }
        return out;
      },
      sections: null, cache: new Map(),
      async find(file) {
        if (!self.sections) self.sections = await PX().listMusicSections();
        for (const s of self.sections) { const k = await PX()._ops.findTrackKey(file, s.id, self.cache).catch(() => null); if (k) return String(k); }
        return null;
      },
      /** Pochette changée dans le fichier : l'album est relu (Plex garde sinon l'ancienne image). */
      async refreshAlbum(key) {
        const c = await plex('get', `/library/metadata/${encodeURIComponent(key)}`);
        const m = (c.Metadata || [])[0] || {};
        if (m.parentRatingKey) await plex('put', `/library/metadata/${encodeURIComponent(m.parentRatingKey)}/refresh`, { force: 1 });
        await plex('put', `/library/metadata/${encodeURIComponent(key)}/refresh`, { force: 1 }).catch(() => {});
        return [key, m.parentRatingKey].filter(Boolean);
      },
      async place(id, key, afterKey, oldEntry) {
        let its = await self.entries(id);
        if (!its.some((it) => it.key === key)) {
          await plex('put', `/playlists/${encodeURIComponent(id)}/items`, { uri: PX()._ops.itemUri(await PX()._ops.getMachineId(), [key]) });
          its = await self.entries(id);
          const mine = [...its].reverse().find((it) => it.key === key);
          const after = afterKey ? its.find((it) => it.key === afterKey) : null;
          if (mine && (after || !afterKey)) await plex('put', `/playlists/${encodeURIComponent(id)}/items/${mine.entry}/move`, after ? { after: after.entry } : {}).catch(() => {});
        }
        const old = its.find((it) => it.entry === oldEntry && it.key !== key);
        if (old) await plex('delete', `/playlists/${encodeURIComponent(id)}/items/${old.entry}`).catch(() => {});
      }
    };
    return self;
  },
  // Jellyfin et Emby : même API (src/mediaBrowser.js), chacun avec son client
  jellyfin: (mod = './jellyfin') => {
    const J = require(mod)._ops; const norm = require(mod).normId;
    const self = {
      async lists() {
        const userId = await J.playlistUserId();
        const d = await J.jf('get', '/Items', { params: { userId, IncludeItemTypes: 'Playlist', Recursive: true } });
        return (d.Items || []).filter((p) => !p.MediaType || ['audio', 'unknown'].includes(String(p.MediaType).toLowerCase())).map((p) => ({ id: norm(p.Id), title: p.Name || '' })).filter((p) => p.id);
      },
      async entries(id) {
        const userId = await J.playlistUserId(); const out = []; let start = 0;
        for (;;) {
          const d = await J.jf('get', `/Playlists/${id}/Items`, { params: { userId, StartIndex: start, Limit: 200, Fields: 'Path' } });
          const list = (d && d.Items) || [];
          for (const m of list) out.push({ entry: String(m.PlaylistItemId || ''), key: norm(m.Id), files: m.Path ? [m.Path] : [] });
          start += list.length;
          const total = Number(d && d.TotalRecordCount);
          if (!list.length || (Number.isFinite(total) && start >= total) || (!Number.isFinite(total) && list.length < 200)) break;
        }
        return out;
      },
      async find(file) {
        const userId = await J.playlistUserId();
        for (const q of [titleGuess(file), path.basename(path.dirname(file))].filter(Boolean)) {
          const d = await J.jf('get', '/Items', { params: { userId, searchTerm: q, IncludeItemTypes: 'Audio', Recursive: true, Fields: 'Path', Limit: 100 } }).catch(() => ({}));
          const hit = (d.Items || []).find((m) => m.Path && sameFile(file, m.Path));
          if (hit) return norm(hit.Id);
        }
        return null;
      },
      async refreshAlbum(key) {
        const userId = await J.playlistUserId();
        const m = await J.jf('get', `/Users/${userId}/Items/${key}`).catch(() => ({}));
        const params = { MetadataRefreshMode: 'FullRefresh', ImageRefreshMode: 'FullRefresh', ReplaceAllImages: true, ReplaceAllMetadata: false };
        const ids = [m && m.AlbumId, key].filter(Boolean);
        for (const id of ids) await J.jf('post', `/Items/${id}/Refresh`, { params }).catch(() => {});
        return ids;
      },
      async place(id, key, afterKey, oldEntry) {
        const userId = await J.playlistUserId();
        let its = await self.entries(id);
        if (!its.some((it) => it.key === key)) {
          await J.jf('post', `/Playlists/${id}/Items`, { params: { ids: key, userId } });
          its = await self.entries(id);
          const mine = [...its].reverse().find((it) => it.key === key);
          const ai = afterKey ? its.findIndex((it) => it.key === afterKey) : -1;
          if (mine && (ai >= 0 || !afterKey)) {
            const from = its.indexOf(mine); const to = ai >= 0 ? (ai < from ? ai + 1 : ai) : 0;
            await J.jf('post', `/Playlists/${id}/Items/${mine.entry}/Move/${to}`).catch(() => {});
          }
        }
        const old = its.find((it) => it.entry === oldEntry && it.key !== key);
        if (old) await J.jf('delete', `/Playlists/${id}/Items`, { params: { entryIds: old.entry } }).catch(() => {});
      }
    };
    return self;
  },
  emby: () => ADAPTERS.jellyfin('./emby'),
  navidrome: () => {
    const N = require('./navidrome')._ops;
    const self = {
      async lists() {
        const all = N.list(((await N.sub('getPlaylists')).playlists || {}).playlist);
        const user = String(require('./config').NAVIDROME_USER || '').toLowerCase();
        return all.filter((p) => !p.owner || String(p.owner).toLowerCase() === user).map((p) => ({ id: String(p.id), title: p.name || '' }));
      },
      // Navidrome : pas d'identifiant d'entrée ; la place dans la liste en tient lieu
      async entries(id) { return N.list(((await N.sub('getPlaylist', { id })).playlist || {}).entry).map((e, i) => ({ entry: String(i), key: String(e.id), files: e.path ? [e.path] : [] })); },
      async find(file) {
        for (const q of [titleGuess(file)].filter(Boolean)) {
          const r = (await N.sub('search3', { query: q, songCount: 200, albumCount: 0, artistCount: 0 }).catch(() => ({}))).searchResult3 || {};
          const hit = N.list(r.song).find((s) => s.path && sameFile(file, s.path));
          if (hit) return String(hit.id);
        }
        return null;
      },
      // Navidrome relit l'image intégrée à son scan : seulement l'identifiant de l'album, pour les pochettes gardées par MusicAmp
      async refreshAlbum(key) {
        const song = ((await N.sub('getSong', { id: key }).catch(() => ({}))) || {}).song || {};
        return [key, song.albumId, song.coverArt].filter(Boolean).map(String);
      },
      // Liste refaite d'un coup (createPlaylist avec playlistId remplace les morceaux, dans l'ordre donné) : le nouveau
      // morceau prend la place de l'ancien
      async place(id, key, afterKey, oldEntry, oldKey) {
        const its = await self.entries(id);
        if (its.some((it) => it.key === key) && !its.some((it) => it.key === oldKey)) return;
        let ids = its.map((it) => it.key);
        const at = ids.indexOf(oldKey);
        if (at >= 0) ids.splice(at, 1, key);
        else if (!ids.includes(key)) { const ai = afterKey ? ids.indexOf(afterKey) : -1; ids.splice(ai >= 0 ? ai + 1 : (afterKey ? ids.length : 0), 0, key); }
        ids = ids.filter((k, i) => k !== key || ids.indexOf(k) === i);
        await N.sub('createPlaylist', { playlistId: id, songId: ids });
      }
    };
    return self;
  }
};

/** Serveur de musique du profil (current si non donné), ou null s'il n'est pas configuré. */
function serverOf(profileId) {
  try {
    const profiles = require('./libraryProfiles'); const ms = require('./mediaServer');
    const p = (profileId && profiles.byId(String(profileId))) || profiles.current();
    const s = ms.serverOf(p);
    return ADAPTERS[s] && ms.isConfigured(s) ? s : null;
  } catch (e) { return null; }
}

/**
 * Avant de déplacer : playlists de chaque fichier. Renvoie Map(fichier local → [{ server, playlistId, title, oldEntry,
 * oldKey, afterKey }]). Ne lève jamais d'exception (serveur absent ou injoignable : Map vide).
 */
async function snapshot(files, { profileId } = {}) {
  const found = new Map();
  try {
    const server = serverOf(profileId);
    if (!server || !files || !files.length) return found;
    const A = ADAPTERS[server]();
    const nameOf = (p) => segs(p).pop() || ''; const byName = new Map(); // même fichier : même nom, d'abord
    for (const f of files) { const n = nameOf(f); if (!byName.has(n)) byName.set(n, []); byName.get(n).push(f); }
    for (const pl of await A.lists()) {
      const its = await A.entries(pl.id);
      its.forEach((it, i) => {
        for (const f of new Set(it.files.flatMap((s) => byName.get(nameOf(s)) || []))) {
          if (!it.files.some((s) => sameFile(f, s))) continue;
          if (!found.has(f)) found.set(f, []);
          found.get(f).push({ server, playlistId: pl.id, title: pl.title, oldEntry: it.entry, oldKey: it.key, afterKey: i > 0 ? its[i - 1].key : null });
        }
      });
    }
  } catch (e) { log(i18n.t('log.playlist_follow_snapshot_failed_x', e.message)); }
  return found;
}

/** Après : [{ from, to, memberships }] gardés pour être repris par le serveur. Renvoie le nombre de places à reprendre. */
function remember(pairs) {
  const add = (pairs || []).filter((p) => p && p.to && p.memberships && p.memberships.length && p.to !== p.from)
    .map((p) => ({ from: p.from, to: p.to, memberships: p.memberships, at: new Date().toISOString(), tries: 0 }));
  if (!add.length) return 0;
  write([...read(), ...add]);
  return add.reduce((n, p) => n + p.memberships.length, 0);
}

/** Pochettes changées dans des fichiers : l'album sera relu par le serveur une fois le fichier retrouvé. */
function rememberArt(files, { profileId } = {}) {
  const server = serverOf(profileId);
  if (!server || !ADAPTERS[server]().refreshAlbum) return 0;
  const add = [...new Set(files || [])].filter(Boolean).map((to) => ({ to, refreshArt: true, server, memberships: [], at: new Date().toISOString(), tries: 0 }));
  if (add.length) write([...read(), ...add]);
  return add.length;
}

let running = false;
async function resolvePending() {
  if (running) return; running = true;
  try {
    const list = read();
    if (!list.length) return;
    const adapters = {}; const keep = [];
    const A = (s) => { if (!adapters[s]) adapters[s] = ADAPTERS[s](); return adapters[s]; };
    for (const e of list) {
      const server = e.server || (e.memberships[0] && e.memberships[0].server) || 'plex'; // entrées d'avant : Plex
      let key = null;
      try { key = await A(server).find(e.to); } catch (err) { key = null; }
      if (!key) {
        if (Date.now() - new Date(e.at).getTime() > GIVE_UP_MS) log(i18n.t('log.playlist_follow_gave_up_x', path.basename(e.to)));
        else keep.push({ ...e, tries: (e.tries || 0) + 1 });
        continue;
      }
      if (e.refreshArt) {
        try {
          const ids = await A(server).refreshAlbum(String(key));
          // Pochettes gardées par MusicAmp (serveur, navigateur, appareil) : à redemander. Navidrome : après son scan, qui
          // a eu lieu puisque le morceau y est retrouvé
          await require('./playlistManager').forgetArt(server, ids || []);
          log(i18n.t('log.album_art_refreshed_x', path.basename(e.to)));
        } catch (err) { /* le scan suivant s'en chargera */ }
        continue;
      }
      for (const m of e.memberships) {
        try {
          await A(server).place(m.playlistId, String(key), m.afterKey, m.oldEntry || m.oldItemId, m.oldKey);
          log(i18n.t('log.playlist_follow_done_x_x', path.basename(e.to), m.title));
          try { require('./playlistManager').touch(server, m.playlistId); } catch (err) { /* vignette : sans importance */ }
        } catch (err) { log(i18n.t('log.playlist_follow_failed_x_x_x', path.basename(e.to), m.title, err.message)); }
      }
    }
    // Relire avant d'écrire : un outil a pu en ajouter entre-temps
    const fresh = read().filter((x) => !list.some((y) => y.at === x.at && y.from === x.from));
    write([...keep, ...fresh]);
  } catch (e) { log(i18n.t('log.playlist_follow_failed_x_x_x', '', '', e.message)); } finally { running = false; }
}

let timer = null;
function start() {
  if (timer) return;
  timer = setInterval(() => { if (read().length) resolvePending(); }, EVERY_MS);
  if (timer.unref) timer.unref();
}

module.exports = { snapshot, remember, rememberArt, resolvePending, start, FILE, _internals: { sameFile, ADAPTERS } };
