/*
 * Traduction de l'interface dans le navigateur (servi par /i18n.js, juste après le dictionnaire window.__I18N ; voir src/i18n.js).
 *
 * Le français est la langue du code : chaque texte affiché est cherché tel quel dans le dictionnaire. Rien à faire dans
 * les pages : tout texte qui arrive dans la page (HTML de départ, vues chargées, listes, messages) est traduit à son
 * arrivée, ainsi que les attributs title, aria-label, placeholder et alt. Les textes avec des valeurs (« 12 titres »)
 * passent par les modèles du dictionnaire (« {0} titres »). Une zone marquée translate="no" (titres, artistes, noms de
 * playlists…) n'est jamais touchée.
 *
 * Dans le code : t('Texte français', a, b) pour un texte qui n'est pas dans la page (confirm, titre d'onglet, notification),
 * I18N.locale pour les nombres et les heures, I18N.date(d, options) et I18N.dateTime(d, options) pour les dates (format choisi
 * dans les Réglages, voir js/date-format.js).
 */
(function () {
  'use strict';
  var D = window.__I18N || { lang: 'fr', locale: 'fr-FR', dict: {}, langs: [] };
  var keys; var dict; var SOURCE; var byWord; // voir setup (refait par I18N.switchTo, changement de langue sans rechargement)
  var norm = function (s) { return String(s).replace(/\s+/g, ' ').trim(); };
  var esc = function (s) { return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); };
  function setup(data) {
  D = data;
  keys = D.dict || {}; // clé → texte de la langue (manques remplis par l'anglais puis le français)
  // Transition : texte français pas encore remplacé par sa clé → texte de la langue (via fr.json)
  dict = {};
  if (D.fr) Object.keys(D.fr).forEach(function (k) { if (keys[k] && dict[D.fr[k]] === undefined) dict[D.fr[k]] = keys[k]; });
  SOURCE = D.lang === 'fr';

  // Modèles « {0} titres » → expression régulière, rangés par leur mot fixe le plus long (recherche rapide)
  byWord = Object.create(null);
  Object.keys(dict).forEach(function (k) {
    if (!/\{\d+\}/.test(k)) return;
    var order = [];
    var re = new RegExp('^' + k.split(/(\{\d+\})/).map(function (part) {
      var m = /^\{(\d+)\}$/.exec(part);
      if (m) { order.push(Number(m[1])); return '(.*?)'; }
      return esc(part);
    }).join('') + '$');
    var words = k.replace(/\{\d+\}/g, ' ').toLowerCase().split(/[^a-zà-ÿœ']+/).filter(function (w) { return w.length > 1; });
    if (!words.length) return;
    var anchor = words.sort(function (a, b) { return b.length - a.length; })[0];
    (byWord[anchor] = byWord[anchor] || []).push({ re: re, order: order, to: dict[k], weight: k.replace(/\{\d+\}/g, '').length, open: /^\{\d+\}/.test(k) && /\{\d+\}$/.test(k) });
  });
  try { rules = new Intl.PluralRules(D.locale || D.lang); } catch (e) { rules = null; }
  }
  var rules = null;
  setup(D);
  var fill = function (text, vals) { return text.replace(/\{(\d+)\}/g, function (m, i) { return vals[i] !== undefined ? vals[i] : m; }); };

  // Plusieurs modèles possibles (« Thème {0} » et « Thème : {0} — cliquer pour : {1} ») : celui qui a le plus de texte fixe
  function viaPattern(n) {
    var words = n.toLowerCase().split(/[^a-zà-ÿœ']+/);
    var best = null; var bestM = null; var seen = {};
    for (var i = 0; i < words.length; i++) {
      var w = words[i];
      var list = w.length > 1 && !seen[w] && byWord[w];
      seen[w] = true;
      if (!list) continue;
      for (var j = 0; j < list.length; j++) {
        if (best && list[j].weight <= best.weight) continue;
        var m = list[j].re.exec(n);
        // Modèle court ouvert des deux côtés (« {0} clé{1} ») : il ne doit pas avaler une phrase (« La clé se crée sur »)
        if (m && list[j].open && list[j].weight < 10 && m.slice(1).some(function (v) { return (v.match(/ /g) || []).length >= 2; })) m = null;
        if (m) { best = list[j]; bestM = m; }
      }
    }
    if (!best) return null;
    var vals = {};
    best.order.forEach(function (num, idx) {
      // valeur insérée (« , et le moteur commun… ») : traduite sans sa ponctuation de début et de fin
      var v = bestM[idx + 1] || ''; var m2 = /^([\s,;:·–—-]*)([\s\S]*?)([\s,;:.·–—-]*)$/.exec(v);
      // Valeur traduite seulement si c'est un bout de phrase de l'interface (« , et le moteur… », 4 mots ou plus) :
      // un nom court (titre, artiste, playlist : « Historique ») reste tel quel, même s'il ressemble à un texte de l'interface
      var phrase = /^[,;(]|^\s*(et|ou|mais|puis|avec|sans)\b/.test(v) || m2[2].split(' ').length >= 4;
      var x = m2[2] && phrase ? tr(m2[2]) : null; vals[num] = x == null || x === m2[2] ? v : m2[1] + x + m2[3];
    });
    return fill(best.to, vals);
  }

  /** Traduction d'un texte affiché (null : rien trouvé). Essaie le texte entier, puis ses morceaux séparés par « · ». */
  function tr(s) {
    var n = norm(s);
    if (!n || !/[A-Za-zÀ-ÿ]/.test(n)) return n;
    if (Object.prototype.hasOwnProperty.call(dict, n)) return dict[n];
    var p = viaPattern(n);
    if (p !== null) return p;
    // Plusieurs phrases dans un même texte (« Relit la dictée… Pas installé : … ») : phrase par phrase
    var sentences = n.split(/(?<=[.!?…»)])\s+(?=[A-ZÀ-ÖØ-Þ«(])/);
    if (sentences.length > 1) {
      var any = false;
      var joined = sentences.map(function (x) { var y = dict[x] !== undefined ? dict[x] : viaPattern(x); if (y != null) { any = true; return y; } return x; });
      if (any) return joined.join(' ');
    }
    var edge = /^([,;:·–—-]*\s*)([\s\S]+?)(\s*(?:[,;:·–—-]+|…))?$/.exec(n);
    if (edge && edge[2] !== n) { var core = tr(edge[2]); if (core != null && core !== edge[2]) return edge[1] + core + (edge[3] || ''); }
    // Liste « A, B, C » (« À regarder : Albums éclatés, Doublons… ») : élément par élément
    if (n.indexOf(', ') > 0) {
      var items = n.split(', '); var hit = false;
      items = items.map(function (x) { var y = dict[x] !== undefined ? dict[x] : null; if (y != null) { hit = true; return y; } return x; });
      if (hit) return items.join(', ');
    }
    if (n.indexOf(' · ') > 0) {
      var parts = n.split(' · '); var changed = false;
      parts = parts.map(function (x) { var y = dict[x] !== undefined ? dict[x] : viaPattern(x); if (y != null) { changed = true; return y; } return x; });
      if (changed) return parts.join(' · ');
    }
    return null;
  }

  /** t('player.x_tracks', 12) : texte de la clé dans la langue, valeurs remplies. Un texte français (transition) est encore traduit. */
  function t(key) {
    var args = Array.prototype.slice.call(arguments, 1);
    var out = Object.prototype.hasOwnProperty.call(keys, key) ? keys[key] : (SOURCE ? key : (dict[key] !== undefined ? dict[key] : (tr(key) || key)));
    return args.length ? fill(out, args) : out;
  }
  /**
   * Nombre + mot accordé selon la règle de la langue : n('common.count_tracks', 3) → « 3 titres », « 3 tracks ».
   * Clés « .one » et « .other » (et « .zero », « .few », « .many » si la langue en a besoin : Intl.PluralRules).
   */
  function n(key, count) {
    var cat = rules ? rules.select(Number(count) || 0) : (Number(count) > 1 ? 'other' : 'one');
    var k = keys[key + '.' + cat] !== undefined ? key + '.' + cat : key + '.other';
    var args = Array.prototype.slice.call(arguments, 1);
    return t.apply(null, [k].concat(args));
  }
  /** Pour un attribut HTML écrit par le code : texte de la clé échappé, valeurs insérées telles quelles (déjà échappées). */
  function ta(key) {
    var args = Array.prototype.slice.call(arguments, 1);
    var raw = Object.prototype.hasOwnProperty.call(keys, key) ? keys[key] : t(key);
    var safe = String(raw).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    return args.length ? fill(safe, args) : safe;
  }
  // {{clé}} resté dans la page (page servie par le cache hors ligne, morceau ajouté sans passer par le serveur)
  var TOKEN = /\{\{([a-z][a-z0-9]*\.[a-z0-9_.]+)\}\}/g;
  var tokens = function (v) { return v.indexOf('{{') < 0 ? v : v.replace(TOKEN, function (m, k) { return keys[k] !== undefined ? keys[k] : m; }); };

  var ATTRS = ['title', 'aria-label', 'placeholder', 'alt', 'label'];
  // Texte jamais traduit dans ces zones ; leurs attributs (placeholder d'un champ…) le sont, sauf sous translate="no"
  var SKIP = 'script,style,textarea,code,pre,[translate="no"],[contenteditable="true"]';
  var NO = '[translate="no"]';
  var skipped = function (el) { return !el || (el.closest && el.closest(SKIP)); };
  var noAttrs = function (el) { return !el || (el.closest && el.closest(NO)); };

  function doText(node) {
    var v = node.nodeValue;
    if (v && v.indexOf('{{') >= 0) { var w = tokens(v); if (w !== v) node.nodeValue = v = w; }
    if (SOURCE) return;
    if (!v || v.length > 600 || !/[A-Za-zÀ-ÿ]/.test(v)) return;
    if (skipped(node.parentElement)) return;
    var out = tr(v);
    if (out == null || out === norm(v)) return;
    var lead = /^\s*/.exec(v)[0]; var trail = /\s*$/.exec(v)[0];
    node.nodeValue = lead + out + trail;
  }
  function doAttrs(el) {
    for (var i = 0; i < ATTRS.length; i++) {
      var a = el.getAttribute(ATTRS[i]);
      if (a && a.indexOf('{{') >= 0) { var ta = tokens(a); if (ta !== a) { el.setAttribute(ATTRS[i], ta); a = ta; } }
      if (SOURCE) continue;
      if (!a || !/[A-Za-zÀ-ÿ]/.test(a)) continue;
      var out = tr(a);
      if (out != null && out !== a) el.setAttribute(ATTRS[i], out);
    }
    if (!SOURCE && el.tagName === 'INPUT' && (el.type === 'button' || el.type === 'submit') && el.value) { var o = tr(el.value); if (o != null) el.value = o; }
  }
  function doTree(root) {
    if (root.nodeType === 3) { doText(root); return; }
    if (root.nodeType !== 1 && root.nodeType !== 9 && root.nodeType !== 11) return;
    if (root.nodeType === 1) { if (noAttrs(root)) return; doAttrs(root); if (skipped(root)) return; }
    var walker = document.createTreeWalker(root, 5, { // éléments et textes
      acceptNode: function (n) {
        if (n.nodeType === 1 && n.matches(SKIP)) { if (!n.matches(NO)) doAttrs(n); return 2; } // 2 : branche ignorée
        return 1;
      }
    });
    var n;
    while ((n = walker.nextNode())) { if (n.nodeType === 3) doText(n); else doAttrs(n); }
  }

  // js/date-format.js est ajouté devant ce fichier par le serveur. Absent (fichiers mis à jour, serveur pas encore redémarré) :
  // dates habituelles du navigateur, jamais une page bloquée.
  var plain = { FORMATS: ['auto'], format: function (kind, locale, value, opts, time) {
    var d = value instanceof Date ? value : new Date(value);
    return isNaN(d.getTime()) ? '' : time ? d.toLocaleString(locale, opts) : d.toLocaleDateString(locale, opts);
  } };
  var dates = function () { return window.DateFormat || plain; };

  var api = {
    lang: D.lang, locale: D.locale || 'fr-FR', langs: D.langs || [], t: t, ta: ta, n: n, tr: tr,
    dateFormat: D.dateFormat || 'auto',
    /** Comme toLocaleDateString / toLocaleString (mêmes options), dans la langue et le format de date choisis. */
    date: function (d, opts) { return dates().format(api.dateFormat, api.locale, d, opts, false); },
    dateTime: function (d, opts) { return dates().format(api.dateFormat, api.locale, d, opts, true); },
    /** Choix du format (Réglages) : [valeur, exemple], un 31 décembre pour que l'ordre se voie. */
    dateFormats: function () { var ex = new Date(new Date().getFullYear(), 11, 31); return dates().FORMATS.map(function (k) { return [k, k === 'auto' ? '' : dates().format(k, api.locale, ex)]; }); },
    /** Traduit tout de suite un morceau de page (rarement utile : la page est suivie d'elle-même). */
    apply: function (root) { doTree(root || document.documentElement); },
    /**
     * Changement de langue sans recharger la page (lecteur : la musique ne doit pas s'arrêter). data : ce que /i18n.json
     * renvoie. Les textes fixes marqués data-i18n (texte) et data-i18n-a (« attribut:clé;… ») sont réécrits ; le reste de
     * la page est redessiné par le code qui l'a écrit (il rappelle t()).
     */
    switchTo: function (data) {
      setup(data);
      api.lang = D.lang; api.locale = D.locale || 'fr-FR'; api.langs = D.langs || api.langs; api.dateFormat = D.dateFormat || api.dateFormat;
      document.documentElement.setAttribute('lang', D.lang);
      document.querySelectorAll('[data-i18n]').forEach(function (el) { el.textContent = t(el.getAttribute('data-i18n')); });
      document.querySelectorAll('[data-i18n-a]').forEach(function (el) {
        el.getAttribute('data-i18n-a').split(';').forEach(function (pair) { var i = pair.indexOf(':'); if (i > 0) el.setAttribute(pair.slice(0, i), t(pair.slice(i + 1))); });
      });
      if (SOURCE) { if (obs) obs.disconnect(); observing = false; } else startObserver();
    }
  };
  window.I18N = api;
  window.t = t;
  document.documentElement.setAttribute('lang', D.lang);

  // Rien ne s'affiche dans la mauvaise langue le temps du premier passage (sauf en français : déjà dans la page)
  var hide = document.createElement('style');
  hide.textContent = 'html.i18n-wait body{visibility:hidden}';
  (document.head || document.documentElement).appendChild(hide);
  if (!SOURCE) document.documentElement.classList.add('i18n-wait');
  var shown = function () { document.documentElement.classList.remove('i18n-wait'); };
  setTimeout(shown, 1500); // en aucun cas une page invisible

  // En français, les pages arrivent déjà traduites et le code appelle t() : un seul passage (jetons {{clé}} restés)
  var first = function () { doTree(document.documentElement); shown(); };
  if (SOURCE) { if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', first); else first(); return; }

  var busy = false; var obs = null; var observing = false;
  function startObserver() {
  if (observing) return;
  observing = true;
  obs = obs || new MutationObserver(function (records) {
    if (busy) return;
    busy = true;
    try {
      for (var i = 0; i < records.length; i++) {
        var r = records[i];
        if (r.type === 'childList') { for (var j = 0; j < r.addedNodes.length; j++) doTree(r.addedNodes[j]); }
        else if (r.type === 'characterData') doText(r.target);
        else if (r.type === 'attributes' && r.target.nodeType === 1 && !noAttrs(r.target)) doAttrs(r.target);
      }
    } finally { obs.takeRecords(); busy = false; } // nos propres changements ne repassent pas
  });
  obs.observe(document.documentElement, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ATTRS });
  }
  startObserver();
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', first); else first();

  // Boîtes du navigateur (transition : texte français encore écrit dans le code)
  var nativeConfirm = window.confirm.bind(window); var nativeAlert = window.alert.bind(window); var nativePrompt = window.prompt.bind(window);
  window.confirm = function (m) { return nativeConfirm(m == null ? m : (tr(m) || m)); };
  window.alert = function (m) { return nativeAlert(m == null ? m : (tr(m) || m)); };
  window.prompt = function (m, d) { return nativePrompt(m == null ? m : (tr(m) || m), d); };
})();
