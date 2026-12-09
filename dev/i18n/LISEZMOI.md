# Langues de MusicAmp — règles pour le code

Chaque texte affiché a une **clé** (`player.recently_played`, `downloads.retry_now`, `common.cancel`…).
`lang/fr.json` et `lang/en.json` ont **exactement les mêmes clés** ; une autre langue = un autre fichier
`lang/<code>.json` avec ces clés (ce qui manque s'affiche en anglais, puis en français).

## Écrire un nouveau texte

1. Choisir une clé : `zone.description_courte` (zones : `player`, `site`, `home`, `downloads`, `batch`, `settings`,
   `tools`, `setup`, `login`, `log`, `common` pour un texte partagé).
2. L'ajouter **dans `lang/fr.json` et `lang/en.json`** (et les autres langues livrées), avec `{0}`, `{1}`… pour
   les valeurs insérées.
3. L'utiliser :
   - navigateur : `I18N.t('zone.cle', valeur)` ; dans un attribut HTML écrit par le code : `I18N.ta('zone.cle', valeur)`
     (texte échappé, valeurs insérées telles quelles : à échapper avant) ;
   - page HTML (hors `<script>`) : `{{zone.cle}}` (remplacé par le serveur à l'envoi) ;
   - serveur (messages, erreurs d'API, logs) : `i18n.t('zone.cle', valeur)` avec `const i18n = require('./i18n')`.
4. Jamais de phrase reconstituée par morceaux (« Filtrer » + « les albums ») : une clé par phrase entière.
5. Les données (titres, artistes, playlists, chemins) ne sont jamais traduites : `translate="no"` sur leur zone.

## Vérifier

`npm run langues` : clés utilisées mais absentes, non traduites, en trop, inutilisées, appels avec un texte au lieu
d'une clé. Option `--texte` (avec `npm i --no-save acorn acorn-walk`) : texte français encore écrit en dur.

## Outils de la migration (une fois)

`extract.js` (textes d'un fichier), `build-keys.js` (génération des clés), `migrate.js` (réécriture du code :
`NODE_PATH=… node dev/i18n/migrate.js [--server] fichiers…`), `text-to-key.json` (texte français → clé).

## Côté serveur : où la traduction se fait

- **Appel direct** (`i18n.t('clé')`) pour ce qui n'est qu'une sortie : logs, erreurs renvoyées (`HttpError`, `SetupError`,
  `SettingsError`…), lignes affichées par les scripts d'outils, messages Telegram, résumé des échecs par mail.
  `migrate.js --server --calls=log,HttpError,…` ne réécrit que les textes passés à ces fonctions.
- **Texte français gardé dans le code** quand il est enregistré ou comparé plus loin (raisons d'échec, étiquettes des
  plans d'outils, valeurs écrites dans data/) : il a quand même sa clé, et il est traduit à la sortie (`i18n.tr` :
  logs, Telegram, registre des outils ; dans le navigateur, le moteur de `/i18n.js`). Ne pas le remplacer par
  `i18n.t` sans vérifier qu'aucun code ne le relit.
- Un texte calculé une seule fois au chargement d'un module (constante) ne doit pas appeler `i18n.t` : la langue peut
  changer sans redémarrage. Garder la clé et appeler `i18n.t` au moment de l'utiliser.
- Pendant l'installation, les textes produits pour une requête suivent la langue choisie à l'écran (cookie `mlang`,
  `i18n.middleware`).
- Codes d'erreur de l'API externe (`/api/ext`) : `code` dans la réponse (`too_many_pending`, `bad_key`…), pour qu'une
  application ne dépende pas de la langue du message.

## Playlist sur mesure et dictée dans une autre langue

- **Analyse de la phrase** : un paquet de mots par langue dans `src/promptLang/<code>.js` (pays, régions, énergies,
  ambiances, mots vides, exclusions, séparateurs…), même forme que `fr.js` et `en.js`. Tous les paquets sont compris en
  même temps ; la langue du site passe d'abord. Les nombres en lettres et les années dites ont une fonction par langue
  dans `src/promptLang/index.js` (`DIGITS`, `yearRules`) : à ajouter pour une nouvelle langue. Libellés affichés :
  clés `prompt.*` des fichiers `lang/`, noms de pays par le navigateur (`Intl.DisplayNames`).
- **Dictée** : un modèle Vosk par langue (`MODELS` de `src/voiceModel.js` : fr, en, es, de, it). La dictée suit la langue
  du site ; une langue sans modèle : dictée indisponible, la saisie au clavier reste possible.
- **Carnet de corrections de la dictée** : un par langue (`voice-corrections.json` pour le français,
  `voice-corrections-<code>.json` pour les autres) ; corrections fournies d'office : `BUILTIN` de `src/voiceCorrections.js`.
