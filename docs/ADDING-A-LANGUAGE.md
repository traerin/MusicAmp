# Adding a language to MusicAmp

MusicAmp ships in **French** and **English**. Adding another language is mostly translation work: no programming is
needed for the interface. A few optional extras (understanding typed requests, voice dictation) need small edits to
JavaScript files; each one is described below with an example.

In the examples below, the new language is **Spanish** (`es`). Replace it with your language's code
([ISO 639-1](https://en.wikipedia.org/wiki/List_of_ISO_639-1_codes), two lowercase letters: `de`, `it`, `pt`, `nl`…).

---

## What you need

- A copy of the repository and [Node.js](https://nodejs.org) 20 or later.
- `npm install` run once at the root of the project.
- A running MusicAmp to look at your work (see [INSTALLATION.md](INSTALLATION.md)). A test install is fine.

---

## Step 1 — Translate the interface (required)

This is the only step needed for the site, the installation pages, the player, the logs, the Telegram bot and the
e-mails to appear in your language.

### 1.1 Create the file

Copy `lang/en.json` to `lang/es.json`, then change the `_meta` block at the top:

```json
{
 "_meta": {
  "name": "Español",
  "locale": "es-ES"
 },
 ...
```

- `name`: the language's name **in that language**, as shown in the language menus.
- `locale`: the regional variant, used to format dates and numbers (`es-ES`, `es-MX`, `pt-BR`, `de-DE`…).

The file is picked up by itself: MusicAmp checks the `lang/` folder every few seconds, no restart needed. The language
then appears in the installation screen, in **Settings** of the site and in **⚙** of the player.

### 1.2 Translate the values

The file holds about 5,400 texts in the form `"key": "text"`. **Translate the text on the right; never change the key on
the left.** Start from the English text (`en.json`) or the French one (`fr.json`, the original), whichever you read best.

You don't have to translate everything at once: a missing text is shown in English, then in French. Translate by zone,
in order of visibility:

| Keys starting with | Where they show |
|---|---|
| `player.`, `prompt.`, `tour.` | the player (`/player`) |
| `common.`, `site.`, `home.`, `album.`, `artist.` | shared texts, home page of the site |
| `downloads.`, `batch.`, `settings.`, `setup.`, `login.` | site pages, installation, login |
| `tools.`, `states.`, `lite.` | Tools page, light version (`/lite`) |
| `server.`, `log.`, `telegram.`, `digest.` | server messages, logs, Telegram bot, failure e-mails |
| `stored.` | old messages already saved in French (low priority) |

### 1.3 Rules for the values

- **Placeholders** `{0}`, `{1}`… are replaced by numbers, names, dates. Keep them, in the place that fits your sentence:
  `"Added {0} tracks to {1}"` → `"{0} canciones añadidas a {1}"`. You may leave one out if your language doesn't need it
  (some French values have `{1}` only for a plural “s”), but never add a number that isn't in the original.
- **Plurals**: keys ending in `.one` and `.other` are the singular and the plural.
  ```json
  "common.count_tracks.one": "{0} canción",
  "common.count_tracks.other": "{0} canciones",
  ```
  If your language has more forms (Polish, Russian, Arabic…), add `.zero`, `.two`, `.few` or `.many` next to them, as
  defined by the [Unicode plural rules](https://www.unicode.org/cldr/charts/latest/supplemental/language_plural_rules.html).
  MusicAmp picks the right one by itself.
- **Small HTML** inside a value (`<b>…</b>`, `<code>…</code>`) must be kept.
- **Don't translate** proper names (MusicAmp, Plex, Jellyfin, Navidrome, Beets, Soulseek, slskd, Deezer…), file names,
  paths, or anything in `code style`.
- Keep the tone: short, friendly, “you” form.

### 1.4 Check your file

```bash
npm run langues
```

For each language, it lists the texts still untranslated, the keys that don't exist in French (typos), and the values
whose `{0}`, `{1}`… don't match. Fix what it reports before sending your work.

### 1.5 Look at the result

Choose your language in **Settings** (site) or **⚙** (player), then browse the pages. Long words may not fit in some
buttons: shorten them, or say so in your pull request.

---

## Step 2 — Understand requests typed in your language (optional)

The player's **Custom playlist** page reads sentences like *“90s French rap, no Eminem, one hour”*. It already
understands French and English, **in every language of the site**. To make it understand Spanish as well, add a
vocabulary file.

### 2.1 The vocabulary file

Copy `src/promptLang/en.js` to `src/promptLang/es.js`, set `code: 'es'`, and replace the English words with Spanish ones.
All words are written **in lowercase, without accents** (`metodo`, not `Método`): the sentence is simplified the same way
before reading.

| Field | What to put | Example (Spanish) |
|---|---|---|
| `countries` | nationalities and country names, by ISO country code | `ES: ['espanol', 'espanola', 'espana']` |
| `regions` | words for a group of countries (ids: `africa`, `latam`, `europe`, `nordic`, `caribbean`, `northam`, `maghreb`) | `latam: ['latino', 'latinoamericano']` |
| `genreSyn` | other names of a genre → the genre | `'musica clasica': 'classical'` |
| `energy` | words for the energy: `calm`, `groove` (danceable), `energy` | `calm: ['tranquilo', 'relajante']` |
| `moods` | words for each mood (the keys are the English moods used by Plex: keep them) | `sad: ['triste']` |
| `stop` | small words to ignore (“I want”, “some”, “songs”…) | `['quiero', 'unas', 'canciones']` |
| `countWords` | “songs” / “tracks” after a number | `['canciones', 'temas']` |
| `hourWords`, `minuteWords` | units of duration | `['hora', 'horas']`, `['minutos']` |
| `exclude` | what comes before an exclusion (a regular expression) | see below |
| `excludeEnd` | words that end an exclusion | `['y', 'pero', 'con']` |
| `separators` | words that separate two parts of the request | `['y', 'luego']` |
| `glue` | small linking words inside an expression | `['de', 'del', 'para', 'con']` |
| `said` | abbreviations as they are pronounced (for dictation) | `dr: ['doctor']` |
| `elision` | elided words (French “d'”, “l'”); usually empty | `[]` |

**`exclude`** is a regular expression for “without X”, “no X”, “except X”. Write the triggering words followed by
`\\s+`, separated by `|`:

```js
exclude: "(?:sin|excepto|salvo|menos|nada\\s+de|no\\s+quiero)\\s+",
```

The labels shown on the criteria (country names, “Calm”, “Mood”…) come from your `lang/es.json` file (`prompt.*` keys)
and from the browser for country names: nothing to add here.

### 2.2 Numbers written in words and years (optional)

The player turns *“thirty songs”* into *“30 songs”* and *“nineties”* into the 1990s. This is done by two small
functions per language in `src/promptLang/index.js`:

- **`DIGITS`**: a function that turns number words into digits (`digitsFr`, `digitsEn` are the examples). Add a
  `digitsEs` function, then the line `es: digitsEs` in `DIGITS`, and the number words in `NUMBER_WORDS`.
- **`yearRules`**: patterns for periods (“between 1965 and 1975”, “since 2010”, “the nineties”). Add an `es: [ … ]` list
  modeled on `en`.

Without them, typed digits (“30 canciones”, “1995”, “90s”) still work: only number words and year expressions in
words are missed. If you're not comfortable with code, skip this part and mention it in your pull request.

### 2.3 Check

Restart MusicAmp, open **Custom playlist**, type a few sentences and look at the criteria found (the chips under the
field). Words that weren't understood are shown separately: add them to your file.

---

## Step 3 — Voice dictation (optional)

The microphone of **Custom playlist** uses Vosk (speech recognition on the server), checked by Whisper when the
optional local assistant is installed. Dictation follows the language of the site.

- **Vosk**: models are listed in `MODELS` in `src/voiceModel.js`. Spanish, German and Italian are **already there**.
  For another language, pick a *small* model on [alphacephei.com/vosk/models](https://alphacephei.com/vosk/models) and
  add a line:
  ```js
  pt: { name: 'vosk-model-small-pt-0.3', urls: ['https://alphacephei.com/vosk/models/vosk-model-small-pt-0.3.zip'] },
  ```
  The model is downloaded once by the server the first time someone dictates in that language (about 40 MB).
- **Whisper**: add the language's English name to `LANG` in `src/localAi.js` if it's missing (`pt: 'portuguese'`).
- **Built-in corrections** (`BUILTIN` in `src/voiceCorrections.js`): what a speech model of your language tends to hear
  instead of English genre names (*“dab step”* → *dubstep*). Optional: users can add their own corrections from the
  player, and they are kept per language.

A language without a Vosk model still works: the player says dictation is not available, and requests can be typed.

---

## Step 4 — Send your work

1. Run `npm run langues` one last time.
2. Open a pull request with `lang/es.json` (and, if you did them, `src/promptLang/es.js` and the other files).
3. In the description, say what you checked in the interface and what you left aside.

Partial translations are welcome: missing texts fall back to English.

---

## For developers: how it works

- Texts are looked up by key: `I18N.t('key', …)` in the browser, `i18n.t('key', …)` on the server, `{{key}}` in HTML
  pages (replaced by the server). Plurals: `I18N.n` / `i18n.n`.
- Fallback order: chosen language → English → French.
- Any new text must have its key in **both** `lang/fr.json` and `lang/en.json`. Details and tools (extraction,
  migration, checks): [`dev/i18n/README.md`](../dev/i18n/README.md).
- The browser extension (`musicamp-extension`) is a separate project and is in French only for now.
