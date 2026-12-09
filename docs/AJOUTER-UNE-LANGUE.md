# Ajouter une langue à MusicAmp

MusicAmp existe en **français** et en **anglais**. Ajouter une langue, c'est surtout un travail de traduction : aucune
programmation n'est nécessaire pour l'interface. Quelques compléments facultatifs (comprendre les demandes tapées, la
dictée) demandent de petites modifications de fichiers JavaScript ; chacun est expliqué ci-dessous avec un exemple.

*(English version: [ADDING-A-LANGUAGE.md](ADDING-A-LANGUAGE.md).)*

Dans les exemples, la nouvelle langue est l'**espagnol** (`es`). Remplace-le par le code de ta langue
([ISO 639-1](https://fr.wikipedia.org/wiki/Liste_des_codes_ISO_639-1), deux lettres minuscules : `de`, `it`, `pt`, `nl`…).

---

## Ce qu'il faut

- Une copie du dépôt et [Node.js](https://nodejs.org) 20 ou plus récent.
- `npm install` lancé une fois à la racine du projet.
- Un MusicAmp qui tourne, pour voir le résultat (voir [INSTALLATION.md](INSTALLATION.md)). Une installation de test suffit.

---

## Étape 1 — Traduire l'interface (indispensable)

C'est la seule étape nécessaire pour que le site, l'installation, le lecteur, les logs, le bot Telegram et les mails
s'affichent dans ta langue.

### 1.1 Créer le fichier

Copie `lang/en.json` en `lang/es.json`, puis change le bloc `_meta` en haut :

```json
{
 "_meta": {
  "name": "Español",
  "locale": "es-ES"
 },
 ...
```

- `name` : le nom de la langue **dans cette langue**, tel qu'il apparaît dans les menus.
- `locale` : la variante régionale, qui sert à écrire les dates et les nombres (`es-ES`, `es-MX`, `pt-BR`, `de-DE`…).

Le fichier est pris en compte tout seul : MusicAmp regarde le dossier `lang/` toutes les quelques secondes, sans
redémarrage. La langue apparaît alors à l'installation, dans les **Réglages** du site et dans **⚙** du lecteur.

### 1.2 Traduire les valeurs

Le fichier contient environ 5 400 textes, sous la forme `"clé": "texte"`. **Traduis le texte de droite, ne change jamais
la clé de gauche.** Pars du texte anglais (`en.json`) ou français (`fr.json`, l'original), celui que tu lis le mieux.

Pas besoin de tout traduire d'un coup : un texte manquant s'affiche en anglais, puis en français. Avance par zone, de la
plus visible à la moins visible :

| Clés qui commencent par | Où elles s'affichent |
|---|---|
| `player.`, `prompt.`, `tour.` | le lecteur (`/player`) |
| `common.`, `site.`, `home.`, `album.`, `artist.` | textes partagés, page d'accueil du site |
| `downloads.`, `batch.`, `settings.`, `setup.`, `login.` | pages du site, installation, connexion |
| `tools.`, `states.`, `lite.` | page Outils, version légère (`/lite`) |
| `server.`, `log.`, `telegram.`, `digest.` | messages du serveur, logs, bot Telegram, mails des échecs |
| `stored.` | anciens messages déjà enregistrés en français (peu prioritaire) |

### 1.3 Règles pour les valeurs

- **Les repères** `{0}`, `{1}`… sont remplacés par des nombres, des noms, des dates. Garde-les, à la place qui convient
  à ta phrase : `"{0} titres ajoutés à {1}"` → `"{0} canciones añadidas a {1}"`. Tu peux en laisser un de côté si ta
  langue n'en a pas besoin (certaines valeurs françaises ont un `{1}` qui ne sert qu'au « s » du pluriel), mais n'ajoute
  jamais un numéro absent de l'original.
- **Pluriels** : les clés qui finissent par `.one` et `.other` sont le singulier et le pluriel.
  ```json
  "common.count_tracks.one": "{0} canción",
  "common.count_tracks.other": "{0} canciones",
  ```
  Si ta langue a plus de formes (polonais, russe, arabe…), ajoute `.zero`, `.two`, `.few` ou `.many` à côté, selon les
  [règles de pluriel Unicode](https://www.unicode.org/cldr/charts/latest/supplemental/language_plural_rules.html).
  MusicAmp choisit la bonne tout seul.
- **Le petit HTML** dans une valeur (`<b>…</b>`, `<code>…</code>`) doit être gardé.
- **Ne traduis pas** les noms propres (MusicAmp, Plex, Jellyfin, Navidrome, Beets, Soulseek, slskd, Deezer…), les noms
  de fichiers, les chemins, ni ce qui est écrit `comme du code`.
- Garde le ton : court, amical, en tutoyant (ou l'équivalent naturel de ta langue).

### 1.4 Vérifier le fichier

```bash
npm run langues
```

Pour chaque langue, la commande liste les textes pas encore traduits, les clés qui n'existent pas en français (fautes de
frappe) et les valeurs dont les `{0}`, `{1}`… ne correspondent pas. Corrige ce qu'elle signale avant d'envoyer ton travail.

### 1.5 Regarder le résultat

Choisis ta langue dans les **Réglages** (site) ou **⚙** (lecteur), puis parcours les pages. Un mot long peut ne pas
tenir dans un bouton : raccourcis-le, ou signale-le dans ta demande de fusion.

---

## Étape 2 — Comprendre les demandes tapées dans ta langue (facultatif)

La page **Playlist sur mesure** du lecteur lit des phrases comme « rap français des années 90, sans Eminem, une heure ».
Elle comprend déjà le français et l'anglais, **quelle que soit la langue du site**. Pour qu'elle comprenne aussi
l'espagnol, ajoute un fichier de vocabulaire.

### 2.1 Le fichier de vocabulaire

Copie `src/promptLang/en.js` en `src/promptLang/es.js`, mets `code: 'es'`, et remplace les mots anglais par des mots
espagnols. Tous les mots s'écrivent **en minuscules et sans accents** (`metodo`, pas `Método`) : la phrase est simplifiée
de la même façon avant d'être lue.

| Champ | Ce qu'on y met | Exemple (espagnol) |
|---|---|---|
| `countries` | nationalités et noms de pays, par code pays ISO | `ES: ['espanol', 'espanola', 'espana']` |
| `regions` | mots pour un groupe de pays (identifiants : `africa`, `latam`, `europe`, `nordic`, `caribbean`, `northam`, `maghreb`) | `latam: ['latino', 'latinoamericano']` |
| `genreSyn` | autres noms d'un genre → le genre | `'musica clasica': 'classical'` |
| `energy` | mots de l'énergie : `calm`, `groove` (dansant), `energy` | `calm: ['tranquilo', 'relajante']` |
| `moods` | mots de chaque ambiance (les clés sont les ambiances anglaises de Plex : les garder) | `sad: ['triste']` |
| `stop` | petits mots à ignorer (« je veux », « des », « titres »…) | `['quiero', 'unas', 'canciones']` |
| `countWords` | « titres » / « morceaux » après un nombre | `['canciones', 'temas']` |
| `hourWords`, `minuteWords` | unités de durée | `['hora', 'horas']`, `['minutos']` |
| `exclude` | ce qui annonce une exclusion (expression régulière) | voir plus bas |
| `excludeEnd` | mots qui terminent une exclusion | `['y', 'pero', 'con']` |
| `separators` | mots qui séparent deux parties de la demande | `['y', 'luego']` |
| `glue` | petits mots de liaison à l'intérieur d'une expression | `['de', 'del', 'para', 'con']` |
| `said` | abréviations telles qu'on les prononce (pour la dictée) | `dr: ['doctor']` |
| `elision` | mots élidés (« d' », « l' » en français) ; vide en général | `[]` |

**`exclude`** est une expression régulière pour « sans X », « pas de X », « sauf X ». Écris les mots déclencheurs suivis
de `\\s+`, séparés par `|` :

```js
exclude: "(?:sin|excepto|salvo|menos|nada\\s+de|no\\s+quiero)\\s+",
```

Les libellés affichés sur les critères (noms de pays, « Calme », « Ambiance »…) viennent de ton fichier `lang/es.json`
(clés `prompt.*`) et du navigateur pour les noms de pays : rien à ajouter ici.

### 2.2 Nombres écrits en lettres et années (facultatif)

Le lecteur transforme « trente titres » en « 30 titres » et « années quatre-vingt-dix » en années 1990. Ce sont deux
petites fonctions par langue, dans `src/promptLang/index.js` :

- **`DIGITS`** : une fonction qui transforme les nombres en lettres en chiffres (`digitsFr` et `digitsEn` servent
  d'exemples). Ajoute une fonction `digitsEs`, la ligne `es: digitsEs` dans `DIGITS`, et les mots des nombres dans
  `NUMBER_WORDS`.
- **`yearRules`** : les tournures pour les époques (« entre 1965 et 1975 », « depuis 2010 », « les années 90 »).
  Ajoute une liste `es: [ … ]` sur le modèle de `fr` et `en`.

Sans elles, les chiffres tapés (« 30 canciones », « 1995 », « 90s ») marchent quand même : seuls les nombres écrits en
lettres et les époques dites en mots ne sont pas compris. Si tu n'es pas à l'aise avec le code, saute cette partie et
signale-le dans ta demande de fusion.

### 2.3 Vérifier

Redémarre MusicAmp, ouvre **Playlist sur mesure**, tape quelques phrases et regarde les critères trouvés (les pastilles
sous le champ). Les mots non compris sont montrés à part : ajoute-les à ton fichier.

---

## Étape 3 — La dictée (facultatif)

Le micro de **Playlist sur mesure** utilise Vosk (reconnaissance de la voix sur le serveur), relu par Whisper si
l'assistant local facultatif est installé. La dictée suit la langue du site.

- **Vosk** : les modèles sont listés dans `MODELS`, dans `src/voiceModel.js`. L'espagnol, l'allemand et l'italien y
  sont **déjà**. Pour une autre langue, choisis un *petit* modèle sur
  [alphacephei.com/vosk/models](https://alphacephei.com/vosk/models) et ajoute une ligne :
  ```js
  pt: { name: 'vosk-model-small-pt-0.3', urls: ['https://alphacephei.com/vosk/models/vosk-model-small-pt-0.3.zip'] },
  ```
  Le modèle est téléchargé une fois par le serveur, la première fois que quelqu'un dicte dans cette langue (environ 40 Mo).
- **Whisper** : ajoute le nom anglais de la langue dans `LANG`, dans `src/localAi.js`, s'il manque (`pt: 'portuguese'`).
- **Corrections fournies d'office** (`BUILTIN`, dans `src/voiceCorrections.js`) : ce qu'un modèle de ta langue a tendance
  à entendre à la place des noms de genres anglais (« dab step » → dubstep). Facultatif : chacun peut ajouter ses
  propres corrections depuis le lecteur, et elles sont gardées par langue.

Une langue sans modèle Vosk fonctionne quand même : le lecteur indique que la dictée n'est pas disponible, et on tape
sa demande.

---

## Étape 4 — Envoyer ton travail

1. Lance `npm run langues` une dernière fois.
2. Ouvre une demande de fusion (pull request) avec `lang/es.json` (et, si tu les as faits, `src/promptLang/es.js` et les
   autres fichiers).
3. Dans la description, dis ce que tu as vérifié dans l'interface et ce que tu as laissé de côté.

Une traduction partielle est la bienvenue : les textes manquants s'affichent en anglais.

---

## Pour les développeurs : comment ça marche

- Les textes sont cherchés par clé : `I18N.t('clé', …)` dans le navigateur, `i18n.t('clé', …)` sur le serveur,
  `{{clé}}` dans les pages HTML (remplacé par le serveur). Pluriels : `I18N.n` / `i18n.n`.
- Ordre de repli : langue choisie → anglais → français.
- Tout nouveau texte a sa clé dans **les deux** fichiers `lang/fr.json` et `lang/en.json`. Détails et outils
  (extraction, migration, vérification) : [`dev/i18n/LISEZMOI.md`](../dev/i18n/LISEZMOI.md).
- L'extension de navigateur (`musicamp-extension`) est un projet à part, en français seulement pour l'instant.
