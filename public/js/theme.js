/**
 * Bouton du thème dans l'en-tête : Clair → Sombre → Auto (selon l'heure) → Clair.
 * C'est le même réglage que Réglages › Apparence et que ⚙ du lecteur : changer l'un change l'autre (js/theme-mode.js,
 * événement « thememodechange »). Le thème initial est posé par js/theme-mode.js en tête de index.html.
 */
(function () {
  const LABEL = { light: ['fa-sun', I18N.t('common.light')], dark: ['fa-moon', I18N.t('common.dark')], auto: ['fa-clock', I18N.t('common.auto_by_time_of_day')] };
  const NEXT = { light: 'dark', dark: 'auto', auto: 'light' };
  const AUTO_ICON = '<span class="ico-auto" aria-hidden="true"><i class="fa-solid fa-palette"></i><i class="fa-solid fa-clock"></i></span>'; // palette + horloge (css/theme.css)
  const icon = (c) => (c === 'auto' ? AUTO_ICON : `<i class="fa-solid ${LABEL[c][0]}"></i>`);
  function paint() {
    if (!window.ThemeMode) return;
    const c = ThemeMode.choice();
    const label = `${I18N.t('common.theme_x_click_for_x', LABEL[c][1], LABEL[NEXT[c]][1])}`;
    const btn = document.getElementById('theme-toggle');
    if (btn) { btn.innerHTML = icon(c); btn.title = label; btn.setAttribute('aria-label', label); }
    const m = document.getElementById('mnav-theme');
    if (m) m.innerHTML = `${I18N.t('site.x_theme_x', icon(c), LABEL[c][1])}`;
  }
  document.getElementById('theme-toggle')?.addEventListener('click', () => {
    if (window.ThemeMode) ThemeMode.cycle();
    else {
      const next = document.documentElement.getAttribute('data-theme') === 'light' ? 'dark' : 'light';
      document.documentElement.setAttribute('data-theme', next);
      try { localStorage.setItem('theme', next); } catch (e) { /* stockage indisponible : valable pour cette visite */ }
    }
    paint();
  });
  window.addEventListener('thememodechange', paint);
  paint();
})();
