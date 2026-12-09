# MusicAmp — notes for working on the code

This file is read automatically by Claude Code, and is useful to anyone (person or agent) picking up the code.

## Language and tone

- The interface ships in French and English: every text has a key in `lang/fr.json` and `lang/en.json`, and both
  files must keep the same keys (`node dev/i18n/check.js` must report the dictionaries as complete).
- Documentation, the README and `CHANGELOG.md` are in English.
- Code comments are in French.
- Interface texts: clear, human and short.

## Architecture in brief

- Node/Express server in `src/` (entry point `src/index.js`, routes in `src/routes.js`).
  Soulseek downloads in `src/downloads/` (one file per step, see the header of `src/downloader.js`).
- Single-page site in `public/`: `public/js/router.js` renders the views in `public/views/*.html`.
  Light version in `public/lite/`. The player (PWA) lives in `public/player/`.
- Data in `data/` (never in Git, never in deliverables).
- Docker: the project folder is mounted in the `musicamp` container (`/app`).

## States (`status`): go through `transition()`

Objects that change state (failed requests, external API requests, import rows, set analyses, file uploads, album
tracks, transfers…) are described in **`src/stateMachines.js`**, the single source of truth: states, labels, allowed
transitions, behaviour on restart. Readable view: `docs/ETATS.md` (generated).

- To change a state: `transition('machine', object, 'state')`, never `object.status = 'state'`.
- New state or transition: declare it first in `src/stateMachines.js`, then update the pages listed in `shownIn`.
- Then: `npm run check:states` (must print ✓) and `npm run docs:states` (regenerates `docs/ETATS.md`).
- An undeclared transition is never blocked: it is reported in the logs with `⚠️ [États]`.

## Plugins

The public contract is described in `docs/PLUGINS.md` (server: `src/plugins.js`, browser: `public/js/plugins.js`).
Everything it describes must stay compatible; an incompatible change bumps `API_VERSION`.

## Before delivering

- `npm run check:states` and `node dev/i18n/check.js`.
- Check the layout at 390 px and 1100 px wide, with no overflow, in light and dark themes.
- After changing Tailwind classes in the pages: `npm run build:css` (regenerates `public/css/tailwind.css`).
- After changing the player: bump the version (`?p=` / `?v=` in `public/player/index.html`, `lecteur-vNNN` in
  `public/player/sw.js`).
- Note changes in `CHANGELOG.md`, in the section for the next version.
- Never display or write tokens or passwords; never ship `data/` or `.env`.
