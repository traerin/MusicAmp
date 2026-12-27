/*
 * Format des dates (Réglages › Apparence › Langue, et ⚙ du lecteur), pour toute l'installation. Un seul fichier, pour le
 * serveur (require, voir src/i18n.js) et pour le navigateur (ajouté à /i18n.js) : I18N.date(…) et I18N.dateTime(…).
 *
 *   auto  comme l'écran le demande, dans la langue de l'interface (« 27 déc. », « 27/12/2026 » selon l'endroit)
 *   text  27 déc. 2026        dmy  27/12/2026        mdy  12/27/2026        ymd  2026-12-27
 *
 * En chiffres, l'année est toujours écrite (« 12/11 » seul se lirait dans les deux sens). L'heure suit la langue.
 */
(function (root) {
  'use strict';
  var FORMATS = ['auto', 'text', 'dmy', 'mdy', 'ymd'];
  /** `opts` : options de toLocaleString ; `time` : toLocaleString (date et heure) au lieu de toLocaleDateString. */
  function format(kind, locale, value, opts, time) {
    var d = value instanceof Date ? value : new Date(value);
    if (isNaN(d.getTime())) return '';
    var o = opts || {}; var all = !opts;
    var hasDate = all || o.day || o.dateStyle || (!o.month && !o.year && !o.weekday && !o.hour && !o.timeStyle);
    if (FORMATS.indexOf(kind) < 1 || !hasDate) return time ? d.toLocaleString(locale, opts) : d.toLocaleDateString(locale, opts);
    var zone = o.timeZone ? { timeZone: o.timeZone } : {};
    var make = function (loc, x) { return new Intl.DateTimeFormat(loc, Object.assign({}, zone, x)); };
    var out;
    if (kind === 'text') {
      var x = { day: 'numeric', month: o.month === 'long' ? 'long' : 'short' };
      if (all || o.year || o.dateStyle || !o.day) x.year = 'numeric';
      if (o.weekday) x.weekday = o.weekday;
      out = make(locale, x).format(d);
    } else {
      var p = {}; make('en-GB', { day: '2-digit', month: '2-digit', year: 'numeric' }).formatToParts(d).forEach(function (i) { p[i.type] = i.value; });
      out = kind === 'dmy' ? p.day + '/' + p.month + '/' + p.year : kind === 'mdy' ? p.month + '/' + p.day + '/' + p.year : p.year + '-' + p.month + '-' + p.day;
      if (o.weekday) out = make(locale, { weekday: o.weekday }).format(d) + ' ' + out;
    }
    if (time && (all || o.hour || o.timeStyle)) {
      var h = { hour: '2-digit', minute: '2-digit' };
      if (all || o.second || o.timeStyle === 'medium') h.second = '2-digit';
      out += (kind === 'text' ? ', ' : ' ') + make(locale, h).format(d);
    }
    return out;
  }
  var api = { FORMATS: FORMATS, format: format };
  if (typeof module !== 'undefined' && module.exports) module.exports = api; else root.DateFormat = api;
})(typeof window !== 'undefined' ? window : this);
