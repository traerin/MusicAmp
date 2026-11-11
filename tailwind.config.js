/**
 * Configuration de Tailwind CSS (compilé une fois dans public/css/tailwind.css, au lieu du CDN qui le fabriquait dans
 * le navigateur à chaque ouverture). Après une modification des vues (nouvelle classe Tailwind) : npm run build:css
 *
 * Les couleurs de Tailwind sont redirigées vers les variables de css/theme.css : « bg-slate-800 » ou « text-teal-400 »
 * suivent donc le thème clair / sombre. (slate et zinc = neutres ; teal et emerald = accent orange ;
 * indigo = boutons « encre » ; purple = accent ; blue / red / amber = états.)
 */
const scale = (name, steps) => Object.fromEntries(steps.map((s) => [s, `rgb(var(--${name}-${s}) / <alpha-value>)`]));
const NEUTRAL = scale('n', [50, 100, 200, 300, 400, 500, 600, 700, 800, 900, 950]);
const ACCENT = scale('acc', [300, 400, 500, 600, 700]);
// Les teintes sans variable propre (ex. teal-100) retombent sur la plus proche
const withAliases = (base) => ({ ...base, 50: base[300], 100: base[300], 200: base[300], 800: base[700], 900: base[700], 950: base[700] });

module.exports = {
  // Effets de survol (hover:…) seulement sur les appareils qui savent survoler (souris, pavé tactile) : sur un écran
  // tactile, un lien touché ne garde plus sa couleur de survol. Les règles :hover écrites à la main suivent la même
  // règle (@media (hover: hover)).
  future: { hoverOnlyWhenSupported: true },
  // Tout fichier qui peut écrire une classe dans la page (vues, scripts du navigateur, HTML produit par le serveur)
  content: ['./public/**/*.{html,js}', '!./public/vendor/**', './src/**/*.js'],
  theme: {
    extend: {
      fontFamily: {
        // Polices et arrondis : variables qui dépendent du style choisi (Réglages > Apparence ; valeurs dans css/apple.css)
        sans: ['var(--font-sans)'],
        mono: ['var(--font-mono)']
      },
      colors: {
        white: 'rgb(var(--fg) / <alpha-value>)',   // texte principal (clair en sombre, sombre en clair)
        snow: '#ffffff',                           // blanc fixe (par-dessus des pochettes)
        onacc: 'rgb(var(--onacc) / <alpha-value>)',
        onink: 'rgb(var(--onink) / <alpha-value>)',
        slate: NEUTRAL,
        zinc: NEUTRAL,
        gray: NEUTRAL,
        teal: withAliases(ACCENT),
        emerald: withAliases(ACCENT),
        purple: withAliases(ACCENT),
        orange: withAliases(ACCENT),
        indigo: { 500: 'rgb(var(--ink-500) / <alpha-value>)', 600: 'rgb(var(--ink-600) / <alpha-value>)', 700: 'rgb(var(--ink-700) / <alpha-value>)' },
        red: scale('red', [300, 400, 500, 600, 900]),
        amber: scale('amber', [300, 400, 500]),
        green: scale('green', [300, 400, 500]),
        blue: scale('blue', [300, 400, 500, 600, 900])
      },
      borderRadius: { md: 'var(--r-md)', lg: 'var(--r-lg)', xl: 'var(--r-xl)', '2xl': 'var(--r-2xl)', '3xl': 'var(--r-3xl)' },
      boxShadow: {
        lg: '0 1px 2px rgb(0 0 0 / 0.18)',
        xl: 'var(--shadow)',
        '2xl': 'var(--shadow)'
      }
    }
  }
};
