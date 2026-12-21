/**
 * Cœurs « Titres aimés » dans les listes de titres du LECTEUR (pas sur le site : choix du 21 décembre).
 *
 * Une page place un bouton vide par morceau avec LikeHearts.html({ id?, artist, title, profile? }) ; ce script :
 *   - repère les nouveaux boutons (MutationObserver : rien à appeler après un rendu) ;
 *   - demande en un seul appel au serveur, pour ces morceaux, leur id dans la bibliothèque (retrouvé par artiste et titre
 *     s'il n'est pas donné) et s'ils sont aimés (POST /api/player/liked/lookup) ;
 *   - n'affiche le cœur que pour les morceaux présents dans la bibliothèque (on ne peut aimer que ceux-là) ;
 *   - au clic : aimer / ne plus aimer (POST /api/player/like, même action que le cœur du lecteur), tout de suite à
 *     l'écran, annulé si le serveur refuse. Tous les cœurs du même morceau dans la page suivent.
 */
(function () {
  'use strict';
  var t = function (k) { return window.I18N ? I18N.t.apply(I18N, arguments) : k; };
  var esc = function (s) { return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); };
  var known = new Map(); // « profil|id » ou « profil|artiste|titre » -> { id, liked }
  var pending = []; var timer = null;
  var asked = new Set(); // clés déjà demandées au serveur (réponse en route) : pas redemandées

  function keyOf(b) { return (b.dataset.likeProfile || '') + '|' + (b.dataset.likeId || ((b.dataset.likeArtist || '').toLowerCase() + '|' + (b.dataset.likeTitle || '').toLowerCase())); }

  function paint(b, info) {
    if (!info || !info.id) { b.hidden = true; return; }
    b.hidden = false;
    b.dataset.likeId = info.id;
    b.classList.toggle('is-on', !!info.liked);
    b.setAttribute('aria-pressed', info.liked ? 'true' : 'false');
    var label = info.liked ? t('player.remove_from_liked_tracks') : t('player.add_to_liked_tracks');
    b.title = label; b.setAttribute('aria-label', label);
    b.innerHTML = '<i class="fa-' + (info.liked ? 'solid' : 'regular') + ' fa-heart"></i>';
  }

  function flush() {
    timer = null;
    var batch = pending.splice(0, 1000).filter(function (b) { var k = keyOf(b); if (known.has(k)) { paint(b, known.get(k)); return false; } return !asked.has(k); });
    if (!batch.length) { if (pending.length) timer = setTimeout(flush, 50); return; }
    var groups = new Map(); // un appel par profil
    batch.forEach(function (b) { var p = b.dataset.likeProfile || ''; if (!groups.has(p)) groups.set(p, []); groups.get(p).push(b); });
    groups.forEach(function (list, profile) {
      fetch('/api/player/liked/lookup', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ profile: profile || undefined, tracks: list.map(function (b) { return { id: b.dataset.likeId || undefined, artist: b.dataset.likeArtist, title: b.dataset.likeTitle }; }) })
      }).then(function (r) { return r.ok ? r.json() : { items: [] }; }).then(function (d) {
        (d.items || []).forEach(function (info, i) { var b = list[i]; if (!b) return; known.set(keyOf(b), info); paint(b, info); });
      }).catch(function () { /* sans serveur multimédia : pas de cœur */ });
    });
    if (pending.length) timer = setTimeout(flush, 50);
  }

  function scan(root) {
    (root || document).querySelectorAll('[data-like]:not([data-like-seen])').forEach(function (b) {
      b.setAttribute('data-like-seen', '');
      var k = keyOf(b);
      if (known.has(k)) { paint(b, known.get(k)); return; }
      if (asked.has(k)) return; // la réponse en route peindra ce bouton
      pending.push(b);
    });
    if (pending.length && !timer) timer = setTimeout(flush, 120);
  }

  function toggle(b) {
    var id = b.dataset.likeId; if (!id || b.dataset.busy) return;
    var on = b.getAttribute('aria-pressed') !== 'true';
    var profile = b.dataset.likeProfile || '';
    var same = document.querySelectorAll('[data-like][data-like-id="' + CSS.escape(id) + '"]');
    var set = function (liked) { same.forEach(function (x) { paint(x, { id: id, liked: liked }); }); known.forEach(function (v) { if (v.id === id) v.liked = liked; }); };
    set(on); b.dataset.busy = '1';
    fetch('/api/player/like', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: id, on: on, profile: profile || undefined }) })
      .then(function (r) { return r.json().then(function (d) { if (!r.ok) throw new Error(d.error || ('HTTP ' + r.status)); return d; }); })
      .then(function () { window.dispatchEvent(new CustomEvent('musicamp:liked', { detail: { id: id, liked: on, from: 'list' } })); })
      .catch(function (err) { set(!on); if (window.showToast) window.showToast(err.message, 'error'); else console.warn(err); })
      .then(function () { delete b.dataset.busy; });
  }

  // Cœur changé ailleurs (écran « En cours » du lecteur) : les cœurs du même titre dans la page suivent
  window.addEventListener('musicamp:liked', function (e) {
    var d = e.detail || {}; if (d.from !== 'player') return;
    known.forEach(function (v) { if (v.id === d.id) v.liked = d.liked; });
    document.querySelectorAll('[data-like][data-like-id="' + CSS.escape(String(d.id)) + '"]').forEach(function (x) { paint(x, { id: String(d.id), liked: d.liked }); });
  });
  document.addEventListener('click', function (e) {
    var b = e.target.closest('[data-like]');
    if (!b) return;
    e.preventDefault(); e.stopPropagation();
    toggle(b);
  }, true);
  new MutationObserver(function () { scan(); }).observe(document.documentElement, { childList: true, subtree: true });
  document.addEventListener('DOMContentLoaded', function () { scan(); });

  window.LikeHearts = {
    /** Bouton (caché tant que le morceau n'est pas retrouvé dans la bibliothèque). */
    html: function (o) {
      o = o || {};
      return '<button type="button" class="like-heart" data-like hidden'
        + (o.id ? ' data-like-id="' + esc(o.id) + '"' : '')
        + ' data-like-artist="' + esc(o.artist || '') + '" data-like-title="' + esc(o.title || '') + '"'
        + (o.profile ? ' data-like-profile="' + esc(o.profile) + '"' : '') + '></button>';
    },
    /**
     * Tous les titres d'une page en une seule requête, juste après leur affichage (même ceux pas encore dessinés,
     * plus bas dans une longue liste) : items = [{ id, profile }]. Les lignes dessinées ensuite prennent l'état connu.
     */
    prime: function (items) {
      var groups = new Map();
      (items || []).forEach(function (x) {
        if (!x || !x.id) return;
        var p = x.profile || ''; var k = p + '|' + x.id;
        if (known.has(k) || asked.has(k)) return;
        asked.add(k);
        if (!groups.has(p)) groups.set(p, []);
        groups.get(p).push(String(x.id));
      });
      groups.forEach(function (ids, profile) {
        fetch('/api/player/liked/lookup', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ profile: profile || undefined, tracks: ids.map(function (id) { return { id: id }; }) })
        }).then(function (r) { return r.ok ? r.json() : { items: [] }; }).then(function (d) {
          (d.items || []).forEach(function (info, i) { known.set(profile + '|' + ids[i], info || { id: null }); });
        }).catch(function () { /* sans serveur multimédia : pas de cœur */ }).then(function () {
          ids.forEach(function (id) { asked.delete(profile + '|' + id); });
          document.querySelectorAll('[data-like]').forEach(function (b) { var k = keyOf(b); if (known.has(k)) paint(b, known.get(k)); });
        });
      });
    },
    /** Après un changement dans la bibliothèque (téléchargement arrivé…) : les cœurs sont redemandés. */
    refresh: function () { known.clear(); document.querySelectorAll('[data-like]').forEach(function (b) { b.removeAttribute('data-like-seen'); }); scan(); }
  };
})();
