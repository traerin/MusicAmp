# MusicAmp languages — rules for the code

Every displayed text has a **key** (`player.recently_played`, `downloads.retry_now`, `common.cancel`…).
`lang/fr.json` and `lang/en.json` have **exactly the same keys**; another language is another
`lang/<code>.json` file with those keys (anything missing falls back to English, then French).

## Adding a new text

1. Pick a key: `area.short_description` (areas: `player`, `site`, `home`, `downloads`, `batch`, `settings`,
   `tools`, `setup`, `login`, `log`, `common` for shared texts).
2. Add it **to `lang/fr.json` and `lang/en.json`** (and any other shipped language), with `{0}`, `{1}`… for inserted
   values. Plurals use `.one` / `.other` sub-keys and `I18N.n` / `i18n.n`.
3. Use it:
   - browser: `I18N.t('area.key', value)`; inside an HTML attribute built by code: `I18N.ta('area.key', value)`
     (the text is escaped, inserted values are not: escape them first);
   - HTML page (outside `<script>`): `{{area.key}}` (replaced by the server when the page is sent);
   - server (messages, API errors, logs): `i18n.t('area.key', value)` with `const i18n = require('./i18n')`.
4. Never build a sentence from pieces ("Filter" + "the albums"): one key per full sentence.
5. Data (titles, artists, playlists, paths) is never translated: put `translate="no"` on its element.

## Checking

`npm run langues`: keys used but missing, untranslated, extra or unused keys, and calls passing a text instead of a
key. With `--texte` (after `npm i --no-save acorn acorn-walk`): French text still hard-coded in the code.

## Migration tools (one-off)

`extract.js` (texts of a file), `build-keys.js` (key generation), `migrate.js` (rewrites the code:
`NODE_PATH=… node dev/i18n/migrate.js [--server] files…`), `text-to-key.json` (French text → key).

## Server side: where translation happens

- **Direct call** (`i18n.t('key')`) for anything that is only output: logs, returned errors (`HttpError`,
  `SetupError`, `SettingsError`…), lines printed by tool scripts, Telegram messages, the failure summary email.
  `migrate.js --server --calls=log,HttpError,…` only rewrites texts passed to those functions.
- **French text kept in the code** when it is stored or compared later (failure reasons, tool plan labels, values
  written to `data/`): it still has its key, and it is translated on output (`i18n.tr`: logs, Telegram, tool registry;
  in the browser, the engine in `/i18n.js`). Don't replace it with `i18n.t` without checking that no code reads it back.
- A text computed once when a module loads (a constant) must not call `i18n.t`: the language can change without a
  restart. Keep the key and call `i18n.t` when the text is used.
- During setup, texts produced for a request follow the language chosen on screen (`mlang` cookie,
  `i18n.middleware`).
- External API error codes (`/api/ext`): a `code` in the response (`too_many_pending`, `bad_key`…), so an app doesn't
  depend on the message's language.

## Custom playlists and dictation in another language

- **Understanding the sentence:** one word pack per language in `src/promptLang/<code>.js` (countries, regions,
  energies, moods, stop words, exclusions, separators…), same shape as `fr.js` and `en.js`. All packs are understood at
  once; the site's language goes first. Spelled-out numbers and spoken years have one function per language in
  `src/promptLang/index.js` (`DIGITS`, `yearRules`): add one for a new language. Displayed labels: `prompt.*` keys in
  the `lang/` files; country names come from the browser (`Intl.DisplayNames`).
- **Dictation:** one Vosk model per language (`MODELS` in `src/voiceModel.js`: fr, en, es, de, it). Dictation follows
  the site's language; for a language without a model, dictation is unavailable and typing still works.
- **Dictation corrections:** one list per language (`voice-corrections.json` for French,
  `voice-corrections-<code>.json` for the others); built-in corrections: `BUILTIN` in `src/voiceCorrections.js`.
